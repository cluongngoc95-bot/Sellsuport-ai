"""Provider selection and standardized Hybrid STT contract."""

from __future__ import annotations

import asyncio
import base64
import io
import logging
import time
import wave
from typing import Any, Literal

import requests
from pydantic import BaseModel, Field

logger = logging.getLogger("telesale.stt_router")

SttMode = Literal["browser_webspeech", "local_lightweight", "mock_transcript"]
SttSource = Literal["browser", "local", "mock"]

MOCK_SCENARIO_TRANSCRIPTS: dict[str, str] = {
    "gia_cao": "Đội bên anh có 15 bạn sale nhưng chi phí gói này hơi cao so với ngân sách quý này bên anh.",
    "dang_dung_ben_khac": "Hiện tại bên chị đang dùng phần mềm của đơn vị khác ổn định rồi em.",
    "bao_mat_du_lieu": "Bên anh làm tài chính nên lo ngại bảo mật dữ liệu khách hàng khi kết nối hệ thống ngoài.",
    "dang_ban": "Anh đang họp dở với đối tác, có gì sáng mai 9h30 gọi lại cho anh nhé.",
    "gui_tai_lieu": "Em cứ gửi tài liệu và bảng giá qua email để anh tham khảo trước.",
    "khong_nhu_cau": "Hiện tại công ty anh chưa có nhu cầu triển khai thêm giải pháp mới.",
    "thoi_gian_trien_khai": "Triển khai hệ thống mới mất bao lâu, đội ngũ 20 nhân sự có phải đào tạo lại nhiều không?",
    "tu_choi_thang": "Thôi bên anh không quan tâm đâu, đừng gọi lại nữa nhé.",
    "hoi_y_kien_sep": "Cái này anh thấy cũng ổn nhưng phải hỏi ý kiến sếp và trình ban giám đốc duyệt ngân sách đã em ạ.",
    "ngai_thao_tac": "Sợ mấy bạn nhân viên ngại dùng vì rườm rà, các bạn sale bên chị lười nhập liệu lắm.",
    "do_chinh_xac_giong_noi": "Đội anh gọi điện ngoài đường và có giọng miền trung, miền nam thì Bluetooth nghe có bị trễ hay nhận nhầm chữ không?",
    "dung_thu_poc": "Nghe ổn đấy, bên em có cho team anh 8 bạn sale test thử PoC một tuần trên dữ liệu thật trước không?",
    "tich_hop_he_thong": "Bên anh có tổng đài sẵn và đang quản lý khách trên file Excel, liệu có đồng bộ dữ liệu sang CRM được không?",
    "quy_mo_nho_dac_thu": "Team bên chị quy mô nhỏ chỉ có 5 bạn làm ngành bất động sản đặc thù thì gói này có phù hợp không em?",
    "hoan_sang_thang_sau": "Cuối tháng này bên anh mới hết hợp đồng cũ, để sang tháng sau rồi anh cân nhắc triển khai tiếp nhé.",
    "chot_lich_demo": "Nghe hợp lý đấy, chiều mai hoặc sáng thứ năm em đặt lịch Demo 15 phút cho anh và trưởng phòng xem chi tiết nhé.",
}


class SttTranscribeRequest(BaseModel):
    """Pydantic v2 contract for Hybrid STT endpoint requests."""

    mode: SttMode = "mock_transcript"
    transcript_text: str = Field(default="", max_length=4000)
    scenario: str = Field(default="gia_cao", max_length=64)
    audio_base64: str | None = Field(default=None, max_length=8_000_000)
    sample_rate: int = Field(default=16000, ge=8000, le=48000)


class SttTranscriptResponse(BaseModel):
    """Enforced Hybrid STT fallback response schema."""

    transcript: str
    source: SttSource
    latency_ms: float = Field(ge=0.0)
    battlecard_triggered: dict[str, Any] | None = None


def cuda_available() -> bool:
    try:
        import ctranslate2

        return ctranslate2.get_cuda_device_count() > 0
    except Exception:
        return False


def choose_provider(
    requested: str = "auto",
    *,
    groq_configured: bool = False,
    deepgram_configured: bool = False,
    live: bool = True,
) -> tuple[str, str]:
    mode = (requested or "auto").strip().lower()
    gpu = cuda_available()
    local_ready = False
    try:
        from app.services.local_asr_service import is_available as local_asr_available

        local_ready = bool(local_asr_available())
    except Exception:
        local_ready = False
    if mode in {"local", "pho-whisper", "whisper", "local_lightweight"}:
        return "pho-whisper", "explicit local selection"
    if mode == "groq":
        return ("groq", "explicit selection") if groq_configured else ("none", "Groq is not configured")
    if mode == "deepgram":
        return ("deepgram", "explicit selection") if deepgram_configured else ("none", "Deepgram is not configured")
    if gpu and local_ready:
        return "pho-whisper", "CUDA available; local faster-whisper"
    if live and deepgram_configured:
        return "deepgram", "CPU fallback; configured low-latency provider"
    if live and groq_configured:
        return "groq", "CPU fallback; configured low-latency provider"
    return "pho-whisper", "CPU int8 offline fallback"


def _wav(pcm: bytes, sample_rate: int = 16000) -> bytes:
    buff = io.BytesIO()
    with wave.open(buff, "wb") as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(sample_rate)
        out.writeframes(pcm)
    return buff.getvalue()


def transcribe(pcm: bytes, provider: str = "auto", *, sample_rate: int = 16000) -> dict[str, Any]:
    start = time.perf_counter()
    from app.services.audio_bridge_service import pcm16_to_wav_bytes

    if provider in {"auto", "pho-whisper", "local", "local_lightweight"}:
        from app.services.local_asr_service import transcribe_pcm16

        result = transcribe_pcm16(pcm, sample_rate)
        used = "pho-whisper"
    elif provider == "groq":
        from app.services.groq_service import resolve_groq_api_key, transcribe_audio_groq

        key = resolve_groq_api_key()
        if not key:
            raise RuntimeError("Groq chưa được cấu hình trong môi trường backend")
        result = transcribe_audio_groq(
            api_key=key,
            filename="speech.wav",
            audio_bytes=pcm16_to_wav_bytes(pcm, sample_rate=sample_rate, clean_dc=True),
            content_type="audio/wav",
            language="vi",
        )
        used = "groq"
    elif provider == "deepgram":
        from app.services.stt_service import resolve_deepgram_key

        key = resolve_deepgram_key(None)
        if not key:
            raise RuntimeError("Deepgram chưa được cấu hình trong môi trường backend")
        response = requests.post(
            "https://api.deepgram.com/v1/listen?model=nova-2&language=vi&encoding=linear16&sample_rate=16000&channels=1&smart_format=true",
            headers={"Authorization": f"Token {key}", "Content-Type": "audio/wav"},
            data=pcm16_to_wav_bytes(pcm, sample_rate=sample_rate, clean_dc=True),
            timeout=20,
        )
        response.raise_for_status()
        payload = response.json()
        text = (((payload.get("results") or {}).get("channels") or [{}])[0].get("alternatives") or [{}])[0].get(
            "transcript", ""
        )
        result = {"text": text}
        used = "deepgram"
    else:
        raise RuntimeError(f"Provider không hỗ trợ trong PCM router: {provider}")
    return {
        **result,
        "provider": result.get("provider", used),
        "latency_ms": round((time.perf_counter() - start) * 1000, 1),
    }


async def transcribe_async(pcm: bytes, provider: str = "auto", *, sample_rate: int = 16000) -> dict[str, Any]:
    return await asyncio.to_thread(transcribe, pcm, provider, sample_rate=sample_rate)


def _match_battlecard_for_transcript(transcript: str, cards: list[dict[str, Any]]) -> dict[str, Any] | None:
    """Match transcript against battlecards via keyword matcher, ML intent, and Hybrid RAG."""
    clean = (transcript or "").strip()
    if not clean or not cards:
        return None

    from app.services.ml_service import ml_service
    from app.services.stt_service import match_battlecards_text

    matched, hits = match_battlecards_text(clean, cards)
    if matched:
        return {**matched[0], "matched_keywords": hits, "match_stage": "keyword"}

    ml_pred = ml_service.predict_intent(clean, cards, threshold=0.35)
    if ml_pred.get("matched_card"):
        return {
            **ml_pred["matched_card"],
            "confidence": ml_pred.get("confidence", 0.0),
            "match_stage": "ml",
        }

    try:
        from app.services.rag_engine import HybridRagEngine

        engine = HybridRagEngine(offline=True)
        engine.index_battlecards(cards)
        results = engine.search(clean, top_k=1, min_score=0.18)
        if results:
            top = results[0]
            card = next((c for c in cards if c.get("id") == top.doc_id), None)
            if card:
                return {**card, "rag_score": round(top.score, 4), "match_stage": "hybrid_rag"}
    except Exception as exc:
        logger.debug("Hybrid RAG battlecard fallback skipped: %s", exc)
    return None


def execute_hybrid_stt(
    req: SttTranscribeRequest,
    cards: list[dict[str, Any]],
) -> SttTranscriptResponse:
    """Execute one of the 3 standardized Hybrid STT modes and return the enforced schema."""
    started = time.perf_counter()

    if req.mode == "mock_transcript":
        transcript = (req.transcript_text or "").strip() or MOCK_SCENARIO_TRANSCRIPTS.get(
            req.scenario,
            MOCK_SCENARIO_TRANSCRIPTS["gia_cao"],
        )
        source: SttSource = "mock"
    elif req.mode == "browser_webspeech":
        transcript = (req.transcript_text or "").strip()
        source = "browser"
    elif req.mode == "local_lightweight":
        source = "local"
        transcript = (req.transcript_text or "").strip()
        if req.audio_base64:
            from app.services.local_asr_service import is_available as local_asr_available
            from app.services.local_asr_service import transcribe_pcm16

            pcm = base64.b64decode(req.audio_base64)
            if local_asr_available():
                res = transcribe_pcm16(pcm, sample_rate=req.sample_rate)
                transcript = str(res.get("text") or "").strip() or transcript
            elif not transcript:
                transcript = ""
    else:
        raise ValueError(f"Unsupported STT mode: {req.mode}")

    battlecard = _match_battlecard_for_transcript(transcript, cards)
    elapsed_ms = round((time.perf_counter() - started) * 1000, 2)
    return SttTranscriptResponse(
        transcript=transcript,
        source=source,
        latency_ms=elapsed_ms,
        battlecard_triggered=battlecard,
    )
