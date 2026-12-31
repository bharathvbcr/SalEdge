"""Pipeline orchestrator: cache → route → compress → infer."""

from __future__ import annotations

import concurrent.futures
import hashlib
import logging
import threading
import time
from collections import OrderedDict
from dataclasses import dataclass, field
from typing import Any, Callable, Sequence

import numpy as np
from numpy.typing import NDArray

from semantic_layer.backends.base import ChatMessage
from semantic_layer.cache import SemanticCache
from semantic_layer.compressor import DocumentChunk, SemanticCompressor
from semantic_layer.embedder import EmbedderService
from semantic_layer.metrics import SemanticMetrics
from semantic_layer.router import QueryIntent, SemanticRouter, normalize_intent

logger = logging.getLogger(__name__)


@dataclass(slots=True)
class PipelineRequest:
    query: str
    rag_chunks: list[DocumentChunk] = field(default_factory=list)
    system_prompt: str = "You are a helpful assistant."
    session_id: str | None = None
    metadata: dict[str, Any] = field(default_factory=dict)
    intent: QueryIntent | str | None = None
    messages: list[ChatMessage] = field(default_factory=list)
    response_format: str | None = None
    domains: list[str] | None = None
    cache_scope: str | None = None
    allow_template_cache: bool = False
    skip_cache: bool = False


@dataclass(slots=True)
class PipelineResponse:
    text: str
    cache_hit: bool
    model_id: str
    complexity_score: float
    semantic_latency_ms: float
    total_latency_ms: float
    diagnostics: dict[str, Any]
    entry_id: str | None = None
    cache_tier: str | None = None
    template: dict[str, Any] | None = None


_DOMAIN_ALIASES: dict[str, str] = {
    "sales-profitability": "sales",
    "sales-trend": "sales",
    "top-products": "sales",
    "action_context": "actions",
    "action-context": "actions",
}


class SemanticOrchestrator:
    def __init__(
        self,
        embedder: EmbedderService,
        cache: SemanticCache,
        router: SemanticRouter,
        compressor: SemanticCompressor,
        inference_fn: Callable[..., str],
        async_cache_write: bool = True,
        enable_ood_penalty: bool = True,
        ood_gamma: float = 0.02,
        ood_delta: float = 2.0,
        metrics: SemanticMetrics | None = None,
        latency_budget_ms: float = 15.0,
        chunk_embedding_cache_size: int = 512,
    ) -> None:
        self.embedder = embedder
        self.cache = cache
        self.router = router
        self.compressor = compressor
        self.inference_fn = inference_fn
        self.async_cache_write = async_cache_write
        self.enable_ood_penalty = enable_ood_penalty
        self.ood_gamma = ood_gamma
        self.ood_delta = ood_delta
        self.metrics = metrics or SemanticMetrics()
        self.latency_budget_ms = latency_budget_ms
        self._chunk_embedding_cache_size = max(1, chunk_embedding_cache_size)
        self._chunk_embedding_cache: OrderedDict[str, NDArray[np.float32]] = OrderedDict()
        self._chunk_cache_lock = threading.Lock()
        self._executor = concurrent.futures.ThreadPoolExecutor(max_workers=2)

    def initialize(self) -> None:
        self.embedder.warm_start()

    @staticmethod
    def _chunk_content_hash(text: str) -> str:
        return hashlib.sha256(text.encode("utf-8")).hexdigest()

    def _get_chunk_embeddings(
        self,
        chunks: Sequence[DocumentChunk],
    ) -> tuple[list[NDArray[np.float32]], int, int]:
        """Resolve chunk embeddings using a bounded content-hash LRU cache.

        Returns ``(vectors, cached_count, computed_count)``.
        """
        if not chunks:
            return [], 0, 0

        hashes = [self._chunk_content_hash(c.text) for c in chunks]
        vectors: list[NDArray[np.float32] | None] = [None] * len(chunks)
        missing_indices: list[int] = []
        missing_texts: list[str] = []
        cached_count = 0

        with self._chunk_cache_lock:
            for idx, (chunk, h) in enumerate(zip(chunks, hashes)):
                vec = self._chunk_embedding_cache.get(h)
                if vec is not None:
                    self._chunk_embedding_cache.move_to_end(h)
                    vectors[idx] = vec
                    cached_count += 1
                else:
                    missing_indices.append(idx)
                    missing_texts.append(chunk.text)

        computed_count = len(missing_texts)
        if missing_texts:
            computed = self.embedder.embed_batch(missing_texts)
            with self._chunk_cache_lock:
                for idx, emb_res in zip(missing_indices, computed):
                    h = hashes[idx]
                    vec = emb_res.vector
                    vectors[idx] = vec
                    self._chunk_embedding_cache[h] = vec
                    self._chunk_embedding_cache.move_to_end(h)
                    while len(self._chunk_embedding_cache) > self._chunk_embedding_cache_size:
                        self._chunk_embedding_cache.popitem(last=False)

        resolved = [v for v in vectors if v is not None]
        return resolved, cached_count, computed_count

    @staticmethod
    def _build_chat_messages(
        system_prompt: str,
        selected_chunks: list[DocumentChunk],
        history_messages: Sequence[ChatMessage],
        query: str,
    ) -> list[ChatMessage]:
        """Assemble structured role messages: system (+ context), ordered history, latest user turn."""
        system_content = system_prompt
        if selected_chunks:
            system_content = (
                f"{system_prompt}\n\n### Retrieved Context\n"
                + SemanticCompressor.format_context(selected_chunks)
            )

        assembled: list[ChatMessage] = [{"role": "system", "content": system_content}]
        for msg in history_messages:
            role = str(msg.get("role", "user")).strip().lower() or "user"
            content = str(msg.get("content", ""))
            if role == "system" or not content:
                continue
            assembled.append({"role": role, "content": content})

        # Append the latest user query unless already present as the final user turn.
        normalized_query = query.strip()
        if not (
            len(assembled) > 1
            and assembled[-1]["role"] == "user"
            and assembled[-1]["content"].strip() == normalized_query
        ):
            assembled.append({"role": "user", "content": query})

        return assembled

    @staticmethod
    def _normalize_domain(raw: str | None) -> str | None:
        if not raw:
            return None
        cleaned = str(raw).strip().lower()
        if not cleaned:
            return None
        return _DOMAIN_ALIASES.get(cleaned, cleaned)

    @classmethod
    def _extract_chunk_domain(cls, chunk: DocumentChunk) -> str | None:
        meta = chunk.metadata or {}
        if meta.get("cache_domain"):
            return cls._normalize_domain(str(meta["cache_domain"]))
        if meta.get("domain"):
            return cls._normalize_domain(str(meta["domain"]))
        if meta.get("type") == "action_context":
            return "actions"
        return None

    @classmethod
    def _extract_domains(
        cls,
        request: PipelineRequest,
        selected_chunks: list[DocumentChunk],
    ) -> list[str]:
        if request.domains:
            normalized = [cls._normalize_domain(d) for d in request.domains]
            return sorted({d for d in normalized if d})

        source = selected_chunks if selected_chunks else request.rag_chunks
        domains: set[str] = set()
        for chunk in source:
            dom = cls._extract_chunk_domain(chunk)
            if dom:
                domains.add(dom)
        return sorted(domains)

    @staticmethod
    def _prompt_hash(system_prompt: str) -> str:
        return hashlib.sha256((system_prompt or "").encode("utf-8")).hexdigest()[:16]

    @classmethod
    def _template_context_key(cls, system_prompt: str, cache_scope: str | None = None) -> str:
        """Templates are scoped to the reporting period they were phrased for."""
        base = f"tpl:{cls._prompt_hash(system_prompt)}"
        return f"{base}:{cls._prompt_hash(cache_scope)}" if cache_scope else base

    @classmethod
    def _context_key(
        cls,
        chunks: list[DocumentChunk],
        intent: QueryIntent = QueryIntent.GENERAL,
        messages: Sequence[ChatMessage] = (),
        response_format: str | None = None,
        system_prompt: str = "",
        session_id: str | None = None,
        cache_scope: str | None = None,
        query: str = "",
    ) -> str:
        """Fingerprint everything a Tier 1 answer depends on.

        Task (system prompt, intent, format), session, reporting scope, ordered
        chat history and the full RAG context text are all part of the key, so an
        answer can only be reused over identical business data. Domain
        invalidation merely evicts early: correctness never depends on every
        write path remembering to call it.
        """
        parts: list[str] = [
            f"p={cls._prompt_hash(system_prompt)}",
            f"s={session_id or ''}",
            f"intent={intent.value}",
            f"format={response_format or 'default'}",
            f"scope={cache_scope or ''}",
        ]
        if intent is QueryIntent.CHAT_ACTION:
            # "log 500 for tea" and "log 5000 for tea" embed almost identically.
            parts.append(f"query={' '.join(query.lower().split())}")
        if messages:
            history_str = "\x02".join(
                f"{str(m.get('role', '')).strip().lower()}:{m.get('content', '')}"
                for m in messages
            )
            parts.append(f"history={history_str}")
        if chunks:
            chunk_str = "\x01".join(sorted(c.text for c in chunks))
            parts.append(f"chunks={chunk_str}")
        joined = "\x03".join(parts)
        return "exact:" + hashlib.sha256(joined.encode("utf-8")).hexdigest()[:24]

    def store_template(
        self,
        query: str,
        system_prompt: str,
        template: dict[str, Any],
        domains: list[str] | None = None,
        cache_scope: str | None = None,
    ) -> str:
        """Store a parameterized Tier 2 intent template indexed by query embedding."""
        emb = self.embedder.embed(query)
        template_key = self._template_context_key(system_prompt, cache_scope)
        norm_domains = sorted({d for d in (self._normalize_domain(x) for x in (domains or [])) if d})
        metadata = {
            "cache_tier": "template",
            "context_key": template_key,
            "domains": norm_domains,
            "template": template,
        }
        return self.cache.store(
            query_text=query,
            response_text="",
            embedding=emb.vector,
            metadata=metadata,
            ttl_seconds=self.cache.ttl_seconds,
        )

    def run(self, request: PipelineRequest) -> PipelineResponse:
        t_total = time.perf_counter()
        t_semantic = time.perf_counter()
        diagnostics: dict[str, Any] = {}

        resolved_intent = normalize_intent(request.intent)
        diagnostics["intent"] = resolved_intent.value

        emb = self.embedder.embed(request.query)
        diagnostics["embed_ms"] = emb.latency_ms
        self.metrics.observe_embed_latency(emb.latency_ms)

        ood = self.embedder.ood_score(emb.norm) if self.enable_ood_penalty else 0.0
        diagnostics["ood_score"] = ood

        route = self.router.route(request.query, emb.vector, intent=resolved_intent)
        effective_format = request.response_format or ("json" if route.json_mode else None)
        diagnostics["response_format"] = effective_format or "text"

        context_key = self._context_key(
            request.rag_chunks,
            intent=resolved_intent,
            messages=request.messages,
            response_format=effective_format,
            system_prompt=request.system_prompt,
            session_id=request.session_id,
            cache_scope=request.cache_scope,
            query=request.query,
        )
        diagnostics["context_key"] = context_key

        if not request.skip_cache:
            # Tier 1: task-, session-, and domain-scoped exact cache
            cache_result = self.cache.lookup(
                emb.vector,
                ood_score=ood,
                ood_gamma=self.ood_gamma,
                ood_delta=self.ood_delta,
                context_key=context_key,
                cache_tier="exact",
            )
            diagnostics["cache_ms"] = cache_result.latency_ms
            diagnostics["cache_similarity"] = cache_result.similarity
            diagnostics["effective_threshold"] = cache_result.effective_threshold
            self.metrics.observe_cache_lookup_latency(cache_result.latency_ms)
            self.metrics.set_threshold(cache_result.effective_threshold)

            if cache_result.hit and cache_result.response is not None:
                self.metrics.record_cache_hit()
                diagnostics["cache_tier"] = "exact"
                diagnostics["cache_entry_id"] = cache_result.entry_id
                semantic_ms = (time.perf_counter() - t_semantic) * 1000
                if semantic_ms > self.latency_budget_ms:
                    self.metrics.record_budget_violation()
                return PipelineResponse(
                    text=cache_result.response,
                    cache_hit=True,
                    model_id="cache",
                    complexity_score=0.0,
                    semantic_latency_ms=semantic_ms,
                    total_latency_ms=(time.perf_counter() - t_total) * 1000,
                    diagnostics=diagnostics,
                    entry_id=cache_result.entry_id,
                    cache_tier="exact",
                )

            # Tier 2: parameterized intent template cache (single-turn deterministic only)
            if request.allow_template_cache:
                template_key = self._template_context_key(
                    request.system_prompt, request.cache_scope
                )
                tpl_result = self.cache.lookup(
                    emb.vector,
                    ood_score=ood,
                    ood_gamma=self.ood_gamma,
                    ood_delta=self.ood_delta,
                    context_key=template_key,
                    cache_tier="template",
                )
                diagnostics["template_cache_ms"] = tpl_result.latency_ms
                diagnostics["template_similarity"] = tpl_result.similarity
                if tpl_result.hit and isinstance(tpl_result.metadata.get("template"), dict):
                    self.metrics.record_cache_hit()
                    diagnostics["cache_tier"] = "template"
                    diagnostics["cache_similarity"] = tpl_result.similarity
                    diagnostics["cache_entry_id"] = tpl_result.entry_id
                    semantic_ms = (time.perf_counter() - t_semantic) * 1000
                    if semantic_ms > self.latency_budget_ms:
                        self.metrics.record_budget_violation()
                    return PipelineResponse(
                        text=tpl_result.response or "",
                        cache_hit=True,
                        model_id="template-cache",
                        complexity_score=0.0,
                        semantic_latency_ms=semantic_ms,
                        total_latency_ms=(time.perf_counter() - t_total) * 1000,
                        diagnostics=diagnostics,
                        entry_id=tpl_result.entry_id,
                        cache_tier="template",
                        template=tpl_result.metadata.get("template"),
                    )

            self.metrics.record_cache_miss()
        else:
            diagnostics["cache_skipped"] = True

        diagnostics["route_ms"] = route.latency_ms
        diagnostics["route_rationale"] = route.rationale
        diagnostics["route_tier"] = route.tier.value
        diagnostics["max_tokens"] = route.max_tokens
        self.metrics.record_router_tier(route.tier.value)

        _, candidate_chunks = self.compressor.partition_chunks(
            request.rag_chunks,
            intent=resolved_intent,
            select_all_domains=route.select_all_domains,
            include_action_context=route.include_action_context,
        )
        if candidate_chunks:
            precomputed, cached_cnt, computed_cnt = self._get_chunk_embeddings(candidate_chunks)
        else:
            precomputed, cached_cnt, computed_cnt = None, 0, 0

        diagnostics["chunk_embeddings_cached"] = cached_cnt
        diagnostics["chunk_embeddings_computed"] = computed_cnt

        compression = self.compressor.compress(
            request.query,
            emb.vector,
            request.rag_chunks,
            precomputed_embeddings=precomputed,
            intent=resolved_intent,
            select_all_domains=route.select_all_domains,
            include_action_context=route.include_action_context,
        )
        diagnostics["compress_ms"] = compression.latency_ms
        diagnostics["chunks_kept"] = len(compression.selected_chunks)
        diagnostics["chunks_dropped"] = compression.dropped_count
        self.metrics.record_chunks_dropped(compression.dropped_count)

        chat_messages = self._build_chat_messages(
            system_prompt=request.system_prompt,
            selected_chunks=compression.selected_chunks,
            history_messages=request.messages,
            query=request.query,
        )

        semantic_ms = (time.perf_counter() - t_semantic) * 1000
        diagnostics["semantic_total_ms"] = semantic_ms

        if semantic_ms > self.latency_budget_ms:
            logger.warning("Semantic layer exceeded %.1fms budget: %.1fms", self.latency_budget_ms, semantic_ms)
            self.metrics.record_budget_violation()

        t_infer = time.perf_counter()
        response_text = self.inference_fn(
            model=route.model_id,
            messages=chat_messages,
            max_tokens=route.max_tokens,
            temperature=route.temperature,
            response_format=effective_format,
        )
        infer_ms = (time.perf_counter() - t_infer) * 1000
        diagnostics["inference_ms"] = infer_ms
        self.metrics.observe_inference_latency(route.model_id, infer_ms)

        domains = self._extract_domains(request, compression.selected_chunks)
        diagnostics["domains"] = domains
        store_metadata = {
            "model": route.model_id,
            "session": request.session_id,
            "context_key": context_key,
            "intent": resolved_intent.value,
            "cache_tier": "exact",
            "domains": domains,
        }
        entry_ttl = self.cache.tier1_ttl_seconds if domains else self.cache.ttl_seconds
        if self.async_cache_write:
            fut = self._executor.submit(
                self.cache.store,
                request.query,
                response_text,
                emb.vector,
                store_metadata,
                entry_ttl,
            )
            fut.add_done_callback(self._log_store_failure)
        else:
            self.cache.store(
                request.query,
                response_text,
                emb.vector,
                store_metadata,
                entry_ttl,
            )

        return PipelineResponse(
            text=response_text,
            cache_hit=False,
            model_id=route.model_id,
            complexity_score=route.complexity_score,
            semantic_latency_ms=semantic_ms,
            total_latency_ms=(time.perf_counter() - t_total) * 1000,
            diagnostics=diagnostics,
        )

    @staticmethod
    def _log_store_failure(fut: concurrent.futures.Future) -> None:
        """Done-callback for async cache stores: surface silent failures."""
        if fut.cancelled():
            return
        exc = fut.exception()
        if exc is not None:
            logger.warning("async cache store failed", exc_info=exc)

    def shutdown(self) -> None:
        self._executor.shutdown(wait=False)
