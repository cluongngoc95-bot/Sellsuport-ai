"""Prompt 3 + Bluetooth/Type-C — Module Phone: điều khiển cuộc gọi Android/Smartphone qua Cáp Type-C (ADB USB), Bluetooth HFP, Wi-Fi ADB & Mock Mode.

Router được include KHÔNG prefix trong main.py -> khai báo đầy đủ /api/... và /ws/...
Giữ nguyên 100% tương thích hợp đồng cũ:
- Request nhận cả `phone_number` lẫn `phone`; trường `mock` (nếu gửi) đồng bộ Mock Mode.
- Response trả cả `ok` lẫn `success`; status trả cả `connected` lẫn `adb_connected`.
- WebSocket mở ở cả `/ws/phone-state` và `/ws/phone`.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import time
from typing import Any, Literal, Optional

from fastapi import APIRouter, Depends, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict

from app.routers.data_hub import verify_local_request, verify_local_websocket
from app.services.adb_service import adb_service, normalize_vn_phone
from app.services.audio_bridge_service import audio_bridge_service
from app.services.bluetooth_service import bluetooth_service

logger = logging.getLogger("telesale.phone")
router = APIRouter(dependencies=[Depends(verify_local_request)])

POLL_INTERVAL = 0.8
# Số lần poll lỗi liên tiếp (~4 giây) trước khi coi như mất thiết bị -> IDLE.
# Tránh bắn nhầm callEndedSignal khi adb chập chờn trong lúc đang gọi.
MAX_FAILED_POLLS = 5

CallStateLiteral = Literal["IDLE", "RINGING", "OFFHOOK"]
TransportModeLiteral = Literal["auto", "usb", "bluetooth", "wifi", "mock"]

_transport_mode: TransportModeLiteral = "auto"


class _Lenient(BaseModel):
    model_config = ConfigDict(extra="ignore")


class MockToggleRequest(_Lenient):
    enabled: Optional[bool] = None
    mock_mode: Optional[bool] = None
    mock: Optional[bool] = None


class MockStateRequest(_Lenient):
    call_state: CallStateLiteral


class ConnectWifiRequest(_Lenient):
    ip_port: str


class TransportModeRequest(_Lenient):
    mode: TransportModeLiteral


class BluetoothScanRequest(_Lenient):
    duration_s: int = 5


class BluetoothConnectRequest(_Lenient):
    mac: str


class BluetoothDisconnectRequest(_Lenient):
    mac: Optional[str] = None


class BluetoothPowerRequest(_Lenient):
    enabled: bool = True


class BluetoothAuthorizeRequest(_Lenient):
    mac: Optional[str] = None


class BluetoothIdleConfigRequest(_Lenient):
    timeout_minutes: int = 10
    power_off_on_idle: Optional[bool] = None


class DialRequest(_Lenient):
    phone_number: Optional[str] = None
    phone: Optional[str] = None
    lead_id: Optional[str] = None
    mock: Optional[bool] = None
    transport: Optional[TransportModeLiteral] = None


class HangupRequest(_Lenient):
    mock: Optional[bool] = None
    transport: Optional[TransportModeLiteral] = None


def _sync_mock(flag: Optional[bool]) -> None:
    if flag is not None and bool(flag) != adb_service.mock_mode:
        adb_service.set_mock_mode(bool(flag))


async def _current_state() -> str:
    adb_state = await adb_service.get_call_state()
    if adb_state is not None:
        return adb_state
    bt_state = await bluetooth_service.get_call_state()
    return bt_state or "IDLE"


def _result(payload: dict, ok: bool, status_code: int = 200) -> JSONResponse:
    body = {"ok": ok, "success": ok, "mock": adb_service.mock_mode, **payload}
    return JSONResponse(body, status_code=200 if ok else status_code)


async def _is_call_or_audio_busy() -> bool:
    if audio_bridge_service.is_direct_capture_active():
        return True
    try:
        st = await _current_state()
        return st in ("RINGING", "OFFHOOK")
    except Exception:
        return False


async def _safe_bluetooth_status(use_cache: bool = True) -> dict[str, Any]:
    try:
        busy = await _is_call_or_audio_busy()
        return await bluetooth_service.get_status(use_cache=use_cache, is_busy=busy)
    except Exception:
        return {
            "available": False,
            "powered": False,
            "soft_blocked": False,
            "hard_blocked": False,
            "authorized_ready": False,
            "tool_installed": False,
            "scanning": False,
            "connected": False,
            "device_mac": None,
            "device_name": None,
            "hfp_ready": False,
            "rfcomm_shared_with_pipewire": False,
            "idle_timeout_minutes": bluetooth_service._idle_timeout_minutes,
            "idle_remaining_seconds": None,
            "power_off_on_idle": bluetooth_service._power_off_on_idle,
            "last_auto_disconnect": None,
            "devices": [],
        }


async def run_bluetooth_idle_watchdog(interval_s: float = 15.0) -> None:
    """Background loop tự động ngắt Bluetooth khi quá thời gian không sử dụng."""
    while True:
        try:
            await asyncio.sleep(interval_s)
            busy = await _is_call_or_audio_busy()
            await bluetooth_service.check_idle_and_disconnect(is_busy=busy)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.debug("Bluetooth idle watchdog warning: %s", exc)


async def _safe_audio_summary() -> dict[str, Any]:
    try:
        st = await audio_bridge_service.get_audio_status()
        return {
            "pipewire_available": st.get("pipewire_available", False),
            "pw_record_available": st.get("pw_record_available", False),
            "backend_stt_ready": st.get("backend_stt_ready", False),
            "stt_engine": st.get("stt_engine", "browser-webspeech"),
            "recommended_source": st.get("recommended_source"),
            "monitor_active": st.get("monitor_active", False),
            "uplink_active": st.get("uplink_active", False),
            "virtual_mic_active": st.get("virtual_mic_active", False),
        }
    except Exception:
        return {
            "pipewire_available": False,
            "pw_record_available": False,
            "backend_stt_ready": False,
            "stt_engine": "browser-webspeech",
            "recommended_source": None,
            "monitor_active": False,
            "uplink_active": False,
            "virtual_mic_active": False,
        }


async def _ensure_two_way_bridge_after_dial(mac: str | None = None) -> None:
    """Sau khi quay số Bluetooth HFP, chờ SCO mở rồi nối lại loa/tai nghe & mic laptop 2 chiều."""
    if audio_bridge_service._monitor_user_disabled:
        return
    for delay_s in (0.65, 1.35, 2.0, 3.0):
        await asyncio.sleep(delay_s)
        if audio_bridge_service._monitor_user_disabled:
            return
        with contextlib.suppress(Exception):
            st = await audio_bridge_service.get_audio_status()
            has_bt = any(s.get("source_type") == "bluetooth" for s in (st.get("sources") or []))
            if has_bt:
                await audio_bridge_service.configure_route(
                    monitor_to_headset=True,
                    switch_hfp=False,
                )
                return
            if mac:
                await audio_bridge_service.ensure_bluetooth_hfp_profile(mac)


# ---------------------------------------------------------------- REST API
@router.get("/api/phone/status")
async def phone_status() -> dict:
    try:
        status = await adb_service.get_status()
    except Exception as exc:  # Không bao giờ làm crash server
        logger.exception("phone_status lỗi: %s", exc)
        status = {
            "adb_installed": False,
            "connected": False,
            "device_id": None,
            "device_model": None,
            "connection_type": None,
            "mock_mode": adb_service.mock_mode,
            "usb_cable_detected": False,
            "usb_devices": [],
        }

    bt_status = await _safe_bluetooth_status()
    audio_summary = await _safe_audio_summary()

    adb_connected = bool(status["connected"] and not status["mock_mode"])
    # Nếu người dùng không khóa cứng ở chế độ Mock mà vừa kết nối điện thoại thật qua Bluetooth, tự chuyển sang chế độ Thật
    if status["mock_mode"] and _transport_mode != "mock" and bt_status.get("connected"):
        adb_service.set_mock_mode(False)
        status["mock_mode"] = False

    effective_connected = bool(status["connected"])
    device_id = status.get("device_id")
    device_model = status.get("device_model")
    connection_type = status.get("connection_type")

    # Nếu không mock & chưa kết nối ADB, nhưng có điện thoại đang kết nối qua Bluetooth
    if not status["mock_mode"] and not adb_connected and bt_status.get("connected"):
        effective_connected = True
        device_id = bt_status.get("device_mac")
        device_model = bt_status.get("device_name")
        connection_type = "bluetooth"

    try:
        call_state = await _current_state() if effective_connected else "IDLE"
    except Exception:
        call_state = "IDLE"

    effective_transport_mode: TransportModeLiteral = "mock" if adb_service.mock_mode else _transport_mode

    return {
        **status,
        "connected": effective_connected,
        "device_id": device_id,
        "device_model": device_model,
        "connection_type": connection_type,
        "adb_connected": adb_connected,
        "call_state": call_state,
        "transport_mode": effective_transport_mode,
        "active_transport": connection_type,
        "bluetooth": bt_status,
        "audio_bridge": audio_summary,
    }


@router.post("/api/phone/transport")
async def set_transport_mode(body: TransportModeRequest):
    global _transport_mode
    _transport_mode = body.mode
    if body.mode == "mock":
        adb_service.set_mock_mode(True)
        with contextlib.suppress(Exception):
            await audio_bridge_service.configure_route(enable_virtual_mic=False, switch_hfp=False)
            await audio_bridge_service.restore_laptop_mic_default()
    elif adb_service.mock_mode:
        adb_service.set_mock_mode(False)
    return _result(
        {
            "transport_mode": _transport_mode,
            "mock_mode": adb_service.mock_mode,
            "message": f"Đã chuyển chế độ kết nối điện thoại sang: {body.mode.upper()}",
        },
        ok=True,
    )


@router.get("/api/phone/bluetooth/devices")
async def bluetooth_devices() -> dict:
    bt = await _safe_bluetooth_status(use_cache=False)
    return {"ok": True, **bt}


def _switch_to_real_phone_transport() -> None:
    """Khi người dùng bật/kết nối điện thoại thật qua Bluetooth, tự tắt Mock Mode nếu đang bật."""
    global _transport_mode
    if adb_service.mock_mode:
        adb_service.set_mock_mode(False)
    if _transport_mode == "mock":
        _transport_mode = "auto"


@router.post("/api/phone/bluetooth/power")
async def bluetooth_power(body: BluetoothPowerRequest):
    res = await bluetooth_service.set_power(body.enabled)
    ok = bool(res.get("ok"))
    if ok and body.enabled:
        bt_now = await _safe_bluetooth_status(use_cache=False)
        if bt_now.get("connected"):
            _switch_to_real_phone_transport()
            await audio_bridge_service.ensure_bluetooth_hfp_profile(bt_now.get("device_mac"))
        else:
            paired_phone = next(
                (
                    d
                    for d in bt_now.get("devices", [])
                    if d.get("paired") and (d.get("is_phone") or d.get("has_hfp")) and d.get("icon") != "audio-headphones"
                ),
                None,
            )
            if paired_phone:
                conn = await bluetooth_service.connect_device(paired_phone["mac"])
                if conn.get("ok"):
                    _switch_to_real_phone_transport()
                    res["auto_connected"] = paired_phone.get("name") or paired_phone["mac"]
                    res["message"] = (
                        f"Đã bật Bluetooth & tự động nối lại '{res['auto_connected']}'. "
                        "Âm thanh cuộc gọi đã định tuyến ra tai nghe/loa laptop."
                    )
                    await audio_bridge_service.ensure_bluetooth_hfp_profile(paired_phone["mac"])
                    with contextlib.suppress(Exception):
                        await audio_bridge_service.configure_route(
                            monitor_to_headset=True,
                            switch_hfp=False,
                        )
    elif ok and not body.enabled:
        with contextlib.suppress(Exception):
            await audio_bridge_service.configure_route(
                monitor_to_headset=False,
                enable_virtual_mic=False,
                switch_hfp=False,
            )
    res["bluetooth"] = await _safe_bluetooth_status(use_cache=False)
    res["audio_bridge"] = await _safe_audio_summary()
    res["mock_mode"] = adb_service.mock_mode
    res["transport_mode"] = _transport_mode
    return _result(res, ok=ok, status_code=400)


@router.post("/api/phone/bluetooth/authorize")
async def bluetooth_authorize(body: Optional[BluetoothAuthorizeRequest] = None):
    mac = body.mac if body else None
    res = await bluetooth_service.authorize_connection(mac)
    ok = bool(res.get("ok"))
    bt_after = await _safe_bluetooth_status(use_cache=False)
    if ok:
        if bt_after.get("connected"):
            _switch_to_real_phone_transport()
        hfp = await audio_bridge_service.ensure_bluetooth_hfp_profile(res.get("mac"))
        res["hfp"] = hfp
        with contextlib.suppress(Exception):
            await audio_bridge_service.configure_route(
                monitor_to_headset=True,
                switch_hfp=False,
            )
    res["bluetooth"] = bt_after
    res["audio_bridge"] = await _safe_audio_summary()
    res["mock_mode"] = adb_service.mock_mode
    res["transport_mode"] = _transport_mode
    return _result(res, ok=ok, status_code=400)


@router.post("/api/phone/bluetooth/idle-config")
async def bluetooth_idle_config(body: BluetoothIdleConfigRequest):
    res = bluetooth_service.set_idle_config(
        timeout_minutes=body.timeout_minutes,
        power_off_on_idle=body.power_off_on_idle,
    )
    res["bluetooth"] = await _safe_bluetooth_status(use_cache=False)
    return _result(res, ok=True)


@router.post("/api/phone/bluetooth/touch")
async def bluetooth_touch():
    bluetooth_service.touch_activity("manual_touch")
    return _result({"bluetooth": await _safe_bluetooth_status(use_cache=False)}, ok=True)


@router.post("/api/phone/bluetooth/scan")
async def bluetooth_scan(body: Optional[BluetoothScanRequest] = None):
    secs = body.duration_s if body else 5
    res = await bluetooth_service.scan_devices(duration_s=secs)
    ok = bool(res.get("ok"))
    res["bluetooth"] = await _safe_bluetooth_status(use_cache=False)
    return _result(res, ok=ok, status_code=503)


@router.post("/api/phone/bluetooth/connect")
async def bluetooth_connect(body: BluetoothConnectRequest):
    global _transport_mode
    res = await bluetooth_service.connect_device(body.mac)
    ok = bool(res.get("ok"))
    if ok:
        if adb_service.mock_mode:
            adb_service.set_mock_mode(False)
        if _transport_mode == "mock":
            _transport_mode = "auto"
        hfp = await audio_bridge_service.ensure_bluetooth_hfp_profile(body.mac)
        res["hfp"] = hfp
        with contextlib.suppress(Exception):
            await audio_bridge_service.configure_route(
                monitor_to_headset=True,
                switch_hfp=False,
            )
        res["bluetooth"] = await _safe_bluetooth_status(use_cache=False)
        res["audio_bridge"] = await _safe_audio_summary()
        res["mock_mode"] = adb_service.mock_mode
        res["transport_mode"] = _transport_mode
    return _result(res, ok=ok, status_code=400)


@router.post("/api/phone/bluetooth/disconnect")
async def bluetooth_disconnect(body: Optional[BluetoothDisconnectRequest] = None):
    res = await bluetooth_service.disconnect_device(body.mac if body else None)
    ok = bool(res.get("ok"))
    if ok:
        try:
            await audio_bridge_service.configure_route(
                monitor_to_headset=False,
                enable_virtual_mic=False,
                switch_hfp=False,
            )
        except Exception:
            pass
    res["bluetooth"] = await _safe_bluetooth_status(use_cache=False)
    return _result(res, ok=ok, status_code=400)


@router.post("/api/phone/mock")
async def toggle_mock(body: Optional[MockToggleRequest] = None) -> dict:
    global _transport_mode
    flag = None
    if body:
        flag = next((v for v in (body.enabled, body.mock_mode, body.mock) if v is not None), None)
    adb_service.set_mock_mode(not adb_service.mock_mode if flag is None else flag)
    if adb_service.mock_mode:
        _transport_mode = "mock"
        with contextlib.suppress(Exception):
            await audio_bridge_service.configure_route(enable_virtual_mic=False, switch_hfp=False)
            await audio_bridge_service.restore_laptop_mic_default()
    elif _transport_mode == "mock":
        _transport_mode = "auto"
    return {
        "ok": True,
        "success": True,
        "mock_mode": adb_service.mock_mode,
        "transport_mode": _transport_mode,
        "message": "Đã BẬT Mock Mode" if adb_service.mock_mode else "Đã TẮT Mock Mode",
    }


@router.post("/api/phone/mock-state")
async def set_mock_state(body: MockStateRequest):
    if not adb_service.mock_mode:
        return _result(
            {"message": "Chỉ dùng được khi Mock Mode đang bật.", "call_state": await _current_state()},
            ok=False,
            status_code=409,
        )
    adb_service.set_mock_call_state(body.call_state)
    return _result({"call_state": body.call_state}, ok=True)


@router.post("/api/phone/connect-wifi")
async def connect_wifi(body: ConnectWifiRequest):
    res = await adb_service.connect_wifi(body.ip_port)
    ok = bool(res.pop("success"))
    return _result(res, ok=ok, status_code=400)


@router.post("/api/phone/dial")
async def dial(body: DialRequest):
    _sync_mock(body.mock)
    raw = body.phone_number or body.phone or ""
    try:
        raw = normalize_vn_phone(raw)
    except ValueError as exc:
        return _result({"message": str(exc), "phone_number": raw}, ok=False, status_code=400)
    mode = body.transport or ("mock" if adb_service.mock_mode else _transport_mode)

    if adb_service.mock_mode or mode == "mock":
        res = await adb_service.dial(raw)
        ok = bool(res.pop("success"))
    elif mode == "usb":
        res = await adb_service.dial(raw, preferred_type="usb")
        ok = bool(res.pop("success"))
    elif mode == "wifi":
        res = await adb_service.dial(raw, preferred_type="wifi")
        ok = bool(res.pop("success"))
    elif mode == "bluetooth":
        adb_dev = await adb_service.get_active_device()
        if adb_dev:
            adb_res = await adb_service.dial(raw)
            ok = bool(adb_res.pop("success", False))
            res = {**adb_res, "connection_type": "bluetooth"}
            if ok:
                bt_st = await _safe_bluetooth_status()
                if bt_st.get("connected"):
                    await audio_bridge_service.ensure_bluetooth_hfp_profile(bt_st.get("device_mac"))
                res["message"] = f"Đang gọi {raw} (điều khiển ADB, âm thanh Bluetooth)"
        else:
            bt_res = await bluetooth_service.dial(raw)
            ok = bool(bt_res.pop("ok", False))
            res = bt_res
            if ok:
                with contextlib.suppress(Exception):
                    bt_after = await _safe_bluetooth_status(use_cache=False)
                    if bt_after.get("device_mac"):
                        await audio_bridge_service.ensure_bluetooth_hfp_profile(bt_after["device_mac"])
    else:
        # Chế độ AUTO: ưu tiên ADB (Cáp Type-C -> Wi-Fi), nếu không có ADB thì quay số trực tiếp bằng Bluetooth HFP
        adb_dev = await adb_service.get_active_device()
        if adb_dev:
            res = await adb_service.dial(raw)
            ok = bool(res.pop("success"))
            # Nếu Bluetooth cũng đang nối, đảm bảo profile HFP sẵn sàng cho âm thanh trực tiếp
            bt_st = await _safe_bluetooth_status()
            if ok and bt_st.get("connected"):
                await audio_bridge_service.ensure_bluetooth_hfp_profile(bt_st.get("device_mac"))
        else:
            bt_st = await _safe_bluetooth_status(use_cache=False)
            has_paired_phone = any(
                d.get("paired") and (d.get("is_phone") or d.get("has_hfp")) and d.get("icon") != "audio-headphones"
                for d in bt_st.get("devices", [])
            )
            if bt_st.get("connected") or (
                bt_st.get("available") and not bt_st.get("hard_blocked") and has_paired_phone
            ):
                bt_res = await bluetooth_service.dial(raw)
                ok = bool(bt_res.pop("ok", False))
                res = bt_res
                if ok:
                    with contextlib.suppress(Exception):
                        bt_after = await _safe_bluetooth_status(use_cache=False)
                        if bt_after.get("device_mac"):
                            await audio_bridge_service.ensure_bluetooth_hfp_profile(bt_after["device_mac"])
            else:
                res = await adb_service.dial(raw)
                ok = bool(res.pop("success"))
                if not ok and not adb_service.adb_path and bt_st.get("available"):
                    res["message"] = (
                        "Chưa kết nối điện thoại để gọi. Hãy bật & ghép nối Bluetooth với điện thoại "
                        "(hoặc cài `sudo apt install adb` để gọi qua cáp Type-C)."
                    )

    res["phone"] = res.get("phone_number")
    res["lead_id"] = body.lead_id
    res["call_state"] = await _current_state() if ok else "IDLE"
    if ok:
        bluetooth_service.touch_activity("dial")
        if not adb_service.mock_mode and mode != "mock":
            bt_mac = (await _safe_bluetooth_status()).get("device_mac")
            asyncio.create_task(_ensure_two_way_bridge_after_dial(bt_mac))
    if ok and res["call_state"] == "IDLE":
        res["call_state"] = "OFFHOOK"  # Máy thật cần ~0.5s để telephony.registry cập nhật
    unsupported_bt = mode == "bluetooth" and not ok and "cần bật USB/Wi-Fi ADB" in res.get("message", "")
    return _result(res, ok=ok, status_code=422 if unsupported_bt else 503)


@router.post("/api/phone/hangup")
async def hangup(body: Optional[HangupRequest] = None):
    _sync_mock(body.mock if body else None)
    mode = (body.transport if body else None) or ("mock" if adb_service.mock_mode else _transport_mode)

    if adb_service.mock_mode or mode == "mock":
        res = await adb_service.hangup()
        ok = bool(res.pop("success"))
    elif mode == "usb":
        res = await adb_service.hangup(preferred_type="usb")
        ok = bool(res.pop("success"))
    elif mode == "wifi":
        res = await adb_service.hangup(preferred_type="wifi")
        ok = bool(res.pop("success"))
    elif mode == "bluetooth":
        adb_dev = await adb_service.get_active_device()
        if adb_dev:
            adb_res = await adb_service.hangup()
            ok = bool(adb_res.pop("success", False))
            res = adb_res
            if ok:
                res["message"] = "Đã ngắt cuộc gọi qua ADB (âm thanh Bluetooth HFP)"
        else:
            bt_res = await bluetooth_service.hangup()
            ok = bool(bt_res.pop("ok", False))
            res = bt_res
    else:
        adb_dev = await adb_service.get_active_device()
        if adb_dev:
            res = await adb_service.hangup()
            ok = bool(res.pop("success"))
        else:
            bt_res = await bluetooth_service.hangup()
            ok = bool(bt_res.pop("ok", False))
            res = bt_res

    res["call_state"] = "IDLE" if ok else await _current_state()
    if ok:
        bluetooth_service.touch_activity("hangup")
    return _result(res, ok=ok, status_code=503)


# --------------------------------------------------------------- WebSocket
async def _phone_state_ws(websocket: WebSocket) -> None:
    if not await verify_local_websocket(websocket):
        return
    await websocket.accept()
    last_sent: Optional[str] = None
    failed = 0
    wakeup = adb_service.subscribe_wakeup()
    bt_events = bluetooth_service.subscribe_events()

    async def poll_loop() -> None:
        nonlocal last_sent, failed
        while True:
            try:
                state = await adb_service.get_call_state()
                if state is None:
                    state = await bluetooth_service.get_call_state()
            except Exception as exc:
                logger.warning("Poll call state lỗi: %s", exc)
                state = None
            if state is None:
                failed += 1
                # Chưa có thiết bị ngay từ đầu -> báo IDLE; đang có state -> chờ đủ ngưỡng
                if last_sent is None or failed >= MAX_FAILED_POLLS:
                    state = "IDLE"
            else:
                failed = 0
            if state is not None and state != last_sent:
                now = time.time()
                await websocket.send_json({
                    "type": "call_state",
                    "state": state,
                    "call_state": state,
                    "phone": adb_service.last_phone,
                    "mock": adb_service.mock_mode,
                    "timestamp": int(now),
                    "timestamp_ms": int(now * 1000),
                })
                last_sent = state
            try:
                await asyncio.wait_for(wakeup.wait(), timeout=POLL_INTERVAL)
                wakeup.clear()
            except asyncio.TimeoutError:
                pass

    async def bt_event_loop() -> None:
        while True:
            ev = await bt_events.get()
            await websocket.send_json(ev)

    async def receive_loop() -> None:
        # Giữ kết nối & phát hiện client đóng socket (kể cả khi state không đổi)
        while True:
            msg = await websocket.receive_text()
            if msg.strip().lower() == "ping":
                await websocket.send_text("pong")

    tasks = [
        asyncio.create_task(poll_loop()),
        asyncio.create_task(bt_event_loop()),
        asyncio.create_task(receive_loop()),
    ]
    try:
        done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for t in done:
            exc = t.exception()
            if exc and not isinstance(exc, (WebSocketDisconnect, RuntimeError)):
                logger.debug("WS phone kết thúc: %r", exc)
    finally:
        adb_service.unsubscribe_wakeup(wakeup)
        bluetooth_service.unsubscribe_events(bt_events)
        for t in tasks:
            t.cancel()
        for t in tasks:
            with contextlib.suppress(BaseException):
                await t
        with contextlib.suppress(Exception):
            await websocket.close()


@router.websocket("/ws/phone-state")
async def ws_phone_state(websocket: WebSocket) -> None:
    await _phone_state_ws(websocket)


@router.websocket("/ws/phone")
async def ws_phone(websocket: WebSocket) -> None:
    await _phone_state_ws(websocket)
