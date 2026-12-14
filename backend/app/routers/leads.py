from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, File, HTTPException, Query, Request, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel, ConfigDict
from app.db.models import DataCoreValidationError, ExcelSyncConflictError

from app.routers.data_hub import verify_local_request
from app.services.excel_service import (
    ExcelFileNotFoundError,
    ExcelLockedError,
    ExcelValidationError,
    LeadNotFoundError,
    excel_service,
)
from app.services.excel_sync_service import excel_sync_service

router = APIRouter(dependencies=[Depends(verify_local_request)])


class LeadPatchPayload(BaseModel):
    """Flexible PATCH payload supporting tracking fields and dynamic columns."""

    model_config = ConfigDict(extra="allow")

    Trang_Thai_Goi: str | None = None
    So_Lan_Goi: int | None = None
    Lan_Goi_Cuoi: str | None = None
    Ghi_Chu_Chi_Tiet: str | None = None
    increment_call_count: bool = False


def _handle_service_error(exc: Exception) -> HTTPException:
    if isinstance(exc, ExcelLockedError):
        return HTTPException(status_code=423, detail=str(exc))
    if isinstance(exc, (ExcelFileNotFoundError, LeadNotFoundError)):
        return HTTPException(status_code=404, detail=str(exc))
    if isinstance(exc, ExcelValidationError):
        return HTTPException(status_code=400, detail=str(exc))
    if isinstance(exc, DataCoreValidationError):
        return HTTPException(
            status_code=422,
            detail={"code": exc.code, "message": str(exc), "details": exc.details},
        )
    if isinstance(exc, ExcelSyncConflictError):
        return HTTPException(status_code=409, detail=str(exc))
    return HTTPException(status_code=500, detail=f"Lỗi xử lý Excel: {exc}")


@router.get("/api/leads")
async def get_leads(
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=5000, ge=1, le=5000),
    search: str = Query(default="", max_length=200),
    status_filter: str = Query(default="", max_length=100),
) -> dict[str, Any]:
    """Return a bounded page from SQLite, with optional text and call-status filters."""
    try:
        return excel_service.get_leads(
            page=page,
            page_size=page_size,
            search=search,
            status_filter=status_filter,
        )
    except Exception as exc:
        raise _handle_service_error(exc) from exc


@router.post("/api/leads/load")
async def load_leads(request: Request) -> dict[str, Any]:
    """Load leads from either a local .xlsx path or an uploaded .xlsx file."""
    content_type = request.headers.get("content-type", "").lower()

    try:
        if "application/json" in content_type:
            body = await request.json()
            if not isinstance(body, dict) or not body.get("file_path"):
                raise ExcelValidationError(
                    "Vui lòng cung cấp 'file_path' trong JSON hoặc upload file .xlsx."
                )
            return excel_service.load_local_file(str(body["file_path"]))

        if "multipart/form-data" in content_type or "application/x-www-form-urlencoded" in content_type:
            form = await request.form()
            uploaded = form.get("file")
            if uploaded is not None and hasattr(uploaded, "read"):
                filename = getattr(uploaded, "filename", None) or "uploaded.xlsx"
                raw_bytes = await uploaded.read()
                return excel_service.save_uploaded_file(filename, raw_bytes)

            file_path = form.get("file_path")
            if isinstance(file_path, str) and file_path.strip():
                return excel_service.load_local_file(file_path)

            raise ExcelValidationError(
                "Vui lòng chọn file .xlsx để upload hoặc nhập đường dẫn file local."
            )

        raise ExcelValidationError(
            "Định dạng request không hợp lệ. Gửi JSON {'file_path': ...} hoặc multipart/form-data với field 'file'."
        )
    except HTTPException:
        raise
    except Exception as exc:
        raise _handle_service_error(exc) from exc


@router.post("/api/leads/upload")
async def upload_leads(file: UploadFile = File(...)) -> dict[str, Any]:
    """Upload a .xlsx file and save it as data/active_leads.xlsx."""
    try:
        content = await file.read()
        filename = file.filename or "uploaded.xlsx"
        return excel_service.save_uploaded_file(filename, content)
    except Exception as exc:
        raise _handle_service_error(exc) from exc


@router.get("/api/leads/export")
async def export_leads() -> FileResponse:
    """Synchronize SQLite changes into a backed-up workbook, then download it."""
    try:
        active_path = excel_service.get_active_file_path()
        await excel_sync_service.sync_to_excel(active_path)
        return FileResponse(
            path=str(active_path),
            filename=active_path.name,
            media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        )
    except Exception as exc:
        raise _handle_service_error(exc) from exc


@router.patch("/api/leads/{lead_ref}")
async def update_lead(lead_ref: str, payload: LeadPatchPayload) -> dict[str, Any]:
    """Update a lead row by Excel row_index (e.g. 2) or ID (e.g. L001) and sync to .xlsx."""
    try:
        raw_data = payload.model_dump(exclude_unset=True)
        increment_call_count = bool(raw_data.pop("increment_call_count", False))
        return excel_service.patch_lead(
            lead_ref=lead_ref,
            updates=raw_data,
            increment_call_count=increment_call_count,
        )
    except Exception as exc:
        raise _handle_service_error(exc) from exc
