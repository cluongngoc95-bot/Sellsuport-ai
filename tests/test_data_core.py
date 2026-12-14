from __future__ import annotations

import asyncio
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import openpyxl
import pytest

BACKEND_DIR = Path(__file__).resolve().parents[1] / "backend"
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app.db.models import DataCoreValidationError
from app.db.sqlite_manager import SQLiteManager
from app.routers import leads as leads_router
from app.services import excel_service as excel_service_module
from app.services.excel_service import ExcelLeadService, ExcelValidationError
from app.services.excel_sync_service import ExcelSyncService


def _make_workbook(path: Path, rows: int = 1) -> None:
    workbook = openpyxl.Workbook()
    sheet = workbook.active
    sheet.append(["ID", "Ten_Khach", "Cong_Ty", "SDT", "Trang_Thai_Goi", "Ghi_Chu_Chi_Tiet"])
    for index in range(rows):
        sheet.append(
            [f"L{index + 1:04d}", f"Khách {index + 1}", "Công ty thử nghiệm", f"0550000{index:04d}", "Chưa gọi", ""]
        )
    workbook.save(path)
    workbook.close()


def _isolated_service(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> tuple[ExcelLeadService, SQLiteManager, ExcelSyncService]:
    manager = SQLiteManager(tmp_path / "telesale_core_test.db")
    sync_service = ExcelSyncService(manager)
    monkeypatch.setattr(ExcelLeadService, "_sync_service", staticmethod(lambda: sync_service))
    monkeypatch.setattr("app.services.excel_sync_service.CUSTOMERS_DIR", tmp_path)
    monkeypatch.setattr("app.services.excel_sync_service.BACKUPS_DIR", tmp_path / "backups")
    monkeypatch.setattr(excel_service_module, "CUSTOMERS_DIR", tmp_path)
    monkeypatch.setattr(excel_service_module, "BACKUPS_DIR", tmp_path / "backups")
    return ExcelLeadService(), manager, sync_service


def test_xlsx_import_maps_headers_and_deduplicates_phone(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    source = tmp_path / "customers.xlsx"
    _make_workbook(source, rows=2)
    workbook = openpyxl.load_workbook(source)
    workbook.active.cell(row=3, column=4).value = "05500000000"
    workbook.active.cell(row=2, column=4).value = "05500000000"
    workbook.save(source)
    workbook.close()

    service, manager, _sync = _isolated_service(tmp_path, monkeypatch)
    loaded = service.load_local_file(str(source))

    assert loaded["total"] == 1
    assert loaded["page"] == 1
    assert loaded["column_mapping"]["SDT"] == "SDT"
    assert manager.get_sync_state(source) is not None
    assert manager.list_leads(source).total == 1


def test_twenty_concurrent_sqlite_updates_are_serialized(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    source = tmp_path / "parallel.xlsx"
    _make_workbook(source)
    service, manager, _sync = _isolated_service(tmp_path, monkeypatch)
    service.load_local_file(str(source))

    def update(index: int) -> dict[str, object]:
        result = service.patch_lead("L0001", {"Ghi_Chu_Chi_Tiet": f"cập nhật {index}"})
        return result["lead"]

    with ThreadPoolExecutor(max_workers=20) as pool:
        results = list(pool.map(update, range(20)))

    assert len(results) == 20
    assert manager.list_leads(source).total == 1
    manager.initialize()
    with manager._lock:
        count = manager._connection().execute(
            "SELECT COUNT(*) FROM call_logs WHERE lead_key = ?",
            (manager._connection().execute("SELECT lead_key FROM leads WHERE file_path=?", (str(source.resolve()),)).fetchone()[0],),
        ).fetchone()[0]
    assert count == 20


def test_export_writes_sqlite_change_and_creates_backup(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    source = tmp_path / "export.xlsx"
    _make_workbook(source)
    service, _manager, sync_service = _isolated_service(tmp_path, monkeypatch)
    service.load_local_file(str(source))
    service.patch_lead("L0001", {"Ghi_Chu_Chi_Tiet": "Đã đồng ý gọi lại"})

    result = asyncio.run(sync_service.sync_to_excel(source))

    exported = openpyxl.load_workbook(source, data_only=True)
    assert exported.active.cell(row=2, column=6).value == "Đã đồng ý gọi lại"
    exported.close()
    assert result["ok"] is True
    assert result["backup_created"]
    assert Path(result["backup_created"]).is_file()


def test_path_traversal_and_missing_required_headers_are_rejected(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    service, _manager, sync_service = _isolated_service(tmp_path, monkeypatch)
    traversal = excel_service_module.DATA_DIR / "customers" / "../../etc/passwd.xlsx"
    with pytest.raises(ExcelValidationError):
        service.load_local_file(str(traversal))

    invalid = tmp_path / "missing_phone.xlsx"
    workbook = openpyxl.Workbook()
    workbook.active.append(["Ten_Khach", "Cong_Ty"])
    workbook.active.append(["Khách thử", "Công ty thử"])
    workbook.save(invalid)
    workbook.close()
    with pytest.raises(DataCoreValidationError):
        service.load_local_file(str(invalid))


def test_lead_pagination_search_and_status_filter_use_sqlite(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    source = tmp_path / "pages.xlsx"
    _make_workbook(source, rows=3)
    service, _manager, _sync = _isolated_service(tmp_path, monkeypatch)
    service.load_local_file(str(source))
    service.patch_lead("L0002", {"Trang_Thai_Goi": "Quan tâm/Hẹn demo"})

    page = service.get_leads(page=2, page_size=1)
    filtered = service.get_leads(page=1, page_size=5, search="Khách 2", status_filter="Quan tâm/Hẹn demo")

    assert page["total"] == 3
    assert page["page"] == 2
    assert page["page_size"] == 1
    assert len(page["leads"]) == 1
    assert filtered["total"] == 1
    assert filtered["leads"][0]["ID"] == "L0002"


def test_get_leads_api_accepts_pagination_search_and_status_filter(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    source = tmp_path / "api_pages.xlsx"
    _make_workbook(source, rows=3)
    service, _manager, _sync = _isolated_service(tmp_path, monkeypatch)
    service.load_local_file(str(source))
    service.patch_lead("L0002", {"Trang_Thai_Goi": "Quan tâm/Hẹn demo"})
    monkeypatch.setattr(leads_router, "excel_service", service)

    body = asyncio.run(
        leads_router.get_leads(
            page=1,
            page_size=5,
            search="Khách 2",
            status_filter="Quan tâm/Hẹn demo",
        )
    )

    assert body["total"] == 1
    assert body["page"] == 1
    assert body["page_size"] == 5
    assert body["leads"][0]["ID"] == "L0002"
