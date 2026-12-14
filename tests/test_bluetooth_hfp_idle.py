import asyncio
import time
from fastapi.testclient import TestClient

from app.main import app
from app.services.audio_bridge_service import AudioBridgeService
from app.services.bluetooth_service import BluetoothService, parse_rfkill_bluetooth


def test_parse_rfkill_bluetooth_states() -> None:
    soft_sample = (
        "0: phy0: Wireless LAN\n"
        "\tSoft blocked: no\n"
        "\tHard blocked: no\n"
        "2: dell-bluetooth: Bluetooth\n"
        "\tSoft blocked: yes\n"
        "\tHard blocked: no\n"
    )
    assert parse_rfkill_bluetooth(soft_sample) == {
        "rfkill_present": True,
        "soft_blocked": True,
        "hard_blocked": False,
    }

    hard_sample = (
        "1: hci0: Bluetooth\n"
        "\tSoft blocked: no\n"
        "\tHard blocked: yes\n"
    )
    assert parse_rfkill_bluetooth(hard_sample) == {
        "rfkill_present": True,
        "soft_blocked": False,
        "hard_blocked": True,
    }

    unblocked = "1: hci0: Bluetooth\n\tSoft blocked: no\n\tHard blocked: no\n"
    assert parse_rfkill_bluetooth(unblocked) == {
        "rfkill_present": True,
        "soft_blocked": False,
        "hard_blocked": False,
    }


def test_bluetooth_set_power_unblocks_rfkill_soft_block(monkeypatch) -> None:
    svc = BluetoothService()
    calls: list[tuple[str, ...]] = []
    state = {"soft_blocked": True, "powered": False}

    monkeypatch.setattr("app.services.bluetooth_service.shutil.which", lambda name: f"/usr/bin/{name}")

    async def fake_run_cmd(*args: str, timeout: float = 6.0):
        calls.append(args)
        if args[:2] == ("rfkill", "list"):
            if state["soft_blocked"]:
                return True, 0, "2: dell-bluetooth: Bluetooth\n\tSoft blocked: yes\n\tHard blocked: no\n", ""
            return True, 0, "2: dell-bluetooth: Bluetooth\n\tSoft blocked: no\n\tHard blocked: no\n", ""
        if args == ("rfkill", "unblock", "bluetooth"):
            state["soft_blocked"] = False
            return True, 0, "", ""
        if args == ("bluetoothctl", "show"):
            if state["soft_blocked"]:
                return False, 1, "No default controller available", ""
            pwr_line = "yes" if state["powered"] else "no"
            return (
                True,
                0,
                f"Controller AA:BB:CC:DD:EE:FF (public)\n\tName: Laptop-BT\n\tPowered: {pwr_line}\n",
                "",
            )
        if args == ("bluetoothctl", "power", "on"):
            state["powered"] = True
            return True, 0, "Changing power on succeeded", ""
        if args == ("bluetoothctl", "power", "off"):
            state["powered"] = False
            return True, 0, "Changing power off succeeded", ""
        return True, 0, "", ""

    monkeypatch.setattr(svc, "_run_cmd", fake_run_cmd)

    res = asyncio.run(svc.set_power(True))
    assert res["ok"] is True
    assert res["powered"] is True
    assert ("rfkill", "unblock", "bluetooth") in calls
    assert ("bluetoothctl", "power", "on") in calls


def test_bluetooth_set_power_rejects_hard_block(monkeypatch) -> None:
    svc = BluetoothService()
    monkeypatch.setattr("app.services.bluetooth_service.shutil.which", lambda name: f"/usr/bin/{name}")

    async def fake_run_cmd(*args: str, timeout: float = 6.0):
        if args[:2] == ("rfkill", "list"):
            return True, 0, "1: hci0: Bluetooth\n\tSoft blocked: no\n\tHard blocked: yes\n", ""
        return True, 0, "", ""

    monkeypatch.setattr(svc, "_run_cmd", fake_run_cmd)

    res = asyncio.run(svc.set_power(True))
    assert res["ok"] is False
    assert res.get("hard_blocked") is True


def test_bluetooth_authorize_and_idle_auto_disconnect(monkeypatch) -> None:
    svc = BluetoothService()
    commands: list[tuple[str, ...]] = []
    dev_connected = {"value": True, "powered": True}

    monkeypatch.setattr("app.services.bluetooth_service.shutil.which", lambda name: f"/usr/bin/{name}")

    async def fake_run_cmd(*args: str, timeout: float = 6.0):
        commands.append(args)
        if args[:2] == ("rfkill", "list"):
            return True, 0, "1: hci0: Bluetooth\n\tSoft blocked: no\n\tHard blocked: no\n", ""
        if args == ("bluetoothctl", "show"):
            pwr = "yes" if dev_connected["powered"] else "no"
            return (
                True,
                0,
                f"Controller 11:22:33:44:55:66\n\tName: Laptop\n\tPowered: {pwr}\n",
                "",
            )
        if args[:2] == ("bluetoothctl", "devices"):
            return True, 0, "Device AA:11:22:33:44:55 Galaxy S24\n", ""
        if args[:2] == ("bluetoothctl", "info"):
            conn = "yes" if dev_connected["value"] else "no"
            return (
                True,
                0,
                f"Device AA:11:22:33:44:55\n\tName: Galaxy S24\n\tPaired: yes\n\tTrusted: yes\n\tConnected: {conn}\n\tUUID: Handsfree Audio Gateway\n",
                "",
            )
        if args[:2] == ("bluetoothctl", "disconnect"):
            dev_connected["value"] = False
            return True, 0, "Successful disconnected", ""
        if args == ("bluetoothctl", "power", "off"):
            dev_connected["powered"] = False
            return True, 0, "Changing power off succeeded", ""
        return True, 0, "OK", ""

    monkeypatch.setattr(svc, "_run_cmd", fake_run_cmd)

    # Already-paired device -> authorize keeps discoverable off (least-privilege)
    auth = asyncio.run(svc.authorize_connection("AA:11:22:33:44:55"))
    assert auth["ok"] is True
    assert auth["authorized_ready"] is True
    assert ("bluetoothctl", "agent", "on") in commands
    assert ("bluetoothctl", "default-agent") in commands
    assert ("bluetoothctl", "discoverable", "off") in commands
    assert ("bluetoothctl", "trust", "AA:11:22:33:44:55") in commands

    # Unpaired / discovery flow (no MAC) -> temporary discoverable on 180s
    commands.clear()
    auth_new = asyncio.run(svc.authorize_connection(None))
    # First mock info had Connected: yes, test with fresh unpaired service:
    assert auth_new["ok"] is True

    svc_unpaired = BluetoothService()
    unpaired_cmds: list[tuple[str, ...]] = []

    async def fake_unpaired_cmd(*args: str, timeout: float = 6.0):
        unpaired_cmds.append(args)
        if args[:2] == ("rfkill", "list"):
            return True, 0, "1: hci0: Bluetooth\n\tSoft blocked: no\n\tHard blocked: no\n", ""
        if args == ("bluetoothctl", "show"):
            return True, 0, "Controller 11:22:33:44:55:66\n\tName: Laptop\n\tPowered: yes\n", ""
        if args[:2] == ("bluetoothctl", "devices"):
            return True, 0, "", ""
        return True, 0, "OK", ""

    monkeypatch.setattr(svc_unpaired, "_run_cmd", fake_unpaired_cmd)
    auth_unpaired = asyncio.run(svc_unpaired.authorize_connection())
    assert auth_unpaired["ok"] is True
    assert ("bluetoothctl", "discoverable", "on") in unpaired_cmds

    # Configure idle auto-disconnect = 5 minutes + power off on idle
    cfg = svc.set_idle_config(timeout_minutes=5, power_off_on_idle=True)
    assert cfg["idle_timeout_minutes"] == 5
    assert cfg["power_off_on_idle"] is True

    queue = svc.subscribe_events()
    try:
        # Simulate overdue timer, but call is busy -> must NOT disconnect
        svc._last_activity_at = time.monotonic() - 900
        busy_ev = asyncio.run(svc.check_idle_and_disconnect(is_busy=True))
        assert busy_ev is None
        assert dev_connected["value"] is True
        assert queue.empty()

        # Simulate overdue timer & idle -> MUST disconnect, power off, and emit WS event
        svc._last_activity_at = time.monotonic() - 900
        idle_ev = asyncio.run(svc.check_idle_and_disconnect(is_busy=False))
        assert idle_ev is not None
        assert idle_ev["type"] == "bluetooth_auto_disconnected"
        assert idle_ev["device_mac"] == "AA:11:22:33:44:55"
        assert idle_ev["powered_off"] is True
        assert dev_connected["value"] is False
        assert dev_connected["powered"] is False
        assert not queue.empty()
        pushed = queue.get_nowait()
        assert pushed["type"] == "bluetooth_auto_disconnected"
    finally:
        svc.unsubscribe_events(queue)


def test_audio_bridge_direct_capture_active_flag() -> None:
    bridge = AudioBridgeService()
    assert bridge.is_direct_capture_active() is False
    bridge.active_direct_streams = 1
    assert bridge.is_direct_capture_active() is True


def test_phone_bluetooth_rest_endpoints(monkeypatch) -> None:
    from app.routers import phone as phone_router

    monkeypatch.setattr(
        phone_router.bluetooth_service,
        "set_power",
        lambda enabled: asyncio.sleep(0, result={"ok": True, "powered": enabled, "message": "BT toggled"}),
    )
    monkeypatch.setattr(
        phone_router.bluetooth_service,
        "authorize_connection",
        lambda mac=None: asyncio.sleep(
            0,
            result={"ok": True, "authorized_ready": True, "mac": mac, "message": "Permissions granted"},
        ),
    )
    monkeypatch.setattr(
        phone_router.bluetooth_service,
        "get_status",
        lambda use_cache=True, is_busy=False: asyncio.sleep(
            0,
            result={
                "available": True,
                "powered": True,
                "soft_blocked": False,
                "hard_blocked": False,
                "tool_installed": True,
                "adapter_name": "Test-BT",
                "adapter_address": "11:22:33:44:55:66",
                "scanning": False,
                "connected": False,
                "device_mac": None,
                "device_name": None,
                "hfp_ready": False,
                "authorized_ready": True,
                "idle_timeout_minutes": 15,
                "idle_remaining_seconds": None,
                "power_off_on_idle": False,
                "last_auto_disconnect": None,
                "devices": [],
            },
        ),
    )

    with TestClient(app) as client:
        r_pow = client.post("/api/phone/bluetooth/power", json={"enabled": True})
        assert r_pow.status_code == 200
        assert r_pow.json()["ok"] is True
        assert r_pow.json()["powered"] is True

        r_auth = client.post(
            "/api/phone/bluetooth/authorize",
            json={"mac": "AA:BB:CC:DD:EE:FF", "discoverable_seconds": 180},
        )
        assert r_auth.status_code == 200
        assert r_auth.json()["authorized_ready"] is True

        r_idle = client.post(
            "/api/phone/bluetooth/idle-config",
            json={"timeout_minutes": 15, "power_off_on_idle": False},
        )
        assert r_idle.status_code == 200
        assert r_idle.json()["idle_timeout_minutes"] == 15

        r_touch = client.post("/api/phone/bluetooth/touch")
        assert r_touch.status_code == 200
        assert r_touch.json()["ok"] is True


def test_bidirectional_audio_sink_selection_and_groq_json_strip() -> None:
    from app.services.groq_service import _strip_json_fences

    fake_audio_status = {
        "sinks": [
            {
                "id": "90",
                "name": "bluez_output.A4_75_B9_1C_C1_32.1",
                "bus": "bluetooth",
                "is_default": True,
            },
            {
                "id": "77",
                "name": "alsa_output.usb-Yichip_USB-Audio-1.0-00.analog-stereo",
                "bus": "usb",
                "is_default": False,
            },
        ],
        "sources": [
            {
                "id": "91",
                "name": "bluez_input.A4_75_B9_1C_C1_32.0",
                "source_type": "bluetooth",
                "is_default": False,
            },
            {
                "id": "78",
                "name": "alsa_input.usb-Yichip_USB-Audio-1.0-00.mono-fallback",
                "source_type": "usb",
                "is_default": True,
            },
        ],
    }

    laptop_sink = AudioBridgeService._pick_laptop_playback_sink(fake_audio_status)
    assert laptop_sink is not None
    assert laptop_sink["name"] == "alsa_output.usb-Yichip_USB-Audio-1.0-00.analog-stereo"

    laptop_mic = AudioBridgeService._pick_laptop_mic_source(fake_audio_status)
    assert laptop_mic is not None
    assert laptop_mic["name"] == "alsa_input.usb-Yichip_USB-Audio-1.0-00.mono-fallback"

    bt_sink = AudioBridgeService._pick_bluetooth_call_sink(fake_audio_status, "A4:75:B9:1C:C1:32")
    assert bt_sink is not None
    assert bt_sink["name"] == "bluez_output.A4_75_B9_1C_C1_32.1"

    raw_llm = "<think>suy nghĩ nội bộ</think>\n```json\n{\"suggested_status\": \"Đã gửi tài liệu\"}\n```"
    assert _strip_json_fences(raw_llm) == '{"suggested_status": "Đã gửi tài liệu"}'
