"""Ollama inference backend adapter."""

from __future__ import annotations

import logging
from typing import Any, Sequence

import httpx

from semantic_layer.backends.base import BaseInferenceBackend, ChatMessage

logger = logging.getLogger(__name__)


class OllamaBackend(BaseInferenceBackend):
    def __init__(self, base_url: str = "http://localhost:11434", timeout: float = 120.0) -> None:
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout
        self._client = httpx.Client(timeout=timeout)

    def chat(
        self,
        model: str,
        messages: Sequence[ChatMessage],
        max_tokens: int = 1024,
        temperature: float = 0.5,
        response_format: str | None = None,
        stream: bool = False,
    ) -> str:
        payload: dict[str, Any] = {
            "model": model,
            "messages": [{"role": m["role"], "content": m["content"]} for m in messages],
            "stream": stream,
            "options": {
                "num_predict": max_tokens,
                "temperature": temperature,
            },
        }
        if response_format == "json":
            payload["format"] = "json"

        resp = self._client.post(f"{self.base_url}/api/chat", json=payload)
        resp.raise_for_status()
        data = resp.json()
        message = data.get("message")
        if isinstance(message, dict) and "content" in message:
            return str(message["content"])
        return str(data.get("response", ""))

    def health_check(self) -> bool:
        try:
            resp = self._client.get(f"{self.base_url}/api/tags")
            return resp.status_code == 200
        except httpx.HTTPError:
            return False

    def close(self) -> None:
        self._client.close()
