"""Vietnamese Voice RAG package — ingestion, chunking, embeddings, hybrid retrieval & pipeline."""

from app.rag.chunking import (
    DEFAULT_CHUNK_OVERLAP,
    DEFAULT_CHUNK_SIZE,
    chunk_text,
    tokenize_vi_folded,
    tokenize_vi_preserved,
)
from app.rag.embeddings import (
    ApiEmbeddingProvider,
    BaseEmbeddingProvider,
    EmbeddingProviderError,
    HuggingFaceEmbeddingProvider,
    LocalHashEmbeddingProvider,
    cosine_similarity,
    get_embedding_provider,
)
from app.rag.ingestion import (
    load_battlecard_documents,
    load_faq_documents,
    load_kb_corpus,
)
from app.rag.pipeline import CallRagPipeline, get_rag_pipeline
from app.rag.retriever import HybridRagEngine, VietnameseBM25Index
from app.rag.schemas import (
    Document,
    IndexedChunk,
    RagChunkHit,
    RagQueryRequest,
    RagQueryResponse,
    SearchResult,
)

__all__ = [
    "DEFAULT_CHUNK_OVERLAP",
    "DEFAULT_CHUNK_SIZE",
    "ApiEmbeddingProvider",
    "BaseEmbeddingProvider",
    "CallRagPipeline",
    "Document",
    "EmbeddingProviderError",
    "HuggingFaceEmbeddingProvider",
    "HybridRagEngine",
    "IndexedChunk",
    "LocalHashEmbeddingProvider",
    "RagChunkHit",
    "RagQueryRequest",
    "RagQueryResponse",
    "SearchResult",
    "VietnameseBM25Index",
    "chunk_text",
    "cosine_similarity",
    "get_embedding_provider",
    "get_rag_pipeline",
    "load_battlecard_documents",
    "load_faq_documents",
    "load_kb_corpus",
    "tokenize_vi_folded",
    "tokenize_vi_preserved",
]
