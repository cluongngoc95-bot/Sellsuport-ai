"""RAG API Router — direct Hybrid RAG retrieval, grounding inspection, and KB reindexing."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends

from app.core.security import verify_local_request
from app.rag.pipeline import get_rag_pipeline
from app.rag.schemas import RagQueryRequest, RagQueryResponse

router = APIRouter(dependencies=[Depends(verify_local_request)])


@router.get("/api/rag/status")
async def rag_status() -> dict[str, Any]:
    """Return current Hybrid RAG index telemetry (chunk count, provider, weights)."""
    return get_rag_pipeline().status()


@router.post("/api/rag/query", response_model=RagQueryResponse)
async def rag_query(req: RagQueryRequest) -> RagQueryResponse:
    """Query the Hybrid RAG engine (Diacritic-Aware BM25 + Dense Vector Search)."""
    return get_rag_pipeline().query(req.query, top_k=req.top_k, category=req.category)


@router.post("/api/rag/reindex")
async def rag_reindex() -> dict[str, Any]:
    """Reload and re-index all documents from data/mock_kb/."""
    pipeline = get_rag_pipeline()
    chunks = pipeline.reindex()
    return {"ok": True, "chunk_count": chunks, **pipeline.status()}
