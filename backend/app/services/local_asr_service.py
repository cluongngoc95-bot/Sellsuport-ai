"""Local Vietnamese speech recognition powered by PhoWhisper-large."""

from __future__ import annotations

import logging
import os
import threading
from pathlib import Path
from typing import Any

import numpy as np

logger = logging.getLogger("telesale.local_asr")
MODEL_DIR = Path(__file__).resolve().parents[2] / "models" / "phowhisper-large"
_model: Any | None = None
_model_lock = threading.Lock()
_inference_lock = threading.Lock()
_loaded_runtime_config: tuple[str, str] | None = None


def get_runtime_config() -> tuple[str, str]:
    """Choose CUDA fp16 when faster-whisper detects it, otherwise CPU int8."""
    if _loaded_runtime_config is not None:
        return _loaded_runtime_config
    requested = os.getenv("STT_DEVICE", "auto").strip().lower()
    if requested in {"cuda", "cpu"}:
        device = requested
    else:
        try:
            import ctranslate2
            device = "cuda" if ctranslate2.get_cuda_device_count() > 0 else "cpu"
        except Exception:
            device = "cpu"
    compute_type = os.getenv("STT_COMPUTE_TYPE", "").strip()
    if not compute_type:
        compute_type = "float16" if device == "cuda" else "int8"
    return device, compute_type


def is_available() -> bool:
    return all((MODEL_DIR / name).is_file() for name in ("model.bin", "config.json", "tokenizer.json"))


def _get_model() -> Any:
    global _model, _loaded_runtime_config
    if _model is None:
        with _model_lock:
            if _model is None:
                from faster_whisper import WhisperModel

                device, compute_type = get_runtime_config()
                try:
                    _model = WhisperModel(
                        str(MODEL_DIR),
                        device=device,
                        compute_type=compute_type,
                        cpu_threads=12,
                        num_workers=1,
                    )
                except Exception:
                    if device != "cuda":
                        raise
                    logger.exception("CUDA model load failed; retrying CPU int8")
                    device, compute_type = "cpu", "int8"
                    _model = WhisperModel(str(MODEL_DIR), device=device, compute_type=compute_type, cpu_threads=12, num_workers=1)
                _loaded_runtime_config = (device, compute_type)
                logger.info("Loaded PhoWhisper-large (%s %s, Vietnamese)", device, compute_type)
    return _model


def warmup() -> None:
    """Load the large local model while the call audio stream is being established."""
    try:
        _get_model()
    except Exception:
        logger.exception("Could not warm up PhoWhisper; the local STT request will report the load error")


def _context_prompt() -> str | None:
    try:
        from app.services.context_service import context_service

        context = context_service.build_compiled_prompt_context(max_chars=700)
        compact = " ".join(str(context or "").split())
        return compact[:700] or None
    except Exception:
        logger.debug("Could not build local ASR vocabulary prompt", exc_info=True)
        return None


def transcribe_pcm16(pcm: bytes, sample_rate: int = 16000) -> dict[str, str]:
    """Transcribe little-endian mono PCM, biasing Whisper toward Vietnamese and configured terms."""
    if len(pcm) < int(sample_rate * 2 * 0.35):
        return {"text": ""}
    audio = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768.0
    # Remove DC offset before checking energy; Whisper otherwise invents text
    # from silent Bluetooth buffers and low-level capture noise.
    audio -= float(np.mean(audio))
    if float(np.sqrt(np.mean(np.square(audio)))) < 0.002:
        return {"text": ""}
    with _inference_lock:
        segments, _info = _get_model().transcribe(
            audio,
            language="vi",
            task="transcribe",
            # Greedy decoding is substantially faster on CPU while preserving
            # PhoWhisper's Vietnamese acoustic model and language hint.
            beam_size=1,
            best_of=1,
            temperature=0.0,
            initial_prompt=_context_prompt(),
            condition_on_previous_text=False,
            vad_filter=False,
        )
        text = " ".join(segment.text.strip() for segment in segments if segment.text.strip())
    return {"text": text.strip()}


if __name__ == "__main__":
    import argparse
    import time
    import wave

    parser = argparse.ArgumentParser(description="Benchmark PhoWhisper latency on a WAV file")
    parser.add_argument("wav", help="Path to a Vietnamese mono WAV (recommended: 5 seconds)")
    args = parser.parse_args()
    with wave.open(args.wav, "rb") as source:
        if source.getnchannels() != 1 or source.getsampwidth() != 2:
            raise SystemExit("Input WAV must be mono PCM16")
        raw = source.readframes(source.getnframes())
        rate = source.getframerate()
    device, compute_type = get_runtime_config()
    started = time.perf_counter()
    output = transcribe_pcm16(raw, rate)
    latency_ms = (time.perf_counter() - started) * 1000
    print(f"device={device} compute_type={compute_type} latency_ms={latency_ms:.1f}")
    print(output.get("text", ""))
