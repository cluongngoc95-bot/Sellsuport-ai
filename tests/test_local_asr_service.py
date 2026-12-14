import asyncio

from app.services import stt_service
from app.services.local_asr_service import transcribe_pcm16


def test_local_asr_skips_silence_without_loading_whisper():
    silence = b"\x00\x00" * 16000
    assert transcribe_pcm16(silence) == {"text": ""}


def test_stt_auto_mode_prefers_local_vietnamese_model(monkeypatch):
    calls = []
    monkeypatch.setattr("app.services.local_asr_service.is_available", lambda: True)
    monkeypatch.setattr(stt_service, "resolve_deepgram_key", lambda _k=None: "")
    monkeypatch.setattr("app.services.groq_service.resolve_groq_api_key", lambda **_kw: "")

    async def fake_stream(_client, groq_key, engine):
        calls.append((groq_key, engine))

    monkeypatch.setattr(stt_service, "_run_pcm_stream", fake_stream)

    class FakeWebSocket:
        query_params = {}

        async def accept(self):
            pass

    asyncio.run(stt_service.run_deepgram_proxy(FakeWebSocket(), None, engine="auto"))
    assert calls == [(None, "pho-whisper")]


def test_stt_auto_mode_prefers_groq_streaming_when_key_available(monkeypatch):
    calls = []
    monkeypatch.setattr("app.services.local_asr_service.is_available", lambda: True)
    monkeypatch.setattr(stt_service, "resolve_deepgram_key", lambda _k=None: "")
    monkeypatch.setattr("app.services.groq_service.resolve_groq_api_key", lambda **_kw: "gsk_fast_test")

    async def fake_stream(_client, groq_key, engine):
        calls.append((groq_key, engine))

    monkeypatch.setattr(stt_service, "_run_pcm_stream", fake_stream)

    class FakeWebSocket:
        query_params = {}

        async def accept(self):
            pass

    asyncio.run(stt_service.run_deepgram_proxy(FakeWebSocket(), None, engine="auto"))
    assert calls == [("gsk_fast_test", "groq")]


def test_stt_manual_local_mode_selects_phowhisper(monkeypatch):
    calls = []
    monkeypatch.setattr("app.services.local_asr_service.is_available", lambda: True)

    async def fake_stream(_client, groq_key, engine):
        calls.append((groq_key, engine))

    monkeypatch.setattr(stt_service, "_run_pcm_stream", fake_stream)

    class FakeWebSocket:
        query_params = {}

        async def accept(self):
            pass

    asyncio.run(stt_service.run_deepgram_proxy(FakeWebSocket(), None, engine="pho-whisper"))
    assert calls == [(None, "pho-whisper")]
