"""Embedding provider facade for the RAG package."""

from __future__ import annotations

from app.services.embeddings import (
    DEFAULT_EMBEDDING_DIM,
    DEFAULT_HF_MODEL,
    ApiEmbeddingProvider,
    BaseEmbeddingProvider,
    EmbeddingProviderError,
    HuggingFaceEmbeddingProvider,
    LocalHashEmbeddingProvider,
    cosine_similarity,
    get_embedding_provider,
)

__all__ = [
    "DEFAULT_EMBEDDING_DIM",
    "DEFAULT_HF_MODEL",
    "ApiEmbeddingProvider",
    "BaseEmbeddingProvider",
    "EmbeddingProviderError",
    "HuggingFaceEmbeddingProvider",
    "LocalHashEmbeddingProvider",
    "cosine_similarity",
    "get_embedding_provider",
]
