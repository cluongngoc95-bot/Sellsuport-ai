"""Event-driven two-stage battlecard evaluation with speaker gate and cooldown."""
from __future__ import annotations

import re
import threading
import time
import unicodedata
from typing import Any, Callable

from app.services.ml_service import ml_service

DEFAULT_COOLDOWN_SECONDS = 1.5


def normalize_vi(text: str) -> str:
    value = unicodedata.normalize("NFD", str(text).lower())
    value = "".join(ch for ch in value if unicodedata.category(ch) != "Mn")
    return " ".join(re.findall(r"\w+", value.replace("đ", "d")))


class BattlecardEngine:
    """Evaluate only customer transcript events; manual events bypass speaker gating."""

    def __init__(
        self,
        *,
        classifier: Callable[..., dict[str, Any]] = ml_service.classify_battlecard_intent,
        cooldown_seconds: float = DEFAULT_COOLDOWN_SECONDS,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self.classifier = classifier
        self.cooldown_seconds = max(0.0, cooldown_seconds)
        self.clock = clock
        self._last_fired: dict[str, float] = {}
        self._lock = threading.Lock()

    @staticmethod
    def _keyword_match(text: str, cards: list[dict[str, Any]]) -> dict[str, Any] | None:
        normalized = f" {normalize_vi(text)} "
        for card in cards:
            for keyword in card.get("keywords", []):
                key = normalize_vi(str(keyword))
                if key and f" {key} " in normalized:
                    return {"card": card, "matched_keyword": str(keyword), "matched_text": text, "stage": "keyword"}
        return None

    def evaluate(self, event: dict[str, Any], cards: list[dict[str, Any]]) -> dict[str, Any]:
        manual = bool(event.get("manual"))
        text = str(event.get("text", "")).strip()
        if not manual and event.get("speaker") != "customer":
            return {"fired": False, "reason": "speaker_filtered", "card": None}
        if not manual and not text:
            return {"fired": False, "reason": "empty_segment", "card": None}

        hit = None if manual else self._keyword_match(text, cards)
        if hit is None and not manual:
            prediction = self.classifier(text, cards, threshold=0.38)
            card = prediction.get("matched_card")
            if card:
                hit = {
                    "card": card,
                    "matched_keyword": "ML intent",
                    "matched_text": text,
                    "stage": "ml",
                    "confidence": prediction.get("confidence", 0.0),
                    "latency_ms": prediction.get("latency_ms", 0.0),
                }
        if hit is None and not manual and len(text) >= 6:
            try:
                from app.rag.pipeline import get_rag_pipeline

                rag_res = get_rag_pipeline().query(text, top_k=1, category="objections")
                if rag_res.hits and rag_res.hits[0].score >= 0.34:
                    top_hit = rag_res.hits[0]
                    rag_card = next((c for c in cards if c.get("id") == top_hit.doc_id), None)
                    if rag_card:
                        hit = {
                            "card": rag_card,
                            "matched_keyword": "Hybrid RAG",
                            "matched_text": text,
                            "stage": "hybrid_rag",
                            "confidence": min(0.99, float(top_hit.score)),
                            "latency_ms": rag_res.latency_ms,
                        }
            except Exception:
                pass
        if manual:
            card = next((c for c in cards if c.get("id") == event.get("card_id")), None)
            if not card:
                return {"fired": False, "reason": "card_not_found", "card": None}
            hit = {"card": card, "matched_keyword": "Mở thủ công", "matched_text": "Mở tay", "stage": "manual"}
        if hit is None:
            return {"fired": False, "reason": "no_match", "card": None}

        card_id = str(hit["card"].get("id", ""))
        now = self.clock()
        if manual:
            with self._lock:
                self._last_fired[card_id] = now
            return {"fired": True, "reason": "manual", **hit}
        with self._lock:
            previous = self._last_fired.get(card_id)
            if previous is not None and now - previous < self.cooldown_seconds:
                return {
                    "fired": False,
                    "reason": "cooldown",
                    "card": hit["card"],
                    "remaining_seconds": round(self.cooldown_seconds - (now - previous), 2),
                }
            self._last_fired[card_id] = now
        return {"fired": True, "reason": "manual" if manual else hit["stage"], **hit}

    def reset(self) -> None:
        with self._lock:
            self._last_fired.clear()


battlecard_engine = BattlecardEngine()
