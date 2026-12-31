"""Semantic router: deterministic intent-aware model tier and parameter selection."""

from __future__ import annotations

import logging
import threading
import time
from dataclasses import dataclass
from enum import Enum
from typing import Callable, Mapping

import numpy as np
from numpy.typing import NDArray

logger = logging.getLogger(__name__)


class ModelTier(str, Enum):
    SMALL = "small"
    MEDIUM = "medium"
    LARGE = "large"


class QueryIntent(str, Enum):
    INSIGHTS = "insights"
    CHAT_ACTION = "chat_action"
    CHAT_ANALYTICS = "chat_analytics"
    CHAT_LOOKUP = "chat_lookup"
    GENERAL = "general"


@dataclass(frozen=True, slots=True)
class IntentPolicy:
    tier: ModelTier
    max_tokens: int
    temperature: float
    json_mode: bool
    select_all_domains: bool = False
    include_action_context: bool = False
    rationale: str = ""


DEFAULT_INTENT_POLICIES: dict[QueryIntent, IntentPolicy] = {
    QueryIntent.INSIGHTS: IntentPolicy(
        tier=ModelTier.LARGE,
        max_tokens=4096,
        temperature=0.3,
        json_mode=True,
        select_all_domains=True,
        include_action_context=False,
        rationale="Intent policy (insights): full snapshot domains with large JSON budget",
    ),
    QueryIntent.CHAT_ANALYTICS: IntentPolicy(
        tier=ModelTier.MEDIUM,
        max_tokens=2048,
        temperature=0.3,
        json_mode=True,
        select_all_domains=False,
        include_action_context=True,
        rationale="Intent policy (chat_analytics): analytical chat with JSON output",
    ),
    QueryIntent.CHAT_ACTION: IntentPolicy(
        tier=ModelTier.MEDIUM,
        max_tokens=2048,
        temperature=0.2,
        json_mode=True,
        select_all_domains=False,
        include_action_context=True,
        rationale="Intent policy (chat_action): action-capable chat with compact action metadata",
    ),
    QueryIntent.CHAT_LOOKUP: IntentPolicy(
        tier=ModelTier.SMALL,
        max_tokens=1024,
        temperature=0.2,
        json_mode=True,
        select_all_domains=False,
        include_action_context=True,
        rationale="Intent policy (chat_lookup): fast factual lookup with JSON floor",
    ),
    QueryIntent.GENERAL: IntentPolicy(
        tier=ModelTier.MEDIUM,
        max_tokens=1024,
        temperature=0.4,
        json_mode=False,
        select_all_domains=False,
        include_action_context=False,
        rationale="Intent policy (general): default fallback for unspecified intent",
    ),
}

_TIER_COMPLEXITY_SCORE: dict[ModelTier, float] = {
    ModelTier.SMALL: 0.25,
    ModelTier.MEDIUM: 0.55,
    ModelTier.LARGE: 0.90,
}

_INTENT_MIN_TOKENS: dict[QueryIntent, int] = {
    QueryIntent.INSIGHTS: 2048,
    QueryIntent.CHAT_ANALYTICS: 2048,
    QueryIntent.CHAT_ACTION: 2048,
    QueryIntent.CHAT_LOOKUP: 1024,
    QueryIntent.GENERAL: 1024,
}


def normalize_intent(intent: QueryIntent | str | None) -> QueryIntent:
    """Normalize an optional or external intent value into a valid QueryIntent."""
    if intent is None:
        return QueryIntent.GENERAL
    if isinstance(intent, QueryIntent):
        return intent
    normalized = str(intent).strip().lower()
    if not normalized:
        return QueryIntent.GENERAL
    try:
        return QueryIntent(normalized)
    except ValueError:
        logger.warning("Unknown query intent %r; falling back to %s", intent, QueryIntent.GENERAL.value)
        return QueryIntent.GENERAL


@dataclass(frozen=True, slots=True)
class RouterConfig:
    tier_small_model: str = ""
    tier_medium_model: str = ""
    tier_large_model: str = ""
    threshold_low: float = 0.4
    threshold_high: float = 0.7
    intent_policies: Mapping[QueryIntent, IntentPolicy] | None = None


@dataclass(frozen=True, slots=True)
class RouteDecision:
    tier: ModelTier
    model_id: str
    complexity_score: float
    max_tokens: int
    temperature: float
    latency_ms: float
    rationale: str
    intent: QueryIntent = QueryIntent.GENERAL
    json_mode: bool = False
    select_all_domains: bool = False
    include_action_context: bool = False


class SemanticRouter:
    def __init__(
        self,
        tier_small_model: str | None = None,
        tier_medium_model: str | None = None,
        tier_large_model: str | None = None,
        threshold_low: float = 0.4,
        threshold_high: float = 0.7,
        prototype_embeddings: NDArray[np.float32] | None = None,
        config: RouterConfig | None = None,
        intent_policies: Mapping[QueryIntent, IntentPolicy] | None = None,
        tier_refresh_fn: Callable[[], tuple[str | None, str | None, str | None]] | None = None,
        tier_refresh_cooldown_s: float = 30.0,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        # RouterConfig uses slots=True, so class-attribute access returns slot
        # descriptors rather than field defaults. Read defaults from an instance.
        defaults = RouterConfig()
        cfg = config or RouterConfig(
            tier_small_model=tier_small_model or defaults.tier_small_model,
            tier_medium_model=tier_medium_model or defaults.tier_medium_model,
            tier_large_model=tier_large_model or defaults.tier_large_model,
            threshold_low=threshold_low,
            threshold_high=threshold_high,
            intent_policies=intent_policies,
        )
        self.config = cfg
        self.tier_models = {
            ModelTier.SMALL: cfg.tier_small_model,
            ModelTier.MEDIUM: cfg.tier_medium_model,
            ModelTier.LARGE: cfg.tier_large_model,
        }
        self.threshold_low = cfg.threshold_low
        self.threshold_high = cfg.threshold_high
        self._prototype_embeddings = prototype_embeddings
        self._policies: dict[QueryIntent, IntentPolicy] = dict(DEFAULT_INTENT_POLICIES)
        if cfg.intent_policies:
            self._policies.update(cfg.intent_policies)
        self._tier_refresh_fn = tier_refresh_fn
        self._tier_refresh_cooldown_s = max(0.0, tier_refresh_cooldown_s)
        self._clock = clock
        self._refresh_lock = threading.Lock()
        self._last_refresh_attempt: float | None = None

    def set_prototype_embeddings(self, embeddings: NDArray[np.float32]) -> None:
        """Retained for backward compatibility; intent policies are deterministic."""
        self._prototype_embeddings = embeddings

    def get_policy(self, intent: QueryIntent | str | None) -> IntentPolicy:
        resolved = normalize_intent(intent)
        return self._policies.get(resolved, DEFAULT_INTENT_POLICIES[QueryIntent.GENERAL])

    def update_tier_models(
        self,
        small: str | None,
        medium: str | None,
        large: str | None,
    ) -> None:
        if small:
            self.tier_models[ModelTier.SMALL] = small
        if medium:
            self.tier_models[ModelTier.MEDIUM] = medium
        if large:
            self.tier_models[ModelTier.LARGE] = large

    def _ensure_tier_model(self, tier: ModelTier) -> str:
        model_id = self.tier_models[tier]
        if model_id:
            return model_id

        with self._refresh_lock:
            model_id = self.tier_models[tier]
            if model_id:
                return model_id

            if self._tier_refresh_fn is not None:
                now = self._clock()
                cooldown_elapsed = (
                    self._last_refresh_attempt is None
                    or (now - self._last_refresh_attempt) >= self._tier_refresh_cooldown_s
                )
                if cooldown_elapsed:
                    self._last_refresh_attempt = now
                    try:
                        small, medium, large = self._tier_refresh_fn()
                        self.update_tier_models(small, medium, large)
                    except Exception as exc:
                        logger.warning("Lazy Ollama tier discovery failed: %s", exc)

            model_id = self.tier_models[tier]

        if not model_id:
            raise RuntimeError(
                "No Ollama tier models are available; Ollama may be unreachable or have no models installed."
            )
        return model_id

    def route(
        self,
        query: str,
        query_embedding: NDArray[np.float32] | None = None,
        *,
        intent: QueryIntent | str | None = None,
    ) -> RouteDecision:
        del query, query_embedding
        t0 = time.perf_counter()
        resolved_intent = normalize_intent(intent)
        policy = self.get_policy(resolved_intent)
        min_floor = _INTENT_MIN_TOKENS.get(resolved_intent, 1024)
        max_tokens = max(policy.max_tokens, min_floor)
        score = _TIER_COMPLEXITY_SCORE[policy.tier]

        model_id = self._ensure_tier_model(policy.tier)

        return RouteDecision(
            tier=policy.tier,
            model_id=model_id,
            complexity_score=score,
            max_tokens=max_tokens,
            temperature=policy.temperature,
            latency_ms=(time.perf_counter() - t0) * 1000,
            rationale=policy.rationale or f"Intent policy ({resolved_intent.value})",
            intent=resolved_intent,
            json_mode=policy.json_mode,
            select_all_domains=policy.select_all_domains,
            include_action_context=policy.include_action_context,
        )
