"""Hybrid local retriever for the context knowledge base."""

from __future__ import annotations

import json
import re
import unicodedata
from dataclasses import dataclass
from html import escape
from typing import Any

from app.services.context_service import ContextKnowledgeService, context_service
from app.services.rag_engine import Document, HybridRagEngine
from app.services.rag_engine import chunk_text as engine_chunk_text

CHUNK_SIZE = 500
CHUNK_OVERLAP = 50
TOP_K = 3


def _tokens(text: str) -> set[str]:
    normalized = unicodedata.normalize("NFD", text.lower())
    normalized = "".join(ch for ch in normalized if unicodedata.category(ch) != "Mn")
    normalized = normalized.replace("đ", "d")
    return set(re.findall(r"[\w]+", normalized))


@dataclass(frozen=True)
class ContextChunk:
    text: str
    source_id: str
    source_title: str
    category: str
    chunk_index: int
    score: float

    def provenance(self) -> dict[str, Any]:
        return {
            "source_id": self.source_id,
            "source_title": self.source_title,
            "category": self.category,
            "chunk_index": self.chunk_index,
            "score": round(self.score, 4),
        }


def chunk_text(text: str, size: int = CHUNK_SIZE, overlap: int = CHUNK_OVERLAP) -> list[str]:
    return engine_chunk_text(text, chunk_size=size, chunk_overlap=overlap)


class RagContextBuilder:
    def __init__(self, store: ContextKnowledgeService = context_service, *, offline: bool = True) -> None:
        self.store = store
        self.offline = offline

    def retrieve(
        self,
        query: str,
        *,
        extra_context: str = "",
        categories: list[str] | None = None,
        top_k: int = TOP_K,
    ) -> list[ContextChunk]:
        if top_k <= 0 or not (query or "").strip():
            return []

        items = self.store.list_items(only_enabled=True).get("items", [])
        allowed = set(categories or [])
        docs: list[Document] = []
        pinned_ids: set[str] = set()

        for item in items:
            category = str(item.get("category", "general"))
            if allowed and category not in allowed:
                continue
            item_id = str(item.get("id", ""))
            if item.get("pinned"):
                pinned_ids.add(item_id)
            docs.append(
                Document(
                    doc_id=item_id,
                    title=str(item.get("title", "")),
                    content=str(item.get("content", "")),
                    category=category,
                    tags=tuple(str(t) for t in item.get("tags", [])),
                )
            )

        extra = (extra_context or "").strip()
        if extra:
            docs.append(
                Document(
                    doc_id="request_context",
                    title="Bối cảnh sản phẩm",
                    content=extra,
                    category="general",
                )
            )

        if not docs:
            return []

        engine = HybridRagEngine(
            chunk_size=CHUNK_SIZE,
            chunk_overlap=CHUNK_OVERLAP,
            offline=self.offline,
        )
        engine.index_documents(docs)
        hits = engine.search(query, top_k=max(1, min(top_k, TOP_K)) * 2)

        converted: list[ContextChunk] = []
        for hit in hits:
            score = hit.score + (0.01 if hit.doc_id in pinned_ids else 0.0)
            converted.append(
                ContextChunk(
                    text=hit.text,
                    source_id=hit.doc_id,
                    source_title=hit.title,
                    category=hit.category,
                    chunk_index=hit.chunk_index,
                    score=score,
                )
            )
        converted.sort(key=lambda c: (-c.score, c.source_title, c.chunk_index))
        return converted[: max(0, min(top_k, TOP_K))]

    def build_prompt_context(
        self,
        query: str,
        *,
        extra_context: str = "",
        lead_info: dict[str, Any] | None = None,
        top_k: int = TOP_K,
    ) -> dict[str, Any]:
        chunks = self.retrieve(query, extra_context=extra_context, top_k=top_k)
        lead = {k: v for k, v in (lead_info or {}).items() if k != "row_index" and v not in (None, "")}
        sections = [
            "<customer_profile>\n" + escape(json.dumps(lead, ensure_ascii=False)) + "\n</customer_profile>",
            "<retrieved_knowledge>\n" + "\n\n".join(
                f"[Nguồn: {escape(item.source_title)} | ID: {escape(item.source_id)} | đoạn: {item.chunk_index}]\n{escape(item.text)}"
                for item in chunks
            ) + "\n</retrieved_knowledge>",
        ]
        return {"text": "\n\n".join(sections), "provenance": [chunk.provenance() for chunk in chunks]}


rag_context_builder = RagContextBuilder()
