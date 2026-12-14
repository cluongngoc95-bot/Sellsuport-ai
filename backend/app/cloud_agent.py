"""Outbound Local Agent for Cloudflare Deployment (`python -m app.cloud_agent`).

Connects the user's local machine (Bluetooth HFP / Android ADB / PipeWire / Local STT)
to the Cloudflare Worker Durable Object via outbound WebSocket without opening any inbound ports.

Usage:
    cd backend
    python -m app.cloud_agent --url https://<your-worker>.workers.dev --code 123456
"""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import json
import logging
import platform
import socket
from typing import Any

import httpx
import websockets

from app.services.adb_service import adb_service
from app.services.audio_bridge_service import audio_bridge_service
from app.services.bluetooth_service import bluetooth_service

logger = logging.getLogger("copilot.cloud_agent")

LOCAL_POLL_INTERVAL_S = 0.8
STATUS_SYNC_INTERVAL_S = 45.0


async def collect_local_hardware_status() -> dict[str, Any]:
    """Gather current local ADB, Bluetooth HFP, and PipeWire status snapshot."""
    adb_status = await adb_service.get_status()
    call_state = await adb_service.get_call_state()
    if call_state is None:
        call_state = await bluetooth_service.get_call_state() or "IDLE"

    is_busy = call_state in ("RINGING", "OFFHOOK") or audio_bridge_service.is_direct_capture_active()
    try:
        bt_status = await bluetooth_service.get_status(use_cache=True, is_busy=is_busy)
    except Exception:
        bt_status = {"available": False, "powered": False, "connected": False, "devices": []}

    try:
        audio_info = await audio_bridge_service.get_audio_status()
    except Exception:
        audio_info = {"pipewire_available": False, "pw_record_available": False}

    bt_connected = bool(bt_status.get("connected"))
    adb_connected = bool(adb_status.get("connected"))
    conn_type = adb_status.get("connection_type") or ("bluetooth" if bt_connected else None)

    return {
        "adb_installed": bool(adb_status.get("adb_installed")),
        "connected": adb_connected or bt_connected,
        "adb_connected": adb_connected,
        "device_id": adb_status.get("device_id") or bt_status.get("device_mac"),
        "device_model": adb_status.get("device_model") or bt_status.get("device_name"),
        "connection_type": conn_type,
        "mock_mode": False,
        "call_state": call_state,
        "bluetooth": bt_status,
        "audio_bridge": {
            "pipewire_available": bool(audio_info.get("pipewire_available")),
            "pw_record_available": bool(audio_info.get("pw_record_available")),
            "backend_stt_ready": True,
            "stt_engine": "local-faster-whisper",
            "recommended_source": audio_info.get("recommended_source"),
            "monitor_active": bool(audio_info.get("monitor_active")),
            "virtual_mic_active": bool(audio_info.get("virtual_mic_active")),
        },
    }


async def claim_pairing_code(base_url: str, code: str) -> dict[str, str]:
    """Exchange a 6-digit pairing code from the web UI for a session WebSocket URL & token."""
    clean_base = base_url.rstrip("/")
    clean_code = "".join(ch for ch in code if ch.isdigit())
    if len(clean_code) != 6:
        raise ValueError("Mã ghép nối phải gồm đúng 6 chữ số.")

    async with httpx.AsyncClient(timeout=15.0) as client:
        resp = await client.post(
            f"{clean_base}/api/cloud/pair/claim",
            json={"code": clean_code},
        )
        data = resp.json()
        if resp.status_code != 200 or not data.get("ok"):
            detail = data.get("detail") or f"HTTP {resp.status_code}"
            raise RuntimeError(f"Không thể xác nhận mã ghép nối: {detail}")
        return {
            "session_id": str(data["session_id"]),
            "agent_token": str(data["agent_token"]),
            "ws_url": str(data["ws_url"]),
        }


async def execute_cloud_command(action: str, payload: dict[str, Any]) -> None:
    """Execute hardware commands delegated from the Cloudflare Durable Object."""
    adb_service.set_mock_mode(False)

    if action == "dial":
        phone = str(payload.get("phone_number") or payload.get("phone") or "").strip()
        transport = str(payload.get("transport") or "auto")
        if transport == "bluetooth":
            await bluetooth_service.dial(phone)
        else:
            res = await adb_service.dial(phone)
            if not res.get("success"):
                await bluetooth_service.dial(phone)
        return

    if action == "hangup":
        res = await adb_service.hangup()
        if not res.get("success"):
            await bluetooth_service.hangup()
        return

    if action == "connect-wifi":
        ip_port = str(payload.get("ip_port") or "").strip()
        if ip_port:
            await adb_service.connect_wifi(ip_port)
        return

    if action == "bluetooth/scan":
        duration = int(payload.get("duration_s") or 5)
        await bluetooth_service.scan_devices(duration_s=max(2, min(duration, 15)))
        return

    if action == "bluetooth/connect":
        mac = str(payload.get("mac") or "").strip()
        if mac:
            await bluetooth_service.connect_device(mac)
        return

    if action == "bluetooth/disconnect":
        mac = payload.get("mac")
        await bluetooth_service.disconnect_device(str(mac) if mac else None)
        return

    if action == "bluetooth/power":
        await bluetooth_service.set_power(bool(payload.get("enabled", True)))
        return

    if action == "bluetooth/authorize":
        mac = payload.get("mac")
        await bluetooth_service.authorize_incoming(str(mac) if mac else None)
        return

    if action == "audio_route":
        await audio_bridge_service.configure_route(
            source_target=payload.get("source_target"),
            monitor_to_headset=payload.get("monitor_to_headset"),
            enable_virtual_mic=payload.get("enable_virtual_mic"),
            switch_hfp=bool(payload.get("switch_hfp", True)),
        )
        return

    if action == "audio_unmute":
        await audio_bridge_service.unmute_source(source_id=payload.get("source_id"))


async def run_agent_loop(ws_url: str) -> None:
    """Maintain outbound WebSocket connection and push event-driven call state changes."""
    backoff = 1.5
    adb_service.set_mock_mode(False)

    while True:
        try:
            logger.info("Đang kết nối outbound WebSocket tới Cloudflare...")
            async with websockets.connect(ws_url, ping_interval=25, ping_timeout=20) as ws:
                backoff = 1.5
                initial_status = await collect_local_hardware_status()
                last_call_state = str(initial_status.get("call_state") or "IDLE")

                await ws.send(
                    json.dumps(
                        {
                            "type": "agent_hello",
                            "hostname": socket.gethostname(),
                            "platform": platform.system().lower(),
                            "phone_status": initial_status,
                        }
                    )
                )
                logger.info("Đã ghép nối thành công! Đang lắng nghe lệnh từ giao diện Web...")

                async def local_state_watcher() -> None:
                    nonlocal last_call_state
                    last_full_sync = asyncio.get_running_loop().time()
                    while True:
                        await asyncio.sleep(LOCAL_POLL_INTERVAL_S)
                        state = await adb_service.get_call_state()
                        if state is None:
                            state = await bluetooth_service.get_call_state() or "IDLE"

                        # Event-driven: ONLY send WS message when call_state actually changes
                        if state != last_call_state:
                            last_call_state = state
                            logger.info("Trạng thái cuộc gọi thay đổi -> %s", state)
                            await ws.send(
                                json.dumps(
                                    {
                                        "type": "call_state",
                                        "call_state": state,
                                        "phone": adb_service.last_phone,
                                    }
                                )
                            )

                        now = asyncio.get_running_loop().time()
                        if now - last_full_sync >= STATUS_SYNC_INTERVAL_S:
                            last_full_sync = now
                            snapshot = await collect_local_hardware_status()
                            await ws.send(json.dumps({"type": "phone_status", "status": snapshot}))

                watcher = asyncio.create_task(local_state_watcher())
                try:
                    async for raw_msg in ws:
                        if raw_msg == "pong":
                            continue
                        try:
                            msg = json.loads(raw_msg)
                        except json.JSONDecodeError:
                            continue

                        if msg.get("type") == "command":
                            action = str(msg.get("action") or "")
                            payload = msg.get("payload") or {}
                            logger.info("Nhận lệnh từ Cloud: %s", action)
                            try:
                                await execute_cloud_command(action, payload)
                            except Exception as exc:
                                logger.warning("Lỗi khi thực thi lệnh %s: %s", action, exc)
                            snapshot = await collect_local_hardware_status()
                            last_call_state = str(snapshot.get("call_state") or last_call_state)
                            await ws.send(json.dumps({"type": "phone_status", "status": snapshot}))
                finally:
                    watcher.cancel()
                    with contextlib.suppress(asyncio.CancelledError):
                        await watcher
        except websockets.ConnectionClosed as exc:
            if exc.code == 1000 and "Disconnected by user" in (exc.reason or ""):
                logger.info("Người dùng đã ngắt ghép nối từ giao diện Web. Dừng Local Agent.")
                return
            logger.warning("Mất kết nối WebSocket (%s). Thử nối lại sau %.1fs...", exc.code, backoff)
        except Exception as exc:
            logger.warning("Lỗi kết nối Local Agent: %s. Thử lại sau %.1fs...", exc, backoff)

        await asyncio.sleep(backoff)
        backoff = min(backoff * 1.6, 15.0)


async def async_main() -> None:
    parser = argparse.ArgumentParser(
        description="Local Agent kết nối Bluetooth HFP / ADB / PipeWire lên Cloudflare Worker"
    )
    parser.add_argument(
        "--url",
        required=True,
        help="Địa chỉ Cloudflare Worker (VD: https://vietnamese-voice-rag-copilot.<user>.workers.dev)",
    )
    parser.add_argument("--code", help="Mã ghép nối 6 chữ số hiển thị trên giao diện Web")
    parser.add_argument("--ws-url", help="Kết nối thẳng bằng ws_url đã lưu trước đó")
    args = parser.parse_args()

    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s [%(levelname)s] %(message)s",
        datefmt="%H:%M:%S",
    )

    ws_url = args.ws_url
    if not ws_url:
        if not args.code:
            raise SystemExit("Vui lòng truyền --code <6 chữ số> lấy từ nút 'Ghép nối Agent' trên Web.")
        claimed = await claim_pairing_code(args.url, args.code)
        ws_url = claimed["ws_url"]

    await run_agent_loop(ws_url)


if __name__ == "__main__":
    with contextlib.suppress(KeyboardInterrupt):
        asyncio.run(async_main())
