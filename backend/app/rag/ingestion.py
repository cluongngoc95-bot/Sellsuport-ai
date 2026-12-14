"""Knowledge Base ingestion loaders for battlecards and product FAQs."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from app.core.config import PROJECT_ROOT, get_settings
from app.rag.schemas import Document


def load_battlecard_documents(cards: list[dict[str, Any]]) -> list[Document]:
    """Convert battlecard records into RAG Documents."""
    docs: list[Document] = []
    for card in cards:
        cid = str(card.get("id") or "").strip()
        title = str(card.get("title") or cid).strip()
        if not cid:
            continue
        keywords = [str(k).strip() for k in card.get("keywords", []) if str(k).strip()]
        bullets = [str(b).strip() for b in card.get("bullet_points", []) if str(b).strip()]
        next_q = str(card.get("next_question") or "").strip()
        content = " ".join([*bullets, next_q]).strip()
        docs.append(
            Document(
                doc_id=cid,
                title=title,
                content=content,
                category="objections",
                tags=tuple(keywords),
                metadata={"source_type": "battlecard"},
            )
        )
    return docs


def load_faq_documents(items: list[dict[str, Any]]) -> list[Document]:
    """Convert product FAQ records into RAG Documents."""
    docs: list[Document] = []
    for item in items:
        doc_id = str(item.get("id") or "").strip()
        title = str(item.get("title") or doc_id).strip()
        if not doc_id:
            continue
        docs.append(
            Document(
                doc_id=doc_id,
                title=title,
                content=str(item.get("content") or "").strip(),
                category=str(item.get("category") or "general"),
                tags=tuple(str(t).strip() for t in item.get("tags", []) if str(t).strip()),
                metadata={"source_type": "faq"},
            )
        )
    return docs


def load_kb_corpus(kb_dir: Path | None = None) -> list[Document]:
    """Load all JSON knowledge base sources from data/mock_kb into unified Documents."""
    settings = get_settings()
    target_dir = kb_dir or (PROJECT_ROOT / settings.data_dir / "mock_kb")
    docs: list[Document] = []

    battlecards_file = target_dir / "battlecards.json"
    if battlecards_file.exists():
        raw_cards = json.loads(battlecards_file.read_text(encoding="utf-8"))
        if isinstance(raw_cards, list):
            docs.extend(load_battlecard_documents(raw_cards))

    faq_file = target_dir / "product_faq.json"
    if faq_file.exists():
        raw_faqs = json.loads(faq_file.read_text(encoding="utf-8"))
        if isinstance(raw_faqs, list):
            docs.extend(load_faq_documents(raw_faqs))

    return docs
