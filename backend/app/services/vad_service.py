"""Per-speaker speech segmentation for 16 kHz mono PCM16 streams."""
from __future__ import annotations

import array
from collections import deque
from dataclasses import dataclass

from app.services.local_vad import FRAME_BYTES, create_vad_stream


@dataclass(frozen=True)
class SpeechSegment:
    pcm: bytes
    duration_s: float


def _prepare_vad_frame(pcm_frame: bytes) -> bytes:
    """Strip hardware DC offset and gently amplify soft speech without boosting background silence."""
    n_bytes = len(pcm_frame) - (len(pcm_frame) % 2)
    if n_bytes <= 0:
        return pcm_frame
    samples = array.array("h")
    samples.frombytes(pcm_frame[:n_bytes])
    if not samples:
        return pcm_frame
    mean = sum(samples) / len(samples)
    peak = max((abs(s - mean) for s in samples), default=0.0)
    gain = min(5.0, 9000.0 / peak) if 200.0 <= peak < 5000.0 else 1.0
    if abs(mean) < 80.0 and gain == 1.0:
        return pcm_frame
    out = array.array(
        "h",
        (max(-32767, min(32767, int(round((s - mean) * gain)))) for s in samples),
    )
    return out.tobytes()


class VadSegmenter:
    """Segment one independent PCM stream, retaining pre-roll and natural phrase boundaries."""

    def __init__(self, *, min_speech_s: float = 0.35, silence_s: float = 0.55, max_segment_s: float = 4.5) -> None:
        self.min_frames = max(1, round(min_speech_s * 16000 / (FRAME_BYTES // 2)))
        self.silence_frames = max(1, round(silence_s * 16000 / (FRAME_BYTES // 2)))
        self.max_frames = max(self.min_frames, round(max_segment_s * 16000 / (FRAME_BYTES // 2)))
        self.vad = create_vad_stream(threshold=0.28)
        self.buffer = bytearray()
        self.pre_roll: deque[bytes] = deque(maxlen=6)
        self.frames: list[bytes] = []
        self.silence_count = 0
        self.noise_floor = 75.0

    @staticmethod
    def _rms(frame: bytes) -> float:
        from app.services.audio_bridge_service import compute_pcm16_rms
        return compute_pcm16_rms(frame)

    def feed(self, pcm: bytes) -> list[SpeechSegment]:
        self.buffer.extend(pcm)
        result: list[SpeechSegment] = []
        while len(self.buffer) >= FRAME_BYTES:
            frame = bytes(self.buffer[:FRAME_BYTES])
            del self.buffer[:FRAME_BYTES]
            rms = self._rms(frame)
            if self.vad is not None:
                # Bluetooth SCO & quiet laptop mics often score 0.28..0.42 on Silero after DC removal.
                vad_input = _prepare_vad_frame(frame)
                active = self.vad.is_speech(vad_input) or rms >= max(160.0, min(700.0, self.noise_floor * 2.1))
                if not self.frames and not active:
                    self.noise_floor = 0.94 * self.noise_floor + 0.06 * min(rms, 320.0)
            else:
                active = rms >= max(65.0, min(650.0, self.noise_floor * 1.75))
                if not self.frames:
                    self.noise_floor = 0.94 * self.noise_floor + 0.06 * min(rms, 350.0)
            if not self.frames:
                self.pre_roll.append(frame)
                if active:
                    self.frames = list(self.pre_roll)
                    self.silence_count = 0
            else:
                self.frames.append(frame)
                if active:
                    self.silence_count = 0
                else:
                    self.silence_count += 1
                if self.silence_count >= self.silence_frames:
                    result.extend(self._finish())
                elif len(self.frames) >= self.max_frames:
                    result.extend(self._finish())
        return result

    def flush(self) -> list[SpeechSegment]:
        return self._finish()

    def _finish(self) -> list[SpeechSegment]:
        frames, self.frames = self.frames, []
        self.pre_roll.clear()
        self.silence_count = 0
        duration = len(frames) * (FRAME_BYTES / 32000)
        if duration < self.min_frames * (FRAME_BYTES / 32000):
            return []
        return [SpeechSegment(b"".join(frames), duration)]
