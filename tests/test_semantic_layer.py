"""Unit and integration tests for intent-aware routing, deterministic context selection,
bounded chunk embedding caching, and chat-first inference backends."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any, Sequence
from unittest.mock import MagicMock

import httpx
import numpy as np
import pytest
from fastapi.testclient import TestClient

from semantic_layer import main as main_module
from semantic_layer.backends.base import ChatMessage
from semantic_layer.backends.huggingface import HuggingFaceBackend
from semantic_layer.backends.llamacpp import LlamaCppBackend
from semantic_layer.backends.ollama import OllamaBackend
from semantic_layer.cache import CacheConfig, SemanticCache
from semantic_layer.compressor import CompressorConfig, DocumentChunk, SemanticCompressor
from semantic_layer.embedder import EMBED_DIM, EmbeddingResult
from semantic_layer.orchestrator import PipelineRequest, SemanticOrchestrator
from semantic_layer.router import ModelTier, QueryIntent, SemanticRouter


class FakeEmbedder:
    """Deterministic unit-norm embedder that counts embed() and embed_batch() calls."""

    def __init__(self, orthogonal_chunks: bool = False) -> None:
        self.orthogonal_chunks = orthogonal_chunks
        self.embed_calls = 0
        self.embed_batch_calls = 0
        self.batch_texts_embedded: list[list[str]] = []

    def warm_start(self) -> None:
        return None

    def _vector_for_text(self, text: str) -> np.ndarray:
        if self.orthogonal_chunks:
            vec = np.zeros(EMBED_DIM, dtype=np.float32)
            if text.startswith("QUERY:"):
                vec[0] = 1.0
            else:
                digest = int(hashlib.sha256(text.encode("utf-8")).hexdigest()[:8], 16)
                slot = 1 + (digest % (EMBED_DIM - 1))
                # Give tiny positive similarity (< 0.2) to query along axis 0
                vec[0] = 0.05 + (digest % 10) * 0.01
                vec[slot] = 1.0
            vec /= np.linalg.norm(vec)
            return vec

        seed = int(hashlib.sha256(text.encode("utf-8")).hexdigest()[:8], 16)
        rng = np.random.default_rng(seed)
        vec = rng.standard_normal(EMBED_DIM).astype(np.float32)
        return vec / np.linalg.norm(vec)

    def embed(self, text: str) -> EmbeddingResult:
        self.embed_calls += 1
        vec = self._vector_for_text(text)
        return EmbeddingResult(vector=vec, latency_ms=0.5, norm=1.0)

    def embed_batch(self, texts: Sequence[str]) -> list[EmbeddingResult]:
        self.embed_batch_calls += 1
        self.batch_texts_embedded.append(list(texts))
        return [
            EmbeddingResult(vector=self._vector_for_text(t), latency_ms=0.5, norm=1.0)
            for t in texts
        ]

    def ood_score(self, norm: float) -> float:
        del norm
        return 0.0


def _make_snapshot_chunks() -> list[DocumentChunk]:
    domains = [
        "sales-profitability",
        "sales-trend",
        "top-products",
        "inventory",
        "receivables",
        "payables",
    ]
    return [
        DocumentChunk(
            id=f"snapshot-{d}",
            text=f"Domain {d} data for Last 30 Days",
            metadata={"type": "business_snapshot", "domain": d},
        )
        for d in domains
    ]


def _make_action_chunk() -> DocumentChunk:
    return DocumentChunk(
        id="action-context",
        text='Action context: {"allowedPages":["Dashboard","Reports"],"parties":[{"type":"Supplier","name":"Exide"}]}',
        metadata={"type": "action_context", "always_include": True},
    )


def test_intent_policy_routing_deterministic() -> None:
    router = SemanticRouter(
        tier_small_model="llama3.2:1b",
        tier_medium_model="llama3.2:3b",
        tier_large_model="llama3.1:8b",
    )

    insights = router.route("Period: Last 30 Days", intent="insights")
    assert insights.tier == ModelTier.LARGE
    assert insights.model_id == "llama3.1:8b"
    assert insights.max_tokens >= 2048
    assert insights.json_mode is True
    assert insights.select_all_domains is True

    analytics = router.route("Compare margins", intent="chat_analytics")
    assert analytics.tier == ModelTier.MEDIUM
    assert analytics.model_id == "llama3.2:3b"
    assert analytics.max_tokens >= 2048
    assert analytics.json_mode is True
    assert analytics.include_action_context is True

    action = router.route("Open Reports", intent="chat_action")
    assert action.tier == ModelTier.MEDIUM
    assert action.max_tokens >= 2048
    assert action.json_mode is True
    assert action.include_action_context is True

    lookup = router.route("How many low stock items?", intent="chat_lookup")
    assert lookup.tier == ModelTier.SMALL
    assert lookup.model_id == "llama3.2:1b"
    assert lookup.max_tokens >= 1024
    assert lookup.json_mode is True

    # Fallback for omitted or unknown intent never fails and respects >= 1024 floor
    omitted = router.route("General question")
    assert omitted.intent == QueryIntent.GENERAL
    assert omitted.tier == ModelTier.MEDIUM
    assert omitted.max_tokens >= 1024

    unknown = router.route("General question", intent="nonexistent_intent")
    assert unknown.intent == QueryIntent.GENERAL
    assert unknown.max_tokens >= 1024


def test_insights_keeps_all_six_domains_without_chunk_embedding(tmp_path: Path) -> None:
    embedder = FakeEmbedder()
    cache = SemanticCache(CacheConfig(cache_dir=tmp_path / "cache"))
    router = SemanticRouter(
        tier_small_model="small-m",
        tier_medium_model="med-m",
        tier_large_model="large-m",
    )
    compressor = SemanticCompressor(embedder=embedder)

    captured_calls: list[dict[str, Any]] = []

    def fake_infer(**kwargs: Any) -> str:
        captured_calls.append(kwargs)
        return json.dumps({"highlights": ["ok"], "risks": ["low"], "suggestedActions": ["check"]})

    orch = SemanticOrchestrator(
        embedder=embedder,
        cache=cache,
        router=router,
        compressor=compressor,
        inference_fn=fake_infer,
        async_cache_write=False,
    )

    chunks = _make_snapshot_chunks()
    resp = orch.run(
        PipelineRequest(
            query="Period: Last 30 Days",
            rag_chunks=chunks,
            system_prompt="INSIGHTS_SYSTEM",
            intent="insights",
            response_format="json",
        )
    )

    assert resp.cache_hit is False
    assert resp.model_id == "large-m"
    assert resp.diagnostics["chunks_kept"] == 6
    assert resp.diagnostics["chunks_dropped"] == 0
    assert resp.diagnostics["chunk_embeddings_computed"] == 0
    assert embedder.embed_batch_calls == 0

    assert len(captured_calls) == 1
    call = captured_calls[0]
    assert call["max_tokens"] >= 2048
    assert call["response_format"] == "json"
    system_msg = call["messages"][0]["content"]
    for c in chunks:
        assert c.text in system_msg


def test_chat_preserves_action_context_history_and_min_chunks_below_threshold(tmp_path: Path) -> None:
    embedder = FakeEmbedder(orthogonal_chunks=True)
    cache = SemanticCache(CacheConfig(cache_dir=tmp_path / "cache"))
    router = SemanticRouter(
        tier_small_model="small-m",
        tier_medium_model="med-m",
        tier_large_model="large-m",
    )
    compressor = SemanticCompressor(
        embedder=embedder,
        config=CompressorConfig(relevance_threshold=0.35, min_chunks=2),
    )

    captured_calls: list[dict[str, Any]] = []

    def fake_infer(**kwargs: Any) -> str:
        captured_calls.append(kwargs)
        return json.dumps({"reply": "Here are the overdue suppliers.", "actions": []})

    orch = SemanticOrchestrator(
        embedder=embedder,
        cache=cache,
        router=router,
        compressor=compressor,
        inference_fn=fake_infer,
        async_cache_write=False,
    )

    chunks = [*_make_snapshot_chunks(), _make_action_chunk()]
    history: list[ChatMessage] = [
        {"role": "user", "content": "Show my sales summary"},
        {"role": "assistant", "content": "Sales were INR 500,000."},
    ]

    resp = orch.run(
        PipelineRequest(
            query="QUERY: Which suppliers are overdue?",
            rag_chunks=chunks,
            system_prompt="CHAT_SYSTEM",
            intent="chat_analytics",
            messages=history,
            response_format="json",
        )
    )

    assert resp.cache_hit is False
    assert len(captured_calls) == 1
    msgs = captured_calls[0]["messages"]
    assert msgs[0]["role"] == "system"
    assert "Action context:" in msgs[0]["content"]
    # Prior turns preserved in exact order followed by latest user turn
    assert msgs[1] == {"role": "user", "content": "Show my sales summary"}
    assert msgs[2] == {"role": "assistant", "content": "Sales were INR 500,000."}
    assert msgs[3] == {"role": "user", "content": "QUERY: Which suppliers are overdue?"}
    # 1 required action-context + at least min_chunks=2 business snapshot domains
    assert resp.diagnostics["chunks_kept"] >= 3


def test_chunk_embedding_cache_reuses_vectors_and_is_bounded(tmp_path: Path) -> None:
    embedder = FakeEmbedder()
    cache = SemanticCache(CacheConfig(cache_dir=tmp_path / "cache"))
    router = SemanticRouter(
        tier_small_model="small-m",
        tier_medium_model="med-m",
        tier_large_model="large-m",
    )
    compressor = SemanticCompressor(embedder=embedder)

    orch = SemanticOrchestrator(
        embedder=embedder,
        cache=cache,
        router=router,
        compressor=compressor,
        inference_fn=lambda **kwargs: json.dumps({"reply": "ok", "actions": []}),
        async_cache_write=False,
        chunk_embedding_cache_size=4,
    )

    chunks = [*_make_snapshot_chunks()[:3], _make_action_chunk()]

    # First chat query computes embeddings for the 3 candidate snapshot chunks once.
    r1 = orch.run(
        PipelineRequest(
            query="What is my gross margin?",
            rag_chunks=chunks,
            intent="chat_analytics",
        )
    )
    assert r1.diagnostics["chunk_embeddings_computed"] == 3
    assert r1.diagnostics["chunk_embeddings_cached"] == 0
    assert embedder.embed_batch_calls == 1

    # Second distinct chat query (cache miss) over the same snapshot reuses all 3 cached vectors.
    r2 = orch.run(
        PipelineRequest(
            query="Which products are low in stock?",
            rag_chunks=chunks,
            intent="chat_lookup",
        )
    )
    assert r2.cache_hit is False
    assert r2.diagnostics["chunk_embeddings_computed"] == 0
    assert r2.diagnostics["chunk_embeddings_cached"] == 3
    assert embedder.embed_batch_calls == 1

    # Adding more chunks respects bounded LRU size (max 4).
    extra_chunks = [
        DocumentChunk(id=f"extra-{i}", text=f"Extra domain chunk {i}") for i in range(6)
    ]
    orch.run(
        PipelineRequest(
            query="Another query with extra chunks",
            rag_chunks=extra_chunks,
            intent="chat_analytics",
        )
    )
    assert len(orch._chunk_embedding_cache) <= 4


def test_semantic_cache_key_isolates_intents_and_history(tmp_path: Path) -> None:
    embedder = FakeEmbedder()
    cache = SemanticCache(CacheConfig(cache_dir=tmp_path / "cache"))
    router = SemanticRouter(
        tier_small_model="small-m",
        tier_medium_model="med-m",
        tier_large_model="large-m",
    )
    compressor = SemanticCompressor(embedder=embedder)
    call_count = 0

    def fake_infer(**kwargs: Any) -> str:
        nonlocal call_count
        call_count += 1
        return json.dumps({"reply": f"resp-{call_count}"})

    orch = SemanticOrchestrator(
        embedder=embedder,
        cache=cache,
        router=router,
        compressor=compressor,
        inference_fn=fake_infer,
        async_cache_write=False,
    )

    chunks = _make_snapshot_chunks()

    # Same query under different intents must not collide.
    r1 = orch.run(PipelineRequest(query="overdue summary", rag_chunks=chunks, intent="chat_analytics"))
    r2 = orch.run(PipelineRequest(query="overdue summary", rag_chunks=chunks, intent="chat_action"))
    assert r1.cache_hit is False
    assert r2.cache_hit is False
    assert call_count == 2

    # Same query + intent + different conversation history must not collide.
    r3 = orch.run(
        PipelineRequest(
            query="overdue summary",
            rag_chunks=chunks,
            intent="chat_analytics",
            messages=[{"role": "user", "content": "Prior turn A"}],
        )
    )
    assert r3.cache_hit is False
    assert call_count == 3

    # Exact repeat with same intent and history hits cache.
    r4 = orch.run(
        PipelineRequest(
            query="overdue summary",
            rag_chunks=chunks,
            intent="chat_analytics",
            messages=[{"role": "user", "content": "Prior turn A"}],
        )
    )
    assert r4.cache_hit is True
    assert r4.text == r3.text
    assert call_count == 3


def test_ollama_backend_chat_and_health() -> None:
    captured_req: dict[str, Any] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/tags":
            return httpx.Response(200, json={"models": [{"name": "llama3.2:3b"}]})
        if request.url.path == "/api/chat":
            captured_req["url"] = str(request.url)
            captured_req["body"] = json.loads(request.content.decode("utf-8"))
            return httpx.Response(200, json={"message": {"role": "assistant", "content": '{"ok":true}'}})
        return httpx.Response(404)

    backend = OllamaBackend(base_url="http://ollama.local")
    backend._client = httpx.Client(transport=httpx.MockTransport(handler))

    assert backend.health_check() is True
    out = backend.chat(
        model="llama3.2:3b",
        messages=[
            {"role": "system", "content": "Return JSON"},
            {"role": "user", "content": "Ping"},
        ],
        max_tokens=2048,
        temperature=0.2,
        response_format="json",
    )
    assert out == '{"ok":true}'
    assert captured_req["body"]["format"] == "json"
    assert captured_req["body"]["options"]["num_predict"] == 2048
    assert captured_req["body"]["messages"][0]["role"] == "system"
    backend.close()


def test_llamacpp_backend_native_and_openai_chat_and_health() -> None:
    native_bodies: list[dict[str, Any]] = []
    openai_bodies: list[dict[str, Any]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/health":
            return httpx.Response(200, json={"status": "ok"})
        if request.url.path == "/completion":
            native_bodies.append(json.loads(request.content.decode("utf-8")))
            return httpx.Response(200, json={"content": '{"native":true}'})
        if request.url.path == "/v1/chat/completions":
            openai_bodies.append(json.loads(request.content.decode("utf-8")))
            return httpx.Response(
                200,
                json={"choices": [{"message": {"role": "assistant", "content": '{"openai":true}'}}]},
            )
        return httpx.Response(404)

    native_backend = LlamaCppBackend(base_url="http://llama.local", use_openai_compat=False)
    native_backend._client = httpx.Client(transport=httpx.MockTransport(handler))
    assert native_backend.health_check() is True
    out_native = native_backend.chat(
        model="local-gguf",
        messages=[{"role": "system", "content": "Sys"}, {"role": "user", "content": "Hi"}],
        max_tokens=1024,
        response_format="json",
    )
    assert out_native == '{"native":true}'
    assert "### System" in native_bodies[0]["prompt"]
    assert "Respond with valid JSON only." in native_bodies[0]["prompt"]
    native_backend.close()

    openai_backend = LlamaCppBackend(base_url="http://llama.local", use_openai_compat=True)
    openai_backend._client = httpx.Client(transport=httpx.MockTransport(handler))
    assert openai_backend.health_check() is True
    out_openai = openai_backend.chat(
        model="local-gguf",
        messages=[{"role": "user", "content": "Hi"}],
        max_tokens=1024,
        response_format="json",
    )
    assert out_openai == '{"openai":true}'
    assert openai_bodies[0]["response_format"] == {"type": "json_object"}
    openai_backend.close()


def test_huggingface_backend_chat_and_health() -> None:
    backend = HuggingFaceBackend(model_id="mock/model", max_new_tokens=2048)
    mock_pipeline = MagicMock(return_value=[{"generated_text": '  {"hf": true}  '}])
    mock_pipeline.tokenizer = None
    backend._pipeline = mock_pipeline

    assert backend.health_check() is True
    result = backend.chat(
        model="ignored",
        messages=[
            {"role": "system", "content": "Be concise"},
            {"role": "user", "content": "Hello"},
        ],
        max_tokens=1024,
        temperature=0.3,
        response_format="json",
    )
    assert result == '{"hf": true}'
    called_prompt = mock_pipeline.call_args.args[0]
    assert "### System" in called_prompt
    assert "### User" in called_prompt
    backend.close()


def test_fastapi_query_endpoint_with_and_without_intent(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    embedder = FakeEmbedder()
    cache = SemanticCache(CacheConfig(cache_dir=tmp_path / "api_cache"))
    router = SemanticRouter(
        tier_small_model="small-m",
        tier_medium_model="med-m",
        tier_large_model="large-m",
    )
    compressor = SemanticCompressor(embedder=embedder)

    orch = SemanticOrchestrator(
        embedder=embedder,
        cache=cache,
        router=router,
        compressor=compressor,
        inference_fn=lambda **kwargs: json.dumps({"reply": "api-ok", "actions": []}),
        async_cache_write=False,
    )
    monkeypatch.setattr(main_module, "orchestrator", orch)

    client = TestClient(main_module.app, raise_server_exceptions=True)

    # Legacy caller omitting intent still succeeds with general fallback
    legacy_resp = client.post("/v1/query", json={"query": "Legacy query"})
    assert legacy_resp.status_code == 200
    legacy_data = legacy_resp.json()
    assert legacy_data["diagnostics"]["intent"] == "general"

    # Explicit insights intent with all 6 snapshot chunks
    insights_resp = client.post(
        "/v1/query",
        json={
            "query": "Period: Last 30 Days",
            "intent": "insights",
            "response_format": "json",
            "rag_chunks": [
                {"id": c.id, "text": c.text, "metadata": c.metadata}
                for c in _make_snapshot_chunks()
            ],
            "messages": [{"role": "user", "content": "Period: Last 30 Days"}],
        },
    )
    assert insights_resp.status_code == 200
    insights_data = insights_resp.json()
    assert insights_data["model_id"] == "large-m"
    assert insights_data["diagnostics"]["chunks_kept"] == 6
    assert insights_data["diagnostics"]["chunk_embeddings_computed"] == 0
