"""Abstract chat-first inference backend interface."""

from __future__ import annotations

from abc import ABC, abstractmethod
from typing import Sequence, TypedDict


class ChatMessage(TypedDict):
    role: str
    content: str


def format_messages_as_prompt(
    messages: Sequence[ChatMessage],
    *,
    response_format: str | None = None,
) -> str:
    """Adapt structured role messages to a flat prompt for completion backends."""
    role_labels = {
        "system": "System",
        "user": "User",
        "assistant": "Assistant",
    }
    sections: list[str] = []
    for message in messages:
        role = str(message.get("role", "user")).strip().lower()
        content = str(message.get("content", "")).strip()
        if not content:
            continue
        label = role_labels.get(role, role.capitalize() or "User")
        sections.append(f"### {label}\n{content}")

    if response_format == "json":
        sections.append("### Output Format\nRespond with valid JSON only.")

    sections.append("### Assistant")
    return "\n\n".join(sections)


class BaseInferenceBackend(ABC):
    """Common chat-first interface for local LLM inference backends."""

    @abstractmethod
    def chat(
        self,
        model: str,
        messages: Sequence[ChatMessage],
        max_tokens: int = 1024,
        temperature: float = 0.5,
        response_format: str | None = None,
        stream: bool = False,
    ) -> str:
        """Run chat-style inference with structured role messages."""

    def generate(
        self,
        model: str,
        prompt: str,
        max_tokens: int = 1024,
        temperature: float = 0.5,
        stream: bool = False,
        response_format: str | None = None,
    ) -> str:
        """Legacy completion-style wrapper delegating to chat()."""
        return self.chat(
            model=model,
            messages=[{"role": "user", "content": prompt}],
            max_tokens=max_tokens,
            temperature=temperature,
            response_format=response_format,
            stream=stream,
        )

    @abstractmethod
    def health_check(self) -> bool:
        """Return True when the backend is reachable and ready."""

    def close(self) -> None:
        """Release backend resources."""
