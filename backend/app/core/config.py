"""Centralized Pydantic v2 settings configuration."""

from __future__ import annotations

from functools import lru_cache
from pathlib import Path
from typing import Literal

from pydantic import Field, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

PROJECT_ROOT = Path(__file__).resolve().parents[3]
DEFAULT_ENV_FILE = PROJECT_ROOT / ".env"


class Settings(BaseSettings):
    """Application runtime configuration loaded strictly from environment / .env."""

    model_config = SettingsConfigDict(
        env_file=str(DEFAULT_ENV_FILE) if DEFAULT_ENV_FILE.exists() else ".env",
        env_file_encoding="utf-8",
        extra="ignore",
        case_sensitive=False,
    )

    app_name: str = "vietnamese-voice-rag-copilot"
    app_env: Literal["development", "staging", "production", "test"] = "development"
    debug: bool = False
    host: str = "127.0.0.1"
    port: int = Field(default=8000, ge=1, le=65535)
    allowed_origins: str = "http://localhost:5173"
    trust_docker_bridge: bool = False
    max_upload_bytes: int = Field(default=5 * 1024 * 1024, ge=1024)

    # LLM & Speech API keys (optional; mock & offline modes require no keys)
    llm_api_key: str = ""
    gemini_api_key: str = ""
    gemini_model: str = "gemini-2.5-flash"
    groq_api_key: str = ""
    groq_model: str = "openai/gpt-oss-120b"
    groq_fast_model: str = "openai/gpt-oss-20b"
    deepgram_api_key: str = ""

    # Embeddings & Hybrid RAG
    embedding_provider: Literal["huggingface", "api", "local_hash"] = "huggingface"
    embedding_model: str = "sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2"
    embedding_api_url: str = ""
    embedding_api_key: str = ""
    rag_chunk_size: int = Field(default=450, ge=50, le=4000)
    rag_chunk_overlap: int = Field(default=80, ge=0, le=1000)
    rag_top_k: int = Field(default=3, ge=1, le=20)
    rag_vector_weight: float = Field(default=0.55, ge=0.0, le=1.0)
    rag_bm25_weight: float = Field(default=0.45, ge=0.0, le=1.0)

    # Hybrid STT
    stt_default_mode: Literal["browser_webspeech", "local_lightweight", "mock_transcript"] = (
        "mock_transcript"
    )

    # Data Paths
    data_dir: str = "data"
    mock_customers_path: str = "data/mock_customers.xlsx"
    battlecards_path: str = "data/mock_kb/battlecards.json"

    @field_validator("allowed_origins")
    @classmethod
    def _reject_wildcard_origin(cls, value: str) -> str:
        parts = [item.strip() for item in (value or "").split(",") if item.strip()]
        if "*" in parts:
            raise ValueError("ALLOWED_ORIGINS cannot contain wildcard '*' when credentials are enabled")
        return ",".join(parts) if parts else "http://localhost:5173"

    @property
    def cors_origins(self) -> list[str]:
        origins = [item.strip() for item in self.allowed_origins.split(",") if item.strip()]
        safe = [origin for origin in origins if origin != "*"]
        return safe or ["http://localhost:5173"]

    def resolve_path(self, raw_path: str) -> Path:
        candidate = Path(raw_path)
        if candidate.is_absolute():
            return candidate
        return (PROJECT_ROOT / candidate).resolve()


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    """Return cached Settings instance."""
    return Settings()


def clear_settings_cache() -> None:
    """Clear cached Settings so environment overrides take effect in tests."""
    get_settings.cache_clear()
