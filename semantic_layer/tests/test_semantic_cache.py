"""Tests for two-tier semantic cache, tombstone immunity, domain invalidation, and feedback tuning."""

from __future__ import annotations

import hashlib
import time
from pathlib import Path

import numpy as np
import pytest
from fastapi.testclient import TestClient

import semantic_layer.main as main_mod
from semantic_layer.cache import CacheConfig, SemanticCache
from semantic_layer.compressor import DocumentChunk, SemanticCompressor
from semantic_layer.embedder import EMBED_DIM, EmbeddingResult
from semantic_layer.orchestrator import PipelineRequest, SemanticOrchestrator
from semantic_layer.router import SemanticRouter
from semantic_layer.threshold import ThresholdConfig


class DeterministicEmbedder:
    """Fast deterministic unit-norm embedder for offline tests."""

    def warm_start(self) -> None:
        return None

    def _vec(self, text: str) -> np.ndarray:
        digest = hashlib.sha256(text.strip().lower().encode("utf-8")).digest()
        rng = np.random.default_rng(int.from_bytes(digest[:8], "little"))
        vec = rng.standard_normal(EMBED_DIM).astype(np.float32)
        vec /= np.linalg.norm(vec) + 1e-12
        return vec

    def embed(self, text: str) -> EmbeddingResult:
        return EmbeddingResult(vector=self._vec(text), norm=1.0, latency_ms=0.2)

    def embed_batch(self, texts: list[str]) -> list[EmbeddingResult]:
        return [self.embed(t) for t in texts]

    def ood_score(self, norm: float) -> float:
        return 0.0


def _make_orchestrator(tmp_path: Path, *, tier1_ttl: int = 300, min_feedback: int = 5) -> tuple[SemanticOrchestrator, list[str]]:
    embedder = DeterministicEmbedder()
    cache = SemanticCache(
        config=CacheConfig(
            cache_dir=tmp_path / "cache",
            ttl_seconds=86_400,
            tier1_ttl_seconds=tier1_ttl,
            threshold=ThresholdConfig(
                initial_threshold=0.88,
                min_feedback_samples=min_feedback,
            ),
        )
    )
    router = SemanticRouter(
        tier_small_model="small-m",
        tier_medium_model="med-m",
        tier_large_model="large-m",
    )
    compressor = SemanticCompressor(embedder=embedder, relevance_threshold=-1.0)
    calls: list[str] = []

    def fake_infer(model: str, messages: list[dict[str, str]], max_tokens: int, temperature: float, response_format: str | None) -> str:
        calls.append(messages[-1]["content"])
        return f'{{"reply":"answer-{len(calls)}"}}'

    orch = SemanticOrchestrator(
        embedder=embedder,  # type: ignore[arg-type]
        cache=cache,
        router=router,
        compressor=compressor,
        inference_fn=fake_infer,
        async_cache_write=False,
    )
    return orch, calls


def test_tombstone_immunity_beyond_top_10(tmp_path: Path) -> None:
    """Lookup ignores tombstoned vectors even when >10 identical vectors were invalidated."""
    cache = SemanticCache(cache_dir=tmp_path / "tombstones")
    vec = np.zeros(EMBED_DIM, dtype=np.float32)
    vec[0] = 1.0

    # Insert 25 identical-embedding entries under the same context, then invalidate the first 24.
    ids = [
        cache.store(f"q-{i}", f"resp-{i}", vec, metadata={"context_key": "exact:ctx1", "cache_tier": "exact"})
        for i in range(25)
    ]
    for eid in ids[:-1]:
        assert cache.invalidate(eid) is True

    result = cache.lookup(vec, context_key="exact:ctx1", cache_tier="exact")
    assert result.hit is True
    assert result.entry_id == ids[-1]
    assert result.response == "resp-24"


def test_empty_context_different_system_prompts_never_collide(tmp_path: Path) -> None:
    """Empty rag_chunks with different system_prompt values must never collide."""
    orch, calls = _make_orchestrator(tmp_path)

    r1 = orch.run(PipelineRequest(query="summarize status", rag_chunks=[], system_prompt="SYSTEM_CHAT"))
    assert r1.cache_hit is False
    assert len(calls) == 1

    # Same query & empty chunks, DIFFERENT system prompt -> must MISS
    r2 = orch.run(PipelineRequest(query="summarize status", rag_chunks=[], system_prompt="SYSTEM_INSIGHTS"))
    assert r2.cache_hit is False
    assert len(calls) == 2

    # Same query & empty chunks, SAME system prompt -> must HIT with entry_id
    r3 = orch.run(PipelineRequest(query="summarize status", rag_chunks=[], system_prompt="SYSTEM_CHAT"))
    assert r3.cache_hit is True
    assert r3.text == r1.text
    assert r3.entry_id is not None
    assert len(calls) == 2


def test_domain_invalidation_keeps_unrelated_domains_and_templates_warm(tmp_path: Path) -> None:
    """Invalidating inventory evicts only inventory Tier 1 entries; sales and Tier 2 templates survive."""
    orch, calls = _make_orchestrator(tmp_path)

    sales_chunk = DocumentChunk(
        id="snapshot-sales-profitability",
        text='Sales revenue: {"revenueExTax": 100000}',
        metadata={"type": "business_snapshot", "domain": "sales-profitability", "cache_domain": "sales", "period": "Last 30 Days"},
    )
    inv_chunk = DocumentChunk(
        id="snapshot-inventory",
        text='Inventory: {"lowStockProductCount": 3}',
        metadata={"type": "business_snapshot", "domain": "inventory", "cache_domain": "inventory", "period": "Last 30 Days"},
    )

    # Populate Tier 1 sales & inventory entries
    s1 = orch.run(PipelineRequest(query="total revenue?", rag_chunks=[sales_chunk], system_prompt="CHAT", session_id="s1"))
    i1 = orch.run(PipelineRequest(query="low stock count?", rag_chunks=[inv_chunk], system_prompt="CHAT", session_id="s1"))
    assert not s1.cache_hit and not i1.cache_hit

    # Populate Tier 2 template for revenue
    tpl_id = orch.store_template(
        query="total revenue?",
        system_prompt="CHAT",
        template={"version": 1, "kind": "metric", "replyTemplate": "Revenue: {{sales.revenueExTax:inr}}", "requiredSlots": ["sales.revenueExTax"], "guards": [], "domains": ["sales"]},
        domains=["sales"],
    )
    assert tpl_id

    # Invalidate ONLY inventory
    removed = orch.cache.invalidate_domains(["inventory"])
    assert removed == 1

    # Inventory misses, sales still hits Tier 1 exact!
    i2 = orch.run(PipelineRequest(query="low stock count?", rag_chunks=[inv_chunk], system_prompt="CHAT", session_id="s1"))
    s2 = orch.run(PipelineRequest(query="total revenue?", rag_chunks=[sales_chunk], system_prompt="CHAT", session_id="s1"))
    assert i2.cache_hit is False
    assert s2.cache_hit is True
    assert s2.cache_tier == "exact"

    # Now invalidate sales -> Tier 1 sales evicted, but single-turn query hits Tier 2 template!
    removed_sales = orch.cache.invalidate_domains(["sales"])
    assert removed_sales == 1

    s3 = orch.run(
        PipelineRequest(
            query="total revenue?",
            rag_chunks=[sales_chunk],
            system_prompt="CHAT",
            session_id="s1",
            allow_template_cache=True,
        )
    )
    assert s3.cache_hit is True
    assert s3.cache_tier == "template"
    assert s3.entry_id == tpl_id
    assert s3.template is not None
    assert s3.template["replyTemplate"] == "Revenue: {{sales.revenueExTax:inr}}"


def test_tier1_short_fallback_ttl_expires_automatically(tmp_path: Path) -> None:
    """Domain-tagged Tier 1 entries honor the short fallback TTL."""
    orch, _ = _make_orchestrator(tmp_path, tier1_ttl=1)
    sales_chunk = DocumentChunk(
        id="snapshot-sales-profitability",
        text='Sales revenue: {"revenueExTax": 100000}',
        metadata={"type": "business_snapshot", "cache_domain": "sales", "period": "Last 30 Days"},
    )
    r1 = orch.run(PipelineRequest(query="revenue?", rag_chunks=[sales_chunk], system_prompt="CHAT"))
    assert r1.cache_hit is False

    # Backdate created_at so it expires without sleeping
    for entry in orch.cache._entries.values():
        entry.created_at = time.time() - 5

    r2 = orch.run(PipelineRequest(query="revenue?", rag_chunks=[sales_chunk], system_prompt="CHAT"))
    assert r2.cache_hit is False


def test_fastapi_endpoints_and_threshold_tuner_feedback(tmp_path: Path) -> None:
    """POST /v1/query returns entry_id, /v1/cache/feedback tunes ThresholdTuner, and /v1/cache/invalidate works."""
    orch, _ = _make_orchestrator(tmp_path, min_feedback=5)
    prev_orch = main_mod.orchestrator
    main_mod.orchestrator = orch
    try:
        client = TestClient(main_mod.app)

        # 1. Miss then hit -> verify entry_id returned
        q1 = client.post("/v1/query", json={"query": "what is revenue?", "system_prompt": "CHAT"})
        assert q1.status_code == 200
        assert q1.json()["cache_hit"] is False

        q2 = client.post("/v1/query", json={"query": "what is revenue?", "system_prompt": "CHAT"})
        assert q2.status_code == 200
        body2 = q2.json()
        assert body2["cache_hit"] is True
        assert body2["entry_id"] is not None

        # 2. Submit false-positive feedback samples to verify ThresholdTuner raises threshold
        initial_tau = orch.cache.threshold
        for _ in range(6):
            fb = client.post(
                "/v1/cache/feedback",
                json={"entry_id": body2["entry_id"], "was_valid": False, "similarity": 0.90},
            )
            assert fb.status_code == 200

        assert orch.cache.threshold > initial_tau

        # 3. Verify /v1/cache/invalidate endpoint
        inv = client.post("/v1/cache/invalidate", json={"domains": ["sales"], "all": False})
        assert inv.status_code == 200
        assert inv.json()["status"] == "ok"
    finally:
        main_mod.orchestrator = prev_orch


def test_changed_figures_or_period_never_reuse_cached_answers(tmp_path: Path) -> None:
    """Without any invalidation call, new data or a new period must miss both tiers."""
    orch, _ = _make_orchestrator(tmp_path)

    def ask(revenue: int, scope: str, query: str = "total revenue?", intent: str | None = None):
        chunk = DocumentChunk(
            id="snapshot-sales",
            text=f'Sales revenue: {{"revenueExTax": {revenue}}}',
            metadata={"type": "business_snapshot", "cache_domain": "sales", "period": "This Month"},
        )
        return orch.run(
            PipelineRequest(
                query=query, rag_chunks=[chunk], system_prompt="CHAT",
                cache_scope=scope, allow_template_cache=True, intent=intent,
            )
        )

    assert ask(100, "dec").cache_hit is False
    assert ask(100, "dec").cache_hit is True
    assert ask(200, "dec").cache_hit is False
    assert ask(100, "nov").cache_hit is False

    orch.store_template("margin?", "CHAT", {"replyTemplate": "x"}, ["sales"], cache_scope="dec")
    assert ask(300, "jan", "margin?").cache_hit is False
    assert ask(300, "dec", "margin?").cache_tier == "template"


def test_action_requests_need_identical_wording(tmp_path: Path) -> None:
    """Near-identical embeddings must not reuse an answer for a different amount."""
    from semantic_layer.router import QueryIntent

    def key(query: str) -> str:
        return SemanticOrchestrator._context_key([], intent=QueryIntent.CHAT_ACTION, query=query)

    assert key("Log 500 for tea") == key("log  500 for tea")
    assert key("log 500 for tea") != key("log 5000 for tea")
