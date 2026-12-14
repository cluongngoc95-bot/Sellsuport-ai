"""Core data structures for the Vietnamese Voice RAG pipeline."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from pydantic import BaseModel, Field


@dataclass(frozen=True)
class Document:
    """Source knowledge document prior to chunking."""

    doc_id: str
    title: str
    content: str
    category: str = "general"
    tags: tuple[str, ...] = ()
    metadata: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class IndexedChunk:
    """A single indexed chunk with source provenance."""

    chunk_id: str
    doc_id: str
    title: str
    category: str
    chunk_index: int
    text: str
    metadata: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class SearchResult:
    """Ranked Hybrid RAG search hit with component scores."""

    chunk: IndexedChunk
    score: float
    bm25_score: float
    vector_score: float

    @property
    def doc_id(self) -> str:
        return self.chunk.doc_id

    @property
    def title(self) -> str:
        return self.chunk.title

    @property
    def category(self) -> str:
        return self.chunk.category

    @property
    def text(self) -> str:
        return self.chunk.text

    @property
    def chunk_index(self) -> int:
        return self.chunk.chunk_index

    def to_dict(self) -> dict[str, Any]:
        return {
            "chunk_id": self.chunk.chunk_id,
            "doc_id": self.chunk.doc_id,
            "title": self.chunk.title,
            "category": self.chunk.category,
            "chunk_index": self.chunk.chunk_index,
            "text": self.chunk.text,
            "score": round(self.score, 4),
            "bm25_score": round(self.bm25_score, 4),
            "vector_score": round(self.vector_score, 4),
        }


class RagQueryRequest(BaseModel):
    """API request payload for querying the Hybrid RAG engine."""

    query: str = Field(..., min_length=1, max_length=2000)
    top_k: int = Field(default=3, ge=1, le=10)
    category: str | None = None


class RagChunkHit(BaseModel):
    """Serialized retrieval hit returned by /api/rag/query."""

    chunk_id: str
    doc_id: str
    title: str
    category: str
    chunk_index: int
    text: str
    score: float
    bm25_score: float
    vector_score: float


class RagQueryResponse(BaseModel):
    """API response for /api/rag/query with grounding telemetry."""

    query: str
    top_k: int
    latency_ms: float
    provider: str
    model: str
    hits: list[RagChunkHit]
    grounded_context: str
