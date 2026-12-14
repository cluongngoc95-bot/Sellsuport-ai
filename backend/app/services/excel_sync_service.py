"""Safe, explicit Excel-to-SQLite import and SQLite-to-Excel export."""

from __future__ import annotations

import asyncio
import hashlib
import os
import tempfile
import threading
from pathlib import Path
from typing import Any

import openpyxl

from app.db.models import DataCoreValidationError, ExcelSyncConflictError
from app.db.sqlite_manager import SQLiteManager, sqlite_manager
from app.services.excel_service import BACKUPS_DIR, ExcelLockedError, ExcelValidationError
from app.services.unified_data_hub import build_column_mapping, create_workbook_backup, get_file_lock

DATA_DIR = Path(__file__).resolve().parents[3] / "data"
CUSTOMERS_DIR = DATA_DIR / "customers"
DEMO_FILE = DATA_DIR / "mock_customers.xlsx"


class ExcelSyncService:
    def __init__(self, manager: SQLiteManager = sqlite_manager) -> None:
        self.manager = manager
        self._lock_guard = threading.Lock()
        self._async_locks: dict[tuple[int, str], asyncio.Lock] = {}

    @staticmethod
    def file_hash(path: str | Path) -> str:
        digest = hashlib.sha256()
        target = Path(path)
        try:
            with target.open("rb") as source:
                for chunk in iter(lambda: source.read(1024 * 1024), b""):
                    digest.update(chunk)
        except PermissionError as exc:
            raise ExcelLockedError(f"Không thể đọc '{target.name}' vì file đang bị khóa quyền.") from exc
        return digest.hexdigest()

    @staticmethod
    def validate_required_columns(headers: list[str]) -> dict[str, str]:
        mapping = build_column_mapping(headers)
        missing: list[str] = []
        if not mapping.get("SDT"):
            missing.append("SDT (Số điện thoại)")
        if not mapping.get("Ten_Khach") and not mapping.get("Cong_Ty"):
            missing.append("Ten_Khach hoặc Cong_Ty")
        if missing:
            raise DataCoreValidationError(
                "File Excel thiếu cột bắt buộc để nhận diện khách hàng.",
                code="missing_required_columns",
                details={"missing": missing, "available_headers": headers},
            )
        return mapping

    def index_payload(self, path: str | Path, payload: dict[str, Any]) -> dict[str, Any]:
        target = Path(path).resolve()
        headers = list(payload.get("headers") or [])
        mapping = self.validate_required_columns(headers)
        source_hash = self.file_hash(target)
        result = self.manager.replace_file_rows(
            target,
            source_hash,
            headers,
            mapping,
            list(payload.get("leads") or []),
        )
        return {"source_file_hash": source_hash, **result}

    def page(
        self,
        path: str | Path,
        *,
        page: int = 1,
        page_size: int = 5000,
        search: str = "",
        status_filter: str = "",
    ) -> dict[str, Any]:
        state = self.manager.get_sync_state(path)
        if state is None:
            raise ExcelValidationError("File Excel chưa được nạp vào Data Core.")
        result = self.manager.list_leads(
            path,
            page=page,
            page_size=page_size,
            search=search,
            status_filter=status_filter,
        )
        return {
            "headers": state.headers,
            "column_mapping": state.column_mapping,
            "leads": result.leads,
            "file": Path(path).name,
            "file_path": str(Path(path).resolve()),
            "last_synced": state.last_synced,
            "count": result.total,
            "total": result.total,
            "page": result.page,
            "page_size": result.page_size,
            "pages": (result.total + result.page_size - 1) // result.page_size,
            "search": search,
            "status_filter": status_filter,
            "source_file_hash": state.source_file_hash,
        }

    @staticmethod
    def _ensure_export_path(path: Path) -> None:
        resolved = path.resolve()
        allowed = resolved.is_relative_to(CUSTOMERS_DIR.resolve()) or resolved == DEMO_FILE.resolve()
        if not allowed or resolved.suffix.lower() != ".xlsx":
            raise ExcelValidationError(
                "Chỉ cho phép đồng bộ Excel trong data/customers/ hoặc file mẫu data/mock_customers.xlsx."
            )

    def _get_async_lock(self, path: Path) -> asyncio.Lock:
        loop = asyncio.get_running_loop()
        key = (id(loop), str(path.resolve()))
        with self._lock_guard:
            lock = self._async_locks.get(key)
            if lock is None:
                lock = asyncio.Lock()
                self._async_locks[key] = lock
            return lock

    async def sync_to_excel(self, path: str | Path) -> dict[str, Any]:
        target = Path(path).resolve()
        self._ensure_export_path(target)
        lock = self._get_async_lock(target)
        async with lock:
            # Export is an explicit user action. Keep it serialized in the
            # request loop so this asyncio lock also protects callers that
            # share the same event loop and target workbook.
            return self._sync_to_excel_sync(target)

    def _sync_to_excel_sync(self, target: Path) -> dict[str, Any]:
        if not target.exists():
            raise FileNotFoundError(f"Không tìm thấy file Excel: {target.name}")
        state = self.manager.get_sync_state(target)
        if state is None:
            raise ExcelValidationError("File Excel chưa được nạp vào Data Core.")
        actual_hash = self.file_hash(target)
        if actual_hash != state.source_file_hash:
            raise ExcelSyncConflictError(
                "File Excel đã được thay đổi bên ngoài sau lần nạp gần nhất. Hãy chọn/nạp lại file để tránh ghi đè dữ liệu mới."
            )
        rows = self.manager.rows_for_export(target)
        backup: str | None = None
        with get_file_lock(target):
            lock_markers = (
                target.with_name(f"~${target.name}"),
                target.with_name(f".~lock.{target.name}#"),
            )
            if any(marker.exists() for marker in lock_markers):
                raise ExcelLockedError(
                    f"File '{target.name}' đang mở trong Excel/LibreOffice. Hãy đóng file trước khi đồng bộ."
                )
            try:
                workbook = openpyxl.load_workbook(target, data_only=False)
            except PermissionError as exc:
                raise ExcelLockedError(f"Không thể mở '{target.name}' vì file đang bị khóa.") from exc
            except Exception as exc:
                raise ExcelValidationError(f"File '{target.name}' bị hỏng hoặc không hợp lệ: {exc}") from exc

            try:
                sheet = workbook.active
                header_to_column = {
                    str(sheet.cell(row=1, column=col).value).strip(): col
                    for col in range(1, sheet.max_column + 1)
                    if sheet.cell(row=1, column=col).value is not None
                }
                for record in rows:
                    row_index = int(record["row_index"])
                    for header, col_index in header_to_column.items():
                        cell = sheet.cell(row=row_index, column=col_index)
                        if cell.data_type == "f" or header not in record:
                            continue
                        value = record[header]
                        if value is None:
                            value = ""
                        if cell.value != value:
                            cell.value = value

                BACKUPS_DIR.mkdir(parents=True, exist_ok=True)
                backup = create_workbook_backup(target, BACKUPS_DIR)
                fd, tmp_name = tempfile.mkstemp(
                    prefix=f".{target.stem}_", suffix=".xlsx", dir=str(target.parent)
                )
                os.close(fd)
                tmp_path = Path(tmp_name)
                try:
                    workbook.save(tmp_path)
                    os.replace(tmp_path, target)
                finally:
                    tmp_path.unlink(missing_ok=True)
            except PermissionError as exc:
                raise ExcelLockedError(
                    f"Không thể ghi '{target.name}' vì file đang mở hoặc bị khóa quyền."
                ) from exc
            finally:
                workbook.close()

        new_hash = self.file_hash(target)
        self.manager.mark_synced(target, new_hash)
        return {
            "ok": True,
            "file": target.name,
            "file_path": str(target),
            "backup_created": backup,
            "source_file_hash": new_hash,
            "last_synced": self.manager.get_sync_state(target).last_synced,
        }


excel_sync_service = ExcelSyncService()
