"""Semantic RAG context compression via bi-encoder relevance filtering."""

from __future__ import annotations

import time
from dataclasses import dataclass, field
from typing import Any

import numpy as np
from numpy.typing import NDArray

from semantic_layer.embedder import EmbedderService
from semantic_layer.router import QueryIntent, normalize_intent


@dataclass(frozen=True, slots=True)
class CompressorConfig:
    relevance_threshold: float = 0.35
    max_context_tokens: int = 4096
    chars_per_token: float = 4.0
    min_chunks: int = 2


@dataclass(frozen=True, slots=True)
class DocumentChunk:
    id: str
    text: str
    metadata: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True, slots=True)
class CompressionResult:
    selected_chunks: list[DocumentChunk]
    dropped_count: int
    estimated_tokens: int
    latency_ms: float
    relevance_scores: tuple[float, ...] = ()


_CHAT_INTENTS = frozenset({
    QueryIntent.CHAT_ACTION,
    QueryIntent.CHAT_ANALYTICS,
    QueryIntent.CHAT_LOOKUP,
})


class SemanticCompressor:
    """Deterministic intent-aware context selector and semantic ranker."""

    def __init__(
        self,
        embedder: EmbedderService,
        relevance_threshold: float = 0.35,
        max_context_tokens: int = 4096,
        chars_per_token: float = 4.0,
        min_chunks: int = 2,
        config: CompressorConfig | None = None,
    ) -> None:
        if config is not None:
            self.config = config
        else:
            self.config = CompressorConfig(
                relevance_threshold=relevance_threshold,
                max_context_tokens=max_context_tokens,
                chars_per_token=chars_per_token,
                min_chunks=min_chunks,
            )
        self.embedder = embedder

    @staticmethod
    def _is_action_context(chunk: DocumentChunk) -> bool:
        return chunk.metadata.get("type") == "action_context"

    @staticmethod
    def _is_always_included(chunk: DocumentChunk, include_action_context: bool) -> bool:
        if chunk.metadata.get("always_include") is True:
            return True
        if include_action_context and SemanticCompressor._is_action_context(chunk):
            return True
        return False

    def _estimate_tokens(self, chunk: DocumentChunk) -> int:
        return max(1, int(len(chunk.text) / self.config.chars_per_token))

    def partition_chunks(
        self,
        chunks: list[DocumentChunk],
        *,
        intent: QueryIntent | str | None = None,
        select_all_domains: bool | None = None,
        include_action_context: bool | None = None,
    ) -> tuple[list[DocumentChunk], list[DocumentChunk]]:
        """Split chunks into (required_chunks, rankable_candidate_chunks)."""
        resolved = normalize_intent(intent)
        select_all = (resolved == QueryIntent.INSIGHTS) if select_all_domains is None else select_all_domains
        if select_all:
            return list(chunks), []

        keep_action = (resolved in _CHAT_INTENTS) if include_action_context is None else include_action_context
        required: list[DocumentChunk] = []
        candidates: list[DocumentChunk] = []
        for chunk in chunks:
            if self._is_always_included(chunk, keep_action):
                required.append(chunk)
            else:
                candidates.append(chunk)
        return required, candidates

    def compress(
        self,
        query: str,
        query_embedding: NDArray[np.float32],
        chunks: list[DocumentChunk],
        *,
        precomputed_embeddings: list[NDArray[np.float32]] | None = None,
        intent: QueryIntent | str | None = None,
        select_all_domains: bool | None = None,
        include_action_context: bool | None = None,
        min_chunks: int | None = None,
    ) -> CompressionResult:
        del query  # reserved for future cross-encoder reranking
        t0 = time.perf_counter()
        if not chunks:
            return CompressionResult([], 0, 0, (time.perf_counter() - t0) * 1000)

        required, candidates = self.partition_chunks(
            chunks,
            intent=intent,
            select_all_domains=select_all_domains,
            include_action_context=include_action_context,
        )

        # Deterministic select-all (e.g. insights): retain every chunk without CPU embedding.
        if not candidates:
            used_tokens = sum(self._estimate_tokens(c) for c in required)
            return CompressionResult(
                selected_chunks=required,
                dropped_count=0,
                estimated_tokens=used_tokens,
                latency_ms=(time.perf_counter() - t0) * 1000,
                relevance_scores=tuple(1.0 for _ in required),
            )

        if precomputed_embeddings is not None and len(precomputed_embeddings) == len(candidates):
            vectors = precomputed_embeddings
        elif precomputed_embeddings is not None and len(precomputed_embeddings) == len(chunks):
            candidate_ids = {id(c) for c in candidates}
            vectors = [
                vec for chunk, vec in zip(chunks, precomputed_embeddings) if id(chunk) in candidate_ids
            ]
        else:
            vectors = [r.vector for r in self.embedder.embed_batch([c.text for c in candidates])]

        # Score and rank ALL candidate chunks without a hard drop-all threshold.
        ranked: list[tuple[float, DocumentChunk]] = [
            (float(np.dot(query_embedding, vec)), chunk)
            for chunk, vec in zip(candidates, vectors)
        ]
        ranked.sort(key=lambda item: item[0], reverse=True)

        selected: list[DocumentChunk] = list(required)
        scores: list[float] = [1.0 for _ in required]
        token_budget = self.config.max_context_tokens
        used_tokens = sum(self._estimate_tokens(c) for c in required)

        effective_min = max(0, self.config.min_chunks if min_chunks is None else min_chunks)
        guaranteed_count = min(effective_min, len(ranked))

        # First guarantee top-K domain chunks regardless of cosine similarity floor.
        for rel, chunk in ranked[:guaranteed_count]:
            est_tokens = self._estimate_tokens(chunk)
            selected.append(chunk)
            scores.append(rel)
            used_tokens += est_tokens

        # Then pack additional relevant chunks that fit within the token budget.
        for rel, chunk in ranked[guaranteed_count:]:
            if rel < self.config.relevance_threshold:
                continue
            est_tokens = self._estimate_tokens(chunk)
            if used_tokens + est_tokens > token_budget:
                continue
            selected.append(chunk)
            scores.append(rel)
            used_tokens += est_tokens

        return CompressionResult(
            selected_chunks=selected,
            dropped_count=len(chunks) - len(selected),
            estimated_tokens=used_tokens,
            latency_ms=(time.perf_counter() - t0) * 1000,
            relevance_scores=tuple(scores),
        )

    @staticmethod
    def chunk_text(
        text: str,
        chunk_size: int = 512,
        overlap: int = 64,
        metadata: dict[str, Any] | None = None,
    ) -> list[DocumentChunk]:
        """Simple sliding-window chunking for raw documents."""
        if not text.strip():
            return []

        meta = metadata or {}
        chunks: list[DocumentChunk] = []
        start = 0
        idx = 0
        step = max(1, chunk_size - overlap)

        while start < len(text):
            end = min(start + chunk_size, len(text))
            chunk_text = text[start:end].strip()
            if chunk_text:
                chunks.append(
                    DocumentChunk(
                        id=f"chunk-{idx}",
                        text=chunk_text,
                        metadata={**meta, "offset": start},
                    )
                )
                idx += 1
            start += step

        return chunks

    @staticmethod
    def format_context(chunks: list[DocumentChunk]) -> str:
        parts = [f"[{i + 1}] {c.text.strip()}" for i, c in enumerate(chunks)]
        return "\n\n".join(parts)
