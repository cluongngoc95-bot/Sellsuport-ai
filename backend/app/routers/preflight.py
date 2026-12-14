"""Local hardware and service readiness checks; output contains status only."""
from __future__ import annotations

import os
import shutil
import sqlite3
import subprocess
import tempfile
from pathlib import Path

from fastapi import APIRouter, Depends

from app.routers.data_hub import verify_local_request

router = APIRouter(dependencies=[Depends(verify_local_request)])
ROOT = Path(__file__).resolve().parents[3]


def _run(args: list[str], timeout: float = 3.0) -> str:
    try:
        return subprocess.run(args, capture_output=True, text=True, timeout=timeout, check=False).stdout
    except (OSError, subprocess.TimeoutExpired):
        return ""


def collect_preflight() -> dict:
    checks: list[dict[str, str]] = []
    adb = shutil.which("adb")
    devices = _run([adb, "devices"], 4) if adb else ""
    connected = any(line.rstrip().endswith("\tdevice") for line in devices.splitlines()[1:])
    checks.append({"name": "adb_device", "status": "PASS" if connected else "WARN", "message": "Thiết bị ADB đã kết nối" if connected else "Không có thiết bị ADB sẵn sàng"})

    pw = shutil.which("pw-cli") or shutil.which("pw-dump")
    audio = _run([pw, "ls", "Node"], 4) if pw and Path(pw).name == "pw-cli" else (_run([pw], 4) if pw else "")
    low = audio.lower()
    mic = any(k in low for k in ("source", "input"))
    loopback = "loopback" in low or "telesale" in low or "monitor_" in low
    audio_ok = mic and loopback
    checks.append({"name": "pipewire_audio", "status": "PASS" if audio_ok else "WARN", "message": "Mic và loopback audio khả dụng" if audio_ok else "Chưa xác nhận đủ Mic và Loopback PipeWire"})

    cuda = False
    try:
        import torch  # type: ignore
        cuda = bool(torch.cuda.is_available())
    except Exception:
        pass
    stt_ready = cuda or (os.getenv("GROQ_API_KEY", "").strip() != "")
    checks.append({"name": "cuda_stt", "status": "PASS" if cuda else ("WARN" if stt_ready else "WARN"), "message": "CUDA khả dụng" if cuda else ("CUDA không sẵn sàng; có cấu hình STT fallback" if stt_ready else "CUDA/STT provider chưa sẵn sàng")})

    data_dir = ROOT / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    try:
        with tempfile.NamedTemporaryFile(dir=data_dir, prefix=".preflight-", delete=True) as f:
            f.write(b"ok")
        sqlite3.connect(":memory:").execute("select 1").fetchone()
        excel_writable = os.access(data_dir, os.W_OK)
        db_excel_ok = excel_writable
    except Exception:
        db_excel_ok = False
    checks.append({"name": "sqlite_excel_writable", "status": "PASS" if db_excel_ok else "FAIL", "message": "SQLite và thư mục Excel có thể ghi" if db_excel_ok else "Không ghi được SQLite hoặc thư mục dữ liệu Excel"})

    mock_xlsx = (ROOT / "data" / "mock_customers.xlsx").is_file()
    mock_kb = (ROOT / "data" / "mock_kb" / "battlecards.json").is_file()
    demo_ready = mock_xlsx and mock_kb
    checks.append({
        "name": "mock_demo_ready",
        "status": "PASS" if demo_ready else "WARN",
        "message": "Synthetic mock dataset and battlecard KB ready" if demo_ready else "Missing mock_customers.xlsx or mock_kb/battlecards.json",
    })
    return {"status": "FAIL" if any(c["status"] == "FAIL" for c in checks) else ("WARN" if any(c["status"] == "WARN" for c in checks) else "PASS"), "checks": checks}


@router.get("/api/preflight")
async def preflight() -> dict:
    return collect_preflight()
