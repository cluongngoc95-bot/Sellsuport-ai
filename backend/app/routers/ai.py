from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, File, Form, Header, HTTPException, UploadFile
from pydantic import BaseModel, Field

from app.routers.data_hub import verify_local_request

from app.services.ai_postcall import (
    AiConfigError,
    AiQuotaExceededError,
    AiUpstreamError,
    AiValidationError,
    PostCallStructuredOutput,
    SmartReplyOutput,
    SmartScriptOutput,
    analyze_post_call_auto,
    generate_smart_reply_auto,
    generate_smart_script_auto,
    get_ai_providers_status,
    resolve_gemini_api_key,
    test_gemini_api_key,
    try_resolve_gemini_api_key,
    save_postcall_result,
)
from app.services.battlecard_engine import battlecard_engine
from app.services.ml_service import ml_service
from app.services.stt_service import load_battlecards
from app.services.groq_service import (
    GroqConfigError,
    GroqQuotaExceededError,
    GroqUpstreamError,
    resolve_groq_api_key,
    test_groq_api_key,
    transcribe_audio_groq,
)

router = APIRouter(dependencies=[Depends(verify_local_request)])


class PostCallRequest(BaseModel):
    lead_info: dict[str, Any] = Field(default_factory=dict)
    transcript: str = ""
    manual_notes: str = ""
    product_context: str = ""
    provider: str = "auto"


class SummarizeContractRequest(BaseModel):
    transcript: str = ""
    lead: dict[str, Any] = Field(default_factory=dict)
    product_context: str = ""
    gemini_api_key: str | None = None
    groq_api_key: str | None = None
    manual_notes: str = ""
    provider: str = "auto"


class SmartReplyRequest(BaseModel):
    lead_info: dict[str, Any] = Field(default_factory=dict)
    transcript: str = ""
    manual_notes: str = ""
    product_context: str = ""
    provider: str = "auto"


class SmartScriptRequest(BaseModel):
    lead_info: dict[str, Any] = Field(default_factory=dict)
    scenario: str = "cold"
    product_context: str = ""
    provider: str = "auto"


class TestKeyRequest(BaseModel):
    gemini_api_key: str | None = None
    groq_api_key: str | None = None


class BattlecardEventRequest(BaseModel):
    text: str = ""
    speaker: str | None = None
    manual: bool = False
    card_id: str | None = None


def _raise_http_error(exc: Exception) -> HTTPException:
    if isinstance(exc, (AiConfigError, GroqConfigError, AiValidationError)):
        return HTTPException(status_code=400, detail=str(exc))
    if isinstance(exc, (AiQuotaExceededError, GroqQuotaExceededError)):
        return HTTPException(status_code=429, detail=str(exc))
    if isinstance(exc, (AiUpstreamError, GroqUpstreamError)):
        return HTTPException(status_code=502, detail=str(exc))
    return HTTPException(status_code=500, detail=f"Lỗi xử lý AI: {exc}")


@router.get("/api/ai/providers")
async def ai_providers_status() -> dict[str, Any]:
    """Return non-secret status of backend AI provider configurations."""
    return get_ai_providers_status()


@router.post("/api/ai/post-call", response_model=PostCallStructuredOutput)
def post_call_summary(
    payload: PostCallRequest,
    x_gemini_api_key: str | None = Header(default=None, alias="X-Gemini-Api-Key"),
    x_groq_api_key: str | None = Header(default=None, alias="X-Groq-Api-Key"),
    x_ai_provider: str | None = Header(default=None, alias="X-Ai-Provider"),
) -> PostCallStructuredOutput:
    """Analyze call transcript & notes using Gemini Flash or Groq (auto/fallback)."""
    try:
        gemini_key = try_resolve_gemini_api_key(header_key=x_gemini_api_key)
        groq_key = resolve_groq_api_key(header_key=x_groq_api_key)
        provider = x_ai_provider or payload.provider or "auto"
        result = analyze_post_call_auto(
            lead_info=payload.lead_info,
            transcript=payload.transcript,
            manual_notes=payload.manual_notes,
            product_context=payload.product_context,
            provider=provider,
            gemini_api_key=gemini_key,
            groq_api_key=groq_key,
        )
        save_postcall_result(result, payload.lead_info)
        return result
    except Exception as exc:
        raise _raise_http_error(exc) from exc


@router.post("/api/ai/battlecard-event")
async def battlecard_event(payload: BattlecardEventRequest) -> dict[str, Any]:
    """Evaluate one labeled transcript segment through keyword then local ML."""
    cards = await load_battlecards()
    result = battlecard_engine.evaluate(payload.model_dump(), cards)
    if payload.speaker == "customer" and payload.text.strip():
        result["sentiment"] = ml_service.predict_sentiment(payload.text)
    return result


@router.post("/api/ai/summarize")
def summarize_contract(
    payload: SummarizeContractRequest,
    x_gemini_api_key: str | None = Header(default=None, alias="X-Gemini-Api-Key"),
    x_groq_api_key: str | None = Header(default=None, alias="X-Groq-Api-Key"),
    x_ai_provider: str | None = Header(default=None, alias="X-Ai-Provider"),
) -> dict[str, Any]:
    """Contract-compatible alias returning AiPostCallResult fields."""
    try:
        gemini_key = try_resolve_gemini_api_key(
            header_key=x_gemini_api_key,
            body_key=payload.gemini_api_key,
        )
        groq_key = resolve_groq_api_key(
            header_key=x_groq_api_key,
            body_key=payload.groq_api_key,
        )
        provider = x_ai_provider or payload.provider or "auto"
        result = analyze_post_call_auto(
            lead_info=payload.lead,
            transcript=payload.transcript,
            manual_notes=payload.manual_notes,
            product_context=payload.product_context,
            provider=provider,
            gemini_api_key=gemini_key,
            groq_api_key=groq_key,
        )
        return {
            "status": result.suggested_status,
            "note": result.concise_note,
            "summary": result.call_feedback,
            "next_action": result.followup_message,
            "suggested_status": result.suggested_status,
            "concise_note": result.concise_note,
            "followup_message": result.followup_message,
            "call_feedback": result.call_feedback,
            "provider_used": result.provider_used,
            "model_used": result.model_used,
        }
    except Exception as exc:
        raise _raise_http_error(exc) from exc


@router.post("/api/ai/smart-reply", response_model=SmartReplyOutput)
def smart_reply_endpoint(
    payload: SmartReplyRequest,
    x_gemini_api_key: str | None = Header(default=None, alias="X-Gemini-Api-Key"),
    x_groq_api_key: str | None = Header(default=None, alias="X-Groq-Api-Key"),
    x_ai_provider: str | None = Header(default=None, alias="X-Ai-Provider"),
) -> SmartReplyOutput:
    """Fast live objection handling & next-line suggestion powered by Groq/Gemini."""
    try:
        gemini_key = try_resolve_gemini_api_key(header_key=x_gemini_api_key)
        groq_key = resolve_groq_api_key(header_key=x_groq_api_key)
        provider = x_ai_provider or payload.provider or "auto"
        return generate_smart_reply_auto(
            lead_info=payload.lead_info,
            transcript=payload.transcript,
            manual_notes=payload.manual_notes,
            product_context=payload.product_context,
            provider=provider,
            gemini_api_key=gemini_key,
            groq_api_key=groq_key,
        )
    except Exception as exc:
        raise _raise_http_error(exc) from exc


@router.post("/api/ai/smart-script", response_model=SmartScriptOutput)
def smart_script_endpoint(
    payload: SmartScriptRequest,
    x_gemini_api_key: str | None = Header(default=None, alias="X-Gemini-Api-Key"),
    x_groq_api_key: str | None = Header(default=None, alias="X-Groq-Api-Key"),
    x_ai_provider: str | None = Header(default=None, alias="X-Ai-Provider"),
) -> SmartScriptOutput:
    """Generate personalized calling script for the active lead via Groq/Gemini."""
    try:
        gemini_key = try_resolve_gemini_api_key(header_key=x_gemini_api_key)
        groq_key = resolve_groq_api_key(header_key=x_groq_api_key)
        provider = x_ai_provider or payload.provider or "auto"
        return generate_smart_script_auto(
            lead_info=payload.lead_info,
            scenario=payload.scenario,
            product_context=payload.product_context,
            provider=provider,
            gemini_api_key=gemini_key,
            groq_api_key=groq_key,
        )
    except Exception as exc:
        raise _raise_http_error(exc) from exc


@router.post("/api/ai/transcribe")
async def transcribe_audio_endpoint(
    file: UploadFile = File(...),
    language: str = Form(default="vi"),
    x_groq_api_key: str | None = Header(default=None, alias="X-Groq-Api-Key"),
) -> dict[str, Any]:
    """Transcribe an uploaded audio snippet using Groq Whisper (whisper-large-v3-turbo)."""
    try:
        groq_key = resolve_groq_api_key(header_key=x_groq_api_key)
        if not groq_key:
            raise AiConfigError(
                "Thiếu Groq API Key để dùng Whisper STT. Vui lòng nhập Groq API Key trong Cài đặt hoặc .env."
            )
        content = await file.read()
        if not content:
            raise AiValidationError("File âm thanh bị rỗng.")
        return transcribe_audio_groq(
            api_key=groq_key,
            filename=file.filename or "audio.webm",
            audio_bytes=content,
            content_type=file.content_type or "audio/webm",
            language=language,
        )
    except Exception as exc:
        raise _raise_http_error(exc) from exc


@router.post("/api/ai/test-key")
def test_key_endpoint(
    payload: TestKeyRequest | None = None,
    x_gemini_api_key: str | None = Header(default=None, alias="X-Gemini-Api-Key"),
) -> dict[str, Any]:
    """Validate Gemini API key from header, body, or .env."""
    try:
        api_key = resolve_gemini_api_key(
            header_key=x_gemini_api_key,
            body_key=payload.gemini_api_key if payload else None,
        )
        return test_gemini_api_key(api_key)
    except Exception as exc:
        raise _raise_http_error(exc) from exc


@router.post("/api/ai/test-groq-key")
def test_groq_key_endpoint(
    payload: TestKeyRequest | None = None,
    x_groq_api_key: str | None = Header(default=None, alias="X-Groq-Api-Key"),
) -> dict[str, Any]:
    """Validate Groq API key from header, body, or .env."""
    try:
        groq_key = resolve_groq_api_key(
            header_key=x_groq_api_key,
            body_key=payload.groq_api_key if payload else None,
        )
        if not groq_key:
            raise AiConfigError(
                "Thiếu Groq API Key. Vui lòng nhập Groq API Key hoặc cấu hình GROQ_API_KEY trong backend/.env."
            )
        return test_groq_api_key(groq_key)
    except Exception as exc:
        raise _raise_http_error(exc) from exc
