"""Inference backend adapters."""

from semantic_layer.backends.base import BaseInferenceBackend, ChatMessage, format_messages_as_prompt
from semantic_layer.backends.huggingface import HuggingFaceBackend
from semantic_layer.backends.llamacpp import LlamaCppBackend
from semantic_layer.backends.ollama import OllamaBackend

__all__ = [
    "BaseInferenceBackend",
    "ChatMessage",
    "HuggingFaceBackend",
    "LlamaCppBackend",
    "OllamaBackend",
    "format_messages_as_prompt",
]
