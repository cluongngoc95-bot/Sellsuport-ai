"""Audio Bridge Service — nhận trực tiếp tín hiệu âm thanh qua Bluetooth HFP / Cáp Type-C.

Chức năng chính:
1. Quét đồ thị PipeWire (`pw-dump`) để phát hiện nguồn âm thanh điện thoại trực tiếp:
   - Bluetooth HFP (`bluez_input.*` / `api.bluez5.*`)
   - Cáp Type-C / USB Audio (`alsa_input.usb-*` / `device.bus == "usb"`)
2. Tự động chuyển profile Bluetooth sang Hands-Free (`headset-head-unit` / `mSBC` 16kHz)
   qua `wpctl set-profile` để có đường tiếng 2 chiều sạch.
3. Định tuyến tùy chọn bằng `pw-loopback`:
   - Nghe tiếng khách qua tai nghe laptop (không cần bật loa ngoài điện thoại).
   - Tạo Virtual Mic (`telesale_direct_mic`) để Chrome `Browser Free` cũng bắt được tín hiệu.
4. Capture PCM 16kHz trực tiếp từ node Bluetooth / Type-C qua `pw-record` (không qua mic
   laptop nghe loa ngoài) và chạy STT real-time (Deepgram linear16 hoặc Groq Whisper VAD).
"""

from __future__ import annotations

import array
import asyncio
import atexit
from collections import deque
import contextlib
import io
import json
import logging
import math
import os
import re
import shutil
import subprocess
import sys
import time
import wave
from typing import Any, Literal, Optional

from fastapi import WebSocket
from starlette.websockets import WebSocketState

from app.services.groq_service import resolve_groq_api_key, transcribe_audio_groq
from app.services.stt_service import _extract_transcript, resolve_deepgram_key
from app.services.stt_router import choose_provider, transcribe_async
from app.services.vad_service import VadSegmenter

logger = logging.getLogger("telesale.audio_bridge")

SourceKind = Literal["bluetooth", "usb", "jack35", "virtual", "internal"]

SAMPLE_RATE = 16000
CHANNELS = 1
BYTES_PER_SAMPLE = 2
FRAME_MS = 50
FRAME_BYTES = (SAMPLE_RATE * CHANNELS * BYTES_PER_SAMPLE * FRAME_MS) // 1000  # 1600 bytes

# Các câu ảo giác hay gặp của Whisper khi đoạn audio quá nhỏ/im lặng
_WHISPER_HALLUCINATIONS = {
    "cảm ơn các bạn đã xem",
    "cảm ơn các bạn đã theo dõi",
    "hãy subscribe cho kênh",
    "đăng ký kênh",
    "subtitles by",
    "thank you for watching",
    "thanks for watching",
    "you",
    ".",
    "...",
}


class _Pcm16StreamReader:
    """Read aligned 16-bit mono little-endian PCM frames from `pw-record -` stdout.

    PipeWire < 1.6 writes a streamable Sun `.au` (`b".snd"`, big-endian `s16be`) container
    when outputting to `-` (stdout) without `--container`, whereas raw streams emit `s16le`.
    This reader transparently strips `.au` / `RIFF` headers and converts `s16be` -> `s16le`.
    """

    def __init__(self, reader: asyncio.StreamReader) -> None:
        self._reader = reader
        self._initialized = False
        self._big_endian = False
        self._carry = bytearray()

    async def _read_exact(self, n: int) -> bytes | None:
        buf = bytearray()
        while len(buf) < n:
            chunk = await self._reader.read(n - len(buf))
            if not chunk:
                return None
            buf.extend(chunk)
        return bytes(buf)

    async def _init_header(self) -> bool:
        self._initialized = True
        magic = await self._read_exact(4)
        if magic is None:
            return False
        if magic == b".snd":
            rest = await self._read_exact(20)
            if rest is None:
                return False
            hdr = magic + rest
            data_offset = int.from_bytes(hdr[4:8], "big")
            # Sun .au (libsndfile stdout default) always stores 16-bit PCM in big-endian order
            self._big_endian = True
            if data_offset > 24:
                extra = min(data_offset - 24, 4096)
                if await self._read_exact(extra) is None:
                    return False
        elif magic == b"RIFF":
            if await self._read_exact(40) is None:
                return False
            self._big_endian = False
        else:
            self._carry.extend(magic)
            self._big_endian = False
        return True

    async def read_frame(self, frame_bytes: int) -> bytes | None:
        if not self._initialized:
            if not await self._init_header():
                return None
        buf = bytearray(self._carry)
        self._carry.clear()
        while len(buf) < frame_bytes:
            chunk = await self._reader.read(frame_bytes - len(buf))
            if not chunk:
                return None
            buf.extend(chunk)
        if len(buf) > frame_bytes:
            self._carry.extend(buf[frame_bytes:])
            del buf[frame_bytes:]
        if self._big_endian and sys.byteorder == "little":
            samples = array.array("h")
            samples.frombytes(buf)
            samples.byteswap()
            return samples.tobytes()
        return bytes(buf)


async def _read_pcm16_frame(reader: asyncio.StreamReader | _Pcm16StreamReader, frame_bytes: int) -> bytes | None:
    """Read a complete PCM frame so two independent PipeWire captures stay aligned."""
    if isinstance(reader, _Pcm16StreamReader):
        return await reader.read_frame(frame_bytes)
    frame = bytearray()
    while len(frame) < frame_bytes:
        chunk = await reader.read(frame_bytes - len(frame))
        if not chunk:
            return None
        frame.extend(chunk)
    return bytes(frame)


def _mix_pcm16_frames(first: bytes, second: bytes) -> bytes:
    """Mix caller microphone and phone playback into one mono STT stream."""
    sample_bytes = min(len(first), len(second)) & ~1
    if sample_bytes <= 0:
        return first or second

    a = array.array("h")
    b = array.array("h")
    a.frombytes(first[:sample_bytes])
    b.frombytes(second[:sample_bytes])
    if sys.byteorder != "little":
        a.byteswap()
        b.byteswap()

    mixed = array.array(
        "h",
        (max(-32768, min(32767, round((left + right) * 0.7071))) for left, right in zip(a, b)),
    )
    if sys.byteorder != "little":
        mixed.byteswap()
    return mixed.tobytes()


async def _iter_mixed_pcm16_frames(
    primary: asyncio.subprocess.Process,
    secondary: asyncio.subprocess.Process | None = None,
):
    """Yield aligned frames from two captures, continuing if either stream ends."""
    primary_reader = _Pcm16StreamReader(primary.stdout) if primary.stdout else None
    secondary_reader = _Pcm16StreamReader(secondary.stdout) if (secondary and secondary.stdout) else None
    if primary_reader is None:
        return

    while primary_reader is not None or secondary_reader is not None:
        if primary_reader is not None and secondary_reader is not None:
            first, second = await asyncio.gather(
                _read_pcm16_frame(primary_reader, FRAME_BYTES),
                _read_pcm16_frame(secondary_reader, FRAME_BYTES),
            )
            if first is None:
                primary_reader = None
            if second is None:
                secondary_reader = None
            if first and second:
                yield _mix_pcm16_frames(first, second)
            elif first:
                yield first
            elif second:
                yield second
        elif primary_reader is not None:
            frame = await _read_pcm16_frame(primary_reader, FRAME_BYTES)
            if frame is None:
                primary_reader = None
            else:
                yield frame
        elif secondary_reader is not None:
            frame = await _read_pcm16_frame(secondary_reader, FRAME_BYTES)
            if frame is None:
                secondary_reader = None
            else:
                yield frame


def compute_pcm16_rms(pcm_bytes: bytes) -> float:
    """Tính biên độ AC-RMS (loại bỏ DC offset phần cứng) của buffer PCM s16le."""
    n_bytes = len(pcm_bytes) - (len(pcm_bytes) % 2)
    if n_bytes <= 0:
        return 0.0
    samples = array.array("h")
    samples.frombytes(pcm_bytes[:n_bytes])
    n = len(samples)
    if not n:
        return 0.0
    mean = sum(samples) / n
    total_sq = sum((s - mean) * (s - mean) for s in samples)
    return math.sqrt(total_sq / n)


def compute_pcm16_peak(pcm_bytes: bytes) -> float:
    """Tính biên độ đỉnh tuyệt đối (sau khi trừ DC offset) trong buffer PCM s16le."""
    n_bytes = len(pcm_bytes) - (len(pcm_bytes) % 2)
    if n_bytes <= 0:
        return 0.0
    samples = array.array("h")
    samples.frombytes(pcm_bytes[:n_bytes])
    if not samples:
        return 0.0
    mean = sum(samples) / len(samples)
    return max(abs(s - mean) for s in samples)


def compute_pcm16_spectrum(pcm_bytes: bytes, num_bars: int = 16) -> list[int]:
    """Chia buffer PCM thành `num_bars` dải để vẽ bảng dao động âm lượng mượt mà (0..100)."""
    n_bytes = len(pcm_bytes) - (len(pcm_bytes) % 2)
    if n_bytes <= 0 or num_bars <= 0:
        return [0] * max(1, num_bars)
    samples = array.array("h")
    samples.frombytes(pcm_bytes[:n_bytes])
    n = len(samples)
    if n == 0:
        return [0] * num_bars
    mean = sum(samples) / n
    step = max(1, n // num_bars)
    bars: list[int] = []
    for i in range(num_bars):
        start = i * step
        end = n if i == num_bars - 1 else min(n, start + step)
        if start >= n:
            bars.append(0)
            continue
        seg = samples[start:end]
        seg_rms = math.sqrt(sum((s - mean) * (s - mean) for s in seg) / len(seg))
        bars.append(rms_to_meter_level(seg_rms))
    return bars


def normalize_pcm16_for_stt(pcm_bytes: bytes) -> bytes:
    """Loại bỏ DC offset (thường gặp trên card âm thanh laptop) và khuếch đại nhẹ nếu tín hiệu nhỏ."""
    n_bytes = len(pcm_bytes) - (len(pcm_bytes) % 2)
    if n_bytes <= 0:
        return b""
    samples = array.array("h")
    samples.frombytes(pcm_bytes[:n_bytes])
    n = len(samples)
    if n == 0:
        return b""
    mean = sum(samples) / n
    centered = [s - mean for s in samples]
    peak = max((abs(v) for v in centered), default=0.0)
    gain = 1.0
    if 80.0 <= peak < 6000.0:
        gain = min(8.0, 14000.0 / peak)
    if abs(mean) < 120.0 and gain == 1.0:
        return pcm_bytes[:n_bytes]
    out = array.array(
        "h",
        (max(-32767, min(32767, int(round(v * gain)))) for v in centered),
    )
    return out.tobytes()


def rms_to_meter_level(rms: float) -> int:
    """Quy đổi RMS s16le (0..32767) sang mức hiển thị trực quan 0..100."""
    if rms <= 8.0:
        return 0
    # Log scale từ ~20 (-64dB) tới ~12000 (-8dB)
    db = 20.0 * math.log10(max(rms, 1.0) / 32767.0)
    normalized = (db + 62.0) / 52.0
    return max(0, min(100, int(round(normalized * 100))))


def pcm16_to_wav_bytes(pcm_bytes: bytes, sample_rate: int = SAMPLE_RATE, clean_dc: bool = False) -> bytes:
    """Đóng gói raw s16le mono PCM thành WAV buffer trong bộ nhớ."""
    payload = normalize_pcm16_for_stt(pcm_bytes) if clean_dc else pcm_bytes
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(payload)
    return buf.getvalue()


def _is_jack35_route_name(route_name: str, route_desc: str = "") -> bool:
    low = f"{route_name} {route_desc}".lower()
    if "internal-mic" in low or "internal microphone" in low:
        return False
    return any(
        kw in low
        for kw in (
            "headset-mic",
            "headphone-mic",
            "analog-input-mic",
            "analog-input-line",
            "line-in",
            "jack",
            "3.5",
        )
    )


def _classify_source(props: dict[str, Any], active_input_route: str = "") -> SourceKind:
    name = str(props.get("node.name") or "").lower()
    desc = str(props.get("node.description") or "").lower()
    api = str(props.get("device.api") or "").lower()
    bus = str(props.get("device.bus") or "").lower()

    if name == "telesale_direct_mic" or "telesale_direct" in name:
        return "virtual"
    if api == "bluez5" or bus == "bluetooth" or "bluez_input" in name or "bluez" in name:
        return "bluetooth"
    if bus == "usb" or "usb" in name or "type-c" in desc or "usb audio" in desc:
        return "usb"
    if _is_jack35_route_name(active_input_route, desc) or "jack" in desc or "line in" in desc:
        return "jack35"
    return "internal"


def parse_pw_dump(raw_json: str) -> dict[str, Any]:
    """Parse output JSON của `pw-dump` thành cards, sources, sinks, jack35_routes và internal_mic_routes."""
    try:
        objects = json.loads(raw_json or "[]")
    except ValueError:
        return {
            "cards": [],
            "sources": [],
            "sinks": [],
            "jack35_routes": [],
            "jack35_plugged": False,
            "internal_mic_routes": [],
        }
    if not isinstance(objects, list):
        return {
            "cards": [],
            "sources": [],
            "sinks": [],
            "jack35_routes": [],
            "jack35_plugged": False,
            "internal_mic_routes": [],
        }

    cards: list[dict[str, Any]] = []
    sources: list[dict[str, Any]] = []
    sinks: list[dict[str, Any]] = []
    jack35_routes: list[dict[str, Any]] = []
    internal_mic_routes: list[dict[str, Any]] = []
    active_route_by_device: dict[str, str] = {}
    jack35_avail_by_device: dict[str, str] = {}
    default_source_name: Optional[str] = None
    default_sink_name: Optional[str] = None

    # Lấy metadata default.audio.source / sink nếu có
    for obj in objects:
        if obj.get("type") != "PipeWire:Interface:Metadata":
            continue
        for entry in obj.get("metadata") or []:
            key = entry.get("key")
            val = entry.get("value")
            if isinstance(val, dict):
                target_name = val.get("name")
            else:
                target_name = None
            if key in ("default.audio.source", "default.configured.audio.source") and target_name:
                default_source_name = default_source_name or str(target_name)
            elif key in ("default.audio.sink", "default.configured.audio.sink") and target_name:
                default_sink_name = default_sink_name or str(target_name)

    for obj in objects:
        if obj.get("type") != "PipeWire:Interface:Device":
            continue
        info = obj.get("info") or {}
        props = info.get("props") or {}
        api = str(props.get("device.api") or "")
        bus = str(props.get("device.bus") or "")
        media_class = str(props.get("media.class") or "")
        if media_class != "Audio/Device" and api != "bluez5":
            continue
        obj_id = obj.get("id")
        params = info.get("params") or {}
        enum_profiles = params.get("EnumProfile") or []
        active_profiles = params.get("Profile") or []
        active_name = (
            str(active_profiles[0].get("name"))
            if active_profiles and isinstance(active_profiles[0], dict)
            else ""
        )
        profiles = [
            {
                "index": p.get("index"),
                "name": p.get("name", ""),
                "description": p.get("description", ""),
                "available": p.get("available", "unknown"),
            }
            for p in enum_profiles
            if isinstance(p, dict)
        ]

        # Quét Route / EnumRoute để phát hiện cổng Jack 3.5mm và Mic tích hợp của laptop
        active_routes = params.get("Route") or []
        for r in active_routes:
            if isinstance(r, dict) and r.get("direction") in ("Input", 0):
                active_route_by_device[str(obj_id)] = str(r.get("name") or "")
                break
        for r in params.get("EnumRoute") or []:
            if not isinstance(r, dict) or r.get("direction") not in ("Input", 0):
                continue
            r_name = str(r.get("name") or "")
            r_desc = str(r.get("description") or "")
            r_avail = str(r.get("available") or "unknown")
            low_route = f"{r_name} {r_desc}".lower()
            if _is_jack35_route_name(r_name, r_desc):
                jack35_avail_by_device[str(obj_id)] = r_avail
                jack35_routes.append(
                    {
                        "card_id": str(obj_id),
                        "index": r.get("index"),
                        "name": r_name,
                        "description": r_desc or r_name,
                        "available": r_avail,
                    }
                )
            elif any(
                kw in low_route
                for kw in (
                    "internal-mic",
                    "internal microphone",
                    "digital-mic",
                    "dmic",
                    "mic-internal",
                    "front-mic",
                    "rear-mic",
                    "builtin-mic",
                    "built-in",
                )
            ):
                internal_mic_routes.append(
                    {
                        "card_id": str(obj_id),
                        "index": r.get("index"),
                        "name": r_name,
                        "description": r_desc or r_name,
                        "available": r_avail,
                    }
                )

        cards.append(
            {
                "id": obj_id,
                "name": str(props.get("device.name") or ""),
                "description": str(
                    props.get("device.description")
                    or props.get("device.nick")
                    or props.get("device.name")
                    or f"Device {obj_id}"
                ),
                "api": api,
                "bus": bus,
                "mac": str(props.get("api.bluez5.address") or "").upper() or None,
                "active_profile": active_name,
                "profiles": profiles,
            }
        )

    for obj in objects:
        if obj.get("type") != "PipeWire:Interface:Node":
            continue
        info = obj.get("info") or {}
        props = info.get("props") or {}
        obj_id = obj.get("id")
        mc = str(props.get("media.class") or "")
        node_name = str(props.get("node.name") or "")
        if not node_name:
            continue
        serial = props.get("object.serial") or obj_id
        desc = str(
            props.get("node.description")
            or props.get("node.nick")
            or node_name
        )
        if mc in ("Audio/Source", "Audio/Source/Virtual"):
            dev_id = str(props.get("device.id") or "")
            raw_active_route = active_route_by_device.get(dev_id, "")
            # Nếu Jack 3.5mm đã bị rút (available == "no"), không gán nhầm node mic laptop thành jack35.
            effective_route = (
                ""
                if _is_jack35_route_name(raw_active_route) and jack35_avail_by_device.get(dev_id) == "no"
                else raw_active_route
            )
            kind = _classify_source(props, effective_route)
            playback_monitor = node_name.endswith(".monitor") or bool(props.get("monitor.of"))
            muted = False
            vol = 1.0
            for pr in (info.get("params") or {}).get("Props") or []:
                if isinstance(pr, dict):
                    if "mute" in pr:
                        muted = bool(pr.get("mute"))
                    if "channelVolumes" in pr and isinstance(pr.get("channelVolumes"), list) and pr["channelVolumes"]:
                        try:
                            vol = round(float(pr["channelVolumes"][0]), 3)
                        except (TypeError, ValueError):
                            pass
            sources.append(
                {
                    "id": str(obj_id),
                    "serial": str(serial),
                    "name": node_name,
                    "description": desc,
                    "source_type": kind,
                    "is_phone_signal": kind in ("bluetooth", "usb", "jack35"),
                    "is_playback_monitor": playback_monitor,
                    "mac": str(props.get("api.bluez5.address") or "").upper() or None,
                    "is_default": node_name == default_source_name,
                    "muted": muted,
                    "volume": vol,
                }
            )
        elif mc in ("Audio/Sink", "Audio/Sink/Virtual"):
            sinks.append(
                {
                    "id": str(obj_id),
                    "serial": str(serial),
                    "name": node_name,
                    "description": desc,
                    "bus": str(props.get("device.bus") or ""),
                    "is_default": node_name == default_sink_name,
                }
            )

    # Sắp xếp nguồn: Bluetooth HFP -> Cáp Type-C/USB -> Jack 3.5mm -> Virtual -> Internal
    priority = {"bluetooth": 0, "usb": 1, "jack35": 2, "virtual": 3, "internal": 4}
    sources.sort(key=lambda s: (priority.get(s["source_type"], 9), s["description"].lower()))
    jack35_plugged = any(r.get("available") == "yes" for r in jack35_routes)
    return {
        "cards": cards,
        "sources": sources,
        "sinks": sinks,
        "jack35_routes": jack35_routes,
        "jack35_plugged": jack35_plugged,
        "internal_mic_routes": internal_mic_routes,
        "active_input_routes": active_route_by_device,
    }


class AudioBridgeService:
    """Quản lý định tuyến âm thanh Bluetooth/Type-C và capture STT trực tiếp."""

    def __init__(self) -> None:
        self._monitor_proc: Optional[asyncio.subprocess.Process] = None
        self._monitor_source: Optional[str] = None
        self._uplink_proc: Optional[asyncio.subprocess.Process] = None
        self._uplink_source_name: Optional[str] = None
        self._last_jack35_plugged: Optional[bool] = None
        self._virtual_mic_proc: Optional[asyncio.subprocess.Process] = None
        self._virtual_mic_source: Optional[str] = None
        self._monitor_user_disabled: bool = False
        self._route_lock = asyncio.Lock()
        self.active_direct_streams: int = 0
        atexit.register(self._sync_cleanup)

    def is_direct_capture_active(self) -> bool:
        return self.active_direct_streams > 0

    def _sync_cleanup(self) -> None:
        for proc in (self._monitor_proc, self._uplink_proc, self._virtual_mic_proc):
            if proc and proc.returncode is None:
                with contextlib.suppress(Exception):
                    proc.terminate()

    async def _run_cmd(self, *args: str, timeout: float = 5.0) -> tuple[bool, str, str]:
        exe = shutil.which(args[0]) if args else None
        if not exe:
            return False, "", f"missing:{args[0]}"
        try:
            proc = await asyncio.create_subprocess_exec(
                exe,
                *args[1:],
                stdin=asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            out, err = await asyncio.wait_for(proc.communicate(), timeout=timeout)
            return (
                proc.returncode == 0,
                out.decode("utf-8", errors="replace"),
                err.decode("utf-8", errors="replace"),
            )
        except asyncio.TimeoutError:
            with contextlib.suppress(Exception):
                proc.kill()
            return False, "", "timeout"
        except Exception as exc:
            return False, "", str(exc)

    def _backend_stt_info(self) -> tuple[bool, str]:
        if resolve_groq_api_key():
            return True, "groq-whisper"
        if resolve_deepgram_key(None):
            return True, "deepgram"
        try:
            from app.services.local_asr_service import is_available as local_asr_available

            if local_asr_available():
                return True, "pho-whisper"
        except Exception:
            pass
        return False, "browser-webspeech"

    async def get_audio_status(self) -> dict[str, Any]:
        has_pw_dump = shutil.which("pw-dump") is not None
        has_pw_record = shutil.which("pw-record") is not None
        has_pw_loopback = shutil.which("pw-loopback") is not None
        stt_ready, stt_engine = self._backend_stt_info()
        if not has_pw_dump:
            return {
                "pipewire_available": False,
                "pw_record_available": has_pw_record,
                "pw_loopback_available": has_pw_loopback,
                "backend_stt_ready": stt_ready,
                "stt_engine": stt_engine,
                "cards": [],
                "sources": [],
                "sinks": [],
                "jack35_routes": [],
                "jack35_plugged": False,
                "recommended_source": None,
                "monitor_active": False,
                "monitor_source": None,
                "virtual_mic_active": False,
            }

        ok, out, _ = await self._run_cmd("pw-dump", timeout=4.0)
        parsed = parse_pw_dump(out if ok else "[]")
        sources = parsed["sources"]
        def _pick_type(st: str) -> Optional[dict[str, Any]]:
            matches = [s for s in sources if s["source_type"] == st]
            if not matches:
                return None
            if st == "bluetooth":
                call_return = next(
                    (s for s in matches if s.get("is_playback_monitor") and not s.get("muted")),
                    None,
                )
                if call_return:
                    return call_return
            return next((s for s in matches if not s.get("muted")), matches[0])

        recommended = (
            _pick_type("bluetooth")
            or next(
                (
                    cand
                    for st in ("usb", "jack35")
                    for cand in ([_pick_type(st)] if _pick_type(st) else [])
                    if not cand.get("muted")
                ),
                None,
            )
            or _pick_type("usb")
            or _pick_type("jack35")
            or _pick_type("internal")
        )
        monitor_alive = self._monitor_proc is not None and self._monitor_proc.returncode is None
        uplink_alive = self._uplink_proc is not None and self._uplink_proc.returncode is None
        vmic_alive = self._virtual_mic_proc is not None and self._virtual_mic_proc.returncode is None
        return {
            "pipewire_available": True,
            "pw_record_available": has_pw_record,
            "pw_loopback_available": has_pw_loopback,
            "backend_stt_ready": stt_ready,
            "stt_engine": stt_engine,
            "cards": parsed["cards"],
            "sources": sources,
            "sinks": parsed["sinks"],
            "jack35_routes": parsed.get("jack35_routes", []),
            "jack35_plugged": bool(parsed.get("jack35_plugged", False)),
            "internal_mic_routes": parsed.get("internal_mic_routes", []),
            "active_input_routes": parsed.get("active_input_routes", {}),
            "recommended_source": recommended,
            "monitor_active": monitor_alive,
            "uplink_active": uplink_alive,
            "monitor_source": self._monitor_source if monitor_alive else None,
            "virtual_mic_active": vmic_alive,
            "virtual_mic_source": self._virtual_mic_source if vmic_alive else None,
        }

    async def _ensure_node_ready(self, node: Optional[dict[str, Any]], *, min_volume: float = 0.85) -> None:
        """Tự động mở tắt tiếng và nâng âm lượng nếu thiết bị đang ở mức quá nhỏ."""
        if not node or not node.get("id") or not shutil.which("wpctl"):
            return
        node_id = str(node["id"])
        if node.get("muted"):
            await self._run_cmd("wpctl", "set-mute", node_id, "0", timeout=2.5)
        try:
            vol = float(node.get("volume", 1.0))
        except (TypeError, ValueError):
            vol = 1.0
        if vol < 0.25:
            await self._run_cmd("wpctl", "set-volume", node_id, f"{min_volume:.2f}", timeout=2.5)

    async def ensure_internal_mic_route(self, status: dict[str, Any]) -> bool:
        """Khi không cắm tai nghe 3.5mm, tự động trả cổng thu ALSA về micro tích hợp của laptop (chỉ gọi khi route đang lệch)."""
        if status.get("jack35_plugged") or not shutil.which("wpctl"):
            return False
        internal_routes = status.get("internal_mic_routes") or []
        jack_routes = status.get("jack35_routes") or []
        active_routes = status.get("active_input_routes") or {}
        switched = False
        for route in internal_routes:
            if route.get("available") == "no" or route.get("index") is None:
                continue
            card_id = str(route["card_id"])
            current_active = str(active_routes.get(card_id) or "")
            if current_active and current_active == str(route.get("name") or ""):
                continue
            card_has_unplugged_jack = any(
                str(jr.get("card_id")) == card_id and jr.get("available") != "yes"
                for jr in jack_routes
            )
            if (
                _is_jack35_route_name(current_active)
                or card_has_unplugged_jack
                or any(s.get("source_type") == "jack35" for s in (status.get("sources") or []))
            ):
                ok, _, _ = await self._run_cmd(
                    "wpctl",
                    "set-route",
                    card_id,
                    str(route["index"]),
                    timeout=3.0,
                )
                if ok:
                    switched = True
        return switched

    async def restore_laptop_mic_default(self, status: Optional[dict[str, Any]] = None) -> Optional[dict[str, Any]]:
        """Đảm bảo micro vật lý (tai nghe/mic tích hợp laptop) mở tiếng và là nguồn mặc định cho trình duyệt."""
        cur = status or await self.get_audio_status()
        if not cur.get("pipewire_available"):
            return None
        if not cur.get("jack35_plugged"):
            if await self.ensure_internal_mic_route(cur):
                await asyncio.sleep(0.15)
                cur = await self.get_audio_status()
        laptop_mic = self._pick_laptop_mic_source(cur)
        if not laptop_mic:
            return None
        await self._ensure_node_ready(laptop_mic, min_volume=0.88)
        vmic_alive = self._virtual_mic_proc is not None and self._virtual_mic_proc.returncode is None
        if not vmic_alive and not laptop_mic.get("is_default") and shutil.which("wpctl"):
            await self._run_cmd("wpctl", "set-default", str(laptop_mic["id"]), timeout=2.5)
        return laptop_mic

    async def ensure_jack35_route(self) -> dict[str, Any]:
        """Chuyển cổng thu ALSA sang Jack 3.5mm (headset-mic / headphone-mic / line) nếu đang cắm hoặc khả dụng."""
        status = await self.get_audio_status()
        routes = status.get("jack35_routes") or []
        if routes and shutil.which("wpctl"):
            # Ưu tiên route đang cắm (available == 'yes'), rồi headset-mic -> headphone-mic -> line
            def _score(r: dict[str, Any]) -> tuple[int, int]:
                avail_rank = 0 if r.get("available") == "yes" else (1 if r.get("available") == "unknown" else 2)
                name = str(r.get("name") or "").lower()
                type_rank = 0 if "headset-mic" in name else (1 if "headphone-mic" in name else 2)
                return (avail_rank, type_rank)

            routes_sorted = sorted(routes, key=_score)
            best = routes_sorted[0]
            if best.get("available") != "no" and best.get("index") is not None:
                await self._run_cmd(
                    "wpctl",
                    "set-route",
                    str(best["card_id"]),
                    str(best["index"]),
                    timeout=3.0,
                )
        refreshed = await self.get_audio_status()
        sources = refreshed.get("sources") or []
        jack_src = next(
            (s for s in sources if s["source_type"] == "jack35"),
            next(
                (s for s in sources if s["source_type"] == "usb" and "analog" in s["name"].lower()),
                next(
                    (s for s in sources if s["source_type"] == "internal" and "analog" in s["name"].lower()),
                    next((s for s in sources if s["source_type"] == "internal"), None),
                ),
            ),
        )
        if not jack_src:
            return {"ok": False, "message": "Không tìm thấy cổng thu analog / Jack 3.5mm trên laptop."}
        return {
            "ok": True,
            "source": {**jack_src, "source_type": "jack35", "description": f"Jack 3.5mm ({jack_src['description']})"},
            "message": f"Đã chọn nguồn thu Jack 3.5mm ({jack_src['description']}).",
        }

    async def ensure_bluetooth_hfp_profile(self, mac: Optional[str] = None) -> dict[str, Any]:
        """Tự động chuyển card Bluetooth PipeWire sang Hands-Free (mSBC 16kHz hoặc HFP) để có Audio/Source."""
        if not shutil.which("wpctl"):
            return {"ok": False, "message": "Thiếu lệnh wpctl để chuyển profile PipeWire."}
        status = await self.get_audio_status()
        cards = status.get("cards") or []
        bt_cards = [c for c in cards if c.get("api") == "bluez5"]
        if mac:
            clean_mac = mac.strip().upper()
            matched = [c for c in bt_cards if c.get("mac") == clean_mac]
            if not matched:
                return {
                    "ok": False,
                    "message": f"Không tìm thấy card âm thanh Bluetooth {clean_mac} trong PipeWire.",
                }
            bt_cards = matched
        if not bt_cards:
            return {
                "ok": False,
                "message": "Chưa thấy card âm thanh Bluetooth nào trong PipeWire (hãy kết nối Bluetooth trước).",
            }

        card = bt_cards[0]
        profiles = card.get("profiles") or []
        # Điện thoại là HFP Audio Gateway; laptop phải chọn Hands-Free / Head Unit.
        # Không chọn profile Audio Gateway vì vai trò đó đảo chiều kết nối.
        preferred_order = (
            "headset-head-unit-msbc",
            "headset-head-unit",
            "hfp-hf",
            "hfp_hf",
        )
        chosen = None
        for key in preferred_order:
            for p in profiles:
                pname = str(p.get("name") or "").lower()
                if key in pname and p.get("available") != "no":
                    chosen = p
                    break
            if chosen:
                break

        if not chosen:
            return {
                "ok": False,
                "message": f"Thiết bị {card['description']} chưa hỗ trợ profile HFP (Hãy bật 'Cuộc gọi điện thoại' trong Bluetooth điện thoại).",
            }

        active_prof_low = str(card.get("active_profile") or "").lower()
        has_bt_audio_source = any(
            s.get("source_type") == "bluetooth" for s in (status.get("sources") or [])
        )
        already_hfp_family = any(
            tag in active_prof_low
            for tag in ("headset-head-unit", "hfp-hf", "hfp_hf", "handsfree", "hsp-hs")
        )
        already_active = (
            active_prof_low == str(chosen["name"] or "").lower()
            or (already_hfp_family and has_bt_audio_source)
        )
        if not already_active:
            ok, _, err = await self._run_cmd(
                "wpctl", "set-profile", str(card["id"]), str(chosen["index"]), timeout=4.0
            )
            if not ok:
                return {"ok": False, "message": f"Không đổi được profile HFP: {err.strip()}"}
            # PipeWire creates the capture/playback nodes asynchronously after profile changes.
            for _ in range(8):
                await asyncio.sleep(0.15)
                refreshed = await self.get_audio_status()
                if any(s.get("source_type") == "bluetooth" for s in refreshed.get("sources") or []):
                    break
        # Ngăn WirePlumber tự chuyển @DEFAULT_AUDIO_SOURCE@ sang bluez_input.* làm liệt mic trình duyệt
        await self.restore_laptop_mic_default()
        return {
            "ok": True,
            "card_id": card["id"],
            "profile": card.get("active_profile") if already_active and card.get("active_profile") else chosen["name"],
            "message": (
                f"Bluetooth HFP đang sẵn sàng ({card.get('active_profile') or chosen['description'] or chosen['name']})."
                if already_active
                else f"Đã kích hoạt Bluetooth HFP ({chosen['description'] or chosen['name']})."
            ),
        }

    async def release_bluetooth_hfp_profile(self, mac: Optional[str] = None) -> bool:
        """Tạm nhả profile Bluetooth HFP trên PipeWire (~0.5s) để giải phóng kênh RFCOMM cho lệnh quay số ATD/AT+CHUP."""
        if not shutil.which("wpctl"):
            return False
        status = await self.get_audio_status()
        cards = status.get("cards") or []
        bt_cards = [c for c in cards if c.get("api") == "bluez5"]
        if mac:
            clean_mac = mac.strip().upper()
            bt_cards = [c for c in bt_cards if c.get("mac") == clean_mac] or bt_cards
        if not bt_cards:
            return False

        card = bt_cards[0]
        profiles = card.get("profiles") or []
        off_prof = next(
            (p for p in profiles if str(p.get("name") or "").lower() == "off"),
            next((p for p in profiles if "a2dp" in str(p.get("name") or "").lower()), None),
        )
        target_idx = str(off_prof["index"]) if off_prof and off_prof.get("index") is not None else "0"
        ok, _, _ = await self._run_cmd("wpctl", "set-profile", str(card["id"]), target_idx, timeout=3.0)
        if ok:
            await asyncio.sleep(0.55)
        return ok

    async def _stop_proc(self, proc: Optional[asyncio.subprocess.Process]) -> None:
        if proc and proc.returncode is None:
            with contextlib.suppress(Exception):
                proc.terminate()
                await asyncio.wait_for(proc.wait(), timeout=2.0)
            if proc.returncode is None:
                with contextlib.suppress(Exception):
                    proc.kill()

    async def _resolve_target_source(
        self, source_target: Optional[str], status: dict[str, Any]
    ) -> Optional[dict[str, Any]]:
        sources = status.get("sources") or []
        if source_target == "jack35":
            res = await self.ensure_jack35_route()
            return res.get("source") if res.get("ok") else None
        if source_target and source_target not in ("auto", "recommended"):
            return next(
                (
                    s
                    for s in sources
                    if s["id"] == source_target
                    or s["name"] == source_target
                    or s["serial"] == source_target
                ),
                None,
            )
        return status.get("recommended_source")

    @staticmethod
    def _pick_laptop_playback_sink(status: dict[str, Any]) -> Optional[dict[str, Any]]:
        """Chọn loa / tai nghe USB trên laptop (bỏ qua sink Bluetooth để không bị vọng ngược về ĐT)."""
        sinks = [
            s
            for s in (status.get("sinks") or [])
            if s.get("bus") != "bluetooth"
            and "bluez" not in str(s.get("name") or "").lower()
            and "telesale_" not in str(s.get("name") or "").lower()
        ]
        if not sinks:
            return None
        # Ưu tiên sink đang là default -> tai nghe USB -> loa tích hợp PCI
        sinks.sort(
            key=lambda s: (
                not bool(s.get("is_default")),
                s.get("bus") != "usb",
                s.get("name", ""),
            )
        )
        return sinks[0]

    @staticmethod
    def _pick_laptop_mic_source(
        status: dict[str, Any], exclude_source: Optional[dict[str, Any]] = None
    ) -> Optional[dict[str, Any]]:
        """Chỉ chọn micro vật lý của người nói (tai nghe cắm dây/USB hoặc mic laptop tích hợp) — KHÔNG bao giờ chọn Bluetooth."""
        jack_plugged = bool(status.get("jack35_plugged"))
        sources = [
            s
            for s in (status.get("sources") or [])
            if s.get("source_type") in ("jack35", "usb", "internal")
            and not s.get("is_playback_monitor")
            and "telesale_" not in str(s.get("name") or "").lower()
            and s.get("id") != (exclude_source or {}).get("id")
            and s.get("name") != (exclude_source or {}).get("name")
        ]
        if not sources:
            return None
        priority = (
            {"jack35": 0, "usb": 1, "internal": 2}
            if jack_plugged
            else {"usb": 0, "internal": 1, "jack35": 2}
        )
        sources.sort(
            key=lambda s: (
                priority.get(str(s.get("source_type") or ""), 9),
                bool(s.get("muted")),
                not bool(s.get("is_default")),
                s.get("name", ""),
            )
        )
        return sources[0]

    @staticmethod
    def _pick_bluetooth_call_sink(status: dict[str, Any], mac: Optional[str] = None) -> Optional[dict[str, Any]]:
        """Tìm sink Bluetooth HFP (`bluez_output.*`) để gửi giọng nói từ mic laptop vào cuộc gọi ĐT."""
        bt_sinks = [
            s
            for s in (status.get("sinks") or [])
            if s.get("bus") == "bluetooth" or "bluez_output" in str(s.get("name") or "").lower()
        ]
        if mac and bt_sinks:
            norm_mac = mac.replace(":", "_").lower()
            matched = [s for s in bt_sinks if norm_mac in str(s.get("name") or "").lower()]
            if matched:
                return matched[0]
        return bt_sinks[0] if bt_sinks else None

    async def ensure_bt_uplink_health(self, status: Optional[dict[str, Any]] = None) -> bool:
        """Tự phục hồi cầu nối 2 chiều Bluetooth <-> Tai nghe / Mic laptop nếu tháo/cắm tai nghe hoặc loopback tắt."""
        if self._monitor_user_disabled:
            return False
        cur = status or await self.get_audio_status()
        sources = cur.get("sources") or []
        bt_src = next((s for s in sources if s.get("source_type") == "bluetooth"), None)
        bt_sink = self._pick_bluetooth_call_sink(cur, bt_src.get("mac") if bt_src else None)
        if not bt_src or not bt_sink:
            return False

        jack_now = bool(cur.get("jack35_plugged"))
        monitor_dead = self._monitor_proc is None or self._monitor_proc.returncode is not None
        uplink_dead = self._uplink_proc is None or self._uplink_proc.returncode is not None
        best_mic = self._pick_laptop_mic_source(cur, exclude_source=bt_src)
        mic_changed = bool(best_mic and best_mic.get("name") != self._uplink_source_name)
        jack_changed = self._last_jack35_plugged is not None and self._last_jack35_plugged != jack_now
        if monitor_dead or uplink_dead or mic_changed or jack_changed:
            await self.configure_route(
                source_target=str(bt_src["id"]),
                monitor_to_headset=True,
                switch_hfp=False,
            )
            return True
        if not jack_now:
            await self.ensure_internal_mic_route(cur)
        if best_mic and best_mic.get("muted"):
            await self._ensure_node_ready(best_mic, min_volume=0.85)
        return False

    async def configure_route(
        self,
        *,
        source_target: Optional[str] = None,
        monitor_to_headset: Optional[bool] = None,
        enable_virtual_mic: Optional[bool] = None,
        switch_hfp: bool = True,
    ) -> dict[str, Any]:
        """Cấu hình định tuyến 2 chiều Bluetooth/Type-C/Jack 3.5mm <-> Tai nghe/Mic Laptop & Virtual Mic."""
        async with self._route_lock:
            return await self._configure_route_locked(
                source_target=source_target,
                monitor_to_headset=monitor_to_headset,
                enable_virtual_mic=enable_virtual_mic,
                switch_hfp=switch_hfp,
            )

    async def _configure_route_locked(
        self,
        *,
        source_target: Optional[str] = None,
        monitor_to_headset: Optional[bool] = None,
        enable_virtual_mic: Optional[bool] = None,
        switch_hfp: bool = True,
    ) -> dict[str, Any]:
        """Thực thi định tuyến PipeWire tuần tự dưới lock để tránh trùng lặp tiến trình loopback."""
        hfp_result = None
        if switch_hfp and source_target != "jack35":
            hfp_result = await self.ensure_bluetooth_hfp_profile()

        status = await self.get_audio_status()
        chosen_source = await self._resolve_target_source(source_target, status)

        if monitor_to_headset is False:
            self._monitor_user_disabled = True
            await self._stop_proc(self._monitor_proc)
            await self._stop_proc(self._uplink_proc)
            self._monitor_proc = None
            self._uplink_proc = None
            self._uplink_source_name = None
            self._monitor_source = None
        elif monitor_to_headset is True:
            self._monitor_user_disabled = False
            if not shutil.which("pw-loopback"):
                return {"ok": False, "message": "Hệ thống chưa có pw-loopback."}
            if not status.get("jack35_plugged"):
                switched = await self.ensure_internal_mic_route(status)
                if switched:
                    await asyncio.sleep(0.2)
                    status = await self.get_audio_status()
                    chosen_source = await self._resolve_target_source(source_target, status)
            if not chosen_source:
                return {
                    "ok": False,
                    "message": "Chưa tìm thấy luồng Bluetooth HFP, Cáp Type-C hoặc Jack 3.5mm để đưa ra tai nghe/loa laptop.",
                }
            await self._stop_proc(self._monitor_proc)
            await self._stop_proc(self._uplink_proc)
            await self._ensure_node_ready(chosen_source, min_volume=0.85)

            laptop_sink = self._pick_laptop_playback_sink(status)
            await self._ensure_node_ready(laptop_sink, min_volume=0.8)
            monitor_args = [
                "pw-loopback",
                "-n",
                "telesale_phone_monitor",
                "-C",
                chosen_source["name"],
            ]
            if laptop_sink:
                monitor_args.extend(["-P", laptop_sink["name"]])
            monitor_args.extend(["-l", "35"])

            self._monitor_proc = await asyncio.create_subprocess_exec(
                *monitor_args,
                stdin=asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.PIPE,
            )
            self._monitor_source = chosen_source["name"]

            # Chiều ngược lại (Uplink): truyền giọng nói từ Mic Tai nghe hoặc Mic Laptop sang cuộc gọi Bluetooth HFP
            if chosen_source.get("source_type") == "bluetooth":
                laptop_mic = self._pick_laptop_mic_source(status, exclude_source=chosen_source)
                bt_sink = self._pick_bluetooth_call_sink(status, chosen_source.get("mac"))
                if laptop_mic and bt_sink:
                    await self._ensure_node_ready(laptop_mic, min_volume=0.85)
                    await self._ensure_node_ready(bt_sink, min_volume=0.85)
                    self._uplink_source_name = laptop_mic["name"]
                    self._last_jack35_plugged = bool(status.get("jack35_plugged"))
                    self._uplink_proc = await asyncio.create_subprocess_exec(
                        "pw-loopback",
                        "-n",
                        "telesale_mic_to_phone",
                        "-C",
                        laptop_mic["name"],
                        "-P",
                        bt_sink["name"],
                        "-l",
                        "35",
                        stdin=asyncio.subprocess.DEVNULL,
                        stdout=asyncio.subprocess.DEVNULL,
                        stderr=asyncio.subprocess.PIPE,
                    )
                    await asyncio.sleep(0.12)
                    if self._uplink_proc.returncode is not None:
                        err_bytes = b""
                        if self._uplink_proc.stderr:
                            with contextlib.suppress(Exception):
                                err_bytes = await self._uplink_proc.stderr.read()
                        logger.warning(
                            "Bluetooth uplink pw-loopback exited early (%s): %s",
                            self._uplink_proc.returncode,
                            err_bytes.decode("utf-8", errors="replace").strip(),
                        )
                else:
                    logger.warning(
                        "Cannot establish Bluetooth uplink: laptop_mic=%s bt_sink=%s",
                        laptop_mic.get("name") if laptop_mic else None,
                        bt_sink.get("name") if bt_sink else None,
                    )

        if enable_virtual_mic is False:
            await self._stop_proc(self._virtual_mic_proc)
            self._virtual_mic_proc = None
            self._virtual_mic_source = None
            await self.restore_laptop_mic_default(status)
        elif enable_virtual_mic is True:
            if not shutil.which("pw-loopback"):
                return {"ok": False, "message": "Hệ thống chưa có pw-loopback."}
            if not chosen_source:
                return {
                    "ok": False,
                    "message": "Chưa có tín hiệu Bluetooth / Type-C hoặc hãy chọn Jack 3.5mm để tạo Virtual Mic cho trình duyệt.",
                }
            await self._stop_proc(self._virtual_mic_proc)
            self._virtual_mic_proc = await asyncio.create_subprocess_exec(
                "pw-loopback",
                "-n",
                "telesale_direct_mic",
                "-C",
                chosen_source["name"],
                "-c",
                "1",
                "-m",
                "[ MONO ]",
                "-o",
                'media.class=Audio/Source node.name=telesale_direct_mic node.description="Telesale Direct Phone (BT/Type-C/3.5mm)"',
                stdin=asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.DEVNULL,
            )
            self._virtual_mic_source = chosen_source["name"]
            await asyncio.sleep(0.35)
            # Đặt làm mic mặc định nếu wpctl hỗ trợ để Browser Free bắt trực tiếp
            refreshed = await self.get_audio_status()
            vmic = next(
                (s for s in refreshed.get("sources", []) if s["name"] == "telesale_direct_mic"),
                None,
            )
            if vmic and shutil.which("wpctl"):
                await self._run_cmd("wpctl", "set-default", str(vmic["id"]), timeout=3.0)

        updated = await self.get_audio_status()
        return {
            "ok": True,
            "hfp": hfp_result,
            "chosen_source": chosen_source,
            "audio": updated,
            "message": "Đã cập nhật định tuyến tín hiệu âm thanh trực tiếp Bluetooth / Type-C / Jack 3.5mm.",
        }

    # ------------------------------------------ Direct Signal Capture -> STT WS
    async def _safe_send(self, ws: WebSocket, payload: dict[str, Any]) -> bool:
        if ws.client_state != WebSocketState.CONNECTED or ws.application_state != WebSocketState.CONNECTED:
            return False
        try:
            await ws.send_json(payload)
            return True
        except Exception:
            return False

    async def _safe_close(self, ws: WebSocket, code: int = 1000, reason: str = "") -> None:
        if ws.application_state == WebSocketState.DISCONNECTED:
            return
        with contextlib.suppress(Exception):
            await ws.close(code=code, reason=reason[:120])

    async def run_direct_stt_stream(
        self,
        websocket: WebSocket,
        *,
        source_id: Optional[str] = None,
        secondary_source_id: Optional[str] = None,
        capture_mode: str = "direct",
        engine: str = "auto",
        deepgram_key: Optional[str] = None,
        groq_key: Optional[str] = None,
    ) -> None:
        """Nhận PCM trực tiếp từ PipeWire source (Bluetooth HFP / USB Type-C) -> STT Real-time."""
        await websocket.accept()

        if not shutil.which("pw-record"):
            await self._safe_send(
                websocket,
                {
                    "type": "error",
                    "message": "Máy tính thiếu lệnh pw-record (pipewire-bin) để thu tín hiệu trực tiếp.",
                },
            )
            await self._safe_close(websocket, 1011, "missing pw-record")
            return

        speakerphone_mode = (capture_mode or "direct").strip().lower() == "speakerphone"
        # Chế độ loa ngoài là thu âm học bằng hai microphone, không chuyển profile
        # Bluetooth vì việc đó có thể làm đổi đường tiếng đang dùng.
        if not speakerphone_mode and source_id != "jack35":
            hfp = await self.ensure_bluetooth_hfp_profile()
            if not hfp.get("ok"):
                logger.info("Bluetooth HFP preparation: %s", hfp.get("message"))
        status = await self.get_audio_status()
        target_source = await self._resolve_target_source(source_id, status)

        # Khi cuộc gọi Bluetooth thật vừa bắt đầu (OFFHOOK), kênh SCO có thể mất vài giây để tạo node bluez_input.
        automatic_source = not source_id or source_id in ("auto", "recommended")
        has_bt_card = any(c.get("api") == "bluez5" for c in (status.get("cards") or []))
        if (
            not speakerphone_mode
            and automatic_source
            and has_bt_card
            and (not target_source or target_source.get("source_type") != "bluetooth")
        ):
            max_wait_steps = 12
            with contextlib.suppress(Exception):
                from app.services.bluetooth_service import bluetooth_service

                bt_call = await bluetooth_service.get_call_state()
                recent_dial = (time.monotonic() - bluetooth_service._last_dial_at) < 12.0
                if bt_call in ("OFFHOOK", "RINGING") or recent_dial:
                    max_wait_steps = 40
            for step in range(max_wait_steps):
                if websocket.client_state != WebSocketState.CONNECTED:
                    return
                if step == 6:
                    with contextlib.suppress(Exception):
                        await self.ensure_bluetooth_hfp_profile()
                await asyncio.sleep(0.25)
                status = await self.get_audio_status()
                target_source = await self._resolve_target_source(source_id, status)
                if target_source and target_source.get("source_type") == "bluetooth":
                    break

        # When automatic routing only finds the laptop's built-in mic, treat it
        # as an acoustic room-capture fallback. Browser capture is used so the
        # user must grant microphone permission for this session.
        if automatic_source and (
            not target_source or target_source.get("source_type") == "internal"
        ):
            await self.restore_laptop_mic_default(status)
            await self._safe_send(
                websocket,
                {
                    "type": "error",
                    "fallback": "browser-mic",
                    "message": "Không thấy đường tiếng Bluetooth/Jack. Đang chuyển sang micro laptop; trình duyệt sẽ hỏi quyền thu âm.",
                },
            )
            await self._safe_close(websocket, 1000, "browser microphone fallback")
            return

        if not target_source:
            await self._safe_send(
                websocket,
                {
                    "type": "error",
                    "message": (
                        "Chưa tìm thấy micro đã chọn. Hãy quét lại và chọn micro gần loa điện thoại."
                        if speakerphone_mode
                        else "Chưa phát hiện luồng Bluetooth HFP / Cáp Type-C. "
                        "Hãy kết nối điện thoại hoặc chọn Jack 3.5mm trong danh sách nguồn thu."
                    ),
                },
            )
            await self._safe_close(websocket, 1008, "no direct phone source")
            return

        caller_mic: dict[str, Any] | None = None
        if speakerphone_mode:
            caller_mic = next(
                (
                    source for source in (status.get("sources") or [])
                    if secondary_source_id
                    and secondary_source_id in (source.get("id"), source.get("name"), source.get("serial"))
                ),
                None,
            )
            if not caller_mic:
                await self._safe_send(
                    websocket,
                    {"type": "error", "message": "Hãy chọn micro thứ hai cho giọng nói của bạn."},
                )
                await self._safe_close(websocket, 1008, "missing caller microphone")
                return
            if caller_mic.get("id") == target_source.get("id") or caller_mic.get("name") == target_source.get("name"):
                await self._safe_send(
                    websocket,
                    {"type": "error", "message": "Hai vai trò cần dùng hai micro khác nhau để thu riêng hai phía."},
                )
                await self._safe_close(websocket, 1008, "duplicate audio source")
                return
            for source in (target_source, caller_mic):
                if source.get("source_type") in ("bluetooth", "virtual") or source.get("is_playback_monitor"):
                    await self._safe_send(
                        websocket,
                        {"type": "error", "message": "Chế độ loa ngoài cần hai đầu vào micro riêng, không dùng Bluetooth trực tiếp hoặc nguồn monitor."},
                    )
                    await self._safe_close(websocket, 1008, "invalid acoustic microphone")
                    return

        # Secrets are resolved on the backend only. Query/body keys are ignored.
        resolved_dg = resolve_deepgram_key(None)
        resolved_groq = resolve_groq_api_key()
        requested_engine = (engine or "auto").strip().lower()
        chosen_engine, provider_reason = choose_provider(
            requested_engine,
            groq_configured=bool(resolved_groq),
            deepgram_configured=bool(resolved_dg),
            live=True,
        )

        if chosen_engine in ("local", "pho-whisper"):
            from app.services.local_asr_service import is_available as local_asr_available

            if not local_asr_available():
                # Không có API key lẫn model PhoWhisper 3GB offline -> Tự động bắc cầu âm thanh Bluetooth
                # sang PipeWire Virtual Mic và chuyển mượt về Web Speech API miễn phí của trình duyệt!
                with contextlib.suppress(Exception):
                    await self.configure_route(
                        source_target=str(target_source["id"]),
                        monitor_to_headset=True,
                        enable_virtual_mic=True,
                        switch_hfp=False,
                    )
                await self._safe_send(
                    websocket,
                    {
                        "type": "error",
                        "fallback": "browser-mic",
                        "message": "Tự động chuyển sang Web Speech trình duyệt kết hợp Virtual Mic.",
                    },
                )
                await self._safe_close(websocket, 1000, "fallback to browser speech")
                return
            chosen_engine = "pho-whisper"

        if chosen_engine == "none":
            await self._safe_send(
                websocket,
                {
                    "type": "error",
                    "message": f"Không có provider khả dụng: {provider_reason}.",
                },
            )
            await self._safe_close(websocket, 1008, "missing stt key")
            return

        # Bảo đảm cầu nối âm thanh 2 chiều (Loa/Tai nghe + Mic Laptop <-> Bluetooth) luôn sống khi gọi thật
        if (
            not speakerphone_mode
            and target_source.get("source_type") == "bluetooth"
            and not self._monitor_user_disabled
        ):
            monitor_dead = self._monitor_proc is None or self._monitor_proc.returncode is not None
            uplink_dead = self._uplink_proc is None or self._uplink_proc.returncode is not None
            if monitor_dead or uplink_dead:
                with contextlib.suppress(Exception):
                    await self.configure_route(
                        source_target=str(target_source["id"]),
                        monitor_to_headset=True,
                        switch_hfp=False,
                    )
                status = await self.get_audio_status()
                refreshed_target = await self._resolve_target_source(source_id, status)
                if refreshed_target:
                    target_source = refreshed_target

        # Tự động bật tiếng & chuẩn hóa route mic nội bộ nếu vừa rút tai nghe
        if not speakerphone_mode and not status.get("jack35_plugged"):
            if await self.ensure_internal_mic_route(status):
                await asyncio.sleep(0.2)
                status = await self.get_audio_status()
        await self._ensure_node_ready(target_source, min_volume=0.85)
        target_source = {**target_source, "muted": False}

        async def start_capture(source: dict[str, Any]) -> asyncio.subprocess.Process:
            cmd = [
                "pw-record",
                "--target",
                source["name"],
                "--rate",
                str(SAMPLE_RATE),
                "--channels",
                str(CHANNELS),
                "--format",
                "s16",
                "--latency",
                "40ms",
                "-",
            ]
            return await asyncio.create_subprocess_exec(
                *cmd,
                stdin=asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )

        # Thu luồng chính từ điện thoại / nguồn đang chọn.
        try:
            rec_proc = await start_capture(target_source)
        except Exception as exc:
            await self._safe_send(
                websocket,
                {
                    "type": "error",
                    "fallback": "browser-mic",
                    "message": f"Không mở được luồng âm thanh trực tiếp ({exc}) — tự động chuyển sang Micro trình duyệt.",
                },
            )
            await self._safe_close(websocket, 1000, "pw-record fallback")
            return

        if not speakerphone_mode:
            caller_mic = (
                self._pick_laptop_mic_source(status, exclude_source=target_source)
                if target_source.get("source_type") == "bluetooth"
                else None
            )
            if caller_mic:
                await self._ensure_node_ready(caller_mic, min_volume=0.85)
                caller_mic = {**caller_mic, "muted": False}
        elif caller_mic:
            await self._ensure_node_ready(caller_mic, min_volume=0.85)
            caller_mic = {**caller_mic, "muted": False}
        caller_proc: asyncio.subprocess.Process | None = None
        if caller_mic and caller_mic.get("name") != target_source.get("name"):
            try:
                caller_proc = await start_capture(caller_mic)
            except Exception as exc:
                logger.warning("Could not capture caller microphone alongside Bluetooth audio: %s", exc)
                if speakerphone_mode:
                    await self._stop_proc(rec_proc)
                    await self._safe_send(
                        websocket,
                        {"type": "error", "message": f"Không mở được micro thứ hai: {exc}"},
                    )
                    await self._safe_close(websocket, 1011, "second microphone failed")
                    return

        stream_source = dict(target_source)
        if caller_proc and caller_mic:
            stream_source["description"] = (
                f"Loa ngoài · Khách: {target_source['description']} · Bạn: {caller_mic['description']}"
                if speakerphone_mode
                else f"2 chiều · Khách: {target_source['description']} · Bạn: {caller_mic['description']}"
            )
        elif target_source.get("source_type") == "bluetooth":
            reason = "micro đang tắt tiếng" if caller_mic and caller_mic.get("muted") else "chưa có micro laptop"
            stream_source["description"] = f"Bluetooth · {target_source['description']} · {reason}"

        await self._safe_send(
            websocket,
            {
                "type": "ready",
                "engine": chosen_engine,
                "provider_reason": provider_reason,
                "source_id": target_source["id"],
                "source_name": target_source["name"],
                "source_label": stream_source["description"],
                "source_type": target_source["source_type"],
                "two_way_capture": caller_proc is not None,
                "muted": bool(target_source.get("muted")),
            },
        )

        stop_event = asyncio.Event()

        pong_event = asyncio.Event()

        async def _ws_control_loop() -> None:
            try:
                while not stop_event.is_set():
                    msg = await asyncio.wait_for(websocket.receive(), timeout=45.0)
                    if msg["type"] == "websocket.disconnect":
                        stop_event.set()
                        return
                    txt = msg.get("text")
                    if txt:
                        with contextlib.suppress(ValueError):
                            data = json.loads(txt)
                            if str(data.get("type", "")).lower() in ("stop", "closestream"):
                                stop_event.set()
                                return
                            if str(data.get("type", "")).lower() == "pong":
                                pong_event.set()
            except asyncio.TimeoutError:
                await self._safe_send(websocket, {"type": "error", "message": "WebSocket heartbeat timeout"})
                stop_event.set()
            except Exception:
                stop_event.set()

        async def _heartbeat() -> None:
            while not stop_event.is_set():
                await asyncio.sleep(15)
                pong_event.clear()
                if not await self._safe_send(websocket, {"type": "ping", "timestamp": time.time()}):
                    stop_event.set()
                    return
                try:
                    await asyncio.wait_for(pong_event.wait(), timeout=15)
                except asyncio.TimeoutError:
                    await self._safe_send(websocket, {"type": "error", "message": "WebSocket heartbeat timeout"})
                    stop_event.set()
                    return

        self.active_direct_streams += 1
        try:
            await self._stream_dual_channel(
                websocket, rec_proc, caller_proc, target_source, caller_mic,
                chosen_engine, stop_event, _ws_control_loop, _heartbeat,
            )
        finally:
            self.active_direct_streams = max(0, self.active_direct_streams - 1)
            stop_event.set()
            await self._stop_proc(rec_proc)
            await self._stop_proc(caller_proc)
            await self._safe_close(websocket, 1000, "direct stt closed")

    async def unmute_source(self, source_id: Optional[str] = None) -> dict[str, Any]:
        """Bật tiếng (unmute) nguồn thu PipeWire và trả về trạng thái mới nhất."""
        if not shutil.which("wpctl"):
            return {"ok": False, "message": "Hệ thống thiếu lệnh wpctl."}
        status = await self.get_audio_status()
        if not source_id or source_id in ("auto", "recommended"):
            await self.restore_laptop_mic_default(status)
            status = await self.get_audio_status()
        target = await self._resolve_target_source(source_id, status)
        if not target:
            return {"ok": False, "message": "Không tìm thấy nguồn thu âm thanh cần bật tiếng."}
        ok, _, err = await self._run_cmd("wpctl", "set-mute", str(target["id"]), "0", timeout=3.0)
        if not ok:
            return {"ok": False, "message": f"Không bật tiếng được {target['description']}: {err.strip()}"}
        # Nếu mức âm lượng quá thấp (< 25%), nâng lên 80% để nhận giọng tốt hơn
        if float(target.get("volume", 1.0)) < 0.08:
            await self._run_cmd("wpctl", "set-volume", str(target["id"]), "0.80", timeout=2.5)
        refreshed = await self.get_audio_status()
        return {
            "ok": True,
            "message": f"Đã bật tiếng nguồn thu: {target['description']}",
            "audio": refreshed,
        }

    async def run_audio_level_monitor(
        self,
        websocket: WebSocket,
        source_id: Optional[str] = None,
    ) -> None:
        """Stream mức dao động âm lượng (không gọi STT API) để người dùng kiểm tra tín hiệu âm thanh."""
        await websocket.accept()
        if not shutil.which("pw-record"):
            await self._safe_send(
                websocket,
                {"type": "error", "message": "Thiếu pw-record để đo dao động âm lượng."},
            )
            await self._safe_close(websocket, 1011, "missing pw-record")
            return

        status = await self.get_audio_status()
        target_source = await self._resolve_target_source(source_id, status)
        if not target_source:
            await self._safe_send(
                websocket,
                {"type": "error", "message": "Chưa có nguồn thu âm thanh khả dụng."},
            )
            await self._safe_close(websocket, 1008, "no source")
            return

        try:
            rec_proc = await asyncio.create_subprocess_exec(
                "pw-record",
                "--target",
                target_source["name"],
                "--rate",
                str(SAMPLE_RATE),
                "--channels",
                str(CHANNELS),
                "--format",
                "s16",
                "--latency",
                "40ms",
                "-",
                stdin=asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
        except Exception as exc:
            await self._safe_send(websocket, {"type": "error", "message": str(exc)})
            await self._safe_close(websocket, 1011, "pw-record failed")
            return

        await self._safe_send(
            websocket,
            {
                "type": "ready",
                "source_id": target_source["id"],
                "source_name": target_source["name"],
                "source_label": target_source["description"],
                "source_type": target_source["source_type"],
                "muted": bool(target_source.get("muted")),
            },
        )

        stop_event = asyncio.Event()

        async def _ctrl() -> None:
            try:
                while not stop_event.is_set():
                    msg = await websocket.receive()
                    if msg["type"] == "websocket.disconnect":
                        stop_event.set()
                        return
            except Exception:
                stop_event.set()

        async def _reader() -> None:
            assert rec_proc.stdout is not None
            pcm_reader = _Pcm16StreamReader(rec_proc.stdout)
            noise_floor = 90.0
            last_sent = 0.0
            frame_idx = 0
            while not stop_event.is_set():
                chunk = await pcm_reader.read_frame(FRAME_BYTES)
                if not chunk:
                    break
                frame_idx += 1
                rms = compute_pcm16_rms(chunk)
                if frame_idx > 1:
                    noise_floor = 0.94 * noise_floor + 0.06 * min(rms, 350.0)
                threshold = max(65.0, min(650.0, noise_floor * 1.75))
                speaking = rms >= threshold
                now = time.monotonic()
                if now - last_sent >= 0.065:
                    last_sent = now
                    await self._safe_send(
                        websocket,
                        {
                            "type": "level",
                            "level": rms_to_meter_level(rms),
                            "peak": rms_to_meter_level(compute_pcm16_peak(chunk)),
                            "bands": compute_pcm16_spectrum(chunk, 16),
                            "speaking": speaking,
                            "rms": round(rms, 1),
                            "muted": bool(target_source.get("muted")),
                            "source_type": target_source["source_type"],
                            "source_label": target_source["description"],
                        },
                    )

        tasks = [asyncio.create_task(_reader()), asyncio.create_task(_ctrl())]
        try:
            await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        finally:
            stop_event.set()
            for t in tasks:
                t.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            await self._stop_proc(rec_proc)
            await self._safe_close(websocket, 1000, "monitor closed")

    async def _stream_to_deepgram(
        self,
        websocket: WebSocket,
        rec_proc: asyncio.subprocess.Process,
        dg_key: str,
        source: dict[str, Any],
        stop_event: asyncio.Event,
        control_coro_factory: Any,
        *,
        secondary_proc: asyncio.subprocess.Process | None = None,
    ) -> None:
        from websockets.asyncio.client import connect

        base_url = os.getenv("DEEPGRAM_WS_URL", "").strip()
        if not base_url:
            base_url = (
                "wss://api.deepgram.com/v1/listen?model=nova-2&language=vi"
                f"&encoding=linear16&sample_rate={SAMPLE_RATE}&channels={CHANNELS}"
                "&interim_results=true&smart_format=true&endpointing=300"
            )

        try:
            dg = await connect(
                base_url,
                additional_headers={"Authorization": f"Token {dg_key}"},
                open_timeout=10,
                max_size=None,
                proxy=None,
            )
        except Exception as exc:
            await self._safe_send(
                websocket, {"type": "error", "message": f"Không kết nối được Deepgram: {exc}"}
            )
            return

        async def _pump_audio() -> None:
            assert rec_proc.stdout is not None
            last_meter_at = 0.0
            async for chunk in _iter_mixed_pcm16_frames(rec_proc, secondary_proc):
                if stop_event.is_set():
                    break
                await dg.send(chunk)
                now = time.monotonic()
                if now - last_meter_at >= 0.065:
                    last_meter_at = now
                    rms = compute_pcm16_rms(chunk)
                    await self._safe_send(
                        websocket,
                        {
                            "type": "level",
                            "level": rms_to_meter_level(rms),
                            "peak": rms_to_meter_level(compute_pcm16_peak(chunk)),
                            "bands": compute_pcm16_spectrum(chunk, 16),
                            "speaking": rms >= 65.0,
                            "rms": round(rms, 1),
                            "source_type": source["source_type"],
                            "source_label": source["description"],
                        },
                    )
            with contextlib.suppress(Exception):
                await dg.send(json.dumps({"type": "CloseStream"}))

        async def _pump_dg() -> None:
            async for raw in dg:
                if isinstance(raw, bytes):
                    continue
                with contextlib.suppress(ValueError):
                    data = json.loads(raw)
                    parsed = _extract_transcript(data)
                    if parsed:
                        text, is_final = parsed
                        await self._safe_send(
                            websocket,
                            {
                                "text": text,
                                "is_final": is_final,
                                "engine": "deepgram",
                                "source_type": source["source_type"],
                            },
                        )

        tasks = [
            asyncio.create_task(_pump_audio()),
            asyncio.create_task(_pump_dg()),
            asyncio.create_task(control_coro_factory()),
        ]
        try:
            await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        finally:
            stop_event.set()
            for t in tasks:
                t.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            with contextlib.suppress(Exception):
                await dg.close()

    async def _stream_dual_channel(
        self,
        websocket: WebSocket,
        customer_proc: asyncio.subprocess.Process,
        agent_proc: asyncio.subprocess.Process | None,
        customer_source: dict[str, Any],
        agent_source: dict[str, Any] | None,
        provider: str,
        stop_event: asyncio.Event,
        control_coro_factory: Any,
        heartbeat_coro_factory: Any,
    ) -> None:
        """VAD and transcribe each capture independently, preserving speaker labels."""
        customer_label = (
            "unknown/mixed"
            if customer_source.get("source_type") == "virtual"
            else "customer"
        )
        streams: list[tuple[str, asyncio.subprocess.Process, dict[str, Any]]] = [
            (customer_label, customer_proc, customer_source),
        ]
        if agent_proc is not None and agent_source is not None:
            streams.append(("agent", agent_proc, agent_source))
        queues: dict[str, asyncio.Queue[bytes | None]] = {
            speaker: asyncio.Queue(maxsize=8) for speaker, _, _ in streams
        }
        call_id = f"call-{int(time.time() * 1000)}"

        total_frames_captured = 0

        async def read_channel(speaker: str, proc: asyncio.subprocess.Process, source: dict[str, Any]) -> None:
            nonlocal total_frames_captured
            segmenter = VadSegmenter(min_speech_s=0.32, silence_s=0.50, max_segment_s=4.5)
            last_level = 0.0
            active_proc = proc
            active_reader = _Pcm16StreamReader(proc.stdout) if proc.stdout else None
            active_source = source
            was_in_speech = False
            reopen_attempts = 0
            channel_frames = 0
            try:
                while not stop_event.is_set():
                    if active_reader is None:
                        break
                    frame = await active_reader.read_frame(FRAME_BYTES)
                    if frame is None:
                        if channel_frames == 0 and active_proc.stderr is not None:
                            with contextlib.suppress(Exception):
                                err_txt = (await active_proc.stderr.read()).decode("utf-8", errors="replace").strip()
                                if err_txt:
                                    logger.warning("pw-record (%s / %s) exited: %s", speaker, active_source.get("name"), err_txt)
                        # Khi vừa quay số Bluetooth HFP hoặc tháo tai nghe USB/3.5mm giữa cuộc gọi,
                        # tự mở lại luồng pw-record tương ứng thay vì làm đứt transcript 2 chiều.
                        if speaker == "customer" and active_source.get("source_type") == "bluetooth" and reopen_attempts < 3 and not stop_event.is_set():
                            reopen_attempts += 1
                            await self._stop_proc(active_proc)
                            await asyncio.sleep(0.45)
                            refreshed = await self.get_audio_status()
                            new_src = next(
                                (
                                    s
                                    for s in (refreshed.get("sources") or [])
                                    if s.get("source_type") == "bluetooth"
                                ),
                                None,
                            )
                        elif speaker == "agent" and customer_source.get("source_type") == "bluetooth" and reopen_attempts < 4 and not stop_event.is_set():
                            reopen_attempts += 1
                            await self._stop_proc(active_proc)
                            await asyncio.sleep(0.45)
                            refreshed = await self.get_audio_status()
                            if not refreshed.get("jack35_plugged"):
                                await self.ensure_internal_mic_route(refreshed)
                                refreshed = await self.get_audio_status()
                            new_src = self._pick_laptop_mic_source(refreshed, exclude_source=customer_source)
                            if new_src:
                                await self._ensure_node_ready(new_src, min_volume=0.88)
                        else:
                            new_src = None
                        if new_src:
                            active_source = new_src
                            with contextlib.suppress(Exception):
                                active_proc = await asyncio.create_subprocess_exec(
                                    "pw-record",
                                    "--target",
                                    active_source["name"],
                                    "--rate",
                                    str(SAMPLE_RATE),
                                    "--channels",
                                    str(CHANNELS),
                                    "--format",
                                    "s16",
                                    "--latency",
                                    "40ms",
                                    "-",
                                    stdin=asyncio.subprocess.DEVNULL,
                                    stdout=asyncio.subprocess.PIPE,
                                    stderr=asyncio.subprocess.PIPE,
                                )
                                active_reader = _Pcm16StreamReader(active_proc.stdout) if active_proc.stdout else None
                                continue
                        break
                    channel_frames += 1
                    total_frames_captured += 1
                    segments = segmenter.feed(frame)
                    is_speaking_now = bool(segmenter.frames) or bool(segments)
                    if is_speaking_now and not was_in_speech:
                        was_in_speech = True
                        await self._safe_send(
                            websocket,
                            {"type": "vad", "status": "speaking", "speaker": speaker},
                        )
                    elif not is_speaking_now:
                        was_in_speech = False

                    now = time.monotonic()
                    if now - last_level >= 0.085:
                        last_level = now
                        rms = compute_pcm16_rms(frame)
                        await self._safe_send(websocket, {
                            "type": "level", "speaker": speaker,
                            "level": rms_to_meter_level(rms),
                            "peak": rms_to_meter_level(compute_pcm16_peak(frame)),
                            "bands": compute_pcm16_spectrum(frame, 16),
                            "speaking": is_speaking_now or rms >= 80.0, "rms": round(rms, 1),
                            "source_type": active_source.get("source_type"),
                            "source_label": active_source.get("description"),
                        })
                    for segment in segments:
                        try:
                            queues[speaker].put_nowait(segment.pcm)
                        except asyncio.QueueFull:
                            logger.warning("Dropping full %s STT queue", speaker)
                for segment in segmenter.flush():
                    with contextlib.suppress(asyncio.QueueFull):
                        queues[speaker].put_nowait(segment.pcm)
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.exception("%s PCM stream failed", speaker)
            finally:
                if active_proc is not proc:
                    await self._stop_proc(active_proc)
                with contextlib.suppress(asyncio.QueueFull):
                    queues[speaker].put_nowait(None)

        async def transcribe_channel(speaker: str, source: dict[str, Any]) -> None:
            queue = queues[speaker]
            while True:
                try:
                    pcm = await asyncio.wait_for(queue.get(), timeout=0.5)
                except asyncio.TimeoutError:
                    if stop_event.is_set():
                        return
                    continue
                if pcm is None:
                    return
                started = time.perf_counter()
                await self._safe_send(websocket, {"type": "vad", "status": "transcribing", "speaker": speaker})
                try:
                    result = await transcribe_async(pcm, provider, sample_rate=SAMPLE_RATE)
                    text = str(result.get("text") or "").strip()
                    low = re.sub(r"[^\w\sÀ-ỹ]", "", text.lower()).strip()
                    if text and low not in _WHISPER_HALLUCINATIONS and len(low) >= 2:
                        await self._safe_send(websocket, {
                            "type": "transcript", "speaker": speaker, "text": text,
                            "is_final": True, "engine": provider,
                            "latency_ms": result.get("latency_ms", round((time.perf_counter() - started) * 1000, 1)),
                            "call_id": call_id, "stream_id": speaker,
                            "sample_rate": SAMPLE_RATE, "codec": "pcm_s16le",
                            "timestamp": time.time(), "source_type": source.get("source_type"),
                        })
                except Exception as exc:
                    logger.warning("%s %s STT error: %s", speaker, provider, exc)
                    err_text = str(exc).lower()
                    if "429" in err_text or "rate limit" in err_text:
                        await asyncio.sleep(1.5)
                        with contextlib.suppress(Exception):
                            retry_res = await transcribe_async(pcm, provider, sample_rate=SAMPLE_RATE)
                            retry_txt = str(retry_res.get("text") or "").strip()
                            retry_low = re.sub(r"[^\w\sÀ-ỹ]", "", retry_txt.lower()).strip()
                            if retry_txt and retry_low not in _WHISPER_HALLUCINATIONS and len(retry_low) >= 2:
                                await self._safe_send(websocket, {
                                    "type": "transcript", "speaker": speaker, "text": retry_txt,
                                    "is_final": True, "engine": provider,
                                    "latency_ms": retry_res.get("latency_ms", round((time.perf_counter() - started) * 1000, 1)),
                                    "call_id": call_id, "stream_id": speaker,
                                    "sample_rate": SAMPLE_RATE, "codec": "pcm_s16le",
                                    "timestamp": time.time(), "source_type": source.get("source_type"),
                                })
                                continue
                    if "401" in err_text or "403" in err_text or "invalid api key" in err_text:
                        with contextlib.suppress(Exception):
                            await self.configure_route(
                                source_target=str(customer_source["id"]),
                                monitor_to_headset=True,
                                enable_virtual_mic=True,
                                switch_hfp=False,
                            )
                        await self._safe_send(
                            websocket,
                            {
                                "type": "error",
                                "fallback": "browser-mic",
                                "message": f"Chuyển tự động sang Web Speech trình duyệt ({exc})",
                            },
                        )
                        stop_event.set()
                        return
                    await self._safe_send(websocket, {"type": "error", "speaker": speaker, "message": f"Lỗi {provider} STT: {exc}"})
                finally:
                    queue.task_done()

        async def _bridge_health_loop() -> None:
            if customer_source.get("source_type") != "bluetooth":
                return
            while not stop_event.is_set():
                await asyncio.sleep(2.5)
                if stop_event.is_set():
                    return
                with contextlib.suppress(Exception):
                    await self.ensure_bt_uplink_health()

        media_tasks: list[asyncio.Task[Any]] = []
        for speaker, proc, source in streams:
            media_tasks.append(asyncio.create_task(read_channel(speaker, proc, source), name=f"audio-{speaker}-vad"))
            media_tasks.append(asyncio.create_task(transcribe_channel(speaker, source), name=f"audio-{speaker}-stt"))
        media_done = asyncio.ensure_future(asyncio.gather(*media_tasks))
        control_task = asyncio.create_task(control_coro_factory(), name="audio-ws-control")
        heartbeat_task = asyncio.create_task(heartbeat_coro_factory(), name="audio-ws-heartbeat")
        health_task = asyncio.create_task(_bridge_health_loop(), name="audio-bt-health")
        tasks = [*media_tasks, media_done, control_task, heartbeat_task, health_task]
        started_at = time.monotonic()
        try:
            done, _ = await asyncio.wait(
                (media_done, control_task, heartbeat_task),
                return_when=asyncio.FIRST_COMPLETED,
            )
            for task in done:
                if task.exception() is not None:
                    logger.debug("Audio pipeline task ended: %s", task.exception())
            # Nếu pw-record thoát sớm ngay khi vừa bấm Bật mic trong cuộc gọi thật (0 frame PCM thu được)
            # và người dùng chưa bấm dừng -> tự động chuyển mượt sang Micro trình duyệt thay vì tắt ngấm mic!
            if (
                media_done in done
                and not stop_event.is_set()
                and total_frames_captured == 0
                and (time.monotonic() - started_at) < 4.5
            ):
                await self.restore_laptop_mic_default()
                await self._safe_send(
                    websocket,
                    {
                        "type": "error",
                        "fallback": "browser-mic",
                        "message": "Kênh PipeWire trực tiếp đang bận trong cuộc gọi — tự động chuyển sang Micro trình duyệt.",
                    },
                )
        finally:
            stop_event.set()
            for task in tasks:
                if not task.done():
                    task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)

    async def _stream_to_groq_vad(
        self,
        websocket: WebSocket,
        rec_proc: asyncio.subprocess.Process,
        groq_key: Optional[str],
        source: dict[str, Any],
        stop_event: asyncio.Event,
        control_coro_factory: Any,
        *,
        engine: str = "groq",
        secondary_proc: asyncio.subprocess.Process | None = None,
    ) -> None:
        """Local Silero VAD followed by PhoWhisper or Groq transcription."""
        assert rec_proc.stdout is not None
        from app.services.local_vad import FRAME_BYTES as VAD_FRAME_BYTES, create_vad_stream

        if engine == "pho-whisper":
            from app.services.local_asr_service import transcribe_pcm16, warmup

            asyncio.create_task(asyncio.to_thread(warmup), name="phowhisper-direct-warmup")

        speech_queue: asyncio.Queue[Optional[bytes]] = asyncio.Queue(maxsize=12)

        async def _vad_reader() -> None:
            pre_roll: deque[bytes] = deque(maxlen=4)  # 200ms trước khi bắt đầu nói
            speech_frames: list[bytes] = []
            speaking = False
            silence_count = 0
            noise_floor = 90.0
            last_meter_at = 0.0
            frame_idx = 0
            vad_buffer = bytearray()
            vad_stream = create_vad_stream()

            try:
                async for chunk in _iter_mixed_pcm16_frames(rec_proc, secondary_proc):
                    if stop_event.is_set():
                        break
                    frame_idx += 1
                    rms = compute_pcm16_rms(chunk)

                    now = time.monotonic()
                    if now - last_meter_at >= 0.065:
                        last_meter_at = now
                        await self._safe_send(
                            websocket,
                            {
                                "type": "level",
                                "level": rms_to_meter_level(rms),
                                "peak": rms_to_meter_level(compute_pcm16_peak(chunk)),
                                "bands": compute_pcm16_spectrum(chunk, 16),
                                "speaking": speaking,
                                "rms": round(rms, 1),
                                "source_type": source["source_type"],
                                "source_label": source["description"],
                            },
                        )

                    vad_buffer.extend(chunk)
                    while len(vad_buffer) >= VAD_FRAME_BYTES:
                        vad_frame = bytes(vad_buffer[:VAD_FRAME_BYTES])
                        del vad_buffer[:VAD_FRAME_BYTES]
                        frame_idx += 1
                        frame_rms = compute_pcm16_rms(vad_frame)
                        if vad_stream is not None:
                            is_speech = vad_stream.is_speech(vad_frame)
                        else:
                            threshold = max(65.0, min(650.0, noise_floor * 1.75))
                            is_speech = frame_rms >= threshold
                            if not speaking and frame_idx > 1:
                                noise_floor = 0.94 * noise_floor + 0.06 * min(frame_rms, 350.0)

                        if not speaking:
                            pre_roll.append(vad_frame)
                            if is_speech and frame_idx > 1:
                                speaking = True
                                silence_count = 0
                                speech_frames = list(pre_roll)
                        else:
                            speech_frames.append(vad_frame)
                            if is_speech:
                                silence_count = 0
                            else:
                                silence_count += 1

                            # Chốt nhanh hơn cho Groq; giữ đoạn dài hơn cho PhoWhisper để không giảm chất lượng.
                            max_frames = 80 if engine == "groq" else 110
                            silence_frames = 10 if engine == "groq" else 15
                            if silence_count >= silence_frames or len(speech_frames) >= max_frames:
                                if len(speech_frames) >= (14 if engine == "pho-whisper" else 8):
                                    pcm = b"".join(speech_frames)
                                    if not speech_queue.full():
                                        await speech_queue.put(pcm)
                                speaking = False
                                silence_count = 0
                                speech_frames = []
                                pre_roll.clear()
            finally:
                if len(speech_frames) >= (14 if engine == "pho-whisper" else 8):
                    with contextlib.suppress(Exception):
                        speech_queue.put_nowait(b"".join(speech_frames))
                with contextlib.suppress(Exception):
                    await speech_queue.put(None)

        async def _transcribe_worker() -> None:
            while True:
                pcm = await speech_queue.get()
                if pcm is None:
                    break
                try:
                    await self._safe_send(
                        websocket,
                        {"type": "vad", "status": "transcribing", "source_type": source["source_type"]},
                    )
                    if engine == "pho-whisper":
                        res = await asyncio.to_thread(transcribe_pcm16, pcm, SAMPLE_RATE)
                    else:
                        wav_bytes = pcm16_to_wav_bytes(pcm, SAMPLE_RATE, clean_dc=True)
                        res = await asyncio.to_thread(
                            transcribe_audio_groq,
                            api_key=groq_key,
                            filename="direct_call.wav",
                            audio_bytes=wav_bytes,
                            content_type="audio/wav",
                            language="vi",
                        )
                    text = str(res.get("text") or "").strip()
                    low = re.sub(r"[^\w\sÀ-ỹ]", "", text.lower()).strip()
                    if text and low not in _WHISPER_HALLUCINATIONS and len(low) >= 2:
                        await self._safe_send(
                            websocket,
                            {
                                "text": text,
                                "is_final": True,
                                "engine": engine,
                                "source_type": source["source_type"],
                            },
                        )
                except Exception as exc:
                    logger.warning("Direct %s STT error: %s", engine, exc)
                    await self._safe_send(
                        websocket,
                        {"type": "error", "message": f"Lỗi Whisper STT: {exc}"},
                    )

        reader_task = asyncio.create_task(_vad_reader())
        worker_task = asyncio.create_task(_transcribe_worker())
        control_task = asyncio.create_task(control_coro_factory())
        try:
            await asyncio.wait(
                [reader_task, worker_task, control_task],
                return_when=asyncio.FIRST_COMPLETED,
            )
        finally:
            stop_event.set()
            control_task.cancel()
            # Khi nguồn PCM kết thúc bình thường, chờ Whisper xử lý nốt đoạn thoại
            # đã đưa vào queue trước khi đóng websocket. Khi client ngắt kết nối,
            # dừng ngay reader/worker để không giữ tài nguyên.
            if reader_task.done() and not reader_task.cancelled():
                await asyncio.gather(reader_task, return_exceptions=True)
                try:
                    await asyncio.wait_for(worker_task, timeout=8.0)
                except asyncio.TimeoutError:
                    worker_task.cancel()
            else:
                reader_task.cancel()
                worker_task.cancel()
            await asyncio.gather(
                reader_task,
                worker_task,
                control_task,
                return_exceptions=True,
            )


audio_bridge_service = AudioBridgeService()
