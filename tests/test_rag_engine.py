"""Offline unit tests for modular embeddings and the Vietnamese Hybrid RAG engine."""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pytest

from app.services.embeddings import (
    ApiEmbeddingProvider,
    EmbeddingProviderError,
    HuggingFaceEmbeddingProvider,
    LocalHashEmbeddingProvider,
    cosine_similarity,
    get_embedding_provider,
)
from app.services.rag_engine import (
    Document,
    HybridRagEngine,
    VietnameseBM25Index,
    chunk_text,
    tokenize_vi_folded,
    tokenize_vi_preserved,
)

PROJECT_ROOT = Path(__file__).resolve().parents[1]
MOCK_KB_DIR = PROJECT_ROOT / "data" / "mock_kb"


def test_chunk_text_overlap_and_validation() -> None:
    text = " ".join(f"word{i}" for i in range(60))
    chunks = chunk_text(text, chunk_size=120, chunk_overlap=30)
    assert len(chunks) >= 3
    assert all(len(c) <= 120 for c in chunks)
    # Tail of chunk 0 must overlap into start of chunk 1
    tail_words = chunks[0].split()[-2:]
    assert any(w in chunks[1] for w in tail_words)

    assert chunk_text("") == []
    assert chunk_text("   \n\t  ") == []
    assert chunk_text(None) == []  # type: ignore[arg-type]

    with pytest.raises(ValueError):
        chunk_text("abc", chunk_size=0, chunk_overlap=0)
    with pytest.raises(ValueError):
        chunk_text("abc", chunk_size=50, chunk_overlap=50)
    with pytest.raises(ValueError):
        chunk_text("abc", chunk_size=50, chunk_overlap=-1)


def test_cosine_similarity_edge_cases() -> None:
    q = np.array([1.0, 0.0, 0.0], dtype=np.float32)
    docs = np.array(
        [
            [1.0, 0.0, 0.0],
            [0.0, 1.0, 0.0],
            [0.0, 0.0, 0.0],
        ],
        dtype=np.float32,
    )
    sims = cosine_similarity(q, docs)
    assert sims.shape == (3,)
    assert sims[0] == pytest.approx(1.0, abs=1e-5)
    assert sims[1] == pytest.approx(0.0, abs=1e-5)
    assert sims[2] == pytest.approx(0.0, abs=1e-5)
    assert np.all(np.isfinite(sims))

    # Zero query vector
    zero_q = np.zeros((3,), dtype=np.float32)
    assert np.all(cosine_similarity(zero_q, docs) == 0.0)

    # Empty document matrix
    empty_docs = np.zeros((0, 3), dtype=np.float32)
    assert cosine_similarity(q, empty_docs).shape == (0,)

    # Dimension mismatch raises ValueError
    with pytest.raises(ValueError):
        cosine_similarity(np.array([1.0, 2.0]), docs)


def test_vietnamese_diacritic_awareness_and_unaccented_recall() -> None:
    docs = [
        "Anh đang bận họp ngoài đường, chiều gọi lại sau nhé.",
        "Phòng ban đang bàn kế hoạch mở rộng quý tới.",
    ]
    bm25 = VietnameseBM25Index()
    bm25.fit(docs)

    scores = bm25.score("đang bận họp")
    assert scores[0] > scores[1]

    # Diacritic-preserved vs folded tokenization
    assert "bận" in tokenize_vi_preserved("đang bận")
    assert "bàn" not in tokenize_vi_preserved("đang bận")
    assert tokenize_vi_folded("Đang bận họp") == ["dang", "ban", "hop"]


def test_huggingface_provider_is_lazy_and_falls_back_offline() -> None:
    provider = HuggingFaceEmbeddingProvider(offline=True)
    assert provider.is_loaded is False
    vecs = provider.embed_texts(["Chi phí gói Starter", "Bảo mật dữ liệu SQLite"])
    assert vecs.shape == (2, provider.dimension)
    assert provider.fallback_used is True
    assert provider.is_loaded is False

    # Factory behavior
    hash_p = get_embedding_provider(provider="local_hash")
    assert isinstance(hash_p, LocalHashEmbeddingProvider)
    with pytest.raises(ValueError):
        get_embedding_provider(provider="invalid_provider")

    api_p = ApiEmbeddingProvider(api_key="", api_url="https://example.com/v1/embeddings")
    with pytest.raises(EmbeddingProviderError):
        api_p.embed_texts(["hello"])


def test_hybrid_rag_ranking_filtering_and_empty_inputs() -> None:
    engine = HybridRagEngine(chunk_size=300, chunk_overlap=40, offline=True)
    # Search on empty index returns []
    assert engine.search("giá cao") == []

    docs = [
        Document(
            doc_id="doc_price",
            title="Xử lý phản đối chi phí cao",
            content="Đề xuất gói Starter dùng thử 14 ngày để tối ưu ngân sách.",
            category="objections",
            tags=("giá cao", "đắt quá", "ngân sách"),
        ),
        Document(
            doc_id="doc_security",
            title="Kiến trúc bảo mật và lọc PII",
            content="Hệ thống lọc số điện thoại và chạy Docker không quyền root.",
            category="general",
            tags=("bảo mật", "pii", "docker"),
        ),
        Document(
            doc_id="doc_sync",
            title="Đồng bộ hai chiều SQLite WAL và Excel",
            content="Bảo toàn công thức Excel khi xuất file xlsx từ SQLite.",
            category="general",
            tags=("sqlite", "excel", "xlsx"),
        ),
    ]
    count = engine.index_documents(docs)
    assert count == 3

    price_hits = engine.search("giá cao vượt ngân sách", top_k=2)
    assert len(price_hits) >= 1
    assert price_hits[0].doc_id == "doc_price"
    assert price_hits[0].score > 0.0

    # Category filter
    general_hits = engine.search("bảo mật docker", top_k=3, category="general")
    assert all(h.category == "general" for h in general_hits)
    assert general_hits[0].doc_id == "doc_security"

    # Empty / malformed inputs
    assert engine.search("") == []
    assert engine.search("   ") == []
    assert engine.search("!@#$%^&*()") == []
    assert engine.search(None) == []  # type: ignore[arg-type]
    assert engine.search("giá cao", top_k=0) == []


def test_mock_kb_battlecards_and_faq_hybrid_retrieval() -> None:
    cards = json.loads((MOCK_KB_DIR / "battlecards.json").read_text(encoding="utf-8"))
    engine = HybridRagEngine(offline=True)
    assert engine.index_battlecards(cards) >= len(cards)

    hits = engine.search("chi phi dat qua khong du ngan sach", top_k=3)
    assert hits
    assert hits[0].doc_id == "gia_cao"
