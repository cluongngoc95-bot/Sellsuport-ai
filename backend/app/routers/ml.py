"""Router Module ML — Local scikit-learn Machine Learning endpoints.

Endpoints:
- GET  /api/ml/status          -> Model metadata, algorithms, sample counts
- POST /api/ml/retrain         -> Retrain models from latest battlecards.json & active Excel leads
- POST /api/ml/predict-intent  -> Semantic objection classification + real-time sentiment
- POST /api/ml/score-leads     -> Rank & score leads (HOT / WARM / COLD + reasons)
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field

from app.routers.data_hub import verify_local_request
from app.services.excel_service import excel_service
from app.services.ml_service import ml_service
from app.services.stt_service import load_battlecards

router = APIRouter(dependencies=[Depends(verify_local_request)])


class PredictIntentRequest(BaseModel):
    text: str = ""
    threshold: float = Field(default=0.28, ge=0.05, le=0.95)


class ScoreLeadsRequest(BaseModel):
    leads: list[dict[str, Any]] | None = None


@router.get("/api/ml/status")
async def ml_status() -> dict[str, Any]:
    await ml_service.ensure_initialized()
    return ml_service.get_status()


@router.post("/api/ml/retrain")
async def retrain_ml_models() -> dict[str, Any]:
    cards = await load_battlecards()
    try:
        leads_payload = excel_service.get_leads()
        leads = leads_payload.get("leads", [])
    except Exception:
        leads = []

    ml_service.train_intent_model(cards)
    ml_service.train_sentiment_model()
    ml_service.train_lead_scorer(leads)
    return {
        "retrained": True,
        "status": ml_service.get_status(),
    }


@router.post("/api/ml/predict-intent")
async def predict_intent_endpoint(req: PredictIntentRequest) -> dict[str, Any]:
    cards = await load_battlecards()
    intent = ml_service.predict_intent(req.text, cards, threshold=req.threshold)
    sentiment = ml_service.predict_sentiment(req.text)
    return {
        "intent": intent,
        "sentiment": sentiment,
    }


@router.post("/api/ml/score-leads")
async def score_leads_endpoint(req: ScoreLeadsRequest | None = None) -> dict[str, Any]:
    if req and req.leads is not None:
        leads = req.leads
    else:
        leads = excel_service.get_leads().get("leads", [])
    return ml_service.score_leads(leads)
