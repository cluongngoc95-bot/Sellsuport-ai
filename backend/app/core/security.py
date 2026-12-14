"""Security hardening: PII-safe logging, upload validation, error handling, and origin guards."""

from __future__ import annotations

import ipaddress
import logging
import re
from pathlib import Path
from urllib.parse import urlparse

from fastapi import FastAPI, HTTPException, Request, WebSocket
from fastapi.responses import JSONResponse
from starlette.requests import HTTPConnection

from app.core.config import get_settings

ALLOWED_LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1", "[::1]", "testserver", "testclient"}
MAX_XLSX_UPLOAD_BYTES = 5 * 1024 * 1024
_SAFE_FILENAME_RE = re.compile(r"^[A-Za-z0-9_.\-]+$")

_PII_PATTERNS: tuple[tuple[re.Pattern[str], object], ...] = (
    # Bearer tokens
    (re.compile(r"(?i)\bBearer\s+[A-Za-z0-9._\-+/=]{6,}"), "Bearer [REDACTED]"),
    # Well-known API key prefixes (OpenAI, Groq, Google AI)
    (re.compile(r"\b(?:sk-[A-Za-z0-9_\-]{12,}|gsk_[A-Za-z0-9_\-]{12,}|AIza[0-9A-Za-z\-_]{20,})"), "[REDACTED_KEY]"),
    # Key/value secrets in log messages
    (
        re.compile(r"(?i)\b(password|passwd|app[_ -]?password|api[_ -]?key|secret|token)(\s*[:=]\s*)([^\s,;]+)"),
        r"\1\2[REDACTED]",
    ),
    # Email addresses
    (re.compile(r"\b[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}\b"), "[REDACTED_EMAIL]"),
    # Vietnamese / international phone numbers
    (
        re.compile(r"(?<!\d)(?:\+?84|0)(?:[\s().-]?\d){8,10}(?!\d)"),
        lambda m: "***" + re.sub(r"\D", "", m.group(0))[-3:],
    ),
)

_logging_installed = False


def mask_pii(text: str) -> str:
    """Redact API keys, Bearer tokens, email addresses, and phone numbers from text."""
    if not text:
        return ""
    masked = str(text)
    for pattern, replacement in _PII_PATTERNS:
        masked = pattern.sub(replacement, masked)
    return masked


class PiiRedactionFilter(logging.Filter):
    """Logging filter that masks PII and secrets before records hit any handler."""

    def filter(self, record: logging.LogRecord) -> bool:
        try:
            rendered = record.getMessage()
            record.msg = mask_pii(rendered)
            record.args = ()
        except Exception:
            record.msg = "[log redacted]"
            record.args = ()
        return True


def install_pii_safe_logging() -> None:
    """Install global PII/secret redaction across root and uvicorn loggers."""
    global _logging_installed
    if _logging_installed:
        return

    redaction_filter = PiiRedactionFilter()
    original_factory = logging.getLogRecordFactory()

    def _redacting_factory(*args, **kwargs):
        record = original_factory(*args, **kwargs)
        try:
            rendered = record.getMessage()
            record.msg = mask_pii(rendered)
            record.args = ()
        except Exception:
            record.msg = "[log redacted]"
            record.args = ()
        return record

    logging.setLogRecordFactory(_redacting_factory)
    for logger_name in ("", "uvicorn", "uvicorn.error", "uvicorn.access"):
        target_logger = logging.getLogger(logger_name)
        target_logger.addFilter(redaction_filter)
        for handler in target_logger.handlers:
            handler.addFilter(redaction_filter)
    _logging_installed = True


def register_exception_handlers(app: FastAPI) -> None:
    """Register production-safe HTTP 500 handler hiding stack traces."""

    @app.exception_handler(Exception)
    async def safe_exception_handler(request: Request, exc: Exception) -> JSONResponse:
        settings = get_settings()
        safe_path = mask_pii(request.url.path)
        logging.getLogger("copilot.api").error(
            "Unhandled API exception at %s: %s", safe_path, type(exc).__name__
        )
        if settings.app_env == "production" or not settings.debug:
            return JSONResponse(status_code=500, content={"detail": "Internal server error"})
        return JSONResponse(
            status_code=500,
            content={"detail": f"Internal server error: {type(exc).__name__}"},
        )


def validate_xlsx_upload(
    filename: str,
    content: bytes,
    max_bytes: int = MAX_XLSX_UPLOAD_BYTES,
) -> str:
    """Validate uploaded .xlsx filename, size, path-traversal safety, and OOXML ZIP signature."""
    raw_name = (filename or "").strip()
    if not raw_name or "\x00" in raw_name or ".." in raw_name or "/" in raw_name or "\\" in raw_name:
        raise ValueError("Invalid filename: path traversal characters are not allowed.")

    base_name = Path(raw_name).name
    if not base_name.lower().endswith(".xlsx"):
        raise ValueError("Only .xlsx spreadsheets are supported.")

    sanitized = re.sub(r"[^A-Za-z0-9_.\-]", "_", base_name).lstrip(".")
    if not sanitized or not sanitized.lower().endswith(".xlsx") or not _SAFE_FILENAME_RE.match(sanitized):
        raise ValueError("Invalid .xlsx filename.")

    if not content:
        raise ValueError("Uploaded .xlsx file is empty.")
    if len(content) > max_bytes:
        raise ValueError(f"Uploaded .xlsx file exceeds the {max_bytes // (1024 * 1024)} MB limit.")
    if not content.startswith(b"PK\x03\x04"):
        raise ValueError("Invalid .xlsx file content: missing OOXML ZIP signature.")
    return sanitized


def _allowed_hosts() -> set[str]:
    settings = get_settings()
    hosts = set(ALLOWED_LOOPBACK_HOSTS)
    if settings.trust_docker_bridge:
        hosts.add("backend")
    for origin in settings.cors_origins:
        parsed = urlparse(origin).hostname
        if parsed:
            hosts.add(parsed.lower())
    return hosts


def _is_allowed_client_ip(client_ip: str) -> bool:
    normalized = (client_ip or "").strip().lower()
    if normalized in ALLOWED_LOOPBACK_HOSTS:
        return True
    if not get_settings().trust_docker_bridge:
        return False
    try:
        addr = ipaddress.ip_address(normalized)
        return addr.is_loopback or addr.is_private
    except ValueError:
        return False


def verify_local_request(request: HTTPConnection) -> None:
    """Enforce loopback client, Host header (anti-DNS-rebinding), and Origin validation."""
    allowed = _allowed_hosts()
    if request.client and request.client.host:
        client_ip = request.client.host.strip().lower()
        if not _is_allowed_client_ip(client_ip):
            raise HTTPException(status_code=403, detail=f"Forbidden non-loopback client: {client_ip}")

    raw_host = (request.headers.get("host") or "").strip()
    if raw_host:
        parsed_host = (urlparse(f"http://{raw_host}").hostname or "").lower()
        if parsed_host and parsed_host not in allowed:
            raise HTTPException(status_code=403, detail=f"Forbidden Host header: {parsed_host}")

    origin = (request.headers.get("origin") or "").strip()
    if origin:
        origin_host = (urlparse(origin).hostname or "").lower()
        if origin_host not in allowed:
            raise HTTPException(status_code=403, detail=f"Forbidden Origin header: {origin_host}")


async def verify_local_websocket(websocket: WebSocket) -> bool:
    """Enforce loopback client, Host header, and Origin check before accepting WebSockets."""
    allowed = _allowed_hosts()
    if websocket.client and websocket.client.host:
        client_ip = websocket.client.host.strip().lower()
        if not _is_allowed_client_ip(client_ip):
            await websocket.close(code=1008, reason="Forbidden non-loopback client")
            return False

    raw_host = (websocket.headers.get("host") or "").strip()
    if raw_host:
        parsed_host = (urlparse(f"http://{raw_host}").hostname or "").lower()
        if parsed_host and parsed_host not in allowed:
            await websocket.close(code=1008, reason="Forbidden Host header")
            return False

    origin = (websocket.headers.get("origin") or "").strip()
    if origin:
        origin_host = (urlparse(origin).hostname or "").lower()
        if origin_host not in allowed:
            await websocket.close(code=1008, reason="Forbidden Origin header")
            return False
    return True
