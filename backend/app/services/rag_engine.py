"""Backward-compatible facade re-exporting the modular `app.rag` package."""

from __future__ import annotations

from app.rag.chunking import (
    DEFAULT_CHUNK_OVERLAP,
    DEFAULT_CHUNK_SIZE,
    chunk_text,
    tokenize_vi_folded,
    tokenize_vi_preserved,
)
from app.rag.retriever import HybridRagEngine, VietnameseBM25Index
from app.rag.schemas import Document, IndexedChunk, SearchResult

__all__ = [
    "DEFAULT_CHUNK_OVERLAP",
    "DEFAULT_CHUNK_SIZE",
    "Document",
    "HybridRagEngine",
    "IndexedChunk",
    "SearchResult",
    "VietnameseBM25Index",
    "chunk_text",
    "tokenize_vi_folded",
    "tokenize_vi_preserved",
]
