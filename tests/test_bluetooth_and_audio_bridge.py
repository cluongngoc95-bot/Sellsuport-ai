"""Tests for Bluetooth HFP call activation, Type-C USB detection, and direct PipeWire audio STT bridge."""

from __future__ import annotations

import asyncio
import io
import json
import math
import struct
import sys
import wave
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient

BACKEND_DIR = Path(__file__).resolve().parents[1] / "backend"
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app.main import app  # noqa: E402
import app.routers.phone as phone_router_mod  # noqa: E402
import app.services.adb_service as adb_mod  # noqa: E402
import app.services.audio_bridge_service as audio_mod  # noqa: E402
import app.services.bluetooth_service as bt_mod  # noqa: E402


def test_bluetooth_parsers_and_hfp_indicators() -> None:
    no_ctrl = bt_mod.parse_bluetoothctl_show("No default controller available\n")
    assert no_ctrl["available"] is False
    assert no_ctrl["powered"] is False

    show_ok = bt_mod.parse_bluetoothctl_show(
        "Controller 11:22:33:44:55:66 (public)\n"
        "\tName: laptop-telesale\n"
        "\tPowered: yes\n"
        "\tPairable: yes\n"
        "\tDiscoverable: no\n"
    )
    assert show_ok["available"] is True
    assert show_ok["powered"] is True
    assert show_ok["address"] == "11:22:33:44:55:66"

    devices = bt_mod.parse_bluetoothctl_devices(
        "Device AA:BB:CC:DD:EE:01 Galaxy S24 Ultra\n"
        "Device 00:11:22:33:44:55 Logitech Mouse\n"
    )
    assert devices == [
        ("AA:BB:CC:DD:EE:01", "Galaxy S24 Ultra"),
        ("00:11:22:33:44:55", "Logitech Mouse"),
    ]

    info = bt_mod.parse_bluetoothctl_info(
        "AA:BB:CC:DD:EE:01",
        "Galaxy S24 Ultra",
        "Device AA:BB:CC:DD:EE:01 (public)\n"
        "\tName: Galaxy S24 Ultra\n"
        "\tIcon: phone\n"
        "\tPaired: yes\n"
        "\tTrusted: yes\n"
        "\tConnected: yes\n"
        "\tUUID: Handsfree Audio Gateway (0000111f-0000-1000-8000-00805f9b34fb)\n",
    )
    assert info.connected is True
    assert info.has_hfp is True
    assert info.is_phone is True

    cind_map = {"call": 2, "callsetup": 3}
    assert bt_mod.parse_hfp_indicators(cind_map, [1, 0, 0]) == "IDLE"
    assert bt_mod.parse_hfp_indicators(cind_map, [1, 0, 2]) == "RINGING"
    assert bt_mod.parse_hfp_indicators(cind_map, [1, 1, 0]) == "OFFHOOK"


def test_phone_bluetooth_transport_and_hybrid_dial(monkeypatch: pytest.MonkeyPatch) -> None:
    svc_adb = adb_mod.adb_service
    svc_bt = bt_mod.bluetooth_service
    orig_mock = svc_adb.mock_mode
    orig_transport = phone_router_mod._transport_mode

    try:
        svc_adb.set_mock_mode(False)
        phone_router_mod._transport_mode = "auto"

        fake_bt_status = {
            "available": True,
            "powered": True,
            "tool_installed": True,
            "adapter_name": "laptop-bt",
            "adapter_address": "11:22:33:44:55:66",
            "scanning": False,
            "connected": True,
            "device_mac": "AA:BB:CC:DD:EE:01",
            "device_name": "iPhone 15 Pro",
            "hfp_ready": True,
            "rfcomm_shared_with_pipewire": False,
            "devices": [
                {
                    "mac": "AA:BB:CC:DD:EE:01",
                    "name": "iPhone 15 Pro",
                    "paired": True,
                    "trusted": True,
                    "connected": True,
                    "icon": "phone",
                    "rssi": -42,
                    "uuids": ["0000111f-0000-1000-8000-00805f9b34fb"],
                    "has_hfp": True,
                    "is_phone": True,
                }
            ],
        }

        monkeypatch.setattr(adb_mod.AdbService, "adb_path", property(lambda _self: None))
        monkeypatch.setattr(svc_bt, "get_status", AsyncMock(return_value=fake_bt_status))
        monkeypatch.setattr(
            svc_bt,
            "dial",
            AsyncMock(
                return_value={
                    "ok": True,
                    "message": "[Bluetooth HFP] Đang quay số 0555123456",
                    "phone_number": "0555123456",
                    "transport": "bluetooth",
                }
            ),
        )
        monkeypatch.setattr(
            svc_bt,
            "hangup",
            AsyncMock(return_value={"ok": True, "message": "[Bluetooth HFP] Đã ngắt cuộc gọi."}),
        )
        monkeypatch.setattr(svc_bt, "get_call_state", AsyncMock(return_value="OFFHOOK"))
        monkeypatch.setattr(
            audio_mod.audio_bridge_service,
            "get_audio_status",
            AsyncMock(
                return_value={
                    "pipewire_available": True,
                    "pw_record_available": True,
                    "recommended_source": None,
                    "monitor_active": False,
                    "virtual_mic_active": False,
                    "cards": [],
                    "sources": [],
                    "sinks": [],
                }
            ),
        )

        with TestClient(app) as client:
            r_status = client.get("/api/phone/status")
            assert r_status.status_code == 200, r_status.text
            st = r_status.json()
            assert st["connected"] is True
            assert st["connection_type"] == "bluetooth"
            assert st["device_model"] == "iPhone 15 Pro"
            assert st["adb_connected"] is False

            r_mode = client.post("/api/phone/transport", json={"mode": "bluetooth"})
            assert r_mode.status_code == 200
            assert r_mode.json()["transport_mode"] == "bluetooth"

            r_dial = client.post("/api/phone/dial", json={"phone_number": "0901 234 567"})
            assert r_dial.status_code == 200, r_dial.text
            assert r_dial.json()["ok"] is True
            assert "Bluetooth" in r_dial.json()["message"]

            r_hang = client.post("/api/phone/hangup", json={})
            assert r_hang.status_code == 200
            assert r_hang.json()["ok"] is True
    finally:
        svc_adb.set_mock_mode(orig_mock)
        phone_router_mod._transport_mode = orig_transport


def test_pw_dump_classification_and_pcm_helpers() -> None:
    sample_dump = json.dumps(
        [
            {
                "id": 90,
                "type": "PipeWire:Interface:Device",
                "info": {
                    "props": {
                        "media.class": "Audio/Device",
                        "device.api": "bluez5",
                        "device.bus": "bluetooth",
                        "device.name": "bluez_card.AA_BB_CC_DD_EE_01",
                        "device.description": "Galaxy S24 Ultra",
                        "api.bluez5.address": "AA:BB:CC:DD:EE:01",
                    },
                    "params": {
                        "Profile": [{"index": 1, "name": "a2dp-sink"}],
                        "EnumProfile": [
                            {"index": 1, "name": "a2dp-sink", "description": "A2DP", "available": "yes"},
                            {
                                "index": 2,
                                "name": "headset-head-unit-msbc",
                                "description": "Handsfree (mSBC)",
                                "available": "yes",
                            },
                        ],
                    },
                },
            },
            {
                "id": 52,
                "type": "PipeWire:Interface:Node",
                "info": {
                    "props": {
                        "media.class": "Audio/Source",
                        "node.name": "alsa_input.pci-0000_00_1f.3.analog-stereo",
                        "node.description": "Built-in Mic",
                        "device.bus": "pci",
                    }
                },
            },
            {
                "id": 101,
                "type": "PipeWire:Interface:Node",
                "info": {
                    "props": {
                        "media.class": "Audio/Source",
                        "node.name": "alsa_input.usb-Android_TypeC_Audio-00.mono-fallback",
                        "node.description": "USB Type-C Phone Audio",
                        "device.bus": "usb",
                    }
                },
            },
            {
                "id": 102,
                "type": "PipeWire:Interface:Node",
                "info": {
                    "props": {
                        "media.class": "Audio/Source",
                        "node.name": "bluez_input.AA_BB_CC_DD_EE_01.0",
                        "node.description": "Galaxy S24 Ultra Handsfree",
                        "device.api": "bluez5",
                        "api.bluez5.address": "AA:BB:CC:DD:EE:01",
                    }
                },
            },
        ]
    )

    parsed = audio_mod.parse_pw_dump(sample_dump)
    assert len(parsed["cards"]) == 1
    assert parsed["cards"][0]["mac"] == "AA:BB:CC:DD:EE:01"
    # Bluetooth HFP must be ranked #1, Type-C USB #2, Internal Mic #3
    sources = parsed["sources"]
    assert [s["source_type"] for s in sources] == ["bluetooth", "usb", "internal"]
    assert sources[0]["is_phone_signal"] is True
    assert sources[1]["is_phone_signal"] is True
    assert sources[2]["is_phone_signal"] is False

    # Verify PCM16 RMS & WAV encoding without audioop
    tone = b"".join(
        struct.pack("<h", int(8000 * math.sin(2 * math.pi * 440 * i / 16000)))
        for i in range(800)
    )
    rms = audio_mod.compute_pcm16_rms(tone)
    assert 5000 < rms < 6200
    assert audio_mod.rms_to_meter_level(rms) > 50

    wav_bytes = audio_mod.pcm16_to_wav_bytes(tone, 16000)
    with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
        assert wf.getnchannels() == 1
        assert wf.getframerate() == 16000
        assert wf.getnframes() == 800


def test_ws_direct_stt_stream_with_mocked_pw_record_and_groq(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Kiểm tra WS /ws/stt-direct nhận PCM trực tiếp (không cần loa ngoài) -> trả level & text."""
    # Tạo luồng PCM giả: 10 frames nói (~500ms) + 12 frames im lặng (~600ms) để VAD chốt câu
    loud_frame = b"".join(
        struct.pack("<h", int(6000 * math.sin(2 * math.pi * 350 * i / 16000)))
        for i in range(800)
    )
    silent_frame = b"\x00\x00" * 800
    pcm_stream = (loud_frame * 10) + (silent_frame * 13)

    class _FakeStdout:
        def __init__(self, data: bytes) -> None:
            self._buf = data
            self._offset = 0

        async def read(self, n: int) -> bytes:
            if self._offset >= len(self._buf):
                return b""
            chunk = self._buf[self._offset : self._offset + n]
            self._offset += len(chunk)
            return chunk

    class _FakeProc:
        def __init__(self, data: bytes) -> None:
            self.stdout = _FakeStdout(data)
            self.stderr = _FakeStdout(b"")
            self.returncode: int | None = None

        def terminate(self) -> None:
            self.returncode = 0

        def kill(self) -> None:
            self.returncode = 0

        async def wait(self) -> int:
            self.returncode = 0
            return 0

    fake_audio_status: dict[str, Any] = {
        "pipewire_available": True,
        "pw_record_available": True,
        "pw_loopback_available": True,
        "cards": [],
        "sources": [
            {
                "id": "102",
                "serial": "102",
                "name": "bluez_input.AA_BB_CC_DD_EE_01.0",
                "description": "Galaxy S24 Ultra Handsfree",
                "source_type": "bluetooth",
                "is_phone_signal": True,
                "mac": "AA:BB:CC:DD:EE:01",
                "is_default": False,
            }
        ],
        "sinks": [],
        "recommended_source": {
            "id": "102",
            "serial": "102",
            "name": "bluez_input.AA_BB_CC_DD_EE_01.0",
            "description": "Galaxy S24 Ultra Handsfree",
            "source_type": "bluetooth",
            "is_phone_signal": True,
            "mac": "AA:BB:CC:DD:EE:01",
            "is_default": False,
        },
        "monitor_active": False,
        "virtual_mic_active": False,
    }

    svc = audio_mod.audio_bridge_service
    monkeypatch.setattr(audio_mod.shutil, "which", lambda cmd: f"/usr/bin/{cmd}")
    monkeypatch.setattr(svc, "ensure_bluetooth_hfp_profile", AsyncMock(return_value={"ok": True}))
    monkeypatch.setattr(svc, "get_audio_status", AsyncMock(return_value=fake_audio_status))
    monkeypatch.setattr(
        audio_mod.asyncio,
        "create_subprocess_exec",
        AsyncMock(return_value=_FakeProc(pcm_stream)),
    )
    fake_groq = lambda **_kw: {  # noqa: E731
        "text": "Anh đang bận họp gửi tài liệu nhé",
        "model": "whisper-large-v3-turbo",
        "provider": "groq",
    }
    monkeypatch.setattr(audio_mod, "transcribe_audio_groq", fake_groq)
    monkeypatch.setattr("app.services.groq_service.transcribe_audio_groq", fake_groq)
    # This test uses a pure tone as its fake speech signal, so exercise the RMS
    # fallback deterministically; Silero behavior is validated separately.
    monkeypatch.setattr("app.services.local_vad.create_vad_stream", lambda: None)

    monkeypatch.setenv("GROQ_API_KEY", "gsk_" + "test_123")
    with TestClient(app) as client:
        with client.websocket_connect("/ws/stt-direct?engine=groq") as ws:
            ready = ws.receive_json()
            assert ready["type"] == "ready"
            assert ready["engine"] == "groq"
            assert ready["source_type"] == "bluetooth"

            received_texts: list[str] = []
            saw_level = False
            for _ in range(20):
                try:
                    msg = ws.receive_json()
                except Exception:
                    break
                if msg.get("type") == "level":
                    saw_level = True
                if "text" in msg:
                    received_texts.append(msg["text"])
                    break

            assert saw_level is True
            assert received_texts == ["Anh đang bận họp gửi tài liệu nhé"]


def test_speakerphone_pcm_mix_combines_customer_and_caller_inputs() -> None:
    """Chế độ loa ngoài ghép mẫu âm thanh hai micro vào một luồng STT."""
    customer = struct.pack("<hhhh", 1000, -1000, 500, -500)
    caller = struct.pack("<hhhh", 1000, 1000, -500, -500)
    mixed = audio_mod._mix_pcm16_frames(customer, caller)
    values = struct.unpack("<hhhh", mixed)

    assert values == (1414, 0, 0, -707)


def test_automatic_caller_mic_prefers_headset_then_bluetooth_hfp() -> None:
    """Tự chọn đầu vào caller theo ưu tiên jack, USB, HFP rồi mic trong máy."""
    sources = [
        {"id": "1", "name": "mic.internal", "source_type": "internal", "is_default": True},
        {"id": "2", "name": "bluez_input.headset", "source_type": "bluetooth"},
        {"id": "3", "name": "alsa_input.usb.headset", "source_type": "usb"},
        {"id": "4", "name": "alsa_input.jack", "source_type": "jack35"},
    ]

    assert audio_mod.AudioBridgeService._pick_laptop_mic_source({"sources": sources})["id"] == "4"
    sources.pop()
    assert audio_mod.AudioBridgeService._pick_laptop_mic_source({"sources": sources})["id"] == "3"
    sources.pop()
    assert audio_mod.AudioBridgeService._pick_laptop_mic_source({"sources": sources})["id"] == "2"


def test_auto_direct_capture_requests_browser_mic_when_only_internal_input_exists(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Không thu mic tích hợp âm thầm ở backend; gửi chỉ thị xin quyền qua trình duyệt."""
    from starlette.websockets import WebSocketState

    class _Socket:
        client_state = WebSocketState.CONNECTED
        application_state = WebSocketState.CONNECTED

        def __init__(self) -> None:
            self.messages: list[dict[str, Any]] = []

        async def accept(self) -> None:
            return None

        async def send_json(self, payload: dict[str, Any]) -> None:
            self.messages.append(payload)

        async def close(self, *_args: Any, **_kwargs: Any) -> None:
            self.application_state = WebSocketState.DISCONNECTED

    source = {"id": "7", "serial": "7", "name": "laptop.mic", "description": "Laptop Mic", "source_type": "internal"}
    svc = audio_mod.audio_bridge_service
    monkeypatch.setattr(audio_mod.shutil, "which", lambda cmd: f"/usr/bin/{cmd}")
    monkeypatch.setattr(svc, "ensure_bluetooth_hfp_profile", AsyncMock(return_value={"ok": True}))
    monkeypatch.setattr(svc, "get_audio_status", AsyncMock(return_value={"sources": [source], "recommended_source": source}))
    ws = _Socket()
    asyncio.run(svc.run_direct_stt_stream(ws, source_id=None, engine="auto"))

    assert ws.messages == [{
        "type": "error",
        "fallback": "browser-mic",
        "message": "Không thấy đường tiếng Bluetooth/Jack. Đang chuyển sang micro laptop; trình duyệt sẽ hỏi quyền thu âm.",
    }]


def test_jack35_route_classification_and_export_filtered_xlsx(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Kiểm tra nhận diện Jack 3.5mm từ PipeWire EnumRoute & xuất kết quả .xlsx theo dòng lọc."""
    import openpyxl
    import app.services.excel_service as excel_mod
    import app.services.excel_sync_service as sync_mod
    from app.db.sqlite_manager import SQLiteManager
    from app.services.excel_sync_service import ExcelSyncService

    dump_with_jack35 = json.dumps(
        [
            {
                "id": 52,
                "type": "PipeWire:Interface:Device",
                "info": {
                    "props": {
                        "media.class": "Audio/Device",
                        "device.api": "alsa",
                        "device.bus": "pci",
                        "device.name": "alsa_card.pci-0000_00_1f.3",
                        "device.description": "Built-in Audio",
                    },
                    "params": {
                        "Route": [{"index": 2, "direction": "Input", "name": "analog-input-headset-mic"}],
                        "EnumRoute": [
                            {"index": 0, "direction": "Input", "name": "analog-input-internal-mic", "description": "Internal Microphone", "available": "unknown"},
                            {"index": 2, "direction": "Input", "name": "analog-input-headset-mic", "description": "Headset Microphone", "available": "yes"},
                        ],
                    },
                },
            },
            {
                "id": 61,
                "type": "PipeWire:Interface:Node",
                "info": {
                    "props": {
                        "media.class": "Audio/Source",
                        "device.id": 52,
                        "node.name": "alsa_input.pci-0000_00_1f.3.analog-stereo",
                        "node.description": "Built-in Audio Analog Stereo",
                        "device.bus": "pci",
                    }
                },
            },
        ]
    )
    parsed = audio_mod.parse_pw_dump(dump_with_jack35)
    assert parsed["jack35_plugged"] is True
    assert parsed["sources"][0]["source_type"] == "jack35"
    assert parsed["sources"][0]["is_phone_signal"] is True

    # Tạo workbook tạm để kiểm tra POST /api/hub/export-filtered
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.append(["Cong_Ty", "SDT", "Keyselling Point", "Ghi_Chu_Chi_Tiet", "Trang_Thai_Goi"])
    ws.append(["Cty A", "0555000001", "Gói Ưu Đãi", "", "Quan tâm"])
    ws.append(["Cty B", "0555000002", "", "", "Chưa gọi"])
    ws.append(["Cty C", "0555000003", "", "Đã hẹn chiều", "Đang bận/Gọi lại"])
    sample = tmp_path / "test_filter_export.xlsx"
    wb.save(sample)
    wb.close()

    manager = SQLiteManager(tmp_path / "filter_export.db")
    test_sync = ExcelSyncService(manager)
    monkeypatch.setattr(excel_mod, "CUSTOMERS_DIR", tmp_path)
    monkeypatch.setattr(excel_mod, "BACKUPS_DIR", tmp_path / "backups")
    monkeypatch.setattr(sync_mod, "CUSTOMERS_DIR", tmp_path)
    monkeypatch.setattr(sync_mod, "BACKUPS_DIR", tmp_path / "backups")
    monkeypatch.setattr(excel_mod.ExcelLeadService, "_sync_service", staticmethod(lambda: test_sync))
    monkeypatch.setattr("app.routers.data_hub.excel_sync_service", test_sync)

    orig_file = excel_mod.excel_service._current_file
    try:
        excel_mod.excel_service.load_local_file(str(sample))
        with TestClient(app) as client:
            r_exp = client.post(
                "/api/hub/export-filtered",
                json={"row_indices": [2, 4], "filename": "ket_qua_loc.xlsx"},
            )
            assert r_exp.status_code == 200, r_exp.text
            assert "spreadsheetml.sheet" in r_exp.headers["content-type"]

            out_wb = openpyxl.load_workbook(io.BytesIO(r_exp.content))
            out_ws = out_wb.active
            rows = list(out_ws.iter_rows(values_only=True))
            out_wb.close()
            assert len(rows) == 3  # 1 header + 2 filtered rows (row 2 & row 4)
            assert rows[1][0] == "Cty A"
            assert rows[2][0] == "Cty C"
    finally:
        excel_mod.excel_service._current_file = orig_file
        manager.close()


def test_pipewire_telephony_dial_auto_reconnect(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Verify PipeWire Telephony D-Bus parsing and Bluetooth auto-reconnect during dial."""
    import asyncio

    # 1) PipeWire Telephony GetManagedObjects parser
    busctl_payload = {
        "type": "a{oa{sa{sv}}}",
        "data": [
            {
                "/org/pipewire/Telephony/ag0": {
                    "org.pipewire.Telephony.AudioGateway1": {
                        "Address": {"type": "s", "data": "A4:75:B9:1C:C1:32"}
                    },
                    "org.pipewire.Telephony.AudioGatewayTransport1": {
                        "State": {"type": "s", "data": "active"}
                    },
                },
                "/org/pipewire/Telephony/ag0/call0": {
                    "org.pipewire.Telephony.Call1": {
                        "State": {"type": "s", "data": "dialing"},
                        "LineIdentification": {"type": "s", "data": "0555111983"},
                    }
                },
            }
        ],
    }
    parsed_tp = bt_mod.parse_pipewire_telephony_objects(busctl_payload)
    assert len(parsed_tp["gateways"]) == 1
    assert parsed_tp["gateways"][0]["address"] == "A4:75:B9:1C:C1:32"
    assert parsed_tp["call_state"] == "OFFHOOK"

    # 2) BluetoothService.dial() auto-reconnects paired phone and dials via PipeWire Telephony D-Bus
    svc_bt = bt_mod.BluetoothService()
    calls_log: list[tuple[str, ...]] = []
    disconnected_state = {
        "available": True,
        "powered": False,
        "hard_blocked": False,
        "connected": False,
        "device_mac": None,
        "device_name": None,
        "devices": [
            {
                "mac": "A4:75:B9:1C:C1:32",
                "name": "Demo Android Phone",
                "paired": True,
                "trusted": True,
                "connected": False,
                "icon": "phone",
                "has_hfp": True,
                "is_phone": True,
            }
        ],
    }
    connected_state = {
        **disconnected_state,
        "powered": True,
        "connected": True,
        "device_mac": "A4:75:B9:1C:C1:32",
        "device_name": "Demo Android Phone",
    }
    status_seq = [disconnected_state, disconnected_state, connected_state, connected_state, connected_state]

    async def fake_get_status(**_kw: Any) -> dict[str, Any]:
        return status_seq.pop(0) if status_seq else connected_state

    async def fake_set_power(_enabled: bool) -> dict[str, Any]:
        return {"ok": True, "powered": True}

    async def fake_connect_device(mac: str) -> dict[str, Any]:
        return {"ok": True, "mac": mac}

    async def fake_run_cmd(*args: str, **_kw: Any) -> tuple[bool, int, str, str]:
        calls_log.append(args)
        if "GetManagedObjects" in args:
            return True, 0, json.dumps(busctl_payload), ""
        if "Dial" in args or "HangupAll" in args or "Hangup" in args:
            return True, 0, "", ""
        return False, 1, "", ""

    monkeypatch.setattr(bt_mod.shutil, "which", lambda cmd: f"/usr/bin/{cmd}")
    monkeypatch.setattr(svc_bt, "get_status", fake_get_status)
    monkeypatch.setattr(svc_bt, "set_power", fake_set_power)
    monkeypatch.setattr(svc_bt, "connect_device", fake_connect_device)
    monkeypatch.setattr(svc_bt, "_run_cmd", fake_run_cmd)

    res_dial = asyncio.run(svc_bt.dial("+84 555 111 983"))
    assert res_dial["ok"] is True
    assert res_dial["transport"] == "bluetooth"
    assert any("Dial" in c for c in calls_log)

    res_hang = asyncio.run(svc_bt.hangup())
    assert res_hang["ok"] is True
    assert any("HangupAll" in c or "Hangup" in c for c in calls_log)



