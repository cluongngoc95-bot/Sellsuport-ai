"""Bluetooth service — kết nối điện thoại qua Bluetooth & điều khiển cuộc gọi HFP/PipeWire Telephony.

Nguyên tắc:
- Không bao giờ crash khi máy không có adapter Bluetooth (`No default controller available`)
  hoặc thiếu `bluetoothctl` / `sdptool`.
- Hỗ trợ ghép đôi, kết nối, kiểm tra UUID HFP Audio Gateway (`0000111f`),
  điều khiển cuộc gọi qua PipeWire Telephony D-Bus (`org.pipewire.Telephony.AudioGateway1`
  — cách chuẩn trên Ubuntu/PipeWire hiện đại mà không đụng EBUSY RFCOMM), fallback sang
  ModemManager (`mmcli`) và AT HFP (`ATD<number>;`, `AT+CHUP`) qua `AF_BLUETOOTH / BTPROTO_RFCOMM`.
"""

from __future__ import annotations

import asyncio
import errno
import json
import logging
import re
import shutil
import socket
import time
from dataclasses import dataclass, field
from typing import Any, Literal, Optional

from app.services.adb_service import normalize_phone_number

logger = logging.getLogger("telesale.bluetooth")

CallState = Literal["IDLE", "RINGING", "OFFHOOK"]

MAC_RE = re.compile(r"^([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$")
_DEVICE_LINE_RE = re.compile(r"^Device\s+((?:[0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2})\s+(.+)$")
_UUID_RE = re.compile(r"UUID:\s*(.*?)\s*\(([0-9a-fA-F\-]+)\)")
_RSSI_RE = re.compile(r"RSSI:\s*(?:0x[0-9a-fA-F]+\s*)?\(?(-?\d+)\)?")
_CIEV_RE = re.compile(r"\+CIEV:\s*(\d+)\s*,\s*(\d+)")
_CIND_READ_RE = re.compile(r"\+CIND:\s*([0-9,\s]+)")

# HFP Audio Gateway (trên điện thoại), HFP Hands-Free, HSP Audio Gateway
HFP_AG_UUID_PREFIX = "0000111f"
HFP_HF_UUID_PREFIX = "0000111e"
HSP_AG_UUID_PREFIX = "00001112"
HSP_HS_UUID_PREFIX = "00001108"

COMMON_HFP_CHANNELS = (1, 2, 3, 4, 5, 6, 7, 8, 12)


@dataclass
class BluetoothDeviceInfo:
    mac: str
    name: str
    paired: bool = False
    trusted: bool = False
    connected: bool = False
    icon: str = ""
    rssi: Optional[int] = None
    uuids: list[str] = field(default_factory=list)
    has_hfp: bool = False
    is_phone: bool = False

    def to_dict(self) -> dict[str, Any]:
        return {
            "mac": self.mac,
            "name": self.name,
            "paired": self.paired,
            "trusted": self.trusted,
            "connected": self.connected,
            "icon": self.icon,
            "rssi": self.rssi,
            "uuids": self.uuids,
            "has_hfp": self.has_hfp,
            "is_phone": self.is_phone,
        }


def is_valid_mac(mac: str) -> bool:
    return bool(MAC_RE.match((mac or "").strip()))


def parse_rfkill_bluetooth(output: str) -> dict[str, bool]:
    """Parse output của `rfkill list bluetooth` (hoặc `rfkill list`) để phát hiện khóa mềm/cứng."""
    text = (output or "").lower()
    if not text.strip():
        return {
            "rfkill_present": False,
            "soft_blocked": False,
            "hard_blocked": False,
        }
    # Tách theo block `N: <name>: <type>` để không bị nhầm với Wireless LAN khi input chứa nhiều block
    blocks = re.split(r"(?=^\d+:)", text, flags=re.MULTILINE)
    bt_blocks = [b for b in blocks if "bluetooth" in b]
    target_text = "\n".join(bt_blocks) if bt_blocks else text
    soft_vals = re.findall(r"soft\s+blocked:\s*(yes|no)", target_text)
    hard_vals = re.findall(r"hard\s+blocked:\s*(yes|no)", target_text)
    return {
        "rfkill_present": bool(bt_blocks) or bool(soft_vals) or bool(hard_vals),
        "soft_blocked": any(v == "yes" for v in soft_vals),
        "hard_blocked": any(v == "yes" for v in hard_vals),
    }


def parse_bluetoothctl_show(output: str) -> dict[str, Any]:
    """Parse output của `bluetoothctl show`."""
    text = (output or "").strip()
    if not text or "no default controller" in text.lower():
        return {
            "available": False,
            "powered": False,
            "address": None,
            "name": None,
            "pairable": False,
            "discoverable": False,
        }
    address_m = re.search(r"Controller\s+((?:[0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2})", text)
    name_m = re.search(r"^\s*Name:\s*(.+)$", text, re.MULTILINE)
    powered_m = re.search(r"^\s*Powered:\s*(yes|no)", text, re.MULTILINE | re.IGNORECASE)
    pairable_m = re.search(r"^\s*Pairable:\s*(yes|no)", text, re.MULTILINE | re.IGNORECASE)
    disc_m = re.search(r"^\s*Discoverable:\s*(yes|no)", text, re.MULTILINE | re.IGNORECASE)
    return {
        "available": address_m is not None,
        "powered": bool(powered_m and powered_m.group(1).lower() == "yes"),
        "address": address_m.group(1).upper() if address_m else None,
        "name": name_m.group(1).strip() if name_m else None,
        "pairable": bool(pairable_m and pairable_m.group(1).lower() == "yes"),
        "discoverable": bool(disc_m and disc_m.group(1).lower() == "yes"),
    }


def parse_bluetoothctl_devices(output: str) -> list[tuple[str, str]]:
    """Parse danh sách `Device AA:BB:CC:DD:EE:FF Name`."""
    results: list[tuple[str, str]] = []
    seen: set[str] = set()
    for line in (output or "").splitlines():
        m = _DEVICE_LINE_RE.match(line.strip())
        if not m:
            continue
        mac = m.group(1).upper()
        name = m.group(2).strip()
        if mac not in seen:
            seen.add(mac)
            results.append((mac, name))
    return results


def parse_bluetoothctl_info(mac: str, fallback_name: str, output: str) -> BluetoothDeviceInfo:
    """Parse chi tiết `bluetoothctl info <mac>`."""
    name_m = re.search(r"^\s*Name:\s*(.+)$", output or "", re.MULTILINE)
    alias_m = re.search(r"^\s*Alias:\s*(.+)$", output or "", re.MULTILINE)
    icon_m = re.search(r"^\s*Icon:\s*(.+)$", output or "", re.MULTILINE)
    paired_m = re.search(r"^\s*Paired:\s*(yes|no)", output or "", re.MULTILINE | re.IGNORECASE)
    trusted_m = re.search(r"^\s*Trusted:\s*(yes|no)", output or "", re.MULTILINE | re.IGNORECASE)
    connected_m = re.search(r"^\s*Connected:\s*(yes|no)", output or "", re.MULTILINE | re.IGNORECASE)
    rssi_m = _RSSI_RE.search(output or "")

    uuids: list[str] = []
    has_hfp = False
    for label, uuid_str in _UUID_RE.findall(output or ""):
        u_low = uuid_str.lower()
        uuids.append(u_low)
        if (
            u_low.startswith(HFP_AG_UUID_PREFIX)
            or u_low.startswith(HFP_HF_UUID_PREFIX)
            or u_low.startswith(HSP_AG_UUID_PREFIX)
            or "handsfree" in label.lower()
        ):
            has_hfp = True

    icon = icon_m.group(1).strip().lower() if icon_m else ""
    name = (name_m.group(1).strip() if name_m else "") or (
        alias_m.group(1).strip() if alias_m else fallback_name
    )
    is_phone = icon == "phone" or has_hfp or any(
        kw in name.lower()
        for kw in ("iphone", "galaxy", "samsung", "xiaomi", "redmi", "poco", "oppo", "vivo", "pixel", "realme", "phone")
    )
    return BluetoothDeviceInfo(
        mac=mac.upper(),
        name=name or mac,
        paired=bool(paired_m and paired_m.group(1).lower() == "yes"),
        trusted=bool(trusted_m and trusted_m.group(1).lower() == "yes"),
        connected=bool(connected_m and connected_m.group(1).lower() == "yes"),
        icon=icon,
        rssi=int(rssi_m.group(1)) if rssi_m else None,
        uuids=uuids,
        has_hfp=has_hfp,
        is_phone=is_phone,
    )


def parse_hfp_indicators(cind_map: dict[str, int], values: list[int]) -> Optional[CallState]:
    """Chuyển đổi chỉ số `+CIND` / `+CIEV` của HFP thành `IDLE` | `RINGING` | `OFFHOOK`."""
    call_idx = cind_map.get("call")
    setup_idx = cind_map.get("callsetup")
    call_val = values[call_idx - 1] if call_idx and 0 < call_idx <= len(values) else 0
    setup_val = values[setup_idx - 1] if setup_idx and 0 < setup_idx <= len(values) else 0
    if call_val == 1:
        return "OFFHOOK"
    if setup_val in (1, 2, 3):
        return "RINGING"
    return "IDLE"


def _dbus_unpack_val(raw: Any) -> Any:
    """Giải gói giá trị JSON của `busctl -j` (dạng {'type': ..., 'data': ...})."""
    if isinstance(raw, dict) and "data" in raw and "type" in raw and len(raw) <= 2:
        return _dbus_unpack_val(raw["data"])
    if isinstance(raw, dict):
        return {k: _dbus_unpack_val(v) for k, v in raw.items()}
    if isinstance(raw, list):
        return [_dbus_unpack_val(v) for v in raw]
    return raw


def parse_pipewire_telephony_objects(busctl_json: dict[str, Any]) -> dict[str, Any]:
    """Parse JSON trả về từ `org.pipewire.Telephony` GetManagedObjects."""
    data_list = busctl_json.get("data") if isinstance(busctl_json, dict) else None
    objects = data_list[0] if isinstance(data_list, list) and data_list else {}
    if not isinstance(objects, dict):
        return {"gateways": [], "calls": [], "call_state": None}

    gateways: list[dict[str, Any]] = []
    calls: list[dict[str, Any]] = []

    for obj_path, ifaces in objects.items():
        if not isinstance(ifaces, dict):
            continue
        if "org.pipewire.Telephony.AudioGateway1" in ifaces:
            ag_props = _dbus_unpack_val(ifaces["org.pipewire.Telephony.AudioGateway1"])
            tr_props = _dbus_unpack_val(ifaces.get("org.pipewire.Telephony.AudioGatewayTransport1") or {})
            gateways.append(
                {
                    "path": obj_path,
                    "address": str(ag_props.get("Address") or "").upper(),
                    "transport_state": str(tr_props.get("State") or "").lower(),
                }
            )
        if "org.pipewire.Telephony.Call1" in ifaces:
            c_props = _dbus_unpack_val(ifaces["org.pipewire.Telephony.Call1"])
            calls.append(
                {
                    "path": obj_path,
                    "state": str(c_props.get("State") or "").lower(),
                    "line": str(c_props.get("LineIdentification") or ""),
                    "name": str(c_props.get("Name") or ""),
                }
            )

    derived_state: Optional[CallState] = None
    if calls:
        states = {c["state"] for c in calls}
        if states & {"active", "held", "dialing", "alerting"}:
            derived_state = "OFFHOOK"
        elif states & {"incoming", "waiting"}:
            derived_state = "RINGING"
        else:
            derived_state = "IDLE"
    elif gateways:
        derived_state = "IDLE"

    return {"gateways": gateways, "calls": calls, "call_state": derived_state}


class BluetoothService:
    """Dịch vụ quản lý Bluetooth & kích hoạt cuộc gọi HFP trên Linux."""

    def __init__(self) -> None:
        self._scanning = False
        self._scan_lock = asyncio.Lock()
        self._rfcomm_lock = asyncio.Lock()
        self._active_call_state: Optional[CallState] = None
        self._last_dial_at: float = 0.0
        self._last_rfcomm_busy: bool = False
        self._status_cache: tuple[float, dict[str, Any]] = (0.0, {})
        self._status_ttl = 2.0

        # Quyền kết nối & tự động ngắt khi không sử dụng
        self._authorized_ready: bool = False
        self._idle_timeout_minutes: int = 10
        self._power_off_on_idle: bool = True
        self._last_activity_at: float = time.monotonic()
        self._last_auto_disconnect: Optional[dict[str, Any]] = None
        self._event_queues: list[asyncio.Queue[dict[str, Any]]] = []

    def subscribe_events(self) -> asyncio.Queue[dict[str, Any]]:
        q: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=16)
        self._event_queues.append(q)
        return q

    def unsubscribe_events(self, q: asyncio.Queue[dict[str, Any]]) -> None:
        if q in self._event_queues:
            self._event_queues.remove(q)

    def _emit_event(self, payload: dict[str, Any]) -> None:
        for q in list(self._event_queues):
            if q.full():
                try:
                    q.get_nowait()
                except asyncio.QueueEmpty:
                    pass
            try:
                q.put_nowait(payload)
            except asyncio.QueueFull:
                pass

    def touch_activity(self, reason: str = "") -> None:
        del reason
        self._last_activity_at = time.monotonic()

    def set_idle_config(
        self, timeout_minutes: int, power_off_on_idle: Optional[bool] = None
    ) -> dict[str, Any]:
        clamped = max(0, min(240, int(timeout_minutes)))
        self._idle_timeout_minutes = clamped
        if power_off_on_idle is not None:
            self._power_off_on_idle = bool(power_off_on_idle)
        self.touch_activity("idle_config")
        self.invalidate_cache()
        return {
            "ok": True,
            "idle_timeout_minutes": self._idle_timeout_minutes,
            "power_off_on_idle": self._power_off_on_idle,
            "message": (
                "Đã tắt chế độ tự động ngắt Bluetooth khi không sử dụng."
                if clamped == 0
                else f"Sẽ tự động ngắt Bluetooth sau {clamped} phút không sử dụng."
            ),
        }

    def get_idle_snapshot(
        self, *, is_active_bt: bool, is_busy: bool = False
    ) -> dict[str, Any]:
        if is_busy:
            self.touch_activity("busy")
        remaining: Optional[int] = None
        if self._idle_timeout_minutes > 0 and is_active_bt:
            timeout_s = self._idle_timeout_minutes * 60
            if is_busy:
                remaining = timeout_s
            else:
                elapsed = max(0.0, time.monotonic() - self._last_activity_at)
                remaining = max(0, int(round(timeout_s - elapsed)))
        return {
            "idle_timeout_minutes": self._idle_timeout_minutes,
            "idle_remaining_seconds": remaining,
            "power_off_on_idle": self._power_off_on_idle,
            "last_auto_disconnect": self._last_auto_disconnect,
        }

    async def get_rfkill_status(self) -> dict[str, bool]:
        if not shutil.which("rfkill"):
            return {"rfkill_present": False, "soft_blocked": False, "hard_blocked": False}
        ok, _, stdout, _ = await self._run_cmd("rfkill", "list", "bluetooth", timeout=3.0)
        if not ok and not stdout.strip():
            return {"rfkill_present": False, "soft_blocked": False, "hard_blocked": False}
        return parse_rfkill_bluetooth(stdout)

    @property
    def bluetoothctl_path(self) -> Optional[str]:
        return shutil.which("bluetoothctl")

    async def _run_cmd(self, *args: str, timeout: float = 6.0) -> tuple[bool, int, str, str]:
        exe = shutil.which(args[0]) if args else None
        if not exe:
            return False, -1, "", f"command_not_found:{args[0] if args else ''}"
        try:
            proc = await asyncio.create_subprocess_exec(
                exe,
                *args[1:],
                stdin=asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
        except Exception as exc:
            return False, -1, "", str(exc)
        try:
            out, err = await asyncio.wait_for(proc.communicate(), timeout=timeout)
        except asyncio.TimeoutError:
            try:
                proc.kill()
                await proc.wait()
            except Exception:
                pass
            return False, -1, "", "timeout"
        except asyncio.CancelledError:
            try:
                proc.kill()
            except Exception:
                pass
            raise
        return (
            proc.returncode == 0,
            proc.returncode or 0,
            out.decode("utf-8", errors="replace"),
            err.decode("utf-8", errors="replace"),
        )

    async def get_adapter_status(self) -> dict[str, Any]:
        if not self.bluetoothctl_path:
            return {
                "available": False,
                "powered": False,
                "address": None,
                "name": None,
                "pairable": False,
                "discoverable": False,
                "tool_installed": False,
            }
        ok, _, stdout, stderr = await self._run_cmd("bluetoothctl", "show", timeout=4.0)
        parsed = parse_bluetoothctl_show(stdout + "\n" + stderr)
        parsed["tool_installed"] = True
        if not ok and not parsed["available"]:
            parsed["error"] = (stderr or stdout).strip() or "Không có Bluetooth controller."
        return parsed

    async def list_devices(self) -> list[dict[str, Any]]:
        if not self.bluetoothctl_path:
            return []
        ok, _, stdout, _ = await self._run_cmd("bluetoothctl", "devices", timeout=4.0)
        if not ok and not stdout.strip():
            return []
        pairs = parse_bluetoothctl_devices(stdout)
        if not pairs:
            return []

        async def _fetch_info(mac: str, name: str) -> dict[str, Any]:
            _, _, info_out, _ = await self._run_cmd("bluetoothctl", "info", mac, timeout=3.0)
            return parse_bluetoothctl_info(mac, name, info_out).to_dict()

        infos = await asyncio.gather(*(_fetch_info(m, n) for m, n in pairs))
        # Ưu tiên thiết bị đang kết nối -> thiết bị điện thoại/HFP -> đã pair
        infos.sort(
            key=lambda d: (
                not d["connected"],
                not d["is_phone"],
                not d["has_hfp"],
                not d["paired"],
                d["name"].lower(),
            )
        )
        return infos

    async def get_status(self, use_cache: bool = True, is_busy: bool = False) -> dict[str, Any]:
        now = time.monotonic()
        if use_cache and self._status_cache[1] and now - self._status_cache[0] < self._status_ttl:
            cached = dict(self._status_cache[1])
            cached.update(
                self.get_idle_snapshot(
                    is_active_bt=bool(cached.get("connected") or cached.get("powered")),
                    is_busy=is_busy,
                )
            )
            return cached

        adapter = await self.get_adapter_status()
        rfkill = await self.get_rfkill_status()
        devices = await self.list_devices() if adapter.get("available") else []
        connected_devs = [d for d in devices if d.get("connected")]
        preferred = next(
            (d for d in connected_devs if d.get("is_phone") or d.get("has_hfp")),
            connected_devs[0] if connected_devs else None,
        )
        effective_available = bool(
            adapter.get("available")
            or (rfkill.get("rfkill_present") and not rfkill.get("hard_blocked"))
        )
        powered = bool(adapter.get("powered")) and not bool(rfkill.get("soft_blocked"))
        idle_info = self.get_idle_snapshot(
            is_active_bt=bool(preferred is not None or powered),
            is_busy=is_busy,
        )
        status = {
            "available": effective_available,
            "controller_ready": bool(adapter.get("available")),
            "powered": powered,
            "soft_blocked": bool(rfkill.get("soft_blocked")),
            "hard_blocked": bool(rfkill.get("hard_blocked")),
            "pairable": bool(adapter.get("pairable")),
            "discoverable": bool(adapter.get("discoverable")),
            "authorized_ready": bool(self._authorized_ready or (preferred and preferred.get("trusted"))),
            "tool_installed": bool(adapter.get("tool_installed")),
            "adapter_name": adapter.get("name"),
            "adapter_address": adapter.get("address"),
            "scanning": self._scanning,
            "connected": preferred is not None,
            "device_mac": preferred["mac"] if preferred else None,
            "device_name": preferred["name"] if preferred else None,
            "hfp_ready": bool(preferred and preferred.get("has_hfp")),
            "rfcomm_shared_with_pipewire": self._last_rfcomm_busy,
            "devices": devices,
            **idle_info,
        }
        self._status_cache = (now, status)
        return status

    def invalidate_cache(self) -> None:
        self._status_cache = (0.0, {})

    async def set_power(self, enabled: bool) -> dict[str, Any]:
        """Bật hoặc tắt Bluetooth trên máy tính (tự mở khóa rfkill soft-block nếu đang bị chặn)."""
        if not self.bluetoothctl_path:
            return {
                "ok": False,
                "powered": False,
                "message": "Máy tính chưa cài gói điều khiển Bluetooth (bluez / bluetoothctl).",
            }

        rfkill = await self.get_rfkill_status()
        if enabled:
            if rfkill.get("hard_blocked"):
                return {
                    "ok": False,
                    "powered": False,
                    "hard_blocked": True,
                    "message": "Bluetooth đang bị khóa bằng công tắc cứng/BIOS trên laptop. Hãy bật công tắc phần cứng trước.",
                }
            if rfkill.get("soft_blocked") and shutil.which("rfkill"):
                await self._run_cmd("rfkill", "unblock", "bluetooth", timeout=4.0)
                # Chờ kernel & bluetoothd nhận lại HCI controller
                for _ in range(8):
                    await asyncio.sleep(0.3)
                    ad = await self.get_adapter_status()
                    if ad.get("available"):
                        break

            ad = await self.get_adapter_status()
            if not ad.get("available"):
                self.invalidate_cache()
                return {
                    "ok": False,
                    "powered": False,
                    "message": "Không tìm thấy phần cứng Bluetooth trên máy tính.",
                }

            ok_p, _, out_p, err_p = await self._run_cmd("bluetoothctl", "power", "on", timeout=5.0)
            await self._run_cmd("bluetoothctl", "pairable", "on", timeout=3.0)
            self.invalidate_cache()
            ad_after = await self.get_adapter_status()
            if not ok_p and not ad_after.get("powered"):
                return {
                    "ok": False,
                    "powered": False,
                    "message": f"Không thể bật Bluetooth: {(err_p or out_p).strip() or 'lỗi driver'}",
                }
            self._last_auto_disconnect = None
            self.touch_activity("power_on")
            return {
                "ok": True,
                "powered": True,
                "message": "Đã BẬT Bluetooth máy tính. Sẵn sàng quét và kết nối cuộc gọi từ điện thoại.",
            }

        # Tắt Bluetooth: ngắt kết nối thiết bị đang nối trước cho sạch
        st = await self.get_status(use_cache=False)
        if st.get("connected") and st.get("device_mac"):
            await self.disconnect_device(st["device_mac"])
        await self._run_cmd("bluetoothctl", "discoverable", "off", timeout=3.0)
        await self._run_cmd("bluetoothctl", "pairable", "off", timeout=3.0)
        await self._run_cmd("bluetoothctl", "power", "off", timeout=5.0)
        self._authorized_ready = False
        self.invalidate_cache()
        return {
            "ok": True,
            "powered": False,
            "message": "Đã TẮT Bluetooth máy tính.",
        }

    async def authorize_connection(self, mac: Optional[str] = None) -> dict[str, Any]:
        """Cấp quyền kết nối Bluetooth: bật Agent, trust thiết bị đích; chỉ bật Discoverable 180s nếu chưa ghép đôi."""
        pwr = await self.set_power(True)
        if not pwr.get("ok"):
            return pwr

        await self._run_cmd("bluetoothctl", "agent", "on", timeout=3.0)
        await self._run_cmd("bluetoothctl", "default-agent", timeout=3.0)
        await self._run_cmd("bluetoothctl", "pairable", "on", timeout=3.0)
        self._authorized_ready = True
        self.touch_activity("authorize")

        target_mac = (mac or "").strip().upper()
        if not target_mac:
            st = await self.get_status(use_cache=False)
            target_mac = st.get("device_mac") or ""
            if not target_mac:
                phone_dev = next((d for d in st.get("devices", []) if d.get("is_phone") or d.get("paired")), None)
                if phone_dev:
                    target_mac = phone_dev["mac"]

        connected_name: Optional[str] = None
        already_paired = False
        if target_mac and is_valid_mac(target_mac):
            _, _, info_out, _ = await self._run_cmd("bluetoothctl", "info", target_mac, timeout=3.0)
            info = parse_bluetoothctl_info(target_mac, target_mac, info_out)
            connected_name = info.name
            already_paired = bool(info.paired)
            if already_paired:
                await self._run_cmd("bluetoothctl", "trust", target_mac, timeout=4.0)
                await self._run_cmd("bluetoothctl", "discoverable", "off", timeout=3.0)
                if not info.connected:
                    await self.connect_device(target_mac)

        if not already_paired:
            await self._run_cmd("bluetoothctl", "discoverable-timeout", "180", timeout=3.0)
            await self._run_cmd("bluetoothctl", "discoverable", "on", timeout=3.0)

        self.invalidate_cache()
        if connected_name and already_paired:
            msg = (
                f"Đã cấp quyền & Trust '{connected_name}' (ẩn Discoverable để tránh thiết bị lạ dò tìm). "
                "Trên điện thoại hãy bật 'Cuộc gọi điện thoại' trong cài đặt Bluetooth nếu chưa bật."
            )
        else:
            msg = (
                "Đã cấp quyền ghép nối Bluetooth (Agent + Pairable + Discoverable tạm thời 180s). "
                "Hãy bấm 'Quét ĐT' hoặc chọn tên laptop trên Bluetooth điện thoại."
            )
        return {
            "ok": True,
            "authorized_ready": True,
            "mac": target_mac or None,
            "message": msg,
        }

    async def check_idle_and_disconnect(self, is_busy: bool) -> Optional[dict[str, Any]]:
        """Kiểm tra nếu Bluetooth rảnh quá thời gian cấu hình thì tự động ngắt để tiết kiệm pin/an toàn."""
        if is_busy:
            self.touch_activity("active_call_or_stt")
            return None
        if self._idle_timeout_minutes <= 0:
            return None

        elapsed = time.monotonic() - self._last_activity_at
        if elapsed < self._idle_timeout_minutes * 60:
            return None

        st = await self.get_status(use_cache=False, is_busy=False)
        if not st.get("connected") and not st.get("powered"):
            return None

        device_name = st.get("device_name")
        device_mac = st.get("device_mac")
        if st.get("connected") and device_mac:
            await self.disconnect_device(device_mac)
        await self._run_cmd("bluetoothctl", "discoverable", "off", timeout=3.0)
        if self._power_off_on_idle and st.get("powered"):
            await self._run_cmd("bluetoothctl", "pairable", "off", timeout=3.0)
            await self._run_cmd("bluetoothctl", "power", "off", timeout=5.0)
            self._authorized_ready = False

        self.invalidate_cache()
        event_payload = {
            "type": "bluetooth_auto_disconnected",
            "reason": f"Đã tự động ngắt Bluetooth sau {self._idle_timeout_minutes} phút không sử dụng.",
            "timeout_minutes": self._idle_timeout_minutes,
            "device_mac": device_mac,
            "device_name": device_name,
            "powered_off": bool(self._power_off_on_idle),
            "timestamp": int(time.time()),
        }
        self._last_auto_disconnect = event_payload
        self._emit_event(event_payload)
        logger.info("Auto-disconnected idle Bluetooth (%s min)", self._idle_timeout_minutes)
        return event_payload

    async def scan_devices(self, duration_s: int = 5) -> dict[str, Any]:
        pwr = await self.set_power(True)
        if not pwr.get("ok"):
            return {
                "ok": False,
                "message": pwr.get("message") or "Máy tính chưa có hoặc chưa bật Bluetooth adapter.",
                "devices": [],
            }
        self.touch_activity("scan")
        secs = max(2, min(12, int(duration_s)))
        async with self._scan_lock:
            self._scanning = True
            try:
                await self._run_cmd(
                    "bluetoothctl",
                    "--timeout",
                    str(secs),
                    "scan",
                    "on",
                    timeout=float(secs) + 4.0,
                )
            finally:
                self._scanning = False
                self.invalidate_cache()
        devices = await self.list_devices()
        return {
            "ok": True,
            "message": f"Tìm thấy {len(devices)} thiết bị Bluetooth.",
            "devices": devices,
        }

    async def connect_device(self, mac: str) -> dict[str, Any]:
        clean_mac = (mac or "").strip().upper()
        if not is_valid_mac(clean_mac):
            return {"ok": False, "message": "Địa chỉ MAC Bluetooth không hợp lệ (VD: AA:BB:CC:DD:EE:FF)."}
        pwr = await self.set_power(True)
        if not pwr.get("ok"):
            return {"ok": False, "message": pwr.get("message") or "Không tìm thấy Bluetooth adapter trên laptop."}
        self._last_auto_disconnect = None
        self.touch_activity("connect")

        _, _, info_out, _ = await self._run_cmd("bluetoothctl", "info", clean_mac, timeout=3.0)
        info = parse_bluetoothctl_info(clean_mac, clean_mac, info_out)
        if not info.paired:
            ok_pair, _, out_p, err_p = await self._run_cmd(
                "bluetoothctl", "pair", clean_mac, timeout=15.0
            )
            combined_p = (out_p + " " + err_p).lower()
            if not ok_pair and "already exists" not in combined_p:
                return {
                    "ok": False,
                    "message": f"Ghép đôi thất bại ({(err_p or out_p).strip() or 'hãy xác nhận mã PIN trên điện thoại'}).",
                }

        # Chỉ cấp trust sau khi thiết bị đã ghép đôi hợp lệ (tránh trust thiết bị lạ khi pair thất bại)
        await self._run_cmd("bluetoothctl", "trust", clean_mac, timeout=4.0)

        ok_conn, _, out_c, err_c = await self._run_cmd(
            "bluetoothctl", "connect", clean_mac, timeout=12.0
        )
        combined_c = (out_c + "\n" + err_c).strip()
        if not ok_conn and "connection successful" not in combined_c.lower():
            return {
                "ok": False,
                "message": f"Không kết nối được {clean_mac}: {combined_c or 'hãy mở khóa điện thoại và bật Bluetooth.'}",
            }

        # Tắt chế độ công khai (discoverable) ngay khi đã nối xong điện thoại mục tiêu
        await self._run_cmd("bluetoothctl", "discoverable", "off", timeout=3.0)
        self.invalidate_cache()
        self._last_rfcomm_busy = False
        return {
            "ok": True,
            "mac": clean_mac,
            "message": f"Đã kết nối Bluetooth tới {info.name or clean_mac}.",
        }

    async def disconnect_device(self, mac: Optional[str] = None) -> dict[str, Any]:
        target_mac = (mac or "").strip().upper()
        if not target_mac:
            status = await self.get_status(use_cache=False)
            target_mac = status.get("device_mac") or ""
        if not is_valid_mac(target_mac):
            return {"ok": False, "message": "Chưa có thiết bị Bluetooth nào đang kết nối."}
        ok, _, out, err = await self._run_cmd("bluetoothctl", "disconnect", target_mac, timeout=8.0)
        await self._run_cmd("bluetoothctl", "discoverable", "off", timeout=3.0)
        self.invalidate_cache()
        self._active_call_state = None
        if not ok:
            return {"ok": False, "message": (err or out).strip() or "Ngắt Bluetooth thất bại."}
        return {"ok": True, "mac": target_mac, "message": f"Đã ngắt kết nối Bluetooth {target_mac}."}

    # ------------------------------------------------- HFP Call Control (PipeWire Telephony / RFCOMM / ModemManager)
    async def ensure_phone_connected(self, target_mac: Optional[str] = None) -> dict[str, Any]:
        """Đảm bảo Bluetooth đã bật & tự kết nối lại điện thoại đã ghép đôi nếu vừa bị ngắt."""
        status = await self.get_status(use_cache=False)
        if status.get("connected") and status.get("device_mac"):
            return {
                "ok": True,
                "mac": status["device_mac"],
                "name": status.get("device_name"),
                "auto_reconnected": False,
                "status": status,
            }

        if not status.get("available"):
            return {
                "ok": False,
                "message": "Laptop chưa có phần cứng Bluetooth sẵn sàng hoặc chưa cài bluez.",
            }
        if status.get("hard_blocked"):
            return {
                "ok": False,
                "message": "Bluetooth laptop đang bị khóa cứng (phím Fn/BIOS). Hãy mở khóa trước.",
            }

        pwr = await self.set_power(True)
        if not pwr.get("ok"):
            return {
                "ok": False,
                "message": pwr.get("message") or "Không thể bật Bluetooth trên laptop.",
            }

        status = await self.get_status(use_cache=False)
        if status.get("connected") and status.get("device_mac"):
            return {
                "ok": True,
                "mac": status["device_mac"],
                "name": status.get("device_name"),
                "auto_reconnected": True,
                "status": status,
            }

        devices = status.get("devices") or []
        preferred_mac = (target_mac or "").strip().upper()
        candidate = None
        if preferred_mac:
            candidate = next((d for d in devices if d.get("mac") == preferred_mac), None)
        if not candidate:
            candidate = next(
                (
                    d
                    for d in devices
                    if d.get("paired")
                    and (d.get("is_phone") or d.get("has_hfp"))
                    and d.get("icon") != "audio-headphones"
                ),
                None,
            )
        if not candidate:
            return {
                "ok": False,
                "message": "Chưa có điện thoại nào đã ghép đôi qua Bluetooth. Hãy mở Kết nối BT -> Quét ĐT để ghép đôi.",
            }

        conn = await self.connect_device(candidate["mac"])
        if not conn.get("ok"):
            return {
                "ok": False,
                "message": conn.get("message") or f"Không tự kết nối được tới {candidate.get('name') or candidate['mac']}.",
            }
        refreshed = await self.get_status(use_cache=False)
        return {
            "ok": True,
            "mac": refreshed.get("device_mac") or candidate["mac"],
            "name": refreshed.get("device_name") or candidate.get("name"),
            "auto_reconnected": True,
            "status": refreshed,
        }

    async def _get_pipewire_telephony_snapshot(self) -> Optional[dict[str, Any]]:
        if not shutil.which("busctl"):
            return None
        ok, _, stdout, _ = await self._run_cmd(
            "busctl",
            "--user",
            "-j",
            "call",
            "org.pipewire.Telephony",
            "/org/pipewire/Telephony",
            "org.freedesktop.DBus.ObjectManager",
            "GetManagedObjects",
            timeout=3.0,
        )
        if not ok or not stdout.strip():
            return None
        try:
            raw = json.loads(stdout)
        except ValueError:
            return None
        return parse_pipewire_telephony_objects(raw)

    async def _activate_bluez_hfp_profile(self, mac: str) -> None:
        if not shutil.which("busctl") or not is_valid_mac(mac):
            return
        dev_obj = f"/org/bluez/hci0/dev_{mac.upper().replace(':', '_')}"
        await self._run_cmd(
            "busctl",
            "call",
            "org.bluez",
            dev_obj,
            "org.bluez.Device1",
            "ConnectProfile",
            "s",
            "0000111f-0000-1000-8000-00805f9b34fb",
            timeout=6.0,
        )

    async def _try_pipewire_telephony_dial(self, mac: str, number: str) -> Optional[dict[str, Any]]:
        """Quay số qua dịch vụ PipeWire Telephony D-Bus (`org.pipewire.Telephony.AudioGateway1`)."""
        if not shutil.which("busctl"):
            return None
        snap = await self._get_pipewire_telephony_snapshot()
        clean_mac = (mac or "").strip().upper()
        gateways = (snap or {}).get("gateways") or []
        gw = next((g for g in gateways if g.get("address") == clean_mac), gateways[0] if gateways else None)

        if not gw and clean_mac:
            await self._activate_bluez_hfp_profile(clean_mac)
            for _ in range(4):
                await asyncio.sleep(0.45)
                snap = await self._get_pipewire_telephony_snapshot()
                gateways = (snap or {}).get("gateways") or []
                gw = next((g for g in gateways if g.get("address") == clean_mac), gateways[0] if gateways else None)
                if gw:
                    break

        if not gw:
            return None

        ok, _, stdout, stderr = await self._run_cmd(
            "busctl",
            "--user",
            "call",
            "org.pipewire.Telephony",
            gw["path"],
            "org.pipewire.Telephony.AudioGateway1",
            "Dial",
            "s",
            number,
            timeout=8.0,
        )
        if ok:
            if gw.get("transport_state") != "active":
                await self._run_cmd(
                    "busctl",
                    "--user",
                    "call",
                    "org.pipewire.Telephony",
                    gw["path"],
                    "org.pipewire.Telephony.AudioGatewayTransport1",
                    "Activate",
                    timeout=4.0,
                )
            self._last_rfcomm_busy = False
            self._active_call_state = "OFFHOOK"
            self._last_dial_at = time.monotonic()
            return {
                "ok": True,
                "message": f"[Bluetooth HFP] Đang quay số {number}",
                "phone_number": number,
                "transport": "bluetooth",
            }

        detail = (stderr or stdout).strip()
        if "inprogress" in detail.lower() or "already in progress" in detail.lower():
            self._active_call_state = "OFFHOOK"
            return {
                "ok": False,
                "message": "Điện thoại đang có cuộc gọi đang thực hiện trên Bluetooth HFP.",
                "phone_number": number,
            }
        return {"ok": False, "telephony_error": detail, "phone_number": number}

    async def _try_pipewire_telephony_hangup(self, mac: Optional[str] = None) -> Optional[dict[str, Any]]:
        if not shutil.which("busctl"):
            return None
        snap = await self._get_pipewire_telephony_snapshot()
        if not snap:
            return None
        calls = snap.get("calls") or []
        gateways = snap.get("gateways") or []
        clean_mac = (mac or "").strip().upper()
        gw = next((g for g in gateways if g.get("address") == clean_mac), gateways[0] if gateways else None)

        any_ok = False
        for c in calls:
            ok_c, _, _, _ = await self._run_cmd(
                "busctl",
                "--user",
                "call",
                "org.pipewire.Telephony",
                c["path"],
                "org.pipewire.Telephony.Call1",
                "Hangup",
                timeout=5.0,
            )
            if ok_c:
                any_ok = True

        if gw:
            ok_gw, _, _, _ = await self._run_cmd(
                "busctl",
                "--user",
                "call",
                "org.pipewire.Telephony",
                gw["path"],
                "org.pipewire.Telephony.AudioGateway1",
                "HangupAll",
                timeout=5.0,
            )
            if ok_gw:
                any_ok = True

        if any_ok:
            self._active_call_state = "IDLE"
            self._last_rfcomm_busy = False
            return {"ok": True, "message": "[Bluetooth HFP] Đã ngắt cuộc gọi."}
        return None

    async def _find_hfp_ag_channel(self, mac: str) -> list[int]:
        channels: list[int] = []
        if shutil.which("sdptool"):
            ok, _, out, _ = await self._run_cmd("sdptool", "search", "--bdaddr", mac, "HFAG", timeout=6.0)
            if ok:
                for m in re.finditer(r"Channel:\s*(\d+)", out):
                    ch = int(m.group(1))
                    if ch not in channels:
                        channels.append(ch)
        for ch in COMMON_HFP_CHANNELS:
            if ch not in channels:
                channels.append(ch)
        return channels

    def _rfcomm_send_at_sync(self, mac: str, channel: int, at_commands: list[str]) -> tuple[bool, bool, str]:
        """Gửi chuỗi lệnh AT HFP đồng bộ qua socket RFCOMM (chạy trong thread)."""
        if not hasattr(socket, "AF_BLUETOOTH") or not hasattr(socket, "BTPROTO_RFCOMM"):
            return False, False, "Python/Kernel không hỗ trợ AF_BLUETOOTH RFCOMM."

        sock = socket.socket(socket.AF_BLUETOOTH, socket.SOCK_STREAM, socket.BTPROTO_RFCOMM)
        sock.settimeout(4.0)
        try:
            sock.connect((mac, channel))
        except OSError as exc:
            sock.close()
            is_busy = exc.errno in (errno.EBUSY, errno.EADDRINUSE)
            return False, is_busy, str(exc)

        transcript: list[str] = []
        try:
            for cmd in at_commands:
                sock.sendall((cmd + "\r").encode("ascii", errors="ignore"))
                deadline = time.monotonic() + 2.5
                buf = ""
                while time.monotonic() < deadline:
                    try:
                        chunk = sock.recv(1024)
                    except socket.timeout:
                        break
                    if not chunk:
                        break
                    buf += chunk.decode("utf-8", errors="replace")
                    if "\r\nOK" in buf or "\nOK" in buf or "ERROR" in buf or "+CME ERROR" in buf:
                        break
                transcript.append(buf)
                if "ERROR" in buf and cmd.startswith(("ATD", "AT+CHUP")):
                    return False, False, buf.strip()
            return True, False, "\n".join(transcript)
        finally:
            try:
                sock.close()
            except Exception:
                pass

    async def _try_modem_manager_dial(self, number: str) -> Optional[dict[str, Any]]:
        """Thử gọi qua ModemManager nếu thiết bị Bluetooth/USB tạo modem thoại."""
        if not shutil.which("mmcli"):
            return None
        ok, _, out, _ = await self._run_cmd("mmcli", "-L", timeout=3.0)
        if not ok:
            return None
        m = re.search(r"/org/freedesktop/ModemManager1/Modem/(\d+)", out)
        if not m:
            return None
        modem_id = m.group(1)
        ok_c, _, out_c, err_c = await self._run_cmd(
            "mmcli", "-m", modem_id, f"--voice-create-call=number={number}", timeout=6.0
        )
        if not ok_c:
            return None
        call_m = re.search(r"/org/freedesktop/ModemManager1/Call/(\d+)", out_c)
        if not call_m:
            return {"ok": False, "message": (err_c or out_c).strip()}
        call_id = call_m.group(1)
        ok_s, _, out_s, err_s = await self._run_cmd("mmcli", "-o", call_id, "--start", timeout=6.0)
        if ok_s:
            self._active_call_state = "OFFHOOK"
            return {"ok": True, "message": f"[Bluetooth/Modem] Đang gọi {number}"}
        return {"ok": False, "message": (err_s or out_s).strip()}

    async def dial(self, phone_number: str) -> dict[str, Any]:
        number = normalize_phone_number(phone_number)
        digits = number.lstrip("+")
        if not (3 <= len(digits) <= 15):
            return {"ok": False, "message": "Số điện thoại không hợp lệ.", "phone_number": number}

        status = await self.get_status(use_cache=False)
        if not status.get("connected") or not status.get("device_mac"):
            conn = await self.ensure_phone_connected()
            if not conn.get("ok"):
                return {
                    "ok": False,
                    "message": conn.get("message") or "Chưa có điện thoại nào kết nối Bluetooth.",
                    "phone_number": number,
                }
            mac = conn["mac"]
        else:
            mac = status["device_mac"]

        self.touch_activity("dial")

        # Make sure PipeWire is acting as the phone's HFP Hands-Free endpoint
        # before issuing the call. A connected A2DP profile alone cannot carry
        # call audio back to the laptop.
        try:
            from app.services.audio_bridge_service import audio_bridge_service

            hfp = await audio_bridge_service.ensure_bluetooth_hfp_profile(mac)
            if not hfp.get("ok"):
                logger.warning("Could not prepare Bluetooth HFP before dialing: %s", hfp.get("message"))
        except Exception:
            logger.debug("Bluetooth HFP preparation failed before dialing", exc_info=True)

        # Ưu tiên 1: PipeWire Telephony D-Bus (`org.pipewire.Telephony`) — không bị EBUSY RFCOMM
        pw_res = await self._try_pipewire_telephony_dial(mac, number)
        if pw_res and pw_res.get("ok"):
            return pw_res
        if pw_res and pw_res.get("ok") is False and not pw_res.get("telephony_error"):
            return pw_res

        # Ưu tiên 2: ModemManager nếu thiết bị lộ modem thoại
        mm_res = await self._try_modem_manager_dial(number)
        if mm_res and mm_res.get("ok"):
            self._active_call_state = "OFFHOOK"
            self._last_dial_at = time.monotonic()
            return {**mm_res, "phone_number": number, "transport": "bluetooth"}

        # Ưu tiên 3: RFCOMM AT trực tiếp
        channels = await self._find_hfp_ag_channel(mac)
        hfp_cmds = [
            "AT+BRSF=27",
            "AT+CIND=?",
            "AT+CIND?",
            "AT+CMER=3,0,0,1",
            f"ATD{number};",
        ]
        saw_busy = False
        last_err = str((pw_res or {}).get("telephony_error") or "")
        async with self._rfcomm_lock:
            for ch in channels[:4]:
                ok, is_busy, detail = await asyncio.to_thread(
                    self._rfcomm_send_at_sync, mac, ch, hfp_cmds
                )
                if ok:
                    self._last_rfcomm_busy = False
                    self._active_call_state = "OFFHOOK"
                    self._last_dial_at = time.monotonic()
                    return {
                        "ok": True,
                        "message": f"[Bluetooth HFP] Đang quay số {number}",
                        "phone_number": number,
                        "transport": "bluetooth",
                    }
                if is_busy:
                    saw_busy = True
                if detail:
                    last_err = detail

        self._last_rfcomm_busy = saw_busy
        if saw_busy:
            # PipeWire đang giữ kênh RFCOMM nhưng không mở org.pipewire.Telephony:
            # Tạm nhả profile HFP 0.5s để gửi ATD<number>; trực tiếp rồi nối lại HFP ngay cho âm thanh cuộc gọi!
            try:
                from app.services.audio_bridge_service import audio_bridge_service

                released = await audio_bridge_service.release_bluetooth_hfp_profile(mac)
                if released:
                    try:
                        async with self._rfcomm_lock:
                            for ch in channels[:4]:
                                ok_retry, _, detail_retry = await asyncio.to_thread(
                                    self._rfcomm_send_at_sync, mac, ch, hfp_cmds
                                )
                                if ok_retry:
                                    self._last_rfcomm_busy = False
                                    self._active_call_state = "OFFHOOK"
                                    self._last_dial_at = time.monotonic()
                                    return {
                                        "ok": True,
                                        "message": f"[Bluetooth HFP] Đang quay số {number}",
                                        "phone_number": number,
                                        "transport": "bluetooth",
                                    }
                                if detail_retry:
                                    last_err = detail_retry
                    finally:
                        await asyncio.sleep(0.45)
                        await audio_bridge_service.ensure_bluetooth_hfp_profile(mac)
            except Exception:
                logger.debug("RFCOMM handoff retry failed", exc_info=True)

            pw_hint = (
                f" ({pw_res['telephony_error']})"
                if pw_res and pw_res.get("telephony_error")
                else ""
            )
            return {
                "ok": False,
                "rfcomm_busy": True,
                "message": (
                    "PipeWire đang giữ kênh âm thanh Bluetooth HFP nhưng chưa kích hoạt quay số được"
                    f"{pw_hint}. Hãy kiểm tra mục 'Cuộc gọi điện thoại' trong Bluetooth của điện thoại rồi thử lại."
                ),
                "phone_number": number,
            }
        return {
            "ok": False,
            "rfcomm_busy": False,
            "message": f"Không gửi được lệnh quay số Bluetooth HFP ({last_err or 'thiết bị từ chối'}).",
            "phone_number": number,
        }

    async def hangup(self) -> dict[str, Any]:
        status = await self.get_status(use_cache=False)
        if not status.get("connected") or not status.get("device_mac"):
            return {"ok": False, "message": "Chưa có thiết bị Bluetooth kết nối."}

        mac = status["device_mac"]

        pw_hang = await self._try_pipewire_telephony_hangup(mac)
        if pw_hang and pw_hang.get("ok"):
            return pw_hang

        channels = await self._find_hfp_ag_channel(mac)
        saw_busy = False
        async with self._rfcomm_lock:
            for ch in channels[:4]:
                ok, is_busy, _ = await asyncio.to_thread(
                    self._rfcomm_send_at_sync, mac, ch, ["AT+BRSF=27", "AT+CHUP"]
                )
                if ok:
                    self._active_call_state = "IDLE"
                    return {"ok": True, "message": "[Bluetooth HFP] Đã ngắt cuộc gọi."}
                if is_busy:
                    saw_busy = True
        self._last_rfcomm_busy = saw_busy
        if saw_busy:
            try:
                from app.services.audio_bridge_service import audio_bridge_service

                released = await audio_bridge_service.release_bluetooth_hfp_profile(mac)
                if released:
                    try:
                        async with self._rfcomm_lock:
                            for ch in channels[:4]:
                                ok_retry, _, _ = await asyncio.to_thread(
                                    self._rfcomm_send_at_sync, mac, ch, ["AT+BRSF=27", "AT+CHUP"]
                                )
                                if ok_retry:
                                    self._active_call_state = "IDLE"
                                    self._last_rfcomm_busy = False
                                    return {"ok": True, "message": "[Bluetooth HFP] Đã ngắt cuộc gọi."}
                    finally:
                        await asyncio.sleep(0.35)
                        await audio_bridge_service.ensure_bluetooth_hfp_profile(mac)
            except Exception:
                logger.debug("RFCOMM hangup handoff failed", exc_info=True)
        return {
            "ok": False,
            "rfcomm_busy": saw_busy,
            "message": "Không gửi được lệnh ngắt máy qua Bluetooth HFP.",
        }

    async def get_call_state(self) -> Optional[CallState]:
        snap = await self._get_pipewire_telephony_snapshot()
        if snap is not None:
            calls = snap.get("calls") or []
            if calls and snap.get("call_state"):
                self._active_call_state = snap["call_state"]
                return self._active_call_state
            if (
                snap.get("gateways")
                and self._active_call_state in ("OFFHOOK", "RINGING")
                and (time.monotonic() - self._last_dial_at) >= 3.5
            ):
                self._active_call_state = "IDLE"
        return self._active_call_state


bluetooth_service = BluetoothService()
