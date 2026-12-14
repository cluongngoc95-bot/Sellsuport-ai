"""Comprehensive Security Hardening & Bluetooth/Call Security Test Suite.

Covers SEC-T01 through SEC-T07 + BT-SEC-01..03 from test_plan_and_security_audit.md:
- Cross-Origin & DNS-rebinding guards across all 8 HTTP routers
- WebSocket Origin/Host verification before handshake accept()
- Path & boundary checks on Excel /api/leads/load & /api/leads/upload ZIP signature + size limit
- Context image magic-bytes anti-spoofing + X-Content-Type-Options: nosniff
- Bluetooth discoverable-off hygiene, post-pair trust only, MAC regex & AT-command injection immunity
- Secrets non-exposure across API status endpoints
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from app.main import app
from app.services.adb_service import AdbService
from app.services.bluetooth_service import BluetoothService
from app.services.context_service import ContextKnowledgeService
from app.services.excel_service import MAX_UPLOAD_BYTES


# ---------------------------------------------------------------------------
# SEC-T01: Guard coverage across ALL 8 routers
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("method", "path", "body"),
    [
        ("GET", "/api/leads", None),
        ("GET", "/api/leads/export", None),
        ("GET", "/api/phone/status", None),
        ("POST", "/api/phone/dial", {"phone_number": "0555123456"}),
        ("POST", "/api/phone/bluetooth/authorize", {}),
        ("GET", "/api/battlecards", None),
        ("GET", "/api/audio/devices", None),
        ("GET", "/api/ai/providers", None),
        ("GET", "/api/ml/status", None),
        ("GET", "/api/hub/files", None),
        ("GET", "/api/stt/modes", None),
        ("GET", "/api/context/items", None),
    ],
)
def test_all_routers_block_cross_origin_and_dns_rebinding(
    method: str, path: str, body: dict | None
) -> None:
    with TestClient(app) as client:
        r_origin = client.request(
            method,
            path,
            json=body,
            headers={"Origin": "https://evil-attacker.example"},
        )
        assert r_origin.status_code == 403, f"Expected 403 Origin block on {method} {path}, got {r_origin.status_code}"

        r_host = client.request(
            method,
            path,
            json=body,
            headers={"Host": "rebind.evil-attacker.example:8000"},
        )
        assert r_host.status_code == 403, f"Expected 403 Host block on {method} {path}, got {r_host.status_code}"


# ---------------------------------------------------------------------------
# SEC-T03: WebSocket Origin/Host Guard
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "ws_path",
    [
        "/ws/phone-state",
        "/ws/phone",
        "/ws/stt-stream",
        "/ws/stt-direct",
    ],
)
def test_websockets_reject_untrusted_origin(ws_path: str) -> None:
    with TestClient(app) as client:
        with pytest.raises((WebSocketDisconnect, Exception)):
            with client.websocket_connect(
                ws_path,
                headers={"Origin": "https://evil-ws.example"},
            ):
                pass


def test_phone_state_websocket_accepts_valid_loopback_origin() -> None:
    with TestClient(app) as client:
        with client.websocket_connect(
            "/ws/phone-state",
            headers={"Origin": "http://localhost:5173"},
        ) as ws:
            ws.send_text("ping")
            frames = [ws.receive_text(), ws.receive_text()]
            assert "pong" in frames
            assert any("call_state" in f for f in frames)


# ---------------------------------------------------------------------------
# SEC-T02 & SEC-T04: Excel boundary, ZIP magic signature & Context image spoofing
# ---------------------------------------------------------------------------


def test_leads_load_blocks_outside_paths_and_sensitive_dirs(tmp_path: Path) -> None:
    with TestClient(app) as client:
        r_etc = client.post("/api/leads/load", json={"file_path": "/etc/passwd"})
        assert r_etc.status_code in (400, 403)

        r_ssh = client.post(
            "/api/leads/load",
            json={"file_path": str(Path.home() / ".ssh" / "id_rsa.xlsx")},
        )
        assert r_ssh.status_code == 400

        r_bad_upload = client.post(
            "/api/leads/upload",
            files={"file": ("fake.xlsx", b"NOT_A_ZIP_HEADER", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
        )
        assert r_bad_upload.status_code == 400

        # Over-limit size guard (5 MB)
        assert MAX_UPLOAD_BYTES == 5 * 1024 * 1024


def test_context_image_magic_bytes_anti_spoofing_and_nosniff(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    svc = ContextKnowledgeService(base_dir=tmp_path / "ctx")
    from app.routers import context_kb as context_router

    monkeypatch.setattr(context_router, "context_service", svc)

    with TestClient(app) as client:
        created = client.post(
            "/api/context/items",
            json={"category": "offers", "title": "Test Magic Bytes", "content": "ok"},
        )
        assert created.status_code == 200
        item_id = created.json()["item"]["id"]

        # HTML payload spoofed as .png -> MUST be rejected
        r_spoof = client.post(
            f"/api/context/items/{item_id}/images",
            files={"file": ("evil.png", b"<html><script>alert(1)</script></html>", "image/png")},
        )
        assert r_spoof.status_code == 400

        # Valid PNG -> succeeds and serves with X-Content-Type-Options: nosniff
        png_bytes = (
            b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
            b"\x08\x02\x00\x00\x00\x90wS\xde\x00\x00\x00\x0cIDATx\x9cc```\x00\x00"
            b"\x00\x04\x00\x01\xf6\x178U\x00\x00\x00\x00IEND\xaeB`\x82"
        )
        r_ok = client.post(
            f"/api/context/items/{item_id}/images",
            files={"file": ("valid.png", png_bytes, "image/png")},
        )
        assert r_ok.status_code == 200
        asset_url = r_ok.json()["asset"]["url"]
        r_get = client.get(asset_url)
        assert r_get.status_code == 200
        assert r_get.headers.get("x-content-type-options") == "nosniff"


# ---------------------------------------------------------------------------
# SEC-T07 & BT-SEC: Bluetooth Call Security & Command Injection Immunity
# ---------------------------------------------------------------------------


def test_bluetooth_security_no_pre_trust_and_discoverable_off_hygiene(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    svc = BluetoothService()
    commands: list[tuple[str, ...]] = []
    state = {"paired": False, "connected": False}

    monkeypatch.setattr("app.services.bluetooth_service.shutil.which", lambda n: f"/usr/bin/{n}")

    async def fake_run_cmd(*args: str, timeout: float = 6.0):
        commands.append(args)
        if args[:2] == ("rfkill", "list"):
            return True, 0, "1: hci0: Bluetooth\n\tSoft blocked: no\n\tHard blocked: no\n", ""
        if args == ("bluetoothctl", "show"):
            return True, 0, "Controller 11:22:33:44:55:66\n\tName: Laptop\n\tPowered: yes\n", ""
        if args[:2] == ("bluetoothctl", "devices"):
            return True, 0, "Device AA:BB:CC:DD:EE:FF Stranger Phone\n", ""
        if args[:2] == ("bluetoothctl", "info"):
            p = "yes" if state["paired"] else "no"
            c = "yes" if state["connected"] else "no"
            return True, 0, f"Device AA:BB:CC:DD:EE:FF\n\tName: Stranger Phone\n\tPaired: {p}\n\tConnected: {c}\n", ""
        if args[:2] == ("bluetoothctl", "pair"):
            # Pairing failed / rejected on phone -> trust MUST NOT be granted!
            return False, 1, "", "AuthenticationFailed"
        if args[:2] == ("bluetoothctl", "connect"):
            state["connected"] = True
            return True, 0, "Connection successful", ""
        if args[:2] == ("bluetoothctl", "disconnect"):
            state["connected"] = False
            return True, 0, "Successful disconnected", ""
        return True, 0, "OK", ""

    monkeypatch.setattr(svc, "_run_cmd", fake_run_cmd)

    # 1) Reject invalid / injected MAC
    bad_mac = asyncio.run(svc.connect_device("AA:BB:CC:DD:EE:FF; rm -rf /"))
    assert bad_mac["ok"] is False

    # 2) Failed pairing MUST NOT trust the unknown device
    fail_pair = asyncio.run(svc.connect_device("AA:BB:CC:DD:EE:FF"))
    assert fail_pair["ok"] is False
    assert ("bluetoothctl", "trust", "AA:BB:CC:DD:EE:FF") not in commands

    # 3) Already paired device -> authorize turns discoverable OFF (no nearby broadcast)
    commands.clear()
    state["paired"] = True
    auth = asyncio.run(svc.authorize_connection("AA:BB:CC:DD:EE:FF"))
    assert auth["ok"] is True
    assert ("bluetoothctl", "discoverable", "off") in commands
    assert ("bluetoothctl", "discoverable", "on") not in commands

    # 4) Connect & Disconnect always ensure discoverable off
    commands.clear()
    state["connected"] = False
    conn_ok = asyncio.run(svc.connect_device("AA:BB:CC:DD:EE:FF"))
    assert conn_ok["ok"] is True
    assert ("bluetoothctl", "discoverable", "off") in commands

    commands.clear()
    disc_ok = asyncio.run(svc.disconnect_device("AA:BB:CC:DD:EE:FF"))
    assert disc_ok["ok"] is True
    assert ("bluetoothctl", "discoverable", "off") in commands


def test_phone_dial_and_adb_wifi_injection_blocked(monkeypatch: pytest.MonkeyPatch) -> None:
    adb = AdbService()
    adb.mock_mode = True
    # Injection attempt in phone number -> normalized strictly to digits
    res = asyncio.run(adb.dial("0555-123-456\r\nAT+CHUP; $(whoami)"))
    assert res["success"] is True
    assert res["phone_number"] == "0555123456"

    # Malicious Wi-Fi ADB target -> rejected by _IP_PORT_RE
    bad_wifi = asyncio.run(adb.connect_wifi("192.168.1.5:5555 && id"))
    assert bad_wifi["success"] is False

    # Check API status endpoints never expose raw secrets
    fake_gemini = "AIza" + "SySecretUnitTestValue123"
    fake_groq = "gsk_" + "SecretUnitTestValue456"
    monkeypatch.setenv("GEMINI_API_KEY", fake_gemini)
    monkeypatch.setenv("GROQ_API_KEY", fake_groq)
    with TestClient(app) as client:
        st_ai = client.get("/api/ai/providers")
        assert st_ai.status_code == 200
        dumped = json.dumps(st_ai.json())
        assert fake_gemini not in dumped
        assert fake_groq not in dumped
