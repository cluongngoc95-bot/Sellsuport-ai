"""Module 4 — Real-time STT (Deepgram proxy) & Battlecards persistence.

- Battlecards CRUD: đọc/ghi an toàn `data/battlecards.json` (validate schema bằng Pydantic,
  ghi nguyên tử qua file tạm + os.replace, khoá asyncio để tránh ghi chồng).
- Deepgram streaming proxy: trình duyệt -> (binary audio) -> backend -> Deepgram Nova-2,
  Deepgram -> backend -> trình duyệt dưới dạng JSON `{ "text": str, "is_final": bool }`.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import os
import re
import tempfile
import time
from pathlib import Path
from typing import Any

from fastapi import WebSocket
from pydantic import BaseModel, Field, field_validator
from starlette.websockets import WebSocketState

logger = logging.getLogger("telesale.stt")

# ---------------------------------------------------------------------------
# Battlecards persistence
# ---------------------------------------------------------------------------

_BACKEND_DIR = Path(__file__).resolve().parents[2]
_DEFAULT_DATA_DIR = _BACKEND_DIR.parent / "data"
_ID_RE = re.compile(r"^[a-z0-9_\-]{1,64}$")
_file_lock = asyncio.Lock()


def get_data_dir() -> Path:
    """Resolve DATA_DIR (env). Relative paths are resolved against the backend folder."""
    raw = os.getenv("DATA_DIR", "").strip()
    if not raw:
        return _DEFAULT_DATA_DIR
    path = Path(raw)
    if not path.is_absolute():
        path = (_BACKEND_DIR / path).resolve()
    return path


def get_battlecards_path() -> Path:
    """Resolve battlecards path from BATTLECARDS_PATH / DATA_DIR, defaulting to data/mock_kb/battlecards.json."""
    explicit = os.getenv("BATTLECARDS_PATH", "").strip()
    if explicit:
        p = Path(explicit)
        return p if p.is_absolute() else (_BACKEND_DIR.parent / p).resolve()
    data_dir = get_data_dir()
    mock_kb_path = data_dir / "mock_kb" / "battlecards.json"
    legacy_path = data_dir / "battlecards.json"
    if os.getenv("DATA_DIR", "").strip() and legacy_path.exists() and not mock_kb_path.exists():
        return legacy_path
    return mock_kb_path


def _clean_str_list(values: list[str], field: str, min_items: int, max_items: int) -> list[str]:
    cleaned: list[str] = []
    seen: set[str] = set()
    for value in values:
        item = " ".join(str(value).split())
        key = item.lower()
        if item and key not in seen:
            seen.add(key)
            cleaned.append(item)
    if len(cleaned) < min_items:
        raise ValueError(f"{field} cần ít nhất {min_items} mục không rỗng")
    if len(cleaned) > max_items:
        raise ValueError(f"{field} tối đa {max_items} mục")
    return cleaned


class BattlecardModel(BaseModel):
    """Khớp interface `Battlecard` trong frontend/src/types/contract.ts."""

    id: str = Field(min_length=1, max_length=64)
    title: str = Field(min_length=1, max_length=120)
    color: str = Field(default="blue", min_length=1, max_length=32)
    keywords: list[str]
    bullet_points: list[str]
    next_question: str = Field(default="", max_length=500)

    @field_validator("id")
    @classmethod
    def _validate_id(cls, v: str) -> str:
        v = v.strip().lower()
        if not _ID_RE.match(v):
            raise ValueError("id chỉ gồm a-z, 0-9, '_' hoặc '-' (tối đa 64 ký tự)")
        return v

    @field_validator("title", "color", "next_question")
    @classmethod
    def _strip(cls, v: str) -> str:
        return " ".join(v.split())

    @field_validator("keywords")
    @classmethod
    def _validate_keywords(cls, v: list[str]) -> list[str]:
        return _clean_str_list(v, "keywords", 1, 50)

    @field_validator("bullet_points")
    @classmethod
    def _validate_bullets(cls, v: list[str]) -> list[str]:
        return _clean_str_list(v, "bullet_points", 1, 5)


def validate_battlecards(raw: Any) -> list[BattlecardModel]:
    if not isinstance(raw, list):
        raise ValueError("Danh sách battlecards phải là một mảng JSON")
    cards = [c if isinstance(c, BattlecardModel) else BattlecardModel.model_validate(c) for c in raw]
    ids = [c.id for c in cards]
    dupes = sorted({i for i in ids if ids.count(i) > 1})
    if dupes:
        raise ValueError(f"Trùng id battlecard: {', '.join(dupes)}")
    return cards


_BATTLECARDS_TEMP_OVERRIDE = Path(tempfile.gettempdir()) / "vietnamese_voice_rag_battlecards.json"


async def load_battlecards() -> list[dict[str, Any]]:
    primary_path = get_battlecards_path()
    path = _BATTLECARDS_TEMP_OVERRIDE if _BATTLECARDS_TEMP_OVERRIDE.exists() else primary_path
    if not path.exists():
        return []
    async with _file_lock:
        text = await asyncio.to_thread(path.read_text, "utf-8")
    raw = json.loads(text or "[]")
    return [c.model_dump() for c in validate_battlecards(raw)]


def _atomic_write(path: Path, payload: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".battlecards.", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(payload)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
    except BaseException:
        with contextlib.suppress(FileNotFoundError):
            os.unlink(tmp)
        raise


async def save_battlecards(cards: list[BattlecardModel]) -> list[dict[str, Any]]:
    validated = validate_battlecards(cards)
    data = [c.model_dump() for c in validated]
    payload = json.dumps(data, ensure_ascii=False, indent=2) + "\n"
    target = get_battlecards_path()
    async with _file_lock:
        try:
            await asyncio.to_thread(_atomic_write, target, payload)
            if _BATTLECARDS_TEMP_OVERRIDE.exists():
                with contextlib.suppress(OSError):
                    _BATTLECARDS_TEMP_OVERRIDE.unlink()
        except OSError as exc:
            logger.warning(
                "Battlecards path '%s' not writable (%s); saving to temp override '%s'.",
                target,
                exc,
                _BATTLECARDS_TEMP_OVERRIDE,
            )
            await asyncio.to_thread(_atomic_write, _BATTLECARDS_TEMP_OVERRIDE, payload)
    return data


# ---------------------------------------------------------------------------
# Backend keyword matching helper (hỗ trợ POST /api/battlecards/match)
# ---------------------------------------------------------------------------

import unicodedata


def _strip_vi(text: str) -> str:
    nfd = unicodedata.normalize("NFD", text.lower())
    no_marks = "".join(ch for ch in nfd if unicodedata.category(ch) != "Mn")
    return unicodedata.normalize("NFC", no_marks.replace("đ", "d"))


def match_battlecards_text(text: str, cards: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], list[str]]:
    norm = " ".join(re.findall(r"\w+", _strip_vi(text)))
    norm_padded = f" {norm} "
    matched: list[dict[str, Any]] = []
    hits: list[str] = []
    for card in cards:
        card_hit = False
        for kw in card.get("keywords", []):
            kw_norm = " ".join(re.findall(r"\w+", _strip_vi(str(kw))))
            if kw_norm and f" {kw_norm} " in norm_padded:
                hits.append(str(kw))
                card_hit = True
        if card_hit:
            matched.append(card)
    return matched, hits


# ---------------------------------------------------------------------------
# Deepgram streaming proxy
# ---------------------------------------------------------------------------

DEEPGRAM_LISTEN_URL = (
    "wss://api.deepgram.com/v1/listen?model=nova-2&language=vi"
    "&interim_results=true&smart_format=true&endpointing=300"
)
KEEPALIVE_INTERVAL_S = 5.0  # Deepgram đóng stream nếu >10s không có audio/KeepAlive
FLUSH_TIMEOUT_S = 3.0  # chờ Deepgram trả nốt kết quả final sau CloseStream


def get_deepgram_url() -> str:
    # Cho phép override (test với fake server cục bộ); mặc định Nova-2 tiếng Việt.
    return os.getenv("DEEPGRAM_WS_URL", "").strip() or DEEPGRAM_LISTEN_URL


def resolve_deepgram_key(query_key: str | None) -> str:
    raw = (query_key or "").strip() or os.getenv("DEEPGRAM_API_KEY", "").strip()
    if raw.lower().startswith("your_") and raw.lower().endswith("_here"):
        return ""
    return raw


async def _safe_send_json(ws: WebSocket, payload: dict[str, Any]) -> bool:
    if ws.client_state != WebSocketState.CONNECTED or ws.application_state != WebSocketState.CONNECTED:
        return False
    try:
        await ws.send_json(payload)
        return True
    except Exception:  # client đã ngắt
        return False


async def _safe_close(ws: WebSocket, code: int = 1000, reason: str = "") -> None:
    if ws.application_state == WebSocketState.DISCONNECTED:
        return
    with contextlib.suppress(Exception):
        await ws.close(code=code, reason=reason[:120])


def _extract_transcript(message: dict[str, Any]) -> tuple[str, bool] | None:
    if message.get("type", "Results") != "Results":
        return None
    alternatives = (message.get("channel") or {}).get("alternatives") or []
    if not alternatives:
        return None
    text = str(alternatives[0].get("transcript") or "").strip()
    if not text:
        return None
    return text, bool(message.get("is_final"))


async def _run_pcm_stream(client: WebSocket, groq_key: str | None, engine: str = "groq") -> None:
    """Local Silero VAD first; transcribe speech-only PCM locally or through Groq."""
    from collections import deque

    from app.services.audio_bridge_service import (
        audio_bridge_service,
        compute_pcm16_peak,
        compute_pcm16_rms,
        compute_pcm16_spectrum,
        pcm16_to_wav_bytes,
        rms_to_meter_level,
    )
    from app.services.local_vad import FRAME_BYTES as VAD_FRAME_BYTES, create_vad_stream
    from app.services.vad_service import _prepare_vad_frame

    with contextlib.suppress(Exception):
        await audio_bridge_service.restore_laptop_mic_default()

    if engine == "groq":
        from app.services.groq_service import transcribe_audio_groq
    else:
        from app.services.local_asr_service import transcribe_pcm16

    await _safe_send_json(client, {"type": "ready", "mode": engine, "engine": engine})
    if engine == "pho-whisper":
        from app.services.local_asr_service import warmup

        # Start loading the 5.8 GB model while VAD listens for the first utterance.
        asyncio.create_task(asyncio.to_thread(warmup), name="phowhisper-warmup")

    sample_rate = 16000
    bytes_per_sec = sample_rate * 2
    chunk_queue: asyncio.Queue[bytes | None] = asyncio.Queue(maxsize=12)

    async def transcriber_worker() -> None:
        while True:
            pcm_blob = await chunk_queue.get()
            try:
                if pcm_blob is None:
                    return
                if len(pcm_blob) < int(bytes_per_sec * 0.2):
                    continue
                if engine == "groq":
                    wav_bytes = pcm16_to_wav_bytes(pcm_blob, sample_rate=sample_rate, clean_dc=True)
                    res = await asyncio.to_thread(
                        transcribe_audio_groq,
                        api_key=groq_key,
                        filename="mic.wav",
                        audio_bytes=wav_bytes,
                        content_type="audio/wav",
                        language="vi",
                    )
                else:
                    res = await asyncio.to_thread(transcribe_pcm16, pcm_blob, sample_rate)
                text = str(res.get("text") or "").strip()
                if text:
                    await _safe_send_json(
                        client,
                        {"text": text, "is_final": True, "engine": engine},
                    )
            except Exception as exc:
                err_low = str(exc).lower()
                if engine == "groq" and ("429" in err_low or "rate limit" in err_low) and pcm_blob is not None:
                    await asyncio.sleep(1.2)
                    with contextlib.suppress(Exception):
                        wav_bytes = pcm16_to_wav_bytes(pcm_blob, sample_rate=sample_rate, clean_dc=True)
                        retry_res = await asyncio.to_thread(
                            transcribe_audio_groq,
                            api_key=groq_key,
                            filename="mic.wav",
                            audio_bytes=wav_bytes,
                            content_type="audio/wav",
                            language="vi",
                        )
                        retry_txt = str(retry_res.get("text") or "").strip()
                        if retry_txt:
                            await _safe_send_json(
                                client,
                                {"text": retry_txt, "is_final": True, "engine": engine},
                            )
                            continue
                logger.warning("%s browser STT chunk failed: %s", engine, exc)
                await _safe_send_json(
                    client,
                    {"type": "error", "message": f"Lỗi {engine} STT: {exc}"},
                )
            finally:
                chunk_queue.task_done()

    def _enqueue_speech(buf: bytearray) -> None:
        if len(buf) < int(bytes_per_sec * 0.2):
            return
        blob = bytes(buf)
        if chunk_queue.full():
            with contextlib.suppress(asyncio.QueueEmpty):
                chunk_queue.get_nowait()
                chunk_queue.task_done()
        with contextlib.suppress(asyncio.QueueFull):
            chunk_queue.put_nowait(blob)

    worker = asyncio.create_task(transcriber_worker(), name="stt-groq-browser")
    noise_floor = 45.0
    speaking = False
    silence_dur_s = 0.0
    speech_dur_s = 0.0
    speech_buf = bytearray()
    pre_roll: deque[bytes] = deque(maxlen=4)
    last_meter_at = 0.0
    first_chunk = True
    vad_buffer = bytearray()
    vad_stream = create_vad_stream(threshold=0.28)

    try:
        while True:
            msg = await client.receive()
            if msg["type"] == "websocket.disconnect":
                break
            chunk = msg.get("bytes")
            if chunk:
                if first_chunk:
                    first_chunk = False
                    # Bỏ qua frame đầu dễ có pop phần cứng khi mở mic
                    continue
                rms = compute_pcm16_rms(chunk)
                peak = compute_pcm16_peak(chunk)
                level = rms_to_meter_level(rms)
                bands = compute_pcm16_spectrum(chunk, num_bars=16)
                vad_buffer.extend(chunk)

                while len(vad_buffer) >= VAD_FRAME_BYTES:
                    vad_frame = bytes(vad_buffer[:VAD_FRAME_BYTES])
                    del vad_buffer[:VAD_FRAME_BYTES]
                    frame_rms = compute_pcm16_rms(vad_frame)
                    if vad_stream is not None:
                        vad_in = _prepare_vad_frame(vad_frame)
                        is_voice = vad_stream.is_speech(vad_in) or frame_rms >= max(
                            115.0, min(650.0, noise_floor * 2.0)
                        )
                        if not speaking and not is_voice:
                            noise_floor = max(
                                18.0,
                                min(340.0, noise_floor * 0.92 + min(frame_rms, 340.0) * 0.08),
                            )
                    else:
                        if not speaking:
                            noise_floor = max(
                                18.0,
                                min(500.0, noise_floor * 0.85 + min(frame_rms, 500.0) * 0.15),
                            )
                        threshold = max(60.0, min(650.0, noise_floor * 1.75))
                        is_voice = frame_rms >= threshold

                    frame_s = VAD_FRAME_BYTES / float(bytes_per_sec)
                    if is_voice:
                        if not speaking:
                            speaking = True
                            speech_buf.clear()
                            for pre in pre_roll:
                                speech_buf.extend(pre)
                            speech_dur_s = len(speech_buf) / float(bytes_per_sec)
                        speech_buf.extend(vad_frame)
                        speech_dur_s += frame_s
                        silence_dur_s = 0.0
                        if speech_dur_s >= 4.0:
                            await _safe_send_json(client, {"type": "vad", "status": "transcribing"})
                            _enqueue_speech(speech_buf)
                            speech_buf.clear()
                            speech_dur_s = 0.0
                            speaking = False
                    elif speaking:
                        speech_buf.extend(vad_frame)
                        speech_dur_s += frame_s
                        silence_dur_s += frame_s
                        if silence_dur_s >= 0.45:
                            if speech_dur_s >= 0.25:
                                await _safe_send_json(client, {"type": "vad", "status": "transcribing"})
                                _enqueue_speech(speech_buf)
                            speech_buf.clear()
                            speech_dur_s = 0.0
                            silence_dur_s = 0.0
                            speaking = False
                    else:
                        pre_roll.append(vad_frame)

                now = time.monotonic()
                if now - last_meter_at >= 0.065:
                    last_meter_at = now
                    await _safe_send_json(
                        client,
                        {
                            "type": "level",
                            "level": int(level),
                            "peak": rms_to_meter_level(peak),
                            "rms": round(rms, 1),
                            "speaking": speaking,
                            "bands": bands,
                        },
                    )
                continue

            text_msg = msg.get("text")
            if text_msg:
                with contextlib.suppress(ValueError):
                    control = json.loads(text_msg)
                    if str(control.get("type", "")).lower() in ("stop", "closestream"):
                        break

        if speech_buf and speech_dur_s >= 0.2:
            await _safe_send_json(client, {"type": "vad", "status": "transcribing"})
            _enqueue_speech(speech_buf)
            speech_buf.clear()

        with contextlib.suppress(asyncio.TimeoutError, Exception):
            await asyncio.wait_for(chunk_queue.join(), timeout=8.0)
    except Exception as exc:
        logger.debug("Groq browser STT stream ended: %s", exc)
    finally:
        with contextlib.suppress(asyncio.QueueFull):
            chunk_queue.put_nowait(None)
        worker.cancel()
        await asyncio.gather(worker, return_exceptions=True)
        await _safe_close(client, 1000, "stt stream closed")


async def run_deepgram_proxy(
    client: WebSocket,
    api_key: str | None,
    groq_api_key: str | None = None,
    engine: str = "auto",
) -> None:
    """Stream browser audio to local PhoWhisper, Deepgram, or Groq."""
    from websockets.asyncio.client import connect
    from websockets.exceptions import ConnectionClosed, InvalidStatus

    from app.services.groq_service import resolve_groq_api_key

    await client.accept()
    engine_mode = (engine or "auto").strip().lower()
    from app.services.local_asr_service import is_available as local_asr_available

    local_available = local_asr_available()
    if engine_mode in ("local", "pho-whisper"):
        if not local_available:
            await _safe_send_json(client, {"type": "error", "message": "PhoWhisper chưa được cài đầy đủ trên máy này."})
            await _safe_close(client, 1008, "local model unavailable")
            return
        await _run_pcm_stream(client, None, "pho-whisper")
        return
    key = "" if engine_mode == "groq" else resolve_deepgram_key(api_key)
    if not key:
        qp_groq = groq_api_key or (client.query_params.get("groq_api_key") if hasattr(client, "query_params") else None)
        groq_key = resolve_groq_api_key(body_key=qp_groq)
        if groq_key and engine_mode != "deepgram":
            await _run_pcm_stream(client, groq_key, "groq")
            return
        if engine_mode == "auto" and local_available:
            await _run_pcm_stream(client, None, "pho-whisper")
            return
        await _safe_send_json(client, {
            "type": "error",
            "message": "Thiếu Deepgram API key (truyền ?api_key=... hoặc đặt DEEPGRAM_API_KEY / GROQ_API_KEY).",
        })
        await _safe_close(client, 1008, "missing api key")
        return

    try:
        dg = await connect(
            get_deepgram_url(),
            additional_headers={"Authorization": f"Token {key}"},
            open_timeout=10,
            max_size=None,
            proxy=None,
        )
    except InvalidStatus as exc:
        status = exc.response.status_code
        msg = "Deepgram từ chối API key" if status in (401, 403) else f"Deepgram trả HTTP {status}"
        await _safe_send_json(client, {"type": "error", "message": msg})
        await _safe_close(client, 1011, "deepgram rejected")
        return
    except Exception as exc:  # DNS/timeout/network
        logger.warning("Deepgram connect failed: %s", exc)
        await _safe_send_json(client, {"type": "error", "message": f"Không kết nối được Deepgram: {exc}"})
        await _safe_close(client, 1011, "deepgram unreachable")
        return

    last_audio_at = time.monotonic()
    await _safe_send_json(client, {"type": "ready"})

    async def client_to_deepgram() -> str:
        nonlocal last_audio_at
        while True:
            msg = await client.receive()
            if msg["type"] == "websocket.disconnect":
                return "disconnect"
            chunk = msg.get("bytes")
            if chunk:
                await dg.send(chunk)
                last_audio_at = time.monotonic()
                continue
            text = msg.get("text")
            if text:
                with contextlib.suppress(ValueError):
                    control = json.loads(text)
                    ctype = str(control.get("type", "")).lower()
                    if ctype in ("stop", "closestream"):
                        return "stop"
                    if ctype == "keepalive":
                        await dg.send(json.dumps({"type": "KeepAlive"}))

    async def deepgram_to_client() -> str:
        async for raw in dg:
            if isinstance(raw, bytes):
                continue
            with contextlib.suppress(ValueError):
                data = json.loads(raw)
                parsed = _extract_transcript(data)
                if parsed:
                    text, is_final = parsed
                    await _safe_send_json(client, {"text": text, "is_final": is_final})
                elif data.get("type") == "Error" or data.get("err_msg"):
                    await _safe_send_json(client, {
                        "type": "error",
                        "message": str(data.get("description") or data.get("err_msg") or "Deepgram error"),
                    })
        return "deepgram_closed"

    async def keepalive() -> None:
        while True:
            await asyncio.sleep(KEEPALIVE_INTERVAL_S)
            if time.monotonic() - last_audio_at >= KEEPALIVE_INTERVAL_S:
                await dg.send(json.dumps({"type": "KeepAlive"}))

    upstream = asyncio.create_task(client_to_deepgram(), name="stt-client->dg")
    downstream = asyncio.create_task(deepgram_to_client(), name="stt-dg->client")
    pinger = asyncio.create_task(keepalive(), name="stt-keepalive")
    tasks = (upstream, downstream, pinger)
    try:
        done, _ = await asyncio.wait({upstream, downstream}, return_when=asyncio.FIRST_COMPLETED)
        if upstream in done and not upstream.cancelled() and upstream.exception() is None:
            reason = upstream.result()
            # Báo Deepgram chốt stream để flush nốt kết quả final
            with contextlib.suppress(Exception):
                await dg.send(json.dumps({"type": "CloseStream"}))
            if reason == "stop":
                with contextlib.suppress(asyncio.TimeoutError, Exception):
                    await asyncio.wait_for(asyncio.shield(downstream), FLUSH_TIMEOUT_S)
        elif downstream in done and downstream.exception() is not None:
            exc = downstream.exception()
            if not isinstance(exc, ConnectionClosed):
                logger.warning("Deepgram stream error: %s", exc)
            await _safe_send_json(client, {"type": "error", "message": "Mất kết nối Deepgram"})
        for t in done:  # đánh dấu exception đã được xử lý
            if not t.cancelled():
                t.exception()
    finally:
        for t in tasks:
            t.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        with contextlib.suppress(Exception):
            await dg.close()
        await _safe_close(client, 1000, "stt stream closed")
