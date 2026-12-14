"""Low-latency, local Silero VAD stream for 16 kHz mono PCM audio."""

from __future__ import annotations

import logging
from functools import lru_cache
from pathlib import Path

import numpy as np
import onnxruntime as ort

logger = logging.getLogger("telesale.local_vad")

SAMPLE_RATE = 16_000
FRAME_SAMPLES = 512  # Silero streaming window: 32 ms at 16 kHz.
FRAME_BYTES = FRAME_SAMPLES * 2
CONTEXT_SAMPLES = 64
MODEL_PATH = Path(__file__).resolve().parents[2] / "models" / "silero_vad.onnx"


@lru_cache(maxsize=1)
def _load_session() -> ort.InferenceSession:
    if not MODEL_PATH.is_file():
        raise FileNotFoundError(f"Silero VAD model not found: {MODEL_PATH}")
    options = ort.SessionOptions()
    options.inter_op_num_threads = 1
    options.intra_op_num_threads = 1
    options.enable_cpu_mem_arena = True
    return ort.InferenceSession(
        str(MODEL_PATH),
        sess_options=options,
        providers=["CPUExecutionProvider"],
    )


class SileroVadStream:
    """Keep the recurrent Silero state for one independent audio stream."""

    def __init__(self, threshold: float = 0.45) -> None:
        self.session = _load_session()
        self.threshold = threshold
        self.state = np.zeros((2, 1, 128), dtype=np.float32)
        self.context = np.zeros((1, CONTEXT_SAMPLES), dtype=np.float32)

    def speech_probability(self, pcm_frame: bytes) -> float:
        if len(pcm_frame) != FRAME_BYTES:
            raise ValueError(f"Silero VAD needs {FRAME_BYTES}-byte PCM frames")
        pcm = np.frombuffer(pcm_frame, dtype="<i2").astype(np.float32) / 32768.0
        frame = pcm.reshape(1, FRAME_SAMPLES)
        model_input = np.concatenate((self.context, frame), axis=1)
        output, self.state = self.session.run(
            None,
            {
                "input": model_input,
                "state": self.state,
                "sr": np.asarray([SAMPLE_RATE], dtype=np.int64),
            },
        )
        self.context = model_input[:, -CONTEXT_SAMPLES:]
        return float(output.reshape(-1)[0])

    def is_speech(self, pcm_frame: bytes) -> bool:
        return self.speech_probability(pcm_frame) >= self.threshold


def create_vad_stream(threshold: float = 0.45) -> SileroVadStream | None:
    """Load local VAD when available; keep existing RMS VAD as a safe fallback."""
    try:
        return SileroVadStream(threshold=threshold)
    except Exception:
        logger.exception("Could not initialize local Silero VAD; using RMS fallback")
        return None
