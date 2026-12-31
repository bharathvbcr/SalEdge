"""Semantic router: complexity scoring and model tier selection."""

from __future__ import annotations

import logging
import math
import re
import threading
import time
from dataclasses import dataclass
from enum import Enum
from typing import Callable

import numpy as np
from numpy.typing import NDArray

logger = logging.getLogger(__name__)


class ModelTier(str, Enum):
    SMALL = "small"
    MEDIUM = "medium"
    LARGE = "large"


@dataclass(frozen=True, slots=True)
class RouterConfig:
    tier_small_model: str = ""
    tier_medium_model: str = ""
    tier_large_model: str = ""
    threshold_low: float = 0.4
    threshold_high: float = 0.7


@dataclass(frozen=True, slots=True)
class RouteDecision:
    tier: ModelTier
    model_id: str
    complexity_score: float
    max_tokens: int
    temperature: float
    latency_ms: float
    rationale: str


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
        self._tier_refresh_fn = tier_refresh_fn
        self._tier_refresh_cooldown_s = max(0.0, tier_refresh_cooldown_s)
        self._clock = clock
        self._refresh_lock = threading.Lock()
        self._last_refresh_attempt: float | None = None

    def set_prototype_embeddings(self, embeddings: NDArray[np.float32]) -> None:
        self._prototype_embeddings = embeddings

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

    def route(self, query: str, query_embedding: NDArray[np.float32]) -> RouteDecision:
        t0 = time.perf_counter()
        score = self._complexity_score(query, query_embedding)

        if score < self.threshold_low:
            tier = ModelTier.SMALL
            max_tokens, temperature = 256, 0.3
            rationale = f"Low complexity ({score:.2f}): factual/short query"
        elif score < self.threshold_high:
            tier = ModelTier.MEDIUM
            max_tokens, temperature = 1024, 0.5
            rationale = f"Medium complexity ({score:.2f}): moderate reasoning"
        else:
            tier = ModelTier.LARGE
            max_tokens, temperature = 4096, 0.7
            rationale = f"High complexity ({score:.2f}): multi-step reasoning/code"

        model_id = self._ensure_tier_model(tier)

        return RouteDecision(
            tier=tier,
            model_id=model_id,
            complexity_score=score,
            max_tokens=max_tokens,
            temperature=temperature,
            latency_ms=(time.perf_counter() - t0) * 1000,
            rationale=rationale,
        )

    def _complexity_score(self, query: str, query_embedding: NDArray[np.float32]) -> float:
        tokens = len(query.split())
        f_len = min(1.0, tokens / 512.0)
        f_ent = min(1.0, self._shannon_entropy(query) / 8.0)
        f_syn = min(1.0, self._syntactic_complexity(query) / 5.0)
        f_sem = self._semantic_complexity(query_embedding)

        w1, w2, w3, w4 = 0.2, 0.2, 0.3, 0.3
        return float(np.clip(w1 * f_len + w2 * f_ent + w3 * f_syn + w4 * f_sem, 0.0, 1.0))

    @staticmethod
    def _shannon_entropy(text: str) -> float:
        if not text:
            return 0.0
        freq: dict[str, int] = {}
        for ch in text.lower():
            freq[ch] = freq.get(ch, 0) + 1
        total = len(text)
        return -sum((c / total) * math.log2(c / total) for c in freq.values())

    @staticmethod
    def _syntactic_complexity(query: str) -> float:
        score = 0.0
        if re.search(r"```", query):
            score += 2.0
        if re.search(r"\b(implement|debug|prove|analyze|design|architect|optimize)\b", query, re.I):
            score += 1.5
        if re.search(r"\b(step|first|then|finally|multi.?step)\b", query, re.I):
            score += 1.0
        if query.count("?") > 1:
            score += 0.5
        if len(query) > 2000:
            score += 1.0
        return score

    def _semantic_complexity(self, query_embedding: NDArray[np.float32]) -> float:
        if self._prototype_embeddings is None or len(self._prototype_embeddings) == 0:
            return 0.3
        sims = self._prototype_embeddings @ query_embedding
        return float(np.max(sims))
