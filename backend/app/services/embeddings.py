"""Modular embedding providers with lazy-loaded HuggingFace, API fallback, and deterministic offline hashing."""

from __future__ import annotations

import logging
import os
import re
import threading
import unicodedata
import zlib
from abc import ABC, abstractmethod
from typing import Any

import httpx
import numpy as np

logger = logging.getLogger("copilot.embeddings")

DEFAULT_HF_MODEL = "sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2"
DEFAULT_EMBEDDING_DIM = 384


class EmbeddingProviderError(RuntimeError):
    """Raised when an embedding provider cannot compute vectors."""


def _vi_preserved_tokens(text: str) -> list[str]:
    cleaned = unicodedata.normalize("NFC", str(text or "").lower())
    return re.findall(r"[^\W_]+", cleaned, flags=re.UNICODE)


def _vi_folded_tokens(text: str) -> list[str]:
    nfd = unicodedata.normalize("NFD", str(text or "").lower())
    stripped = "".join(ch for ch in nfd if unicodedata.category(ch) != "Mn").replace("đ", "d")
    return re.findall(r"[a-z0-9]+", stripped)


def cosine_similarity(query_vec: np.ndarray, doc_matrix: np.ndarray) -> np.ndarray:
    """Compute safe cosine similarity between a 1D query vector and 2D document matrix."""
    q = np.asarray(query_vec, dtype=np.float32).reshape(-1)
    if q.size == 0:
        return np.zeros((0,), dtype=np.float32)

    docs = np.asarray(doc_matrix, dtype=np.float32)
    if docs.size == 0:
        return np.zeros((0,), dtype=np.float32)
    if docs.ndim == 1:
        docs = docs.reshape(1, -1)
    if docs.ndim != 2:
        raise ValueError(f"doc_matrix must be 2D, got shape {docs.shape}")
    if docs.shape[1] != q.shape[0]:
        raise ValueError(
            f"Embedding dimension mismatch: query dim {q.shape[0]} != doc dim {docs.shape[1]}"
        )

    q_norm = float(np.linalg.norm(q))
    if q_norm == 0.0 or not np.isfinite(q_norm):
        return np.zeros((docs.shape[0],), dtype=np.float32)

    doc_norms = np.linalg.norm(docs, axis=1)
    safe_norms = np.where((doc_norms > 0.0) & np.isfinite(doc_norms), doc_norms, 1.0)
    dots = docs @ q
    sims = np.where((doc_norms > 0.0) & np.isfinite(doc_norms), dots / (safe_norms * q_norm), 0.0)
    return np.nan_to_num(sims, nan=0.0, posinf=1.0, neginf=-1.0).astype(np.float32)


class BaseEmbeddingProvider(ABC):
    """Abstract interface for text embedding providers."""

    provider_name: str = "base"
    model_name: str = "unknown"
    dimension: int = DEFAULT_EMBEDDING_DIM

    @abstractmethod
    def embed_texts(self, texts: list[str]) -> np.ndarray:
        """Encode a list of documents into a 2D float32 numpy array (N, D)."""

    def embed_query(self, text: str) -> np.ndarray:
        """Encode a single query string into a 1D float32 numpy array (D,)."""
        mat = self.embed_texts([text])
        if mat.shape[0] == 0:
            return np.zeros((self.dimension,), dtype=np.float32)
        return mat[0]


class LocalHashEmbeddingProvider(BaseEmbeddingProvider):
    """Fast deterministic Vietnamese-aware hashed n-gram embedding for offline tests/fallback."""

    provider_name = "local_hash"

    def __init__(self, dimension: int = DEFAULT_EMBEDDING_DIM, model_name: str = "vi-ngram-hash-384") -> None:
        self.dimension = max(64, int(dimension))
        self.model_name = model_name

    def _encode_one(self, text: str) -> np.ndarray:
        vec = np.zeros((self.dimension,), dtype=np.float32)
        if not text or not str(text).strip():
            return vec

        preserved = _vi_preserved_tokens(text)
        folded = _vi_folded_tokens(text)

        def _add_feature(feature: str, weight: float) -> None:
            digest = zlib.crc32(feature.encode("utf-8"))
            idx = digest % self.dimension
            sign = 1.0 if ((digest >> 16) & 1) == 0 else -1.0
            vec[idx] += sign * weight

        for tok in preserved:
            _add_feature(f"p:{tok}", 1.45)
        for i in range(len(preserved) - 1):
            _add_feature(f"pb:{preserved[i]}_{preserved[i + 1]}", 1.15)

        for tok in folded:
            _add_feature(f"f:{tok}", 0.90)
            if len(tok) >= 3:
                padded = f"<{tok}>"
                for n in (3, 4, 5):
                    if len(padded) >= n:
                        for j in range(len(padded) - n + 1):
                            _add_feature(f"c{n}:{padded[j : j + n]}", 0.35)
        for i in range(len(folded) - 1):
            _add_feature(f"fb:{folded[i]}_{folded[i + 1]}", 0.70)

        norm = float(np.linalg.norm(vec))
        if norm > 0.0:
            vec /= norm
        return vec

    def embed_texts(self, texts: list[str]) -> np.ndarray:
        if not texts:
            return np.zeros((0, self.dimension), dtype=np.float32)
        rows = [self._encode_one(t if isinstance(t, str) else str(t or "")) for t in texts]
        return np.vstack(rows).astype(np.float32)


class HuggingFaceEmbeddingProvider(BaseEmbeddingProvider):
    """Lazy-loaded SentenceTransformer provider with automatic offline fallback."""

    provider_name = "huggingface"

    def __init__(
        self,
        model_name: str = DEFAULT_HF_MODEL,
        *,
        offline: bool = False,
        fallback_dim: int = DEFAULT_EMBEDDING_DIM,
    ) -> None:
        self.model_name = (model_name or DEFAULT_HF_MODEL).strip()
        self.offline = offline
        self.dimension = fallback_dim
        self._model: Any | None = None
        self._lock = threading.Lock()
        self._fallback = LocalHashEmbeddingProvider(dimension=fallback_dim, model_name=f"{self.model_name}:offline-fallback")
        self.fallback_used = False

    @property
    def is_loaded(self) -> bool:
        return self._model is not None

    def _is_e5_model(self) -> bool:
        return "e5" in self.model_name.lower()

    def _load_model(self) -> Any | None:
        if self.offline:
            self.fallback_used = True
            return None
        if self._model is not None:
            return self._model
        with self._lock:
            if self._model is not None:
                return self._model
            try:
                from sentence_transformers import SentenceTransformer  # type: ignore

                local_only = os.getenv("HF_HUB_OFFLINE", "").strip() == "1"
                model = SentenceTransformer(
                    self.model_name,
                    device="cpu",
                    local_files_only=local_only,
                )
                self._model = model
                dim = getattr(model, "get_sentence_embedding_dimension", lambda: self.dimension)()
                if isinstance(dim, int) and dim > 0:
                    self.dimension = dim
                return self._model
            except Exception as exc:
                if not self.fallback_used:
                    logger.warning(
                        "HuggingFace model '%s' unavailable (%s); using offline deterministic embeddings.",
                        self.model_name,
                        type(exc).__name__,
                    )
                self.fallback_used = True
                return None

    def embed_texts(self, texts: list[str]) -> np.ndarray:
        if not texts:
            return np.zeros((0, self.dimension), dtype=np.float32)
        model = self._load_model()
        if model is None:
            return self._fallback.embed_texts(texts)

        prepared = [f"passage: {t}" for t in texts] if self._is_e5_model() else texts
        vecs = model.encode(prepared, normalize_embeddings=True, convert_to_numpy=True)
        return np.asarray(vecs, dtype=np.float32)

    def embed_query(self, text: str) -> np.ndarray:
        model = self._load_model()
        if model is None:
            return self._fallback.embed_query(text)

        prepared = f"query: {text}" if self._is_e5_model() else text
        vec = model.encode([prepared], normalize_embeddings=True, convert_to_numpy=True)
        return np.asarray(vec[0], dtype=np.float32)


class ApiEmbeddingProvider(BaseEmbeddingProvider):
    """External HTTP embedding provider (OpenAI-compatible /embeddings endpoint)."""

    provider_name = "api"

    def __init__(
        self,
        *,
        api_key: str | None = None,
        api_url: str | None = None,
        model_name: str = "text-embedding-3-small",
        timeout_s: float = 15.0,
    ) -> None:
        self.api_key = (
            api_key
            or os.getenv("EMBEDDING_API_KEY", "").strip()
            or os.getenv("LLM_API_KEY", "").strip()
        )
        self.api_url = (
            api_url
            or os.getenv("EMBEDDING_API_URL", "").strip()
            or "https://api.openai.com/v1/embeddings"
        )
        self.model_name = model_name
        self.timeout_s = timeout_s
        self.dimension = 1536

    def embed_texts(self, texts: list[str]) -> np.ndarray:
        if not texts:
            return np.zeros((0, self.dimension), dtype=np.float32)
        if not self.api_key:
            raise EmbeddingProviderError(
                "EMBEDDING_API_KEY or LLM_API_KEY is required when EMBEDDING_PROVIDER=api."
            )
        try:
            resp = httpx.post(
                self.api_url,
                headers={"Authorization": f"Bearer {self.api_key}", "Content-Type": "application/json"},
                json={"model": self.model_name, "input": texts},
                timeout=self.timeout_s,
            )
            resp.raise_for_status()
            payload = resp.json()
            data = sorted(payload.get("data", []), key=lambda item: item.get("index", 0))
            vectors = [item["embedding"] for item in data]
            if not vectors:
                raise EmbeddingProviderError("Embedding API returned no vectors.")
            arr = np.asarray(vectors, dtype=np.float32)
            self.dimension = arr.shape[1]
            norms = np.linalg.norm(arr, axis=1, keepdims=True)
            norms = np.where(norms > 0.0, norms, 1.0)
            return (arr / norms).astype(np.float32)
        except EmbeddingProviderError:
            raise
        except Exception as exc:
            raise EmbeddingProviderError(f"Embedding API request failed: {exc}") from exc


def get_embedding_provider(
    provider: str | None = None,
    model_name: str | None = None,
    *,
    offline: bool = False,
) -> BaseEmbeddingProvider:
    """Factory resolving EMBEDDING_PROVIDER (huggingface | api | local_hash)."""
    chosen = (provider or os.getenv("EMBEDDING_PROVIDER", "huggingface")).strip().lower()
    chosen_model = (model_name or os.getenv("EMBEDDING_MODEL", DEFAULT_HF_MODEL)).strip()

    if chosen == "local_hash":
        return LocalHashEmbeddingProvider(model_name=chosen_model or "vi-ngram-hash-384")
    if chosen == "api":
        if offline:
            return LocalHashEmbeddingProvider()
        return ApiEmbeddingProvider(model_name=chosen_model or "text-embedding-3-small")
    if chosen == "huggingface":
        return HuggingFaceEmbeddingProvider(model_name=chosen_model or DEFAULT_HF_MODEL, offline=offline)
    raise ValueError(f"Unsupported EMBEDDING_PROVIDER: {chosen}")
