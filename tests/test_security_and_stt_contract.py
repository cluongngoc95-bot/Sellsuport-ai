"""Tests for Phase 1 security hardening, PII-safe logging, config, and Hybrid STT contract."""

from __future__ import annotations

import logging

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.core.config import Settings, clear_settings_cache
from app.core.security import (
    MAX_XLSX_UPLOAD_BYTES,
    PiiRedactionFilter,
    _allowed_hosts,
    _is_allowed_client_ip,
    mask_pii,
    register_exception_handlers,
    validate_xlsx_upload,
)
from app.main import app


def test_mask_pii_redacts_keys_bearer_emails_and_phones() -> None:
    fake_sk = "sk-" + "AbCdEfGhIjKlMnOpQrStUvWx"
    fake_aiza = "AIza" + "XyZ0123456789abcdefGHIJKLMNOPQRSTU"
    fake_bearer = "Bearer " + "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9"
    fake_email = "lead.user" + "@" + "example" + ".com"
    fake_phone = "055" + "5123456"

    raw = f"auth={fake_bearer} key={fake_sk} google={fake_aiza} email={fake_email} phone={fake_phone}"
    masked = mask_pii(raw)

    assert fake_sk not in masked
    assert fake_aiza not in masked
    assert "eyJhbGci" not in masked
    assert fake_email not in masked
    assert fake_phone not in masked
    assert "Bearer [REDACTED]" in masked
    assert "[REDACTED_EMAIL]" in masked
    assert "***456" in masked


def test_pii_redaction_filter_masks_log_records() -> None:
    filt = PiiRedactionFilter()
    fake_email = "user" + "@" + "example.com"
    record = logging.LogRecord(
        name="test",
        level=logging.INFO,
        pathname=__file__,
        lineno=1,
        msg="Calling %s with phone %s",
        args=(fake_email, "0555999888"),
        exc_info=None,
    )
    assert filt.filter(record) is True
    assert fake_email not in str(record.msg)
    assert "0555999888" not in str(record.msg)
    assert "***888" in str(record.msg)


def test_settings_rejects_wildcard_cors_origin() -> None:
    with pytest.raises(ValueError):
        Settings(allowed_origins="*")
    cfg = Settings(allowed_origins="http://localhost:5173, http://127.0.0.1:5173")
    assert cfg.cors_origins == ["http://localhost:5173", "http://127.0.0.1:5173"]


def test_production_error_handler_hides_stack_trace(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("APP_ENV", "production")
    monkeypatch.setenv("DEBUG", "false")

    mini_app = FastAPI()
    register_exception_handlers(mini_app)

    @mini_app.get("/boom")
    def boom() -> dict[str, str]:
        raise RuntimeError("sensitive internal trace details")

    client = TestClient(mini_app, raise_server_exceptions=False)
    res = client.get("/boom")
    assert res.status_code == 500
    assert res.json() == {"detail": "Internal server error"}
    assert "sensitive internal trace details" not in res.text


def test_validate_xlsx_upload_enforces_size_extension_and_traversal() -> None:
    valid_zip = b"PK\x03\x04dummy-ooxml"
    assert validate_xlsx_upload("leads_q4.xlsx", valid_zip) == "leads_q4.xlsx"

    for bad_name in ("../secret.xlsx", "dir/file.xlsx", "leads.csv", ""):
        with pytest.raises(ValueError):
            validate_xlsx_upload(bad_name, valid_zip)

    with pytest.raises(ValueError):
        validate_xlsx_upload("empty.xlsx", b"")

    with pytest.raises(ValueError):
        validate_xlsx_upload("too_big.xlsx", b"PK\x03\x04" + b"x" * MAX_XLSX_UPLOAD_BYTES)

    with pytest.raises(ValueError):
        validate_xlsx_upload("spoofed.xlsx", b"NOT_A_ZIP")


def test_hybrid_stt_contract_three_modes() -> None:
    with TestClient(app) as client:
        modes_res = client.get("/api/stt/modes")
        assert modes_res.status_code == 200
        mode_ids = {m["id"] for m in modes_res.json()["modes"]}
        assert mode_ids == {"browser_webspeech", "local_lightweight", "mock_transcript"}

        # 1) mock_transcript mode
        r_mock = client.post("/api/stt/transcribe", json={"mode": "mock_transcript", "scenario": "gia_cao"})
        assert r_mock.status_code == 200
        body_mock = r_mock.json()
        assert set(body_mock.keys()) == {"transcript", "source", "latency_ms", "battlecard_triggered"}
        assert body_mock["source"] == "mock"
        assert body_mock["transcript"]
        assert body_mock["latency_ms"] >= 0.0
        assert body_mock["battlecard_triggered"] is not None
        assert body_mock["battlecard_triggered"]["id"] == "gia_cao"

        # 2) browser_webspeech mode
        r_browser = client.post(
            "/api/stt/transcribe",
            json={"mode": "browser_webspeech", "transcript_text": "Bên anh đang dùng bên khác ổn định rồi"},
        )
        assert r_browser.status_code == 200
        body_browser = r_browser.json()
        assert body_browser["source"] == "browser"
        assert body_browser["battlecard_triggered"]["id"] == "dang_dung_ben_khac"

        # 3) local_lightweight mode
        r_local = client.post(
            "/api/stt/transcribe",
            json={"mode": "local_lightweight", "transcript_text": "Anh đang họp bận lắm"},
        )
        assert r_local.status_code == 200
        body_local = r_local.json()
        assert body_local["source"] == "local"
        assert body_local["battlecard_triggered"]["id"] == "dang_ban"


def test_docker_bridge_trust_allows_private_network_only_when_enabled(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    clear_settings_cache()
    assert _is_allowed_client_ip("172.18.0.3") is False
    assert "backend" not in _allowed_hosts()

    monkeypatch.setenv("TRUST_DOCKER_BRIDGE", "true")
    clear_settings_cache()
    assert _is_allowed_client_ip("172.18.0.3") is True
    assert _is_allowed_client_ip("8.8.8.8") is False
    assert "backend" in _allowed_hosts()

    with TestClient(app) as client:
        r_ok = client.get(
            "/api/stt/modes",
            headers={"Host": "backend:8000", "Origin": "http://localhost:5173"},
        )
        assert r_ok.status_code == 200

        r_bad_origin = client.get(
            "/api/stt/modes",
            headers={"Host": "backend:8000", "Origin": "https://evil.example"},
        )
        assert r_bad_origin.status_code == 403

        r_bad_host = client.get(
            "/api/stt/modes",
            headers={"Host": "evil.example:8000", "Origin": "http://localhost:5173"},
        )
        assert r_bad_host.status_code == 403

