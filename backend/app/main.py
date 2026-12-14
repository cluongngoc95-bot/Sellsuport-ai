"""Hardened FastAPI application entrypoint for Vietnamese Voice RAG Copilot."""

from __future__ import annotations

import asyncio
import contextlib

from dotenv import load_dotenv
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.core.config import PROJECT_ROOT, get_settings
from app.core.security import install_pii_safe_logging, register_exception_handlers
from app.routers import ai, ml, phone, rag, stt_battlecards

load_dotenv(PROJECT_ROOT / ".env", override=False)
install_pii_safe_logging()


@contextlib.asynccontextmanager
async def lifespan(_app: FastAPI):
    watchdog_task = asyncio.create_task(phone.run_bluetooth_idle_watchdog(interval_s=15.0))
    try:
        yield
    finally:
        watchdog_task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await watchdog_task


def create_app() -> FastAPI:
    """Create and configure the hardened FastAPI application."""
    settings = get_settings()
    application = FastAPI(
        title="Vietnamese Voice RAG Copilot API",
        version="2.0.0",
        description="Real-time Vietnamese Voice Call AI with Bluetooth HFP Audio Bridge, Hybrid STT, and Diacritic-Aware Hybrid RAG",
        debug=settings.debug,
        lifespan=lifespan,
    )

    register_exception_handlers(application)

    application.add_middleware(
        CORSMiddleware,
        allow_origins=settings.cors_origins,
        allow_credentials=True,
        allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
        allow_headers=["*"],
    )

    @application.get("/api/health")
    async def health_check() -> dict[str, str]:
        """Health check endpoint to verify backend readiness."""
        current = get_settings()
        return {
            "status": "ok",
            "service": "vietnamese-voice-rag-copilot",
            "env": current.app_env,
        }

    application.include_router(phone.router, tags=["phone"])
    application.include_router(stt_battlecards.router, tags=["stt_battlecards"])
    application.include_router(rag.router, tags=["rag"])
    application.include_router(ai.router, tags=["ai"])
    application.include_router(ml.router, tags=["ml"])
    return application


app = create_app()


if __name__ == "__main__":
    import uvicorn

    cfg = get_settings()
    uvicorn.run("app.main:app", host=cfg.host, port=cfg.port, reload=cfg.debug)
