"""FastAPI server exposing the semantic layer pipeline."""

from __future__ import annotations

import logging
from contextlib import asynccontextmanager
from typing import Any, Literal

import httpx
from fastapi import FastAPI, HTTPException, Response
from pydantic import BaseModel, Field

from semantic_layer.backends.base import BaseInferenceBackend
from semantic_layer.backends.huggingface import HuggingFaceBackend
from semantic_layer.backends.llamacpp import LlamaCppBackend
from semantic_layer.backends.ollama import OllamaBackend
from semantic_layer.cache import CacheConfig, SemanticCache
from semantic_layer.threshold import ThresholdConfig
from semantic_layer.compressor import DocumentChunk, SemanticCompressor
from semantic_layer.config import InferenceBackend, SemanticLayerConfig
from semantic_layer.embedder import EmbedderService
from semantic_layer.metrics import SemanticMetrics
from semantic_layer.orchestrator import PipelineRequest, SemanticOrchestrator
from semantic_layer.ollama_discovery import discover_tier_models
from semantic_layer.router import SemanticRouter

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)

config = SemanticLayerConfig()
orchestrator: SemanticOrchestrator | None = None
metrics = SemanticMetrics()
backend: BaseInferenceBackend | None = None


def resolve_tier_models(cfg: SemanticLayerConfig) -> tuple[str | None, str | None, str | None]:
    """Use env overrides when set; otherwise discover from Ollama /api/tags.

    Falls back to neutral placeholder tiers (all ``None``) when discovery
    fails so routing degrades instead of crashing at startup.
    """
    if cfg.tier_small_model and cfg.tier_medium_model and cfg.tier_large_model:
        return cfg.tier_small_model, cfg.tier_medium_model, cfg.tier_large_model

    try:
        small, medium, large = discover_tier_models(cfg.ollama_base_url)
    except RuntimeError as exc:
        logger.warning(
            "Ollama tier-model discovery failed (%s); falling back to unassigned "
            "tiers — requests will fail at inference until models are configured "
            "via SEMANTIC_TIER_*_MODEL or Ollama becomes reachable",
            exc,
        )
        return None, None, None

    logger.info(
        "Discovered Ollama tier models: small=%s medium=%s large=%s",
        small,
        medium,
        large,
    )
    return small, medium, large


def create_backend(cfg: SemanticLayerConfig) -> BaseInferenceBackend:
    if cfg.inference_backend == InferenceBackend.OLLAMA:
        return OllamaBackend(base_url=cfg.ollama_base_url)
    if cfg.inference_backend == InferenceBackend.LLAMACPP:
        return LlamaCppBackend(base_url=cfg.llamacpp_base_url)
    if cfg.inference_backend == InferenceBackend.HUGGINGFACE:
        return HuggingFaceBackend(
            model_id=cfg.hf_model_id,
            device=cfg.hf_device,
            max_new_tokens=cfg.hf_max_new_tokens,
            default_model=cfg.tier_medium_model or "llama3.2:3b",
        )
    raise ValueError(f"Unsupported inference backend: {cfg.inference_backend}")


def create_orchestrator(
    cfg: SemanticLayerConfig,
    inference_backend: BaseInferenceBackend | None = None,
) -> SemanticOrchestrator:
    embedder = EmbedderService(
        model_name=cfg.embedder_model,
        device=cfg.embedder_device,
        normalize=cfg.normalize_embeddings,
        batch_size=cfg.embedder_batch_size,
    )
    cache = SemanticCache(
        config=CacheConfig(
            cache_dir=cfg.cache_dir,
            max_entries=cfg.cache_max_entries,
            ttl_seconds=cfg.cache_ttl_seconds,
            tier1_ttl_seconds=cfg.tier1_cache_ttl_seconds,
            vector_backend=cfg.vector_backend.value,  # "faiss" | "chroma" (normalized in cache)
            threshold=ThresholdConfig(
                initial_threshold=cfg.similarity_threshold,
                threshold_min=cfg.threshold_min,
                threshold_max=cfg.threshold_max,
                learning_rate=cfg.threshold_learning_rate,
                target_fpr=cfg.target_fpr,
                target_hit_rate=cfg.target_hit_rate,
                ood_gamma=cfg.ood_gamma,
                ood_delta=cfg.ood_delta,
            ),
        ),
    )
    tier_small, tier_medium, tier_large = resolve_tier_models(cfg)
    tier_refresh_fn = (
        (lambda: resolve_tier_models(cfg))
        if cfg.inference_backend == InferenceBackend.OLLAMA
        else None
    )
    router = SemanticRouter(
        tier_small_model=tier_small,
        tier_medium_model=tier_medium,
        tier_large_model=tier_large,
        threshold_low=cfg.complexity_threshold_low,
        threshold_high=cfg.complexity_threshold_high,
        tier_refresh_fn=tier_refresh_fn,
    )
    compressor = SemanticCompressor(
        embedder=embedder,
        relevance_threshold=cfg.relevance_threshold,
        max_context_tokens=cfg.max_context_tokens,
        min_chunks=cfg.min_context_chunks,
    )
    backend_instance = inference_backend or create_backend(cfg)
    if not backend_instance.health_check():
        logger.warning(
            "Inference backend %s not reachable; requests may fail at inference stage",
            cfg.inference_backend.value,
        )

    orch = SemanticOrchestrator(
        embedder=embedder,
        cache=cache,
        router=router,
        compressor=compressor,
        inference_fn=backend_instance.chat,
        async_cache_write=cfg.async_cache_write,
        enable_ood_penalty=cfg.enable_ood_penalty,
        ood_gamma=cfg.ood_gamma,
        ood_delta=cfg.ood_delta,
        metrics=metrics,
        latency_budget_ms=cfg.semantic_latency_budget_ms,
        chunk_embedding_cache_size=cfg.chunk_embedding_cache_size,
    )
    orch.initialize()
    return orch


@asynccontextmanager
async def lifespan(app: FastAPI):
    global orchestrator, backend
    backend = create_backend(config)
    orchestrator = create_orchestrator(config, inference_backend=backend)
    yield
    if orchestrator is not None:
        orchestrator.shutdown()
    if backend is not None:
        backend.close()


app = FastAPI(title="Semantic Layer", version="1.0.0", lifespan=lifespan)


class ChunkInput(BaseModel):
    id: str
    text: str
    metadata: dict[str, Any] = Field(default_factory=dict)


class ChatMessageInput(BaseModel):
    role: Literal["system", "user", "assistant"]
    content: str


class QueryInput(BaseModel):
    query: str
    rag_chunks: list[ChunkInput] = Field(default_factory=list)
    system_prompt: str = "You are a helpful assistant."
    session_id: str | None = None
    intent: str | None = None
    messages: list[ChatMessageInput] = Field(default_factory=list)
    response_format: Literal["json", "text"] | None = None
    domains: list[str] | None = None
    cache_scope: str | None = None
    allow_template_cache: bool = False
    skip_cache: bool = False


class QueryOutput(BaseModel):
    response: str
    cache_hit: bool
    model_id: str
    complexity_score: float
    semantic_latency_ms: float
    total_latency_ms: float
    diagnostics: dict[str, Any]
    entry_id: str | None = None
    cache_tier: str | None = None
    template: dict[str, Any] | None = None


class FeedbackInput(BaseModel):
    entry_id: str
    was_valid: bool
    similarity: float = 0.0


class InvalidateInput(BaseModel):
    domains: list[str] = Field(default_factory=list)
    all: bool = False
    include_templates: bool = False


class TemplateStoreInput(BaseModel):
    query: str
    system_prompt: str = "You are a helpful assistant."
    template: dict[str, Any]
    domains: list[str] = Field(default_factory=list)
    cache_scope: str | None = None


def _map_inference_exception(exc: Exception) -> HTTPException:
    if isinstance(exc, HTTPException):
        return exc
    if isinstance(exc, (httpx.ConnectError, httpx.TimeoutException, TimeoutError, ConnectionError)):
        return HTTPException(
            status_code=503,
            detail={
                "error": "inference_backend_unavailable",
                "message": str(exc) or "Inference backend is unreachable or timed out.",
            },
        )
    if isinstance(exc, httpx.HTTPStatusError):
        return HTTPException(
            status_code=502,
            detail={
                "error": "inference_backend_error",
                "upstream_status": exc.response.status_code,
                "message": str(exc),
            },
        )
    if isinstance(exc, RuntimeError):
        msg = str(exc)
        lower = msg.lower()
        is_unavailable = any(
            token in lower for token in ("tier", "unavailable", "unreachable", "not reachable")
        )
        return HTTPException(
            status_code=503 if is_unavailable else 502,
            detail={
                "error": "inference_backend_unavailable" if is_unavailable else "inference_failed",
                "message": msg or "Inference failed.",
            },
        )
    return HTTPException(
        status_code=502,
        detail={
            "error": "inference_failed",
            "message": str(exc) or "Unexpected inference error.",
        },
    )


@app.post("/v1/query", response_model=QueryOutput)
def query_endpoint(body: QueryInput) -> QueryOutput:
    if orchestrator is None:
        raise HTTPException(
            status_code=503,
            detail={"error": "orchestrator_not_initialized", "message": "Orchestrator not initialized"},
        )

    chunks = [DocumentChunk(id=c.id, text=c.text, metadata=c.metadata) for c in body.rag_chunks]
    history = [{"role": m.role, "content": m.content} for m in body.messages]
    try:
        result = orchestrator.run(
            PipelineRequest(
                query=body.query,
                rag_chunks=chunks,
                system_prompt=body.system_prompt,
                session_id=body.session_id,
                intent=body.intent,
                messages=history,
                response_format=body.response_format,
                domains=body.domains,
                cache_scope=body.cache_scope,
                allow_template_cache=body.allow_template_cache,
                skip_cache=body.skip_cache,
            )
        )
    except HTTPException:
        raise
    except Exception as exc:
        logger.warning("Semantic layer query inference failed: %s", exc)
        raise _map_inference_exception(exc) from exc

    return QueryOutput(
        response=result.text,
        cache_hit=result.cache_hit,
        model_id=result.model_id,
        complexity_score=result.complexity_score,
        semantic_latency_ms=result.semantic_latency_ms,
        total_latency_ms=result.total_latency_ms,
        diagnostics=result.diagnostics,
        entry_id=result.entry_id,
        cache_tier=result.cache_tier,
        template=result.template,
    )


@app.post("/v1/cache/feedback")
def cache_feedback(body: FeedbackInput) -> dict[str, str]:
    if orchestrator is None:
        raise HTTPException(status_code=503, detail="Orchestrator not initialized")
    orchestrator.cache.submit_feedback(body.entry_id, body.was_valid, body.similarity)
    if not body.was_valid:
        metrics.record_false_positive()
    return {"status": "ok"}


@app.post("/v1/cache/invalidate")
def cache_invalidate(body: InvalidateInput) -> dict[str, Any]:
    if orchestrator is None:
        raise HTTPException(status_code=503, detail="Orchestrator not initialized")
    invalidated = orchestrator.cache.invalidate_domains(
        body.domains,
        invalidate_all=body.all,
        include_templates=body.include_templates,
    )
    return {"status": "ok", "invalidated": invalidated}


@app.post("/v1/cache/templates")
def cache_store_template(body: TemplateStoreInput) -> dict[str, str]:
    if orchestrator is None:
        raise HTTPException(status_code=503, detail="Orchestrator not initialized")
    entry_id = orchestrator.store_template(
        query=body.query,
        system_prompt=body.system_prompt,
        template=body.template,
        domains=body.domains,
        cache_scope=body.cache_scope,
    )
    return {"status": "ok", "entry_id": entry_id}


@app.get("/health")
async def health() -> dict[str, str]:
    # Echoed so the Node launcher can verify it reached ITS child rather than
    # a stale orphan of a previous app version occupying the port.
    import os

    return {"status": "ok", "instance": os.environ.get("SEMANTIC_INSTANCE_TOKEN", "")}


@app.get("/metrics")
async def prometheus_metrics() -> Response:
    return Response(content=metrics.to_prometheus_text(), media_type="text/plain; version=0.0.4")


@app.get("/metrics/snapshot")
def metrics_snapshot() -> dict[str, Any]:
    return metrics.snapshot()
