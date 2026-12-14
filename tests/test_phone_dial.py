from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path
from unittest.mock import AsyncMock

BACKEND_DIR = Path(__file__).resolve().parents[1] / "backend"
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app.routers import phone as phone_router
from app.services.adb_service import AdbResult, AdbService, normalize_vn_phone


def test_normalize_vn_phone():
    assert normalize_vn_phone("+84 555 304 555") == "0555304555"
    assert normalize_vn_phone("(055) 530-4555") == "0555304555"
    for invalid in ("05553045559999", "8555304555", "123"):
        try:
            normalize_vn_phone(invalid)
        except ValueError:
            pass
        else:
            raise AssertionError(f"Expected invalid number: {invalid}")


def test_bluetooth_transport_uses_adb_dial_and_hangup(monkeypatch):
    adb = phone_router.adb_service
    monkeypatch.setattr(adb, "mock_mode", False)
    monkeypatch.setattr(adb, "get_active_device", AsyncMock(return_value={"serial": "device"}))
    dial_call = AsyncMock(return_value={"success": True, "phone_number": "0555304555"})
    hangup_call = AsyncMock(return_value={"success": True, "message": "done"})
    monkeypatch.setattr(adb, "dial", dial_call)
    monkeypatch.setattr(adb, "hangup", hangup_call)
    monkeypatch.setattr(phone_router, "_current_state", AsyncMock(return_value="OFFHOOK"))
    monkeypatch.setattr(phone_router, "_safe_bluetooth_status", AsyncMock(return_value={"connected": False}))
    monkeypatch.setattr(phone_router.bluetooth_service, "touch_activity", lambda *_: None)

    response = asyncio.run(phone_router.dial(phone_router.DialRequest(phone="+84 555 304 555", transport="bluetooth")))
    assert response.status_code == 200
    assert json.loads(response.body)["ok"] is True
    dial_call.assert_awaited_once_with("0555304555")

    response = asyncio.run(phone_router.hangup(phone_router.HangupRequest(transport="bluetooth")))
    assert response.status_code == 200
    hangup_call.assert_awaited_once_with()


def test_adb_service_issues_call_and_endcall_commands(monkeypatch):
    service = AdbService()
    monkeypatch.setattr(service, "mock_mode", False)
    monkeypatch.setattr(service, "_require_device", AsyncMock(return_value=({"serial": "emulator-1"}, None)))
    monkeypatch.setattr(service, "_wake_screen_if_needed", AsyncMock())
    run_adb = AsyncMock(return_value=AdbResult(True, 0, "", ""))
    monkeypatch.setattr(service, "run_adb", run_adb)

    assert asyncio.run(service.dial("0555304555"))["success"] is True
    assert run_adb.await_args_list[0].args == (
        "shell", "am", "start", "-a", "android.intent.action.CALL", "-d", "tel:0555304555"
    )
    assert asyncio.run(service.hangup())["success"] is True
    assert run_adb.await_args_list[1].args == ("shell", "input", "keyevent", "KEYCODE_ENDCALL")


def test_missing_adb_and_unavailable_bluetooth_dial_returns_422(monkeypatch):
    monkeypatch.setattr(phone_router.adb_service, "mock_mode", False)
    monkeypatch.setattr(phone_router.adb_service, "get_active_device", AsyncMock(return_value=None))
    monkeypatch.setattr(phone_router.bluetooth_service, "dial", AsyncMock(return_value={"ok": False, "message": "unsupported"}))
    response = asyncio.run(phone_router.dial(phone_router.DialRequest(phone="0555304555", transport="bluetooth")))
    payload = json.loads(response.body)
    assert response.status_code == 422
    assert payload["message"] == "Bluetooth trên Linux chỉ hỗ trợ âm thanh; cần bật USB/Wi-Fi ADB để tự động quay số."


def test_invalid_number_returns_400_before_dial(monkeypatch):
    dial_call = AsyncMock()
    monkeypatch.setattr(phone_router.adb_service, "dial", dial_call)
    response = asyncio.run(phone_router.dial(phone_router.DialRequest(phone="05553045559999", transport="bluetooth")))
    assert response.status_code == 400
    dial_call.assert_not_awaited()
