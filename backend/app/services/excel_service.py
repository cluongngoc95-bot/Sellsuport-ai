from __future__ import annotations

import shutil
import threading
from copy import copy
from datetime import date, datetime
from pathlib import Path
from typing import Any

import openpyxl
from openpyxl.worksheet.worksheet import Worksheet

from app.core.security import MAX_XLSX_UPLOAD_BYTES, validate_xlsx_upload
from app.services.unified_data_hub import (
    build_column_mapping,
    enrich_row_with_canonical_fields,
    find_all_email_headers,
    find_all_phone_headers,
    get_file_lock,
)

REQUIRED_TRACKING_COLUMNS: tuple[str, ...] = (
    "Trang_Thai_Goi",
    "So_Lan_Goi",
    "Lan_Goi_Cuoi",
    "Ghi_Chu_Chi_Tiet",
)

BASE_DIR = Path(__file__).resolve().parents[3]
DATA_DIR = BASE_DIR / "data"
BACKUPS_DIR = DATA_DIR / "backups"
CUSTOMERS_DIR = DATA_DIR / "customers"
DEFAULT_SAMPLE_FILE = DATA_DIR / "mock_customers.xlsx"
ACTIVE_UPLOADED_FILE = CUSTOMERS_DIR / "active_leads.xlsx"
MAX_UPLOAD_BYTES = MAX_XLSX_UPLOAD_BYTES
_FORBIDDEN_PATH_PARTS = {".ssh", ".gnupg", ".aws", ".kube", ".config", ".git", "vault"}


class ExcelLockedError(Exception):
    """Raised when the target .xlsx file is locked by another process."""


class ExcelFileNotFoundError(Exception):
    """Raised when the requested .xlsx file does not exist."""


class ExcelValidationError(Exception):
    """Raised when the file is invalid or not a .xlsx workbook."""


class LeadNotFoundError(Exception):
    """Raised when a target lead row cannot be found."""


class ExcelLeadService:
    """Thread-safe openpyxl-based reader/writer preserving Excel formatting and formulas."""

    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._current_file: Path | None = None
        self._has_backed_up_session: bool = False
        self._save_count: int = 0
        self._last_synced: str | None = None

    @staticmethod
    def _sync_service():
        # Lazy import avoids a module cycle: the sync service uses Excel helpers.
        from app.services.excel_sync_service import excel_sync_service

        return excel_sync_service

    def _now_iso(self) -> str:
        return datetime.now().strftime("%Y-%m-%d %H:%M:%S")

    def _ensure_active_file(self) -> Path:
        if self._current_file is None:
            if DEFAULT_SAMPLE_FILE.exists():
                self._current_file = DEFAULT_SAMPLE_FILE
            elif ACTIVE_UPLOADED_FILE.exists():
                self._current_file = ACTIVE_UPLOADED_FILE
            else:
                raise ExcelFileNotFoundError(
                    f"Không tìm thấy file Excel mặc định: {DEFAULT_SAMPLE_FILE}"
                )
        if not self._current_file.exists():
            raise ExcelFileNotFoundError(
                f"File Excel không tồn tại: {self._current_file}"
            )
        return self._current_file

    def get_active_file_path(self) -> Path:
        with self._lock:
            return self._ensure_active_file()

    def _create_backup(self, target_path: Path) -> str:
        BACKUPS_DIR.mkdir(parents=True, exist_ok=True)
        stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
        backup_path = BACKUPS_DIR / f"{target_path.stem}_{stamp}.xlsx"
        if backup_path.exists():
            micro_stamp = datetime.now().strftime("%Y%m%d_%H%M%S_%f")
            backup_path = BACKUPS_DIR / f"{target_path.stem}_{micro_stamp}.xlsx"
        shutil.copy2(target_path, backup_path)
        return str(backup_path)

    def _maybe_backup_before_write(self, target_path: Path) -> str | None:
        if not target_path.exists():
            return None
        should_backup = (not self._has_backed_up_session) or (
            self._save_count > 0 and self._save_count % 10 == 0
        )
        if not should_backup:
            return None
        backup_file = self._create_backup(target_path)
        self._has_backed_up_session = True
        return backup_file

    def _save_workbook(self, wb: openpyxl.Workbook, target_path: Path) -> str | None:
        backup_path = self._maybe_backup_before_write(target_path)
        try:
            wb.save(target_path)
        except PermissionError as exc:
            raise ExcelLockedError(
                f"Không thể lưu file '{target_path.name}' vì file đang được mở bởi Excel/LibreOffice hoặc bị khóa quyền ghi. Vui lòng đóng file và thử lại."
            ) from exc
        self._save_count += 1
        self._has_backed_up_session = True
        self._last_synced = self._now_iso()
        return backup_path

    def _extract_headers(self, ws: Worksheet) -> tuple[list[str], dict[str, int], int]:
        raw_headers: list[tuple[int, str]] = []
        last_non_empty_col = 0
        for col_idx in range(1, ws.max_column + 1):
            cell_val = ws.cell(row=1, column=col_idx).value
            if cell_val is not None and str(cell_val).strip() != "":
                last_non_empty_col = col_idx
                raw_headers.append((col_idx, str(cell_val).strip()))

        headers: list[str] = []
        header_map: dict[str, int] = {}
        for col_idx, name in raw_headers:
            unique_name = name
            suffix = 2
            while unique_name in header_map:
                unique_name = f"{name}_{suffix}"
                suffix += 1
            headers.append(unique_name)
            header_map[unique_name] = col_idx

        return headers, header_map, last_non_empty_col

    def _copy_header_style(self, ws: Worksheet, src_col: int, dst_col: int) -> None:
        if src_col < 1:
            return
        src_cell = ws.cell(row=1, column=src_col)
        dst_cell = ws.cell(row=1, column=dst_col)
        if src_cell.has_style:
            dst_cell.font = copy(src_cell.font)
            dst_cell.fill = copy(src_cell.fill)
            dst_cell.border = copy(src_cell.border)
            dst_cell.alignment = copy(src_cell.alignment)
            dst_cell.number_format = src_cell.number_format

    def _ensure_required_columns(
        self, wb: openpyxl.Workbook, ws: Worksheet, target_path: Path
    ) -> tuple[list[str], dict[str, int]]:
        headers, header_map, last_col = self._extract_headers(ws)
        missing = [col for col in REQUIRED_TRACKING_COLUMNS if col not in header_map]
        if not missing:
            return headers, header_map

        next_col = last_col + 1 if last_col > 0 else 1
        style_src_col = last_col if last_col > 0 else 0
        for col_name in missing:
            cell = ws.cell(row=1, column=next_col)
            cell.value = col_name
            self._copy_header_style(ws, style_src_col, next_col)
            headers.append(col_name)
            header_map[col_name] = next_col
            next_col += 1

        self._save_workbook(wb, target_path)
        return headers, header_map

    def _normalize_cell_value(self, header: str, raw_value: Any) -> str | int | float:
        if header == "So_Lan_Goi":
            if raw_value is None or str(raw_value).strip() == "":
                return 0
            try:
                return int(float(raw_value))
            except (TypeError, ValueError):
                return 0

        if raw_value is None:
            return ""

        if header == "SDT":
            if isinstance(raw_value, float) and raw_value.is_integer():
                return str(int(raw_value))
            return str(raw_value).strip()

        if isinstance(raw_value, bool):
            return "TRUE" if raw_value else "FALSE"

        if isinstance(raw_value, datetime):
            return raw_value.strftime("%Y-%m-%d %H:%M")

        if isinstance(raw_value, date):
            return raw_value.strftime("%Y-%m-%d")

        if isinstance(raw_value, int):
            return raw_value

        if isinstance(raw_value, float):
            return int(raw_value) if raw_value.is_integer() else raw_value

        return str(raw_value)

    def _read_row_dict(
        self,
        ws_formulas: Worksheet,
        ws_values: Worksheet | None,
        row_idx: int,
        headers: list[str],
        header_map: dict[str, int],
    ) -> dict[str, Any] | None:
        has_any_content = False
        row_data: dict[str, Any] = {"row_index": row_idx}

        for header in headers:
            col_idx = header_map[header]
            val = ws_values.cell(row=row_idx, column=col_idx).value if ws_values else None
            if val is None:
                val = ws_formulas.cell(row=row_idx, column=col_idx).value
            if val is not None and str(val).strip() != "":
                has_any_content = True
            row_data[header] = self._normalize_cell_value(header, val)

        if not has_any_content:
            return None

        if not row_data.get("ID"):
            row_data["ID"] = f"ROW_{row_idx}"

        return row_data

    def _read_workbook_payload(self, target_path: Path) -> dict[str, Any]:
        with get_file_lock(target_path):
            sync_service = self._sync_service()
            existing_state = sync_service.manager.get_sync_state(target_path)
            current_hash = sync_service.file_hash(target_path)
            if (
                existing_state is not None
                and existing_state.dirty
                and existing_state.source_file_hash != current_hash
            ):
                from app.db.models import ExcelSyncConflictError

                raise ExcelSyncConflictError(
                    "File Excel đã đổi sau khi có cập nhật chưa xuất. Xuất dữ liệu SQLite hoặc xử lý xung đột trước khi nạp lại."
                )
            try:
                wb_formulas = openpyxl.load_workbook(target_path, data_only=False)
            except PermissionError as exc:
                raise ExcelLockedError(
                    f"Không thể đọc file '{target_path.name}' vì file đang bị khóa quyền truy cập."
                ) from exc
            except Exception as exc:
                raise ExcelValidationError(
                    f"File '{target_path.name}' không hợp lệ hoặc bị hỏng định dạng .xlsx: {exc}"
                ) from exc

            try:
                ws_formulas = wb_formulas.active
                source_headers, _source_header_map, _source_last_col = self._extract_headers(ws_formulas)
                self._sync_service().validate_required_columns(source_headers)
                headers, header_map = self._ensure_required_columns(
                    wb_formulas, ws_formulas, target_path
                )
                col_mapping = build_column_mapping(headers)
                phone_headers = find_all_phone_headers(headers)
                email_headers = find_all_email_headers(headers)

                wb_values = openpyxl.load_workbook(target_path, data_only=True)
                try:
                    ws_values = wb_values.active
                    leads: list[dict[str, Any]] = []
                    for row_idx in range(2, ws_formulas.max_row + 1):
                        lead = self._read_row_dict(
                            ws_formulas, ws_values, row_idx, headers, header_map
                        )
                        if lead is not None:
                            enrich_row_with_canonical_fields(
                                lead, headers, col_mapping, phone_headers, email_headers
                            )
                            leads.append(lead)
                finally:
                    wb_values.close()
            finally:
                wb_formulas.close()

            if self._last_synced is None:
                self._last_synced = self._now_iso()

            import_meta: dict[str, Any] = {"imported": len(leads), "duplicates": 0}
            raw_payload = {
                "headers": headers,
                "leads": leads,
                "file": target_path.name,
                "file_path": str(target_path),
                "last_synced": self._last_synced,
                "count": len(leads),
                "column_mapping": col_mapping,
            }
            current_hash = sync_service.file_hash(target_path)
            sync_state = sync_service.manager.get_sync_state(target_path)
            if sync_state is None or sync_state.source_file_hash != current_hash:
                import_meta = sync_service.index_payload(target_path, raw_payload)
                raw_payload.update(import_meta)
            return sync_service.page(target_path) | {
                "uploaded_filename": raw_payload.get("uploaded_filename"),
                "imported": import_meta.get("imported", len(leads)),
                "duplicates_skipped": import_meta.get("duplicates", 0),
            }

    def get_leads(
        self,
        *,
        page: int = 1,
        page_size: int = 5000,
        search: str = "",
        status_filter: str = "",
    ) -> dict[str, Any]:
        with self._lock:
            target_path = self._ensure_active_file()
            sync_service = self._sync_service()
            state = sync_service.manager.get_sync_state(target_path)
            current_hash = sync_service.file_hash(target_path)
            if state is not None and state.dirty and state.source_file_hash != current_hash:
                from app.db.models import ExcelSyncConflictError

                raise ExcelSyncConflictError(
                    "File Excel đã đổi trong khi Data Core còn thay đổi chưa xuất."
                )
            if state is None or state.source_file_hash != current_hash:
                self._read_workbook_payload(target_path)
            result = sync_service.page(
                target_path,
                page=page,
                page_size=page_size,
                search=search,
                status_filter=status_filter,
            )
            result["last_synced"] = self._last_synced or result["last_synced"]
            return result

    @staticmethod
    def _validate_safe_local_xlsx_path(candidate: Path) -> None:
        resolved = candidate.resolve()
        if any(part.lower() in _FORBIDDEN_PATH_PARTS for part in resolved.parts):
            raise ExcelValidationError("Từ chối truy cập đường dẫn thư mục nhạy cảm.")
        allowed_roots = (CUSTOMERS_DIR.resolve(), BACKUPS_DIR.resolve())
        is_demo = resolved == DEFAULT_SAMPLE_FILE.resolve()
        if not is_demo and not any(resolved.is_relative_to(root) for root in allowed_roots):
            raise ExcelValidationError(
                "Đường dẫn file .xlsx phải nằm trong data/customers/ hoặc data/backups/."
            )

    def load_local_file(self, file_path_str: str) -> dict[str, Any]:
        raw = file_path_str.strip().strip('"').strip("'")
        if not raw:
            raise ExcelValidationError("Đường dẫn file .xlsx không được để trống.")

        candidate = Path(raw).expanduser()
        if not candidate.is_absolute():
            candidate = (BASE_DIR / candidate).resolve()
        else:
            candidate = candidate.resolve()

        self._validate_safe_local_xlsx_path(candidate)

        if not candidate.exists() or not candidate.is_file():
            raise ExcelFileNotFoundError(
                f"Không tìm thấy file Excel tại đường dẫn: {candidate}"
            )
        if candidate.suffix.lower() != ".xlsx":
            raise ExcelValidationError("Chỉ hỗ trợ định dạng file .xlsx.")

        with self._lock:
            self._current_file = candidate
            self._has_backed_up_session = False
            self._save_count = 0
            self._last_synced = self._now_iso()
            return self._read_workbook_payload(candidate)

    def save_uploaded_file(self, original_filename: str, content: bytes) -> dict[str, Any]:
        try:
            safe_filename = validate_xlsx_upload(original_filename, content, max_bytes=MAX_UPLOAD_BYTES)
        except ValueError as exc:
            raise ExcelValidationError(str(exc)) from exc

        with self._lock:
            with get_file_lock(ACTIVE_UPLOADED_FILE):
                CUSTOMERS_DIR.mkdir(parents=True, exist_ok=True)
                if self._current_file and self._current_file.exists():
                    self._create_backup(self._current_file)
                elif ACTIVE_UPLOADED_FILE.exists():
                    self._create_backup(ACTIVE_UPLOADED_FILE)

                try:
                    ACTIVE_UPLOADED_FILE.write_bytes(content)
                except PermissionError as exc:
                    raise ExcelLockedError(
                        f"Không thể ghi đè '{ACTIVE_UPLOADED_FILE.name}' vì file đang được mở bởi Excel/LibreOffice."
                    ) from exc

                self._current_file = ACTIVE_UPLOADED_FILE
                self._has_backed_up_session = False
                self._save_count = 0
                self._last_synced = self._now_iso()
                payload = self._read_workbook_payload(ACTIVE_UPLOADED_FILE)
                payload["uploaded_filename"] = safe_filename
                return payload

    def patch_lead(
        self,
        lead_ref: str,
        updates: dict[str, Any],
        increment_call_count: bool = False,
    ) -> dict[str, Any]:
        with self._lock:
            target_path = self._ensure_active_file()
            sync_service = self._sync_service()
            state = sync_service.manager.get_sync_state(target_path)
            if state is None:
                self._read_workbook_payload(target_path)
            updated_lead = sync_service.manager.update_lead(
                target_path,
                lead_ref,
                updates,
                increment_call_count=increment_call_count,
            )
            if updated_lead is None:
                raise LeadNotFoundError(f"Không tìm thấy khách hàng '{lead_ref}' trong Data Core.")
            state = sync_service.manager.get_sync_state(target_path)
            return {
                "lead": updated_lead,
                "saved": True,
                "file": target_path.name,
                "last_synced": state.last_synced if state else self._last_synced,
                "backup_created": None,
                "sync_pending": True,
            }


excel_service = ExcelLeadService()
