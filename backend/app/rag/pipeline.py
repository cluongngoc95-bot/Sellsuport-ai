"""High-level Call RAG Pipeline orchestrating ingestion, hybrid retrieval, and grounding."""

from __future__ import annotations

import threading
import time
from pathlib import Path
from typing import Any

from app.core.config import get_settings
from app.rag.ingestion import load_kb_corpus
from app.rag.retriever import HybridRagEngine
from app.rag.schemas import RagChunkHit, RagQueryResponse


class CallRagPipeline:
    """Singleton-friendly Hybrid RAG pipeline for real-time Vietnamese call assistance."""

    def __init__(self, kb_dir: Path | None = None) -> None:
        settings = get_settings()
        self._kb_dir = kb_dir
        self._lock = threading.Lock()
        self.engine = HybridRagEngine(
            chunk_size=settings.rag_chunk_size,
            chunk_overlap=settings.rag_chunk_overlap,
            bm25_weight=settings.rag_bm25_weight,
            vector_weight=settings.rag_vector_weight,
        )
        self._indexed = False

    def ensure_indexed(self) -> int:
        if self._indexed and self.engine.chunk_count > 0:
            return self.engine.chunk_count
        return self.reindex()

    def reindex(self) -> int:
        with self._lock:
            docs = load_kb_corpus(self._kb_dir)
            count = self.engine.index_documents(docs)
            self._indexed = True
            return count

    def status(self) -> dict[str, Any]:
        self.ensure_indexed()
        return {
            "status": "ready",
            "document_count": self.engine.document_count,
            "chunk_count": self.engine.chunk_count,
            "embedding_provider": self.engine.embedding_provider.provider_name,
            "embedding_model": self.engine.embedding_provider.model_name,
            "bm25_weight": round(self.engine.bm25_weight, 2),
            "vector_weight": round(self.engine.vector_weight, 2),
            "chunk_size": self.engine.chunk_size,
            "chunk_overlap": self.engine.chunk_overlap,
        }

    def query(self, text: str, *, top_k: int = 3, category: str | None = None) -> RagQueryResponse:
        self.ensure_indexed()
        t0 = time.perf_counter()
        results = self.engine.search(text, top_k=top_k, category=category)
        latency_ms = round((time.perf_counter() - t0) * 1000.0, 2)

        hits = [RagChunkHit(**r.to_dict()) for r in results]
        grounded_context = "\n\n".join(
            f"[{h.title} | score={h.score:.2f}] {h.text}" for h in hits
        )
        return RagQueryResponse(
            query=text,
            top_k=top_k,
            latency_ms=latency_ms,
            provider=self.engine.embedding_provider.provider_name,
            model=self.engine.embedding_provider.model_name,
            hits=hits,
            grounded_context=grounded_context,
        )


_pipeline_singleton: CallRagPipeline | None = None
_singleton_lock = threading.Lock()


def get_rag_pipeline() -> CallRagPipeline:
    """Return process-wide CallRagPipeline singleton."""
    global _pipeline_singleton
    if _pipeline_singleton is None:
        with _singleton_lock:
            if _pipeline_singleton is None:
                _pipeline_singleton = CallRagPipeline()
    return _pipeline_singleton
