"""FastAPI Router for Context Knowledge Base (/api/context/*).

Quản lý nguồn dữ liệu bối cảnh (Ưu đãi, Kịch bản sale, Tình huống phản ứng, Ảnh đính kèm),
trích xuất nội dung ảnh bằng Gemini Vision, xem trước prompt đã tổng hợp cho AI,
và đồng bộ 1-click sang Battlecards.
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, File, Form, Header, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

from app.routers.data_hub import verify_local_request
from app.services.ai_postcall import AiConfigError, _map_gemini_api_error, resolve_gemini_api_key
from app.services.context_service import (
    CATEGORY_LABELS,
    ContextCategory,
    context_service,
)
from app.services.ml_service import ml_service
from app.services.stt_service import load_battlecards, save_battlecards, validate_battlecards

router = APIRouter(dependencies=[Depends(verify_local_request)])


class ContextItemCreateRequest(BaseModel):
    category: ContextCategory = "general"
    title: str
    content: str = ""
    tags: list[str] = Field(default_factory=list)
    pinned: bool = False
    enabled: bool = True


class ContextItemUpdateRequest(BaseModel):
    category: ContextCategory | None = None
    title: str | None = None
    content: str | None = None
    tags: list[str] | None = None
    pinned: bool | None = None
    enabled: bool | None = None


class ContextImageCaptionRequest(BaseModel):
    caption: str = ""


class ExtractImageRequest(BaseModel):
    gemini_api_key: str | None = None


class SyncBattlecardRequest(BaseModel):
    item_id: str


def _map_context_err(exc: Exception) -> HTTPException:
    if isinstance(exc, KeyError):
        return HTTPException(status_code=404, detail=str(exc))
    if isinstance(exc, FileNotFoundError):
        return HTTPException(status_code=404, detail=str(exc))
    if isinstance(exc, ValueError):
        return HTTPException(status_code=400, detail=str(exc))
    if isinstance(exc, AiConfigError):
        return HTTPException(status_code=400, detail=str(exc))
    return HTTPException(status_code=500, detail=f"Lỗi dữ liệu bối cảnh: {exc}")


@router.get("/api/context/items")
async def list_context_items(
    category: str | None = Query(default=None),
    only_enabled: bool = Query(default=False),
    search: str | None = Query(default=None),
) -> dict[str, Any]:
    res = context_service.list_items(
        category=category,
        only_enabled=only_enabled,
        search=search,
    )
    res["categories"] = CATEGORY_LABELS
    return res


@router.get("/api/context/compiled")
async def get_compiled_context_preview(
    product_context: str = Query(default=""),
) -> dict[str, Any]:
    stats = context_service.list_items()["stats"]
    compiled = context_service.build_compiled_prompt_context(product_context)
    return {
        "compiled_prompt": compiled,
        "char_count": len(compiled),
        "stats": stats,
    }


@router.post("/api/context/items")
async def create_context_item(body: ContextItemCreateRequest) -> dict[str, Any]:
    try:
        item = context_service.create_item(
            category=body.category,
            title=body.title,
            content=body.content,
            tags=body.tags,
            pinned=body.pinned,
            enabled=body.enabled,
        )
        return {"ok": True, "item": item.model_dump()}
    except Exception as exc:
        raise _map_context_err(exc) from exc


@router.put("/api/context/items/{item_id}")
async def update_context_item(item_id: str, body: ContextItemUpdateRequest) -> dict[str, Any]:
    try:
        item = context_service.update_item(
            item_id,
            category=body.category,
            title=body.title,
            content=body.content,
            tags=body.tags,
            pinned=body.pinned,
            enabled=body.enabled,
        )
        return {"ok": True, "item": item.model_dump()}
    except Exception as exc:
        raise _map_context_err(exc) from exc


@router.delete("/api/context/items/{item_id}")
async def delete_context_item(item_id: str) -> dict[str, Any]:
    try:
        return context_service.delete_item(item_id)
    except Exception as exc:
        raise _map_context_err(exc) from exc


@router.post("/api/context/items/{item_id}/images")
async def upload_context_image(
    item_id: str,
    file: UploadFile = File(...),
    caption: str = Form(default=""),
) -> dict[str, Any]:
    try:
        raw_bytes = await file.read()
        item, asset = context_service.attach_image(
            item_id=item_id,
            raw_bytes=raw_bytes,
            original_name=file.filename or "image.png",
            content_type=file.content_type,
            caption=caption,
        )
        return {"ok": True, "item": item.model_dump(), "asset": asset.model_dump()}
    except Exception as exc:
        raise _map_context_err(exc) from exc


@router.put("/api/context/items/{item_id}/images/{image_id}")
async def update_context_image_caption(
    item_id: str,
    image_id: str,
    body: ContextImageCaptionRequest,
) -> dict[str, Any]:
    try:
        item = context_service.update_image_caption(item_id, image_id, body.caption)
        return {"ok": True, "item": item.model_dump()}
    except Exception as exc:
        raise _map_context_err(exc) from exc


@router.delete("/api/context/items/{item_id}/images/{image_id}")
async def delete_context_image(item_id: str, image_id: str) -> dict[str, Any]:
    try:
        item = context_service.delete_image(item_id, image_id)
        return {"ok": True, "item": item.model_dump()}
    except Exception as exc:
        raise _map_context_err(exc) from exc


@router.post("/api/context/items/{item_id}/images/{image_id}/extract")
async def extract_context_image_text(
    item_id: str,
    image_id: str,
    body: ExtractImageRequest | None = None,
    x_gemini_api_key: str | None = Header(default=None, alias="X-Gemini-Api-Key"),
) -> dict[str, Any]:
    try:
        api_key = resolve_gemini_api_key(
            header_key=x_gemini_api_key,
            body_key=body.gemini_api_key if body else None,
        )
        return context_service.extract_text_from_image(
            item_id=item_id,
            image_id=image_id,
            gemini_api_key=api_key,
        )
    except AiConfigError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except (KeyError, FileNotFoundError, ValueError) as exc:
        raise _map_context_err(exc) from exc
    except Exception as exc:
        mapped = _map_gemini_api_error(exc)
        raise HTTPException(status_code=502, detail=str(mapped)) from exc


@router.get("/api/context/assets/{filename}")
async def serve_context_asset(filename: str) -> FileResponse:
    try:
        path = context_service.resolve_asset_path(filename)
        if not path.exists():
            raise FileNotFoundError(f"Không tìm thấy ảnh '{filename}'.")
        return FileResponse(
            path=str(path),
            filename=path.name,
            headers={"X-Content-Type-Options": "nosniff"},
        )
    except Exception as exc:
        raise _map_context_err(exc) from exc


@router.post("/api/context/sync-battlecard")
async def sync_context_item_to_battlecard(body: SyncBattlecardRequest) -> dict[str, Any]:
    """Chuyển đổi 1 mục bối cảnh (thường là Tình huống phản ứng) thành Thẻ Battlecard trong Bàn Gọi."""
    item = context_service.get_item(body.item_id)
    if not item:
        raise HTTPException(status_code=404, detail="Không tìm thấy mục bối cảnh để đồng bộ.")

    cards = await load_battlecards()
    bc_id = f"ctx_{item.id[-8:]}"
    bullets = [
        line.lstrip("-•*★ ").strip()
        for line in (item.content or "").splitlines()
        if line.strip()
    ][:4]
    if not bullets:
        bullets = [item.title]

    keywords = list(item.tags)
    if not keywords:
        # Tách cụm sau dấu ':' làm từ khóa nếu tiêu đề có dạng 'Phản ứng: ...'
        raw_kw = item.title.split(":", 1)[-1].strip()
        keywords = [w.strip() for w in raw_kw.split("/") if w.strip()] or [item.title[:40]]

    next_question = next(
        (line for line in reversed(bullets) if "?" in line),
        "Dạ anh/chị đang quan tâm điểm nào nhất để em gửi đúng tài liệu chi tiết ạ?",
    )

    color_map = {
        "offers": "emerald",
        "scripts": "blue",
        "objections": "amber",
        "general": "violet",
    }
    new_card_dict = {
        "id": bc_id,
        "title": item.title[:80],
        "color": color_map.get(item.category, "amber"),
        "keywords": keywords[:12],
        "bullet_points": bullets[:5],
        "next_question": next_question[:240],
    }

    updated_list = [c for c in cards if c.get("id") != bc_id]
    updated_list.append(new_card_dict)
    validated = validate_battlecards(updated_list)
    saved = await save_battlecards(validated)
    ml_service.train_intent_model(saved)

    return {
        "ok": True,
        "battlecard": new_card_dict,
        "total_battlecards": len(saved),
        "message": f"Đã đồng bộ '{item.title}' thành Thẻ Battlecard và huấn luyện lại ML Intent.",
    }
