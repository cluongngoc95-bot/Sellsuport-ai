"""Phase 2 regression coverage for independent labeled PCM/STT streams."""
from __future__ import annotations

import math
import struct
import sys
import asyncio
from pathlib import Path
from typing import Any

from starlette.websockets import WebSocketState

BACKEND_DIR = Path(__file__).resolve().parents[1] / "backend"
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

import app.services.audio_bridge_service as audio_mod  # noqa: E402
from app.services.vad_service import VadSegmenter  # noqa: E402
from app.services.groq_service import resolve_groq_api_key  # noqa: E402


def _tone(seconds: float, hz: int = 330) -> bytes:
    return b"".join(
        struct.pack("<h", int(7000 * math.sin(2 * math.pi * hz * i / 16000)))
        for i in range(round(16000 * seconds))
    )


def test_vad_segments_speech_and_discards_silence(monkeypatch: Any) -> None:
    monkeypatch.setattr("app.services.vad_service.create_vad_stream", lambda: None)
    segmenter = VadSegmenter(min_speech_s=0.4, silence_s=0.6)
    silence = b"\0\0" * 16000
    segments = segmenter.feed(silence + _tone(0.55) + silence)
    assert len(segments) == 1
    assert segments[0].duration_s >= 0.4
    assert not segmenter.feed(silence)


def test_groq_credentials_are_environment_only(monkeypatch: Any) -> None:
    monkeypatch.delenv("GROQ_API_KEY", raising=False)
    assert resolve_groq_api_key(header_key="client-secret", body_key="client-secret") is None


def test_dual_channel_websocket_labels_transcripts_and_closes(monkeypatch: Any) -> None:
    pcm = _tone(0.55) + (b"\0\0" * 16000)

    class FakeStdout:
        def __init__(self, data: bytes) -> None:
            self.data = data
            self.offset = 0

        async def read(self, size: int) -> bytes:
            if self.offset >= len(self.data):
                return b""
            frame = self.data[self.offset : self.offset + size]
            self.offset += len(frame)
            return frame

    class FakeProc:
        def __init__(self) -> None:
            self.stdout = FakeStdout(pcm)
            self.stderr = FakeStdout(b"")
            self.returncode = None

        def terminate(self) -> None:
            self.returncode = 0

        def kill(self) -> None:
            self.returncode = 0

        async def wait(self) -> int:
            self.returncode = 0
            return 0

    customer = {
        "id": "customer-1", "serial": "customer-1", "name": "pw_customer",
        "description": "Customer monitor", "source_type": "usb", "muted": False,
    }
    agent = {
        "id": "agent-1", "serial": "agent-1", "name": "pw_agent",
        "description": "Agent microphone", "source_type": "internal", "muted": False,
    }
    status = {
        "pipewire_available": True, "pw_record_available": True,
        "sources": [customer, agent], "recommended_source": customer,
    }
    service = audio_mod.audio_bridge_service
    monkeypatch.setattr("app.services.vad_service.create_vad_stream", lambda: None)

    async def fake_transcribe(_pcm: bytes, _provider: str, *, sample_rate: int) -> dict[str, Any]:
        print("transcribe")
        return {"text": "xin chào", "latency_ms": 42.0}

    monkeypatch.setattr(audio_mod, "transcribe_async", fake_transcribe)

    class FakeWebSocket:
        client_state = WebSocketState.CONNECTED
        application_state = WebSocketState.CONNECTED

        def __init__(self) -> None:
            self.messages: list[dict[str, Any]] = []
            self.close_code: int | None = None

        async def send_json(self, payload: dict[str, Any]) -> None:
            self.messages.append(payload)

        async def close(self, code: int = 1000, **_kwargs: Any) -> None:
            self.close_code = code
            self.application_state = WebSocketState.DISCONNECTED

    ws = FakeWebSocket()

    async def run_pipeline() -> None:
        stopped = asyncio.Event()

        async def control() -> None:
            await asyncio.Event().wait()

        async def heartbeat() -> None:
            await asyncio.Event().wait()

        await service._stream_dual_channel(
            ws, FakeProc(), FakeProc(), customer, agent, "groq", stopped, control, heartbeat,
        )
        await ws.close(code=1000)

    asyncio.run(run_pipeline())
    results = [item for item in ws.messages if item.get("type") == "transcript"]
    assert {item["speaker"] for item in results} == {"agent", "customer"}
    assert all(item["text"] == "xin chào" and item["latency_ms"] == 42 for item in results)
    assert all(item["sample_rate"] == 16000 for item in results)
    assert ws.close_code == 1000
