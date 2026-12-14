"""FastAPI Router for Unified Data Hub (/api/hub/*) and Async MST Enrichment (/api/enrichment/*)."""

from __future__ import annotations

import io
from pathlib import Path
from typing import Any
from urllib.parse import quote, urlparse

import openpyxl
from fastapi import APIRouter, Depends, File, Header, HTTPException, Query, UploadFile, WebSocket
from fastapi.responses import FileResponse, StreamingResponse
from pydantic import BaseModel
from starlette.requests import HTTPConnection
from app.db.models import DataCoreValidationError, ExcelSyncConflictError

from app.services.excel_service import (
    ExcelFileNotFoundError,
    ExcelLockedError,
    ExcelValidationError,
    excel_service,
)
from app.services.excel_sync_service import excel_sync_service
from app.services.mst_enrichment_service import mst_enrichment_service
from app.services.unified_data_hub import get_file_lock, unified_data_hub

from app.core.security import verify_local_request, verify_local_websocket

ALLOWED_LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1", "[::1]", "testserver", "testclient"}


router = APIRouter(dependencies=[Depends(verify_local_request)])


class HubSelectRequest(BaseModel):
    file_path: str


class EnrichmentStartRequest(BaseModel):
    file_path: str = ""
    mst_column: str = "auto"
    province_filter: str = "Hà Nội"
    only_active: bool = True
    overwrite_mode: str = "append_red"
    save_in_place: bool = True
    output_path: str = ""
    enrich_industry: bool = True
    industry_use_ai: bool = True


class ExportFilteredRequest(BaseModel):
    row_indices: list[int] | None = None
    filename: str = ""


def _map_hub_exception(exc: Exception) -> HTTPException:
    if isinstance(exc, ExcelLockedError):
        return HTTPException(status_code=423, detail=str(exc))
    if isinstance(exc, (FileNotFoundError, ExcelFileNotFoundError)):
        return HTTPException(status_code=404, detail=str(exc))
    if isinstance(exc, DataCoreValidationError):
        return HTTPException(
            status_code=422,
            detail={"code": exc.code, "message": str(exc), "details": exc.details},
        )
    if isinstance(exc, ExcelSyncConflictError):
        return HTTPException(status_code=409, detail=str(exc))
    if isinstance(exc, (ValueError, ExcelValidationError)):
        return HTTPException(status_code=400, detail=str(exc))
    if isinstance(exc, RuntimeError):
        return HTTPException(status_code=409, detail=str(exc))
    return HTTPException(status_code=500, detail=f"Lỗi Data Hub: {exc}")


@router.get("/api/hub/files")
async def list_hub_files() -> dict[str, Any]:
    """List available Excel files in Data_KH (plus Copilot/Automation folders) and current active file."""
    try:
        active_path = None
        try:
            active_path = excel_service.get_active_file_path()
        except Exception:
            active_path = None
        return unified_data_hub.list_hub_files(active_path=active_path)
    except Exception as exc:
        raise _map_hub_exception(exc) from exc


@router.post("/api/hub/upload")
async def upload_hub_file(file: UploadFile = File(...)) -> dict[str, Any]:
    """Upload a new .xlsx file into Data_KH/ and activate it immediately for both Hub and Copilot."""
    try:
        content = await file.read()
        filename = file.filename or "uploaded.xlsx"
        saved_path = unified_data_hub.save_upload_to_data_kh(filename, content)
        loaded = excel_service.load_local_file(str(saved_path))
        return {
            "ok": True,
            "active_file": saved_path.name,
            "active_path": str(saved_path),
            "headers": loaded["headers"],
            "row_count": loaded["count"],
            "column_mapping": loaded.get("column_mapping", {}),
        }
    except Exception as exc:
        raise _map_hub_exception(exc) from exc


@router.post("/api/hub/select")
async def select_hub_file(req: HubSelectRequest) -> dict[str, Any]:
    """Select an Excel file as the unified active source and synchronize Copilot Leads immediately."""
    try:
        raw_req = (req.file_path or "").strip()
        enr_out = str(mst_enrichment_service.get_status().get("output_file") or "").strip()
        if raw_req and enr_out and Path(raw_req).expanduser().resolve() == Path(enr_out).resolve() and Path(enr_out).is_file():
            resolved = Path(enr_out).resolve()
        else:
            resolved = unified_data_hub.resolve_hub_file(raw_req)
        loaded = excel_service.load_local_file(str(resolved))
        return {
            "ok": True,
            "active_file": resolved.name,
            "active_path": str(resolved),
            "headers": loaded["headers"],
            "row_count": loaded["count"],
            "column_mapping": loaded.get("column_mapping", {}),
            "preview_rows": loaded["leads"][:50],
        }
    except Exception as exc:
        raise _map_hub_exception(exc) from exc


@router.get("/api/hub/preview")
async def preview_hub_file(
    limit: int = Query(0, ge=0, le=50000),
) -> dict[str, Any]:
    """Return normalized preview rows and auto-detected column mapping for the active Excel file.
    limit=0 returns all rows in the workbook.
    """
    try:
        data = excel_service.get_leads(page=1, page_size=5000)
        leads_list = data["leads"] if limit == 0 else data["leads"][:limit]
        return {
            "active_file": data["file"],
            "active_path": data["file_path"],
            "headers": data["headers"],
            "column_mapping": data.get("column_mapping", {}),
            "rows": leads_list,
            "total": data["count"],
        }
    except Exception as exc:
        raise _map_hub_exception(exc) from exc


@router.get("/api/hub/export")
async def export_hub_file(file_path: str | None = Query(default=None)) -> FileResponse:
    """Download the active Data Hub or MST output .xlsx file (for Save-As location picker)."""
    try:
        target: Path | None = None
        if file_path and file_path.strip():
            requested = Path(file_path.strip()).expanduser().resolve()
            enr_out = str(mst_enrichment_service.get_status().get("output_file") or "").strip()
            if enr_out and Path(enr_out).resolve() == requested and requested.is_file():
                target = requested
            else:
                target = unified_data_hub.resolve_hub_file(file_path.strip())
        else:
            target = excel_service.get_active_file_path()
        sync_state = excel_sync_service.manager.get_sync_state(target)
        if sync_state is not None and sync_state.dirty:
            await excel_sync_service.sync_to_excel(target)
        return FileResponse(
            path=str(target),
            filename=target.name,
            media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        )
    except Exception as exc:
        raise _map_hub_exception(exc) from exc


@router.post("/api/hub/export-filtered")
async def export_filtered_hub_file(req: ExportFilteredRequest) -> StreamingResponse:
    """Export active Excel workbook (all rows or filtered row_indices) as .xlsx preserving styles."""
    try:
        active_path = excel_service.get_active_file_path()
        sync_state = excel_sync_service.manager.get_sync_state(active_path)
        if sync_state is not None and sync_state.dirty:
            await excel_sync_service.sync_to_excel(active_path)
        keep_rows = set(req.row_indices) if req.row_indices is not None else None

        with get_file_lock(active_path):
            wb = openpyxl.load_workbook(active_path, data_only=False, rich_text=True)
            try:
                ws = wb.active
                if keep_rows is not None:
                    # Xóa từ dưới lên để không lệch chỉ số dòng Excel (row 1 là header)
                    for r_idx in range(ws.max_row, 1, -1):
                        if r_idx not in keep_rows:
                            ws.delete_rows(r_idx, 1)
                buf = io.BytesIO()
                wb.save(buf)
                buf.seek(0)
            finally:
                wb.close()

        raw_name = (req.filename or "").strip() or f"{active_path.stem}_ket_qua.xlsx"
        if not raw_name.lower().endswith(".xlsx"):
            raw_name += ".xlsx"
        safe_name = Path(raw_name).name
        encoded = quote(safe_name)
        return StreamingResponse(
            buf,
            media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            headers={
                "Content-Disposition": f"attachment; filename=\"export.xlsx\"; filename*=UTF-8''{encoded}",
            },
        )
    except Exception as exc:
        raise _map_hub_exception(exc) from exc


@router.post("/api/enrichment/start")
async def start_mst_enrichment(
    req: EnrichmentStartRequest,
    x_gemini_api_key: str | None = Header(default=None, alias="X-Gemini-Api-Key"),
    x_groq_api_key: str | None = Header(default=None, alias="X-Groq-Api-Key"),
) -> dict[str, Any]:
    """Launch background VietQR MST enrichment job with CellRichText red additions."""
    try:
        return await mst_enrichment_service.start_job(
            file_path=req.file_path,
            mst_column=req.mst_column,
            province_filter=req.province_filter,
            only_active=req.only_active,
            overwrite_mode=req.overwrite_mode,
            save_in_place=req.save_in_place,
            output_path=req.output_path,
            enrich_industry=req.enrich_industry,
            industry_use_ai=req.industry_use_ai,
            gemini_api_key=x_gemini_api_key,
            groq_api_key=x_groq_api_key,
        )
    except Exception as exc:
        raise _map_hub_exception(exc) from exc


@router.get("/api/enrichment/status")
async def get_mst_enrichment_status() -> dict[str, Any]:
    """Return live progress and recent console logs of the MST enrichment job."""
    return mst_enrichment_service.get_status()


@router.post("/api/enrichment/cancel")
async def cancel_mst_enrichment() -> dict[str, Any]:
    """Cancel a running MST enrichment job cleanly without corrupting the workbook."""
    return mst_enrichment_service.cancel()
