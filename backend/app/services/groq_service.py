from __future__ import annotations

import json
import os
import re
from typing import Any

import requests

GROQ_BASE_URL = "https://api.groq.com/openai/v1"


class GroqConfigError(Exception):
    """Raised when GROQ_API_KEY is missing or invalid."""


class GroqQuotaExceededError(Exception):
    """Raised when Groq API rate limit or quota is exceeded."""


class GroqUpstreamError(Exception):
    """Raised when Groq API returns an error or invalid response."""


def _is_placeholder_secret(value: str | None) -> bool:
    if not value:
        return True
    cleaned = value.strip().lower()
    if not cleaned:
        return True
    if cleaned.startswith("your_") and cleaned.endswith("_here"):
        return True
    return cleaned in {"changeme", "replace_me", "none", "null", "xxx"}


def resolve_groq_api_key(
    header_key: str | None = None,
    body_key: str | None = None,
) -> str | None:
    """Resolve provider credentials from header/body/env while filtering placeholders."""
    for candidate in (header_key, body_key, os.getenv("GROQ_API_KEY")):
        if candidate and not _is_placeholder_secret(candidate):
            return candidate.strip()
    return None


def get_groq_model(fast: bool = False) -> str:
    if fast:
        model = os.getenv("GROQ_FAST_MODEL", "openai/gpt-oss-20b").strip()
        return model or "openai/gpt-oss-20b"
    model = os.getenv("GROQ_MODEL", "openai/gpt-oss-120b").strip()
    return model or "openai/gpt-oss-120b"


def get_groq_whisper_model() -> str:
    model = os.getenv("GROQ_WHISPER_MODEL", "whisper-large-v3-turbo").strip()
    return model or "whisper-large-v3-turbo"


def _strip_json_fences(raw: str) -> str:
    cleaned = raw.strip()
    # Loại bỏ thẻ <think>...</think> nếu dùng model suy luận (reasoning)
    cleaned = re.sub(r"<think>[\s\S]*?</think>", "", cleaned, flags=re.IGNORECASE).strip()
    if cleaned.startswith("```"):
        cleaned = re.sub(r"^```(?:json)?\s*", "", cleaned)
        cleaned = re.sub(r"\s*```$", "", cleaned)
    cleaned = cleaned.strip()
    if not cleaned.startswith("{"):
        first_brace = cleaned.find("{")
        last_brace = cleaned.rfind("}")
        if first_brace != -1 and last_brace > first_brace:
            cleaned = cleaned[first_brace : last_brace + 1]
    return cleaned.strip()


def _raise_for_groq_response(resp: requests.Response) -> None:
    if resp.ok:
        return
    status = resp.status_code
    try:
        err_payload = resp.json()
        err_msg = str(
            (err_payload.get("error") or {}).get("message")
            or err_payload.get("message")
            or resp.text
        )
    except Exception:
        err_msg = resp.text[:300]

    lower = err_msg.lower()
    if status in (401, 403) or "invalid api key" in lower:
        raise GroqConfigError(
            "Groq API Key không hợp lệ hoặc đã hết hiệu lực. Vui lòng kiểm tra lại trong Cài đặt hoặc backend/.env."
        )
    if status == 429 or "rate limit" in lower or "quota" in lower:
        raise GroqQuotaExceededError(
            "Groq API đã vượt giới hạn tốc độ (rate limit). Vui lòng đợi vài giây rồi thử lại."
        )
    raise GroqUpstreamError(f"Lỗi từ Groq API ({status}): {err_msg}")


def call_groq_json(
    *,
    api_key: str,
    system_prompt: str,
    user_prompt: str,
    fast: bool = False,
    temperature: float = 0.35,
) -> tuple[dict[str, Any], str]:
    """Call Groq Chat Completions API enforcing JSON object output."""
    model = get_groq_model(fast=fast)
    try:
        resp = requests.post(
            f"{GROQ_BASE_URL}/chat/completions",
            headers={
                "Authorization": f"Bearer {api_key}",
                "Content-Type": "application/json",
            },
            json={
                "model": model,
                "messages": [
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": user_prompt},
                ],
                "response_format": {"type": "json_object"},
                "temperature": temperature,
            },
            timeout=30,
        )
        # Fallback nếu một số model reasoning từ chối response_format=json_object với HTTP 400
        if resp.status_code == 400 and "json" in resp.text.lower():
            resp = requests.post(
                f"{GROQ_BASE_URL}/chat/completions",
                headers={
                    "Authorization": f"Bearer {api_key}",
                    "Content-Type": "application/json",
                },
                json={
                    "model": model,
                    "messages": [
                        {
                            "role": "system",
                            "content": f"{system_prompt}\nCHỈ TRẢ VỀ ĐÚNG 1 JSON OBJECT HỢP LỆ, KHÔNG GIẢI THÍCH THÊM.",
                        },
                        {"role": "user", "content": user_prompt},
                    ],
                    "temperature": temperature,
                },
                timeout=30,
            )
    except requests.RequestException as exc:
        raise GroqUpstreamError(f"Không kết nối được Groq API: {exc}") from exc

    _raise_for_groq_response(resp)

    try:
        data = resp.json()
        content = data["choices"][0]["message"]["content"]
        parsed = json.loads(_strip_json_fences(content))
        if not isinstance(parsed, dict):
            raise ValueError("JSON root không phải object")
        return parsed, model
    except Exception as exc:
        raise GroqUpstreamError(
            f"Phản hồi JSON từ Groq không hợp lệ: {exc}"
        ) from exc


def test_groq_api_key(api_key: str) -> dict[str, Any]:
    """Validate Groq API key and list active models."""
    try:
        resp = requests.get(
            f"{GROQ_BASE_URL}/models",
            headers={"Authorization": f"Bearer {api_key}"},
            timeout=15,
        )
    except requests.RequestException as exc:
        raise GroqUpstreamError(f"Không kết nối được Groq API: {exc}") from exc

    _raise_for_groq_response(resp)
    models = sorted(m.get("id", "") for m in resp.json().get("data", []) if m.get("id"))
    default_model = get_groq_model(fast=False)
    return {
        "valid": True,
        "default_model": default_model,
        "models": models,
        "message": f"Groq API key hợp lệ ({len(models)} models khả dụng, mặc định: {default_model})",
    }


def transcribe_audio_groq(
    *,
    api_key: str,
    filename: str,
    audio_bytes: bytes,
    content_type: str = "audio/webm",
    language: str = "vi",
) -> dict[str, Any]:
    """Transcribe audio clip using Groq Whisper (whisper-large-v3-turbo)."""
    model = get_groq_whisper_model()
    try:
        resp = requests.post(
            f"{GROQ_BASE_URL}/audio/transcriptions",
            headers={"Authorization": f"Bearer {api_key}"},
            files={"file": (filename, audio_bytes, content_type)},
            data={
                "model": model,
                "language": language,
                "response_format": "json",
            },
            timeout=45,
        )
    except requests.RequestException as exc:
        raise GroqUpstreamError(f"Không kết nối được Groq Whisper: {exc}") from exc

    _raise_for_groq_response(resp)
    payload = resp.json()
    return {
        "text": str(payload.get("text", "")).strip(),
        "model": model,
        "provider": "groq",
    }
