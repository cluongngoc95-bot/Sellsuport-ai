"""ADB service — điều khiển cuộc gọi trên smartphone Android qua ADB (USB / Wi-Fi).

Nguyên tắc:
- Mọi lệnh `adb` chạy bằng `asyncio.create_subprocess_exec` (không chặn event loop).
- Không bao giờ raise ra ngoài khi máy chưa cài `adb`, chưa cắm điện thoại, thiết bị
  `unauthorized`/`offline` hay lệnh bị treo: luôn trả về kết quả có cấu trúc.
- Hỗ trợ Mock Mode (bật/tắt động) giả lập chu trình IDLE -> OFFHOOK -> IDLE.
"""

from __future__ import annotations

import asyncio
import logging
import os
import re
import shutil
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Literal, Optional

logger = logging.getLogger("telesale.adb")

CallState = Literal["IDLE", "RINGING", "OFFHOOK"]
ConnectionType = Literal["usb", "wifi", "bluetooth", "mock"]

KNOWN_PHONE_USB_VENDORS: dict[str, str] = {
    "04e8": "Samsung",
    "18d1": "Google / Android",
    "2717": "Xiaomi / Redmi / POCO",
    "22d9": "OPPO / Realme",
    "2d95": "Vivo",
    "2a70": "OnePlus",
    "12d1": "Huawei",
    "05ac": "Apple iPhone",
    "0fce": "Sony Xperia",
    "0b05": "ASUS",
    "22b8": "Motorola",
    "17ef": "Lenovo",
    "1004": "LG",
    "0bb4": "HTC",
    "0e8d": "MediaTek",
    "05c6": "Qualcomm",
}

CALL_STATE_MAP: dict[int, CallState] = {0: "IDLE", 1: "RINGING", 2: "OFFHOOK"}
_CALL_STATE_RE = re.compile(r"mCallState\s*=\s*(-?\d+)")
_WAKEFULNESS_RE = re.compile(r"mWakefulness\s*=\s*(\w+)")
_IP_PORT_RE = re.compile(
    r"^(?P<host>(?:\d{1,3}\.){3}\d{1,3}|[A-Za-z0-9](?:[A-Za-z0-9\-\.]{0,251}[A-Za-z0-9])?)"
    r"(?::(?P<port>\d{1,5}))?$"
)

DEFAULT_TIMEOUT = 6.0
DUMPSYS_TIMEOUT = 3.0
STATE_CACHE_TTL = 0.4  # Nhiều client WS dùng chung 1 lần poll trong khoảng này
DEVICE_CACHE_TTL = 3.0  # Poll trạng thái không cần gọi `adb devices` mỗi 0.8s
MOCK_MAX_CALL_SECONDS = 30 * 60  # Mock tự ngắt sau 30 phút nếu quên bấm "Ngắt máy"


@dataclass
class AdbResult:
    ok: bool
    returncode: int
    stdout: str
    stderr: str
    error: Optional[str] = None  # "adb_not_installed" | "timeout" | "exec_error"


def normalize_phone_number(raw: str) -> str:
    """Chỉ giữ chữ số và dấu '+' (dấu '+' chỉ hợp lệ ở đầu số)."""
    cleaned = re.sub(r"[^\d+]", "", raw or "")
    if not cleaned:
        return ""
    head, tail = cleaned[0], cleaned[1:].replace("+", "")
    return head + tail


def normalize_vn_phone(raw: str) -> str:
    """Normalize Vietnamese numbers and reject malformed dial strings."""
    number = normalize_phone_number(raw)
    digits = number.lstrip("+")
    if digits.startswith("84"):
        digits = "0" + digits[2:]
    if not digits.startswith("0") or len(digits) not in (10, 11):
        raise ValueError("Số điện thoại không hợp lệ. Dùng số Việt Nam 10–11 chữ số, bắt đầu bằng 0 hoặc +84.")
    return digits


def parse_call_state(dumpsys_output: str) -> Optional[CallState]:
    """Parse toàn bộ dòng `mCallState=` (tương thích máy 2 SIM / nhiều subscription).

    Ưu tiên: bất kỳ SIM nào = 2 -> OFFHOOK; có 1 -> RINGING; còn lại -> IDLE.
    Trả về None nếu không tìm thấy dòng nào (output lỗi / không parse được).
    """
    values = {int(v) for v in _CALL_STATE_RE.findall(dumpsys_output or "")}
    if not values:
        return None
    if 2 in values:
        return "OFFHOOK"
    if 1 in values:
        return "RINGING"
    return "IDLE"


class AdbService:
    def __init__(self) -> None:
        self.mock_mode: bool = os.getenv("PHONE_MOCK_MODE", "").lower() in ("1", "true", "yes")
        self._mock_state: CallState = "IDLE"
        self._mock_task: Optional[asyncio.Task] = None
        self.last_phone: Optional[str] = None
        self._model_cache: dict[str, str] = {}
        self._state_lock = asyncio.Lock()
        self._state_cache: tuple[float, Optional[CallState]] = (0.0, None)
        self._device_cache: tuple[float, Optional[dict[str, str]]] = (0.0, None)
        self._watchers: set[asyncio.Event] = set()

    def subscribe_wakeup(self) -> asyncio.Event:
        ev = asyncio.Event()
        self._watchers.add(ev)
        return ev

    def unsubscribe_wakeup(self, ev: asyncio.Event) -> None:
        self._watchers.discard(ev)

    def _notify_watchers(self) -> None:
        for ev in list(self._watchers):
            ev.set()

    # ------------------------------------------------------------------ core
    @property
    def adb_path(self) -> Optional[str]:
        custom = os.getenv("ADB_PATH")
        if custom and os.path.isfile(custom) and os.access(custom, os.X_OK):
            return custom
        found = shutil.which("adb")
        if found:
            return found
        # Fallback cho trường hợp cài Android SDK ngoài PATH hệ thống (bỏ qua trong unit test)
        if not os.getenv("PYTEST_CURRENT_TEST"):
            for candidate in (
                Path.home() / "Android/Sdk/platform-tools/adb",
                Path.home() / ".local/bin/adb",
                Path("/opt/android-sdk/platform-tools/adb"),
                Path("/usr/lib/android-sdk/platform-tools/adb"),
            ):
                if candidate.is_file() and os.access(candidate, os.X_OK):
                    return str(candidate)
        return None

    @staticmethod
    def detect_usb_phones() -> list[dict[str, str]]:
        """Quét /sys/bus/usb/devices để phát hiện điện thoại cắm cáp Type-C ngay cả khi chưa bật ADB."""
        usb_root = Path("/sys/bus/usb/devices")
        if not usb_root.is_dir():
            return []
        found: list[dict[str, str]] = []
        seen_keys: set[str] = set()
        for dev_dir in usb_root.iterdir():
            vid_file = dev_dir / "idVendor"
            pid_file = dev_dir / "idProduct"
            if not (vid_file.is_file() and pid_file.is_file()):
                continue
            try:
                vid = vid_file.read_text(encoding="utf-8", errors="ignore").strip().lower()
                pid = pid_file.read_text(encoding="utf-8", errors="ignore").strip().lower()
                manufacturer = (
                    (dev_dir / "manufacturer").read_text(encoding="utf-8", errors="ignore").strip()
                    if (dev_dir / "manufacturer").is_file()
                    else ""
                )
                product = (
                    (dev_dir / "product").read_text(encoding="utf-8", errors="ignore").strip()
                    if (dev_dir / "product").is_file()
                    else ""
                )
            except OSError:
                continue

            vendor_label = KNOWN_PHONE_USB_VENDORS.get(vid, "")
            haystack = f"{manufacturer} {product} {vendor_label}".lower()
            is_phone_hint = bool(vendor_label) or any(
                kw in haystack
                for kw in (
                    "android",
                    "iphone",
                    "phone",
                    "samsung",
                    "xiaomi",
                    "redmi",
                    "poco",
                    "oppo",
                    "realme",
                    "vivo",
                    "oneplus",
                    "pixel",
                    "huawei",
                    "adb",
                    "mtp",
                )
            )
            if not is_phone_hint:
                continue
            # Bỏ qua tai nghe USB/DAC, đầu thu, hub, chuột chung hãng nếu product ghi rõ không phải điện thoại
            if any(
                skip in haystack
                for skip in (
                    "mouse",
                    "keyboard",
                    "webcam",
                    "camera",
                    "hub",
                    "bluetooth",
                    "usb-audio",
                    "usb audio",
                    "headset",
                    "headphone",
                    "earphone",
                    "microphone",
                    "speaker",
                    "yichip",
                    "dac",
                )
            ):
                continue
            key = f"{vid}:{pid}:{product}"
            if key in seen_keys:
                continue
            seen_keys.add(key)
            found.append(
                {
                    "id_vendor": vid,
                    "id_product": pid,
                    "manufacturer": manufacturer or vendor_label or "USB Device",
                    "product": product or "Smartphone (Type-C)",
                }
            )
        return found

    async def run_adb(self, *args: str, serial: Optional[str] = None,
                      timeout: float = DEFAULT_TIMEOUT) -> AdbResult:
        adb = self.adb_path
        if not adb:
            return AdbResult(False, -1, "", "", error="adb_not_installed")
        cmd = [adb] + (["-s", serial] if serial else []) + list(args)
        try:
            proc = await asyncio.create_subprocess_exec(
                *cmd,
                stdin=asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
        except FileNotFoundError:
            return AdbResult(False, -1, "", "", error="adb_not_installed")
        except Exception as exc:  # PermissionError, OSError...
            logger.warning("Không thể chạy adb: %s", exc)
            return AdbResult(False, -1, "", str(exc), error="exec_error")
        try:
            out, err = await asyncio.wait_for(proc.communicate(), timeout=timeout)
        except asyncio.TimeoutError:
            try:
                proc.kill()
                await proc.wait()
            except Exception:
                pass
            return AdbResult(False, -1, "", "timeout", error="timeout")
        except asyncio.CancelledError:
            try:
                proc.kill()
            except Exception:
                pass
            raise
        stdout = out.decode("utf-8", errors="replace")
        stderr = err.decode("utf-8", errors="replace")
        return AdbResult(proc.returncode == 0, proc.returncode or 0, stdout, stderr)

    # --------------------------------------------------------------- devices
    async def list_devices(self) -> list[dict[str, str]]:
        res = await self.run_adb("devices", "-l")
        if not res.ok:
            return []
        devices: list[dict[str, str]] = []
        for line in res.stdout.splitlines()[1:]:
            parts = line.split()
            if len(parts) < 2:
                continue
            info = {"serial": parts[0], "state": parts[1]}
            for token in parts[2:]:
                if ":" in token:
                    k, v = token.split(":", 1)
                    info[k] = v
            devices.append(info)
        return devices

    @staticmethod
    def connection_type_of(serial: str) -> ConnectionType:
        # ip:port (adb connect) hoặc mDNS của Wireless debugging (Android 11+)
        if re.match(r"^[\w\.\-]+:\d+$", serial) or "_adb-tls-connect" in serial:
            return "wifi"
        return "usb"

    async def get_active_device(
        self, use_cache: bool = False, preferred_type: Optional[Literal["usb", "wifi"]] = None
    ) -> Optional[dict[str, str]]:
        """Thiết bị ở trạng thái `device`. Ưu tiên ANDROID_SERIAL nếu được đặt, rồi USB."""
        ts, cached = self._device_cache or (0.0, None)
        if use_cache and cached and time.monotonic() - ts < DEVICE_CACHE_TTL:
            if not preferred_type or self.connection_type_of(cached["serial"]) == preferred_type:
                return cached
        devices = [d for d in await self.list_devices() if d["state"] == "device"]
        chosen: Optional[dict[str, str]] = None
        if devices:
            if preferred_type:
                filtered = [d for d in devices if self.connection_type_of(d["serial"]) == preferred_type]
                if filtered:
                    devices = filtered
            preferred = os.getenv("ANDROID_SERIAL")
            match = [d for d in devices if preferred and d["serial"] == preferred]
            devices.sort(key=lambda d: self.connection_type_of(d["serial"]) != "usb")
            chosen = match[0] if match else devices[0]
        self._device_cache = (time.monotonic(), chosen)
        return chosen

    async def get_device_model(self, device: dict[str, str]) -> str:
        serial = device["serial"]
        if serial in self._model_cache:
            return self._model_cache[serial]
        model = ""
        res = await self.run_adb("shell", "getprop", "ro.product.model", serial=serial, timeout=3)
        if res.ok:
            model = res.stdout.strip()
        if not model:
            model = device.get("model", "Android").replace("_", " ")
        brand_res = await self.run_adb("shell", "getprop", "ro.product.brand", serial=serial, timeout=3)
        brand = brand_res.stdout.strip() if brand_res.ok else ""
        if brand and brand.lower() not in model.lower():
            model = f"{brand.capitalize()} {model}"
        self._model_cache[serial] = model
        return model

    async def get_status(self) -> dict:
        adb_installed = self.adb_path is not None
        usb_devices = [] if os.getenv("PYTEST_CURRENT_TEST") else self.detect_usb_phones()
        status = {
            "adb_installed": adb_installed,
            "connected": False,
            "device_id": None,
            "device_model": None,
            "connection_type": None,
            "mock_mode": self.mock_mode,
            "usb_cable_detected": len(usb_devices) > 0,
            "usb_devices": usb_devices,
        }
        if self.mock_mode:
            status.update(connected=True, device_id="mock-device-001",
                          device_model="Mock Android (giả lập)", connection_type="mock")
            return status
        if not adb_installed:
            return status
        device = await self.get_active_device()
        if device:
            status.update(
                connected=True,
                device_id=device["serial"],
                device_model=await self.get_device_model(device),
                connection_type=self.connection_type_of(device["serial"]),
            )
        return status

    async def _require_device(
        self, preferred_type: Optional[Literal["usb", "wifi"]] = None
    ) -> tuple[Optional[dict[str, str]], Optional[str]]:
        if not self.adb_path:
            return None, "Máy tính chưa cài ADB (android-platform-tools)."
        device = await self.get_active_device(preferred_type=preferred_type)
        if device:
            if preferred_type and self.connection_type_of(device["serial"]) != preferred_type:
                label = "Cáp Type-C (USB)" if preferred_type == "usb" else "Wi-Fi ADB"
                return None, f"Chưa thấy điện thoại kết nối qua {label}."
            return device, None
        all_devices = await self.list_devices()
        if any(d["state"] == "unauthorized" for d in all_devices):
            return None, "Điện thoại chưa cấp quyền USB Debugging — hãy bấm 'Cho phép' trên màn hình điện thoại."
        if any(d["state"] == "offline" for d in all_devices):
            return None, "Thiết bị đang offline — rút cáp cắm lại hoặc kết nối lại Wi-Fi ADB."
        return None, "Chưa có điện thoại nào kết nối qua ADB."

    # -------------------------------------------------------------- actions
    async def connect_wifi(self, ip_port: str) -> dict:
        ip_port = (ip_port or "").strip()
        m = _IP_PORT_RE.match(ip_port)
        if not m:
            return {"success": False, "message": "Địa chỉ không hợp lệ. Định dạng đúng: 192.168.1.23:5555"}
        port = int(m.group("port") or 5555)
        if not 1 <= port <= 65535:
            return {"success": False, "message": "Port phải nằm trong khoảng 1-65535."}
        target = f"{m.group('host')}:{port}"
        if not self.adb_path:
            return {"success": False, "message": "Máy tính chưa cài ADB (android-platform-tools)."}
        res = await self.run_adb("connect", target, timeout=10)
        output = (res.stdout + res.stderr).strip()
        low = output.lower()
        if res.error == "timeout":
            return {"success": False, "message": f"Hết thời gian chờ khi kết nối {target}."}
        if "connected to" in low and "cannot" not in low and "failed" not in low:
            self._model_cache.pop(target, None)
            return {"success": True, "message": output or f"connected to {target}", "device_id": target}
        return {"success": False, "message": output or f"Không kết nối được {target}."}

    async def _wake_screen_if_needed(self, serial: str) -> None:
        res = await self.run_adb("shell", "dumpsys", "power", serial=serial, timeout=DUMPSYS_TIMEOUT)
        m = _WAKEFULNESS_RE.search(res.stdout) if res.ok else None
        if m and m.group(1).lower() == "awake":
            return
        await self.run_adb("shell", "input", "keyevent", "KEYCODE_WAKEUP", serial=serial, timeout=3)
        await asyncio.sleep(0.3)

    async def dial(
        self,
        phone_number: str,
        preferred_type: Optional[Literal["usb", "wifi"]] = None,
    ) -> dict:
        try:
            number = normalize_vn_phone(phone_number)
        except ValueError:
            number = normalize_phone_number(phone_number)
            return {"success": False, "message": "Số điện thoại không hợp lệ.", "phone_number": number}

        if self.mock_mode:
            # Giống máy thật: cuộc gọi đi chuyển ngay sang OFFHOOK (mCallState=2)
            self.last_phone = number
            self.set_mock_call_state("OFFHOOK")
            return {"success": True, "message": f"[MOCK] Đang gọi {number}", "phone_number": number}

        device, err = await self._require_device(preferred_type=preferred_type)
        if not device:
            return {"success": False, "message": err, "phone_number": number}
        serial = device["serial"]
        await self._wake_screen_if_needed(serial)
        res = await self.run_adb(
            "shell", "am", "start", "-a", "android.intent.action.CALL", "-d", f"tel:{number}",
            serial=serial,
        )
        output = (res.stdout + res.stderr).strip()
        # `am start` có thể trả rc=0 kèm dòng "Error: ..." -> phải kiểm tra output
        if not res.ok or "error" in output.lower() or "exception" in output.lower():
            return {"success": False, "message": f"Lệnh gọi thất bại: {output or res.error}",
                    "phone_number": number}
        self.last_phone = number
        self._state_cache = (0.0, None)
        self._notify_watchers()
        conn = self.connection_type_of(serial)
        return {
            "success": True,
            "message": f"Đang gọi {number} ({'Cáp Type-C' if conn == 'usb' else 'Wi-Fi ADB'})",
            "phone_number": number,
            "connection_type": conn,
        }

    async def hangup(self, preferred_type: Optional[Literal["usb", "wifi"]] = None) -> dict:
        if self.mock_mode:
            self.set_mock_call_state("IDLE")
            return {"success": True, "message": "[MOCK] Đã ngắt máy"}
        device, err = await self._require_device(preferred_type=preferred_type)
        if not device:
            return {"success": False, "message": err}
        res = await self.run_adb("shell", "input", "keyevent", "KEYCODE_ENDCALL",
                                 serial=device["serial"], timeout=4)
        if not res.ok:
            return {"success": False, "message": f"Ngắt máy thất bại: {(res.stderr or res.error or '').strip()}"}
        self._state_cache = (0.0, None)
        self._notify_watchers()
        return {"success": True, "message": "Đã ngắt máy"}

    # ------------------------------------------------------------ call state
    async def get_call_state(self) -> Optional[CallState]:
        """Trạng thái hiện tại; None nếu không đọc được (không thiết bị / lỗi)."""
        if self.mock_mode:
            return self._mock_state
        async with self._state_lock:
            ts, cached = self._state_cache or (0.0, None)
            if time.monotonic() - ts < STATE_CACHE_TTL:
                return cached
            state: Optional[CallState] = None
            if self.adb_path:
                device = await self.get_active_device(use_cache=True)
                if device:
                    res = await self.run_adb("shell", "dumpsys", "telephony.registry",
                                             serial=device["serial"], timeout=DUMPSYS_TIMEOUT)
                    if res.ok:
                        state = parse_call_state(res.stdout)
                    else:
                        self._device_cache = (0.0, None)  # Thiết bị có thể vừa bị rút
            self._state_cache = (time.monotonic(), state)
            return state

    # ------------------------------------------------------------- mock mode
    def set_mock_mode(self, enabled: bool) -> None:
        self.mock_mode = bool(enabled)
        self._cancel_mock_task()
        self._mock_state = "IDLE"
        self._state_cache = (0.0, None)
        self._notify_watchers()

    def set_mock_call_state(self, state: CallState) -> None:
        """Đặt trực tiếp trạng thái giả lập (dùng cho dial/hangup mock & /api/phone/mock-state)."""
        self._cancel_mock_task()
        self._mock_state = state
        if state != "IDLE":
            self._mock_task = asyncio.create_task(self._mock_auto_end())
        self._notify_watchers()

    def _cancel_mock_task(self) -> None:
        if self._mock_task and not self._mock_task.done():
            self._mock_task.cancel()
        self._mock_task = None

    async def _mock_auto_end(self) -> None:
        try:
            await asyncio.sleep(MOCK_MAX_CALL_SECONDS)
            self._mock_state = "IDLE"
            self._notify_watchers()
        except asyncio.CancelledError:
            pass


adb_service = AdbService()
