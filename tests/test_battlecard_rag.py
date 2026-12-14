from pathlib import Path
import sys
import sqlite3

BACKEND_DIR = Path(__file__).resolve().parents[1] / "backend"
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app.services import ai_postcall
from app.services.battlecard_engine import BattlecardEngine
from app.services.context_service import ContextKnowledgeService
from app.services.rag_context_builder import RagContextBuilder, chunk_text


def test_agent_segment_never_triggers_battlecard_and_customer_does() -> None:
    card = {"id": "price", "title": "Giá", "keywords": ["giá cao"]}
    engine = BattlecardEngine(cooldown_seconds=20)
    assert engine.evaluate({"speaker": "agent", "text": "giá cao"}, [card])["reason"] == "speaker_filtered"
    assert engine.evaluate({"speaker": "unknown/mixed", "text": "giá cao"}, [card])["reason"] == "speaker_filtered"
    assert engine.evaluate({"speaker": "customer", "text": "GIA CAO"}, [card])["fired"] is True


def test_battlecard_cooldown_is_per_card() -> None:
    current = [100.0]
    engine = BattlecardEngine(cooldown_seconds=20, clock=lambda: current[0], classifier=lambda *_a, **_k: {})
    card_a = {"id": "a", "title": "A", "keywords": ["đắt quá"]}
    card_b = {"id": "b", "title": "B", "keywords": ["đang bận"]}
    event = {"speaker": "customer", "text": "đắt quá"}
    assert engine.evaluate(event, [card_a, card_b])["fired"]
    assert engine.evaluate({"manual": True, "card_id": "a"}, [card_a, card_b])["fired"]
    assert engine.evaluate(event, [card_a, card_b])["reason"] == "cooldown"
    assert engine.evaluate({"speaker": "customer", "text": "đang bận"}, [card_a, card_b])["fired"]
    current[0] += 20
    assert engine.evaluate(event, [card_a, card_b])["fired"]


def test_chunk_text_uses_overlap() -> None:
    text = "0123456789 " * 70
    chunks = chunk_text(text, size=500, overlap=50)
    assert len(chunks) > 1
    assert len(chunks[0]) <= 500
    assert chunks[0][-40:] in chunks[1]


def test_rag_returns_top_three_with_provenance(tmp_path: Path) -> None:
    store = ContextKnowledgeService(base_dir=tmp_path / "context")
    store.create_item(category="general", title="Hướng dẫn phí", content="Phí triển khai phần mềm CRM và chi phí hỗ trợ.", tags=["chi phí"])
    store.create_item(category="general", title="Tuyển dụng", content="Quy trình tuyển nhân viên kinh doanh mới.", tags=["nhân viên"])
    result = RagContextBuilder(store).build_prompt_context("chi phí phần mềm", lead_info={"ID": "safe", "row_index": 3})
    assert 1 <= len(result["provenance"]) <= 3
    assert result["provenance"][0]["source_title"] == "Hướng dẫn phí"
    assert "Hướng dẫn phí" in result["text"]
    assert "row_index" not in result["text"]


def test_postcall_invalid_json_uses_safe_fallback(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr(ai_postcall, "context_service", ContextKnowledgeService(base_dir=tmp_path / "context"))
    monkeypatch.setattr(ai_postcall, "call_groq_json", lambda **_kwargs: ({"not": "the schema"}, "test-model"))
    result = ai_postcall.analyze_post_call_auto(
        lead_info={},
        transcript="Khách hỏi về chi phí.",
        manual_notes="",
        product_context="",
        provider="groq",
        groq_api_key="test-key",
    )
    assert result.provider_used == "fallback"
    assert result.objections_detected == []
    assert result.next_action_date is None
    assert "không hợp lệ" in result.summary


def test_postcall_result_is_persisted_in_core_sqlite(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr(ai_postcall, "POSTCALL_DB_PATH", tmp_path / "telesale_core.db")
    result = ai_postcall._safe_postcall_fallback()
    ai_postcall.save_postcall_result(result, {"ID": "L-1", "call_id": "CALL-1"})

    with sqlite3.connect(tmp_path / "telesale_core.db") as connection:
        row = connection.execute(
            "SELECT lead_id, call_id, result_json FROM postcall_ai_results"
        ).fetchone()

    assert row is not None
    assert row[0:2] == ("L-1", "CALL-1")
    assert '"suggested_status"' in row[2]
