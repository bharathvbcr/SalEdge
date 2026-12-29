"""Pipeline orchestrator: cache → route → compress → infer."""

from __future__ import annotations

import concurrent.futures
import hashlib
import logging
import time
from dataclasses import dataclass, field
from typing import Any, Callable

import numpy as np

from semantic_layer.cache import SemanticCache
from semantic_layer.compressor import DocumentChunk, SemanticCompressor
from semantic_layer.embedder import EmbedderService
from semantic_layer.metrics import SemanticMetrics
from semantic_layer.router import SemanticRouter

logger = logging.getLogger(__name__)


@dataclass(slots=True)
class PipelineRequest:
    query: str
    rag_chunks: list[DocumentChunk] = field(default_factory=list)
    system_prompt: str = "You are a helpful assistant."
    session_id: str | None = None
    metadata: dict[str, Any] = field(default_factory=dict)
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
        self._executor = concurrent.futures.ThreadPoolExecutor(max_workers=2)

    def initialize(self) -> None:
        self.embedder.warm_start()
        # Prototype "high-complexity" queries steer the router's semantic score.
        # They must reflect THIS deployment's domain (battery-shop analytics), not
        # generic CS prompts, or every business question scores low and is routed
        # to the smallest model.
        proto_embs = self.embedder.embed_batch(
            [
                "Compare gross margin across battery product lines and explain the biggest change",
                "Which suppliers are overdue for payment and how should I prioritise this week's cash",
                "Forecast next month's revenue and flag collection risk from receivables aging",
                "Break down net profit into revenue, returns, COGS and operating expenses",
            ]
        )
        self.router.set_prototype_embeddings(np.stack([e.vector for e in proto_embs]))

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
    def _template_context_key(cls, system_prompt: str) -> str:
        return f"tpl:{cls._prompt_hash(system_prompt)}"

    @classmethod
    def _context_key(
        cls,
        chunks: list[DocumentChunk],
        system_prompt: str = "",
        session_id: str | None = None,
        cache_scope: str | None = None,
    ) -> str:
        """Build a task- and session-scoped Tier 1 context key.

        Always includes ``system_prompt`` and ``session_id`` so empty-context
        requests with different prompts or sessions never collide. Domain-tagged
        business snapshot / action chunks rely on domain invalidation + short
        fallback TTL instead of hashing raw live numeric blobs; untagged chunks
        and chat history turns are still hashed for safety.
        """
        parts: list[str] = [
            f"p={cls._prompt_hash(system_prompt)}",
            f"s={session_id or ''}",
        ]

        scope = cache_scope
        if not scope:
            periods = sorted(
                {
                    str(c.metadata.get("period"))
                    for c in chunks
                    if c.metadata and c.metadata.get("period")
                }
            )
            if periods:
                scope = "|".join(periods)
        if scope:
            parts.append(f"scope={scope}")

        history_texts: list[str] = []
        untagged_texts: list[str] = []
        for chunk in chunks:
            meta = chunk.metadata or {}
            ctype = meta.get("type")
            if ctype == "chat_history":
                history_texts.append(chunk.text)
            elif cls._extract_chunk_domain(chunk) is not None or ctype in ("business_snapshot", "action_context"):
                # Domain-tagged live data is invalidated via /v1/cache/invalidate.
                continue
            else:
                untagged_texts.append(chunk.text)

        if history_texts:
            h_hash = hashlib.sha256("\x01".join(history_texts).encode("utf-8")).hexdigest()[:16]
            parts.append(f"hist={h_hash}")

        if untagged_texts:
            u_hash = hashlib.sha256("\x01".join(sorted(untagged_texts)).encode("utf-8")).hexdigest()[:16]
            parts.append(f"raw={u_hash}")

        raw_key = "|".join(parts)
        return "exact:" + hashlib.sha256(raw_key.encode("utf-8")).hexdigest()[:24]

    def store_template(
        self,
        query: str,
        system_prompt: str,
        template: dict[str, Any],
        domains: list[str] | None = None,
    ) -> str:
        """Store a parameterized Tier 2 intent template indexed by query embedding."""
        emb = self.embedder.embed(query)
        template_key = self._template_context_key(system_prompt)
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

        emb = self.embedder.embed(request.query)
        diagnostics["embed_ms"] = emb.latency_ms
        self.metrics.observe_embed_latency(emb.latency_ms)

        ood = self.embedder.ood_score(emb.norm) if self.enable_ood_penalty else 0.0
        diagnostics["ood_score"] = ood

        context_key = self._context_key(
            request.rag_chunks,
            system_prompt=request.system_prompt,
            session_id=request.session_id,
            cache_scope=request.cache_scope,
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
                template_key = self._template_context_key(request.system_prompt)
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

        route = self.router.route(request.query, emb.vector)
        diagnostics["route_ms"] = route.latency_ms
        diagnostics["route_rationale"] = route.rationale
        self.metrics.record_router_tier(route.tier.value)

        compression = self.compressor.compress(request.query, emb.vector, request.rag_chunks)
        diagnostics["compress_ms"] = compression.latency_ms
        diagnostics["chunks_kept"] = len(compression.selected_chunks)
        diagnostics["chunks_dropped"] = compression.dropped_count
        self.metrics.record_chunks_dropped(compression.dropped_count)

        context_block = ""
        if compression.selected_chunks:
            context_block = (
                "\n\n### Retrieved Context\n"
                + SemanticCompressor.format_context(compression.selected_chunks)
            )

        prompt = (
            f"{request.system_prompt}{context_block}\n\n"
            f"### User Query\n{request.query}\n\n### Assistant"
        )

        semantic_ms = (time.perf_counter() - t_semantic) * 1000
        diagnostics["semantic_total_ms"] = semantic_ms

        if semantic_ms > self.latency_budget_ms:
            logger.warning("Semantic layer exceeded %.1fms budget: %.1fms", self.latency_budget_ms, semantic_ms)
            self.metrics.record_budget_violation()

        t_infer = time.perf_counter()
        response_text = self.inference_fn(
            model=route.model_id,
            prompt=prompt,
            max_tokens=route.max_tokens,
            temperature=route.temperature,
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
