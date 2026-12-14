from types import SimpleNamespace

from app.services import ai_postcall
from app.services.ai_postcall import SmartReplyOutput


def test_auto_smart_reply_uses_groq_and_configured_context(monkeypatch):
    seen = {}
    monkeypatch.setattr(
        ai_postcall,
        "context_service",
        SimpleNamespace(
            build_compiled_prompt_context=lambda extra: f"{extra}\nƯu đãi đã cấu hình: dùng thử 14 ngày",
            build_retrieved_prompt_context=lambda **kw: {
                "text": f"{kw.get('extra_product_context', '')}\nƯu đãi đã cấu hình: dùng thử 14 ngày",
                "provenance": [],
            },
        ),
    )

    def fake_groq(**kwargs):
        seen.update(kwargs)
        return (
            {
                "detected_intent": "Quan tâm nhưng cần cân nhắc",
                "reply_script": "Em hiểu ạ. Em xin phép làm rõ lợi ích phù hợp với anh.",
                "next_question": "Anh đang ưu tiên tiêu chí nào nhất ạ?",
            },
            "test-groq",
        )

    monkeypatch.setattr(ai_postcall, "call_groq_json", fake_groq)
    result = ai_postcall.generate_smart_reply_auto(
        lead_info={"Ten_Khach": "Anh Nam"},
        transcript="Khách nói đang cân nhắc vì chi phí.",
        product_context="Gói phần mềm CRM",
        provider="auto",
        groq_api_key="test-key",
    )

    assert result.provider_used == "groq"
    assert "dùng thử 14 ngày" in seen["user_prompt"]
    assert "đang cân nhắc vì chi phí" in seen["user_prompt"]


def test_smart_reply_keeps_earlier_call_context_within_bounded_history(monkeypatch):
    seen = {}
    monkeypatch.setattr(
        ai_postcall,
        "context_service",
        SimpleNamespace(
            build_compiled_prompt_context=lambda extra: f"{extra}\nDữ liệu tư vấn đã bật",
            build_retrieved_prompt_context=lambda **kw: {
                "text": f"{kw.get('extra_product_context', '')}\nDữ liệu tư vấn đã bật",
                "provenance": [],
            },
        ),
    )
    monkeypatch.setattr(
        ai_postcall,
        "call_groq_json",
        lambda **kwargs: (seen.update(kwargs) or {
            "detected_intent": "Quan tâm",
            "reply_script": "Em xin phép làm rõ ạ.",
            "next_question": "Anh quan tâm phần nào ạ?",
        }, "test-groq"),
    )
    transcript = "Khách: đang mở rộng thêm chi nhánh.\n" + ("Thông tin giữa cuộc gọi. " * 130) + "\nKhách: đang cân nhắc chi phí."
    ai_postcall.generate_smart_reply_auto(
        lead_info={},
        transcript=transcript,
        product_context="Bối cảnh sản phẩm",
        provider="auto",
        groq_api_key="test-key",
    )

    assert "đang mở rộng thêm chi nhánh" in seen["user_prompt"]
    assert "đang cân nhắc chi phí" in seen["user_prompt"]
    assert "Dữ liệu tư vấn đã bật" in seen["user_prompt"]


def test_manual_gemini_smart_reply_uses_explicit_provider_and_context(monkeypatch):
    seen = {}
    monkeypatch.setattr(
        ai_postcall,
        "context_service",
        SimpleNamespace(
            build_compiled_prompt_context=lambda extra: f"{extra}\nKịch bản đã cấu hình: hỏi nhu cầu trước",
            build_retrieved_prompt_context=lambda **kw: {
                "text": f"{kw.get('extra_product_context', '')}\nKịch bản đã cấu hình: hỏi nhu cầu trước",
                "provenance": [],
            },
        ),
    )

    def fake_gemini(**kwargs):
        seen.update(kwargs)
        return (
            SmartReplyOutput(
                detected_intent="Cần thêm thông tin",
                reply_script="Em gửi thông tin ngắn gọn để anh tiện xem ạ.",
                next_question="Anh muốn nhận qua email hay tin nhắn ạ?",
            ),
            "test-gemini",
        )

    monkeypatch.setattr(ai_postcall, "_call_gemini_structured", fake_gemini)
    result = ai_postcall.generate_smart_reply_auto(
        lead_info={"Ten_Khach": "Chị Lan"},
        transcript="Khách muốn xem thêm thông tin.",
        product_context="Sản phẩm tư vấn",
        provider="gemini",
        gemini_api_key="test-key",
        groq_api_key="groq-should-not-run",
    )

    assert result.provider_used == "gemini"
    assert "hỏi nhu cầu trước" in seen["user_prompt"]
    assert "Khách muốn xem thêm thông tin" in seen["user_prompt"]
