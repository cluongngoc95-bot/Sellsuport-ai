"""Router Module 4 — Battlecards CRUD + Deepgram STT streaming proxy.

Endpoints (khai báo full path, main.py mount không prefix):
- GET  /api/battlecards        -> list[Battlecard]
- PUT  /api/battlecards        -> validate + lưu data/battlecards.json, trả list đã chuẩn hoá
- POST /api/battlecards/match  -> khớp nhanh từ khóa trên backend (tương thích contract)
- WS   /ws/stt-stream          -> binary audio (MediaRecorder webm/opus) in, JSON {text, is_final} out
- WS   /ws/stt                 -> alias tương thích contract
"""

from __future__ import annotations

import contextlib
import json
from typing import Any

from fastapi import APIRouter, Body, Depends, HTTPException, Query, WebSocket
from pydantic import BaseModel, ConfigDict, ValidationError

from app.core.config import get_settings
from app.routers.data_hub import verify_local_request, verify_local_websocket
from app.services.audio_bridge_service import audio_bridge_service
from app.services.ml_service import ml_service
from app.services.stt_router import (
    MOCK_SCENARIO_TRANSCRIPTS,
    SttTranscribeRequest,
    SttTranscriptResponse,
    execute_hybrid_stt,
)
from app.services.stt_service import (
    BattlecardModel,
    load_battlecards,
    match_battlecards_text,
    run_deepgram_proxy,
    save_battlecards,
    validate_battlecards,
)

router = APIRouter(dependencies=[Depends(verify_local_request)])


class MatchRequest(BaseModel):
    text: str = ""


@router.get("/api/battlecards", response_model=list[BattlecardModel])
async def get_battlecards() -> list[dict[str, Any]]:
    try:
        return await load_battlecards()
    except (ValueError, ValidationError, json.JSONDecodeError) as exc:
        raise HTTPException(status_code=500, detail=f"battlecards.json không hợp lệ: {exc}") from exc


@router.put("/api/battlecards", response_model=list[BattlecardModel])
async def put_battlecards(payload: Any = Body(...)) -> list[dict[str, Any]]:
    raw_list = payload.get("battlecards") if isinstance(payload, dict) and "battlecards" in payload else payload
    try:
        models = validate_battlecards(raw_list)
        saved = await save_battlecards(models)
        ml_service.train_intent_model(saved)
        with contextlib.suppress(Exception):
            from app.rag.pipeline import get_rag_pipeline

            get_rag_pipeline().reindex()
        return saved
    except (ValueError, ValidationError) as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except OSError as exc:
        raise HTTPException(status_code=500, detail=f"Không ghi được battlecards.json: {exc}") from exc


@router.get("/api/stt/modes")
async def get_stt_modes() -> dict[str, Any]:
    """Return available Hybrid STT modes and default configuration."""
    settings = get_settings()
    return {
        "default_mode": settings.stt_default_mode,
        "modes": [
            {
                "id": "browser_webspeech",
                "source": "browser",
                "label": "Browser Web Speech API",
                "requires_hardware": False,
                "description": "Zero-setup browser speech recognition fallback.",
            },
            {
                "id": "local_lightweight",
                "source": "local",
                "label": "Local Lightweight STT",
                "requires_hardware": True,
                "description": "Offline privacy-first local speech recognition via Silero VAD + Faster-Whisper.",
            },
            {
                "id": "mock_transcript",
                "source": "mock",
                "label": "Mock Transcript Demo",
                "requires_hardware": False,
                "description": "Instant demo mode requiring no mic or ADB hardware.",
            },
        ],
        "mock_scenarios": list(MOCK_SCENARIO_TRANSCRIPTS.keys()),
    }


@router.post("/api/stt/transcribe", response_model=SttTranscriptResponse)
async def transcribe_hybrid_stt(req: SttTranscribeRequest) -> SttTranscriptResponse:
    """Standardized 3-mode Hybrid STT endpoint with real-time battlecard matching."""
    cards = await load_battlecards()
    try:
        return execute_hybrid_stt(req, cards)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/api/battlecards/match")
async def post_match_battlecards(req: MatchRequest) -> dict[str, Any]:
    cards = await load_battlecards()
    matched, hits = match_battlecards_text(req.text, cards)
    ml_pred = ml_service.predict_intent(req.text, cards)
    if not matched and ml_pred.get("matched_card"):
        matched = [ml_pred["matched_card"]]
        hits = [f"ML:{ml_pred['predicted_class']} ({int(ml_pred['confidence'] * 100)}%)"]
    return {"matched": matched, "keywords_hit": hits, "ml": ml_pred}


class AudioRouteRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")
    source_target: str | None = None
    monitor_to_headset: bool | None = None
    enable_virtual_mic: bool | None = None
    switch_hfp: bool = True


@router.get("/api/audio/devices")
async def get_audio_devices() -> dict[str, Any]:
    """Liệt kê các nguồn âm thanh Bluetooth HFP / Cáp Type-C USB / Virtual Mic trong PipeWire."""
    return await audio_bridge_service.get_audio_status()


class AudioUnmuteRequest(BaseModel):
    source_id: str | None = None


@router.post("/api/audio/route")
async def route_audio_signal(req: AudioRouteRequest) -> dict[str, Any]:
    """Kích hoạt Bluetooth HFP và định tuyến tín hiệu điện thoại trực tiếp về laptop."""
    res = await audio_bridge_service.configure_route(
        source_target=req.source_target,
        monitor_to_headset=req.monitor_to_headset,
        enable_virtual_mic=req.enable_virtual_mic,
        switch_hfp=req.switch_hfp,
    )
    if not res.get("ok"):
        raise HTTPException(status_code=400, detail=res.get("message", "Không định tuyến được âm thanh"))
    return res


@router.post("/api/audio/unmute")
async def unmute_audio_source(req: AudioUnmuteRequest) -> dict[str, Any]:
    """Bỏ tắt tiếng (unmute) nguồn thu PipeWire chỉ định hoặc nguồn mặc định."""
    res = await audio_bridge_service.unmute_source(source_id=req.source_id)
    if not res.get("ok"):
        raise HTTPException(status_code=400, detail=res.get("message", "Không thể bật tiếng nguồn thu"))
    return res


@router.websocket("/ws/audio-level")
async def audio_level_stream(
    websocket: WebSocket,
    source_id: str | None = Query(default=None),
) -> None:
    """Stream mức âm lượng & phổ tần số trực tiếp từ nguồn thu (không tốn quota STT)."""
    if not await verify_local_websocket(websocket):
        return
    await audio_bridge_service.run_audio_level_monitor(websocket, source_id=source_id)


@router.websocket("/ws/stt-stream")
async def stt_stream(
    websocket: WebSocket,
    engine: str = Query(default="auto"),
) -> None:
    if not await verify_local_websocket(websocket):
        return
    websocket.scope["query_string"] = b"engine=" + engine.encode("utf-8", errors="ignore")
    await run_deepgram_proxy(websocket, None, groq_api_key=None, engine=engine)


@router.websocket("/ws/stt")
async def stt_stream_alias(
    websocket: WebSocket,
    engine: str = Query(default="auto"),
) -> None:
    if not await verify_local_websocket(websocket):
        return
    websocket.scope["query_string"] = b"engine=" + engine.encode("utf-8", errors="ignore")
    await run_deepgram_proxy(websocket, None, groq_api_key=None, engine=engine)


@router.websocket("/ws/stt-direct")
async def stt_direct_stream(
    websocket: WebSocket,
    source_id: str | None = Query(default=None),
    secondary_source_id: str | None = Query(default=None),
    capture_mode: str = Query(default="direct"),
    engine: str = Query(default="auto"),
) -> None:
    """Capture âm thanh trực tiếp từ Bluetooth HFP / Cáp Type-C trên backend và stream STT về UI."""
    if not await verify_local_websocket(websocket):
        return
    await audio_bridge_service.run_direct_stt_stream(
        websocket,
        source_id=source_id,
        secondary_source_id=secondary_source_id,
        capture_mode=capture_mode,
        engine=engine,
        deepgram_key=None,
        groq_key=None,
    )
