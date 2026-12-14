"""Hybrid Vietnamese Retriever combining dual-view Okapi BM25 and dense cosine similarity."""

from __future__ import annotations

import math
from collections import Counter
from typing import Any

import numpy as np

from app.rag.chunking import (
    DEFAULT_CHUNK_OVERLAP,
    DEFAULT_CHUNK_SIZE,
    chunk_text,
    tokenize_vi_folded,
    tokenize_vi_preserved,
)
from app.rag.embeddings import BaseEmbeddingProvider, cosine_similarity, get_embedding_provider
from app.rag.ingestion import load_battlecard_documents, load_faq_documents
from app.rag.schemas import Document, IndexedChunk, SearchResult


class VietnameseBM25Index:
    """Okapi BM25 over diacritic-preserved (0.65) and diacritic-folded (0.35) Vietnamese tokens."""

    def __init__(self, k1: float = 1.5, b: float = 0.75) -> None:
        self.k1 = k1
        self.b = b
        self._preserved_tf: list[Counter[str]] = []
        self._folded_tf: list[Counter[str]] = []
        self._preserved_df: Counter[str] = Counter()
        self._folded_df: Counter[str] = Counter()
        self._preserved_lens: list[int] = []
        self._folded_lens: list[int] = []
        self._avg_preserved_len: float = 0.0
        self._avg_folded_len: float = 0.0

    def fit(self, texts: list[str]) -> None:
        self._preserved_tf = []
        self._folded_tf = []
        self._preserved_df = Counter()
        self._folded_df = Counter()
        self._preserved_lens = []
        self._folded_lens = []

        for text in texts:
            p_tokens = tokenize_vi_preserved(text)
            f_tokens = tokenize_vi_folded(text)
            p_cnt = Counter(p_tokens)
            f_cnt = Counter(f_tokens)
            self._preserved_tf.append(p_cnt)
            self._folded_tf.append(f_cnt)
            self._preserved_lens.append(len(p_tokens))
            self._folded_lens.append(len(f_tokens))
            self._preserved_df.update(p_cnt.keys())
            self._folded_df.update(f_cnt.keys())

        n = len(texts)
        self._avg_preserved_len = (sum(self._preserved_lens) / n) if n else 0.0
        self._avg_folded_len = (sum(self._folded_lens) / n) if n else 0.0

    def _score_view(
        self,
        query_tokens: list[str],
        tf_list: list[Counter[str]],
        df_map: Counter[str],
        doc_lens: list[int],
        avg_len: float,
    ) -> np.ndarray:
        n = len(tf_list)
        scores = np.zeros((n,), dtype=np.float32)
        if n == 0 or not query_tokens or avg_len <= 0.0:
            return scores

        for term in set(query_tokens):
            df = df_map.get(term, 0)
            if df == 0:
                continue
            idf = math.log(1.0 + (n - df + 0.5) / (df + 0.5))
            for idx, tf_counter in enumerate(tf_list):
                tf = tf_counter.get(term, 0)
                if tf == 0:
                    continue
                dl = doc_lens[idx]
                denom = tf + self.k1 * (1.0 - self.b + self.b * (dl / avg_len))
                scores[idx] += float(idf * (tf * (self.k1 + 1.0)) / max(denom, 1e-9))
        return scores

    def score(self, query: str) -> np.ndarray:
        p_query = tokenize_vi_preserved(query)
        f_query = tokenize_vi_folded(query)
        p_scores = self._score_view(
            p_query, self._preserved_tf, self._preserved_df, self._preserved_lens, self._avg_preserved_len
        )
        f_scores = self._score_view(
            f_query, self._folded_tf, self._folded_df, self._folded_lens, self._avg_folded_len
        )
        return (0.65 * p_scores + 0.35 * f_scores).astype(np.float32)


def _normalize_scores(values: np.ndarray) -> np.ndarray:
    if values.size == 0:
        return values
    clipped = np.maximum(values, 0.0)
    max_val = float(np.max(clipped))
    if max_val <= 1e-9:
        return np.zeros_like(clipped, dtype=np.float32)
    return (clipped / max_val).astype(np.float32)


class HybridRagEngine:
    """Hybrid retriever combining Vietnamese BM25 and dense cosine similarity."""

    def __init__(
        self,
        *,
        embedding_provider: BaseEmbeddingProvider | None = None,
        chunk_size: int = DEFAULT_CHUNK_SIZE,
        chunk_overlap: int = DEFAULT_CHUNK_OVERLAP,
        bm25_weight: float = 0.45,
        vector_weight: float = 0.55,
        offline: bool = False,
    ) -> None:
        if chunk_size <= 0 or chunk_overlap < 0 or chunk_overlap >= chunk_size:
            raise ValueError("chunk_size must be positive and 0 <= chunk_overlap < chunk_size")
        self.chunk_size = chunk_size
        self.chunk_overlap = chunk_overlap
        total_w = max(1e-9, bm25_weight + vector_weight)
        self.bm25_weight = bm25_weight / total_w
        self.vector_weight = vector_weight / total_w
        self.embedding_provider = embedding_provider or get_embedding_provider(offline=offline)

        self._chunks: list[IndexedChunk] = []
        self._bm25 = VietnameseBM25Index()
        self._embeddings: np.ndarray = np.zeros((0, self.embedding_provider.dimension), dtype=np.float32)

    @property
    def chunk_count(self) -> int:
        return len(self._chunks)

    @property
    def document_count(self) -> int:
        return len({c.doc_id for c in self._chunks})

    def index_documents(self, documents: list[Document]) -> int:
        """Chunk and index documents for both BM25 and dense vector search."""
        chunks: list[IndexedChunk] = []
        for doc in documents:
            tag_str = " ".join(str(t).strip() for t in doc.tags if str(t).strip())
            full_text = " ".join(part for part in (doc.title.strip(), doc.content.strip(), tag_str) if part)
            for idx, piece in enumerate(
                chunk_text(full_text, chunk_size=self.chunk_size, chunk_overlap=self.chunk_overlap)
            ):
                chunks.append(
                    IndexedChunk(
                        chunk_id=f"{doc.doc_id}#chunk_{idx}",
                        doc_id=doc.doc_id,
                        title=doc.title,
                        category=doc.category,
                        chunk_index=idx,
                        text=piece,
                        metadata=dict(doc.metadata),
                    )
                )

        self._chunks = chunks
        if not chunks:
            self._bm25.fit([])
            self._embeddings = np.zeros((0, self.embedding_provider.dimension), dtype=np.float32)
            return 0

        texts = [c.text for c in chunks]
        self._bm25.fit(texts)
        self._embeddings = self.embedding_provider.embed_texts(texts)
        return len(chunks)

    def index_battlecards(self, cards: list[dict[str, Any]]) -> int:
        """Convert battlecards.json records into Documents and index them."""
        return self.index_documents(load_battlecard_documents(cards))

    def index_faq_items(self, items: list[dict[str, Any]]) -> int:
        """Convert product FAQ records into Documents and index them."""
        return self.index_documents(load_faq_documents(items))

    def search(
        self,
        query: str,
        *,
        top_k: int = 3,
        category: str | None = None,
        min_score: float = 0.0,
    ) -> list[SearchResult]:
        """Rank chunks with Hybrid Search (normalized BM25 + vector cosine similarity)."""
        if top_k <= 0 or not self._chunks or not isinstance(query, str):
            return []
        clean_query = " ".join(query.split())
        if not clean_query:
            return []

        raw_bm25 = self._bm25.score(clean_query)
        q_vec = self.embedding_provider.embed_query(clean_query)
        raw_vec = cosine_similarity(q_vec, self._embeddings)

        norm_bm25 = _normalize_scores(raw_bm25)
        norm_vec = _normalize_scores(raw_vec)
        combined = (self.bm25_weight * norm_bm25) + (self.vector_weight * norm_vec)

        allowed_cat = category.strip().lower() if isinstance(category, str) and category.strip() else None
        results: list[SearchResult] = []
        for idx, chunk in enumerate(self._chunks):
            if allowed_cat and chunk.category.lower() != allowed_cat:
                continue
            score_val = float(combined[idx])
            bm25_val = float(raw_bm25[idx])
            vec_val = float(raw_vec[idx])
            if bm25_val <= 0.0 and vec_val <= 0.02:
                continue
            if score_val < min_score:
                continue
            results.append(
                SearchResult(
                    chunk=chunk,
                    score=score_val,
                    bm25_score=bm25_val,
                    vector_score=vec_val,
                )
            )

        results.sort(key=lambda r: (-r.score, r.chunk.doc_id, r.chunk.chunk_index))
        return results[:top_k]
