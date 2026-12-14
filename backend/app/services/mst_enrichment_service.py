"""Async VietQR Tax Code (MST) Enrichment Service with rate-limiting, cancellation, and CellRichText red diffs."""

from __future__ import annotations

import asyncio
import secrets
import threading
import time
from datetime import datetime
from pathlib import Path
from typing import Any

import httpx
import openpyxl
from openpyxl.cell.rich_text import CellRichText, TextBlock
from openpyxl.cell.text import InlineFont

from app.services.excel_service import excel_service
from app.services.unified_data_hub import (
    CANONICAL_HEADER_CANDIDATES,
    DATA_KH_DIR,
    clean_tax_code,
    create_workbook_backup,
    get_file_lock,
    unified_data_hub,
)

VIETQR_BUSINESS_API_TEMPLATE = "https://api.vietqr.io/v2/business/{tax_code}"
ESGOO_MST_API_TEMPLATE = "https://esgoo.net/api-mst/{tax_code}.htm"
XINVOICE_GDT_API_TEMPLATE = "https://api.xinvoice.vn/gdt-api/tax-payer/{tax_code}"

BASE_ENRICH_COLUMNS: dict[str, str] = {
    "Tên công ty": "company_name",
    "Người đại diện": "representative",
    "Chức vụ": "position",
    "Tình trạng hoạt động": "status",
    "Số điện thoại": "phone",
}

INDUSTRY_ENRICH_COLUMNS: dict[str, str] = {
    "Lĩnh vực hoạt động": "business_sector",
    "Ngành nghề kinh doanh chính": "main_industry",
}

TARGET_ENRICH_COLUMNS: dict[str, str] = {
    **BASE_ENRICH_COLUMNS,
    **INDUSTRY_ENRICH_COLUMNS,
}

INACTIVE_KEYWORDS = ("ngừng", "giải thể", "tạm nghỉ", "đóng mã", "không hoạt động", "thu hồi")

# Quy tắc phân loại Lĩnh vực hoạt động & Ngành nghề kinh doanh chính theo tên DN / ngành gốc
_SECTOR_RULES: tuple[tuple[tuple[str, ...], str, str], ...] = (
    (
        ("viễn thông", "telecom", "phần mềm", "công nghệ thông tin", "it ", "software", "tech", "số hóa", "chuyển đổi số", "dữ liệu", "mạng", "fintech", "lập trình", "ai "),
        "Công nghệ thông tin & Viễn thông",
        "Phát triển phần mềm, giải pháp công nghệ thông tin & viễn thông",
    ),
    (
        ("công nghệ", "tự động hóa", "điện tử"),
        "Công nghệ & Thiết bị điện tử",
        "Cung cấp giải pháp công nghệ, thiết bị điện tử & kỹ thuật",
    ),
    (
        ("xây dựng", "kiến trúc", "cầu đường", "hạ tầng", "kết cấu", "thi công", "xây lắp", "cơ điện", "m&e"),
        "Xây dựng & Kiến trúc hạ tầng",
        "Thi công xây dựng công trình, kiến trúc & lắp đặt hạ tầng",
    ),
    (
        ("bất động sản", "địa ốc", "land", "real estate", "nhà đất"),
        "Bất động sản & Phát triển dự án",
        "Kinh doanh, đầu tư & môi giới bất động sản",
    ),
    (
        ("vận tải", "logistics", "giao nhận", "kho vận", "tiếp vận", "shipping", "cargo", "forwarding", "cảng"),
        "Vận tải, Kho bãi & Logistics",
        "Vận tải hàng hóa, giao nhận tiếp vận & dịch vụ kho bãi",
    ),
    (
        ("dược", "y tế", "bệnh viện", "phòng khám", "thiết bị y tế", "nha khoa", "chăm sóc sức khỏe", "pharma"),
        "Y tế & Dược phẩm",
        "Sản xuất, phân phối dược phẩm, thiết bị y tế & chăm sóc sức khỏe",
    ),
    (
        ("thực phẩm", "nông sản", "đồ uống", "nước giải khát", "suất ăn", "chế biến thực phẩm", "bánh kẹo", "cà phê", "f&b", "nhà hàng"),
        "Thực phẩm, Đồ uống & F&B",
        "Sản xuất, chế biến & kinh doanh thực phẩm, đồ uống",
    ),
    (
        ("nông nghiệp", "thủy sản", "chăn nuôi", "phân bón", "lâm nghiệp", "trồng trọt", "hạt giống"),
        "Nông nghiệp & Thủy hải sản",
        "Sản xuất nông lâm nghiệp, thủy sản & vật tư nông nghiệp",
    ),
    (
        ("cơ khí", "chế tạo", "gia công", "thép", "kim loại", "nhựa", "bao bì", "in ấn", "hóa chất", "sản xuất", "công nghiệp"),
        "Sản xuất & Gia công công nghiệp",
        "Sản xuất, gia công cơ khí, vật liệu & hàng công nghiệp",
    ),
    (
        ("dệt", "may", "thời trang", "giày", "da ", "textile", "garment"),
        "Dệt may & Thời trang",
        "Sản xuất và kinh doanh hàng dệt may, da giày & thời trang",
    ),
    (
        ("gỗ", "nội thất", "trang trí", "furniture"),
        "Nội thất & Chế biến gỗ",
        "Thiết kế, sản xuất & thi công nội thất, đồ gỗ",
    ),
    (
        ("năng lượng", "điện mặt trời", "xăng dầu", "nhiên liệu", "môi trường", "xử lý nước", "khí "),
        "Năng lượng & Môi trường",
        "Cung cấp năng lượng, nhiên liệu & giải pháp môi trường",
    ),
    (
        ("ô tô", "xe máy", "phụ tùng", "auto", "garage"),
        "Ô tô, Xe máy & Phụ tùng",
        "Kinh doanh, bảo dưỡng ô tô, xe máy & phụ tùng",
    ),
    (
        ("giáo dục", "đào tạo", "anh ngữ", "trường", "học viện"),
        "Giáo dục & Đào tạo",
        "Dịch vụ giáo dục, đào tạo & phát triển kỹ năng",
    ),
    (
        ("du lịch", "lữ hành", "khách sạn", "resort", "travel", "hotel"),
        "Du lịch & Lưu trú",
        "Dịch vụ lữ hành, tổ chức sự kiện & kinh doanh lưu trú",
    ),
    (
        ("truyền thông", "quảng cáo", "marketing", "sự kiện", "media", "tổ chức sự kiện"),
        "Truyền thông, Quảng cáo & Sự kiện",
        "Dịch vụ truyền thông, quảng cáo, tiếp thị & tổ chức sự kiện",
    ),
    (
        ("kế toán", "kiểm toán", "luật", "pháp lý", "tư vấn", "tài chính", "chứng khoán", "bảo hiểm"),
        "Tài chính, Pháp lý & Tư vấn",
        "Dịch vụ tư vấn doanh nghiệp, tài chính, kế toán & pháp lý",
    ),
    (
        ("xuất nhập khẩu", "xnk", "thương mại", "phân phối", "bán buôn", "bán lẻ", "trading", "siêu thị", "tổng hợp"),
        "Thương mại & Xuất nhập khẩu",
        "Bán buôn, bán lẻ, phân phối hàng hóa & xuất nhập khẩu",
    ),
    (
        ("dịch vụ", "đầu tư", "tập đoàn", "holdings"),
        "Thương mại & Dịch vụ tổng hợp",
        "Kinh doanh thương mại, đầu tư & cung cấp dịch vụ tổng hợp",
    ),
)


def infer_business_sector_from_text(
    company_name: str,
    existing_industry: str = "",
) -> tuple[str, str]:
    """Suy luận (Lĩnh vực hoạt động, Ngành nghề kinh doanh chính) từ tên DN hoặc ngành gốc."""
    existing = (existing_industry or "").strip()
    haystack = f" {existing} {company_name} ".lower()
    for keywords, sector_label, default_main in _SECTOR_RULES:
        if any(kw in haystack for kw in keywords):
            return sector_label, existing or default_main
    if existing:
        return existing, existing
    return "Thương mại & Dịch vụ doanh nghiệp", "Hoạt động kinh doanh thương mại & dịch vụ doanh nghiệp"


def _is_business_active(status_text: str) -> bool:
    low = (status_text or "").strip().lower()
    if not low:
        return True
    if any(bad in low for bad in INACTIVE_KEYWORDS):
        return False
    return "hoạt động" in low


async def fetch_esgoo_business(
    client: httpx.AsyncClient,
    tax_code: str,
) -> dict[str, str] | None:
    """Bổ sung Người đại diện / SĐT / Trạng thái từ open endpoint esgoo.net khi VietQR v2 thiếu trường."""
    norm_mst = clean_tax_code(tax_code)
    if not norm_mst:
        return None
    url = ESGOO_MST_API_TEMPLATE.format(tax_code=norm_mst)
    try:
        resp = await client.get(url, timeout=8.0)
        if resp.status_code != 200:
            return None
        payload = resp.json()
        if payload.get("error") != 0 or not isinstance(payload.get("data"), dict):
            return None
        data = payload["data"]
        raw_phone = str(data.get("dt") or "").strip()
        if raw_phone.lower() in ("null", "none", "n/a", "-"):
            raw_phone = ""
        raw_rep = str(data.get("daidien") or "").strip()
        if raw_rep.lower() in ("null", "none", "n/a", "-"):
            raw_rep = ""
        return {
            "company_name": str(data.get("ten") or "").strip(),
            "representative": raw_rep,
            "position": "",
            "status": str(data.get("tinhtrang") or "").strip(),
            "phone": raw_phone,
            "main_industry": "",
            "business_sector": "",
            "address": str(data.get("dc") or "").strip(),
            "source": "Esgoo",
        }
    except (httpx.HTTPError, ValueError):
        return None


async def fetch_xinvoice_business(
    client: httpx.AsyncClient,
    tax_code: str,
) -> dict[str, str] | None:
    """Nguồn dự phòng thứ 3 đồng bộ Tổng cục Thuế: api.xinvoice.vn/gdt-api/tax-payer/{mst}."""
    norm_mst = clean_tax_code(tax_code)
    if not norm_mst:
        return None
    url = XINVOICE_GDT_API_TEMPLATE.format(tax_code=norm_mst)
    try:
        resp = await client.get(url, timeout=8.0)
        if resp.status_code != 200:
            return None
        data = resp.json()
        if not isinstance(data, dict):
            return None
        name = str(data.get("name") or "").strip()
        if not name:
            return None
        raw_status = str(data.get("status") or "").strip()
        return {
            "company_name": name,
            "representative": "",
            "position": "",
            "status": raw_status if raw_status else "Đang hoạt động",
            "phone": "",
            "main_industry": "",
            "business_sector": "",
            "address": str(data.get("address") or "").strip(),
            "source": "Xinvoice GDT",
        }
    except (httpx.HTTPError, ValueError):
        return None


async def fetch_vietqr_business(
    client: httpx.AsyncClient,
    tax_code: str,
    max_retries: int = 2,
) -> dict[str, str] | None:
    """Query MST across 3 reputable sources: VietQR -> Esgoo -> Xinvoice GDT."""
    norm_mst = clean_tax_code(tax_code)
    if not norm_mst:
        return None
    url = VIETQR_BUSINESS_API_TEMPLATE.format(tax_code=norm_mst)
    vietqr_info: dict[str, str] | None = None

    for attempt in range(max_retries + 1):
        try:
            resp = await client.get(url, timeout=10.0)
            if resp.status_code == 200:
                payload = resp.json()
                if payload.get("code") == "00" and isinstance(payload.get("data"), dict):
                    data = payload["data"]
                    raw_status = str(data.get("status") or "").strip()
                    vietqr_info = {
                        "company_name": str(data.get("name") or "").strip(),
                        "representative": str(
                            data.get("representer")
                            or data.get("representative")
                            or ""
                        ).strip(),
                        "position": str(data.get("position") or "").strip(),
                        "status": raw_status if raw_status else "Đang hoạt động",
                        "phone": str(data.get("phone") or "").strip(),
                        "main_industry": str(data.get("mainIndustry") or "").strip(),
                        "business_sector": str(data.get("businessSector") or "").strip(),
                        "address": str(data.get("address") or "").strip(),
                        "source": "VietQR",
                    }
                    break
                break
            if resp.status_code in (429, 500, 502, 503, 504) and attempt < max_retries:
                await asyncio.sleep(0.5 * (2**attempt))
                continue
            break
        except (httpx.HTTPError, ValueError):
            if attempt < max_retries:
                await asyncio.sleep(0.4 * (2**attempt))
                continue
            break

    # Nguồn 2 (Esgoo): bổ sung người đại diện / SĐT hoặc cứu hộ nếu VietQR lỗi
    if vietqr_info is None or (not vietqr_info.get("representative") and not vietqr_info.get("phone")):
        esgoo_info = await fetch_esgoo_business(client, norm_mst)
        if esgoo_info:
            if vietqr_info is None:
                vietqr_info = esgoo_info
            else:
                merged = False
                for key in ("representative", "phone", "address", "company_name", "status"):
                    if not vietqr_info.get(key) and esgoo_info.get(key):
                        vietqr_info[key] = esgoo_info[key]
                        merged = True
                if merged:
                    vietqr_info["source"] = "VietQR + Esgoo"

    # Nguồn 3 (Xinvoice GDT): dự phòng độc lập khi cả VietQR và Esgoo không phản hồi hoặc thiếu thông tin cơ bản
    if vietqr_info is None or not vietqr_info.get("company_name"):
        xin_info = await fetch_xinvoice_business(client, norm_mst)
        if xin_info:
            if vietqr_info is None:
                vietqr_info = xin_info
            else:
                for key in ("company_name", "address", "status"):
                    if not vietqr_info.get(key) and xin_info.get(key):
                        vietqr_info[key] = xin_info[key]
                vietqr_info["source"] = f"{vietqr_info.get('source', '')} + Xinvoice GDT".strip(" +")

    return vietqr_info


class MstEnrichmentService:
    """Manages background MST enrichment jobs with live status, rate limiting (~3 req/s), and RichText writing."""

    def __init__(self, min_interval_sec: float = 0.34) -> None:
        self._lock = threading.RLock()
        self._worker_thread: threading.Thread | None = None
        self._cancel_flag = threading.Event()
        self._last_req_ts: float = 0.0
        self.min_interval_sec = min_interval_sec
        self._state: dict[str, Any] = self._initial_state()

    @staticmethod
    def _initial_state() -> dict[str, Any]:
        return {
            "job_id": "",
            "status": "idle",
            "processed": 0,
            "total": 0,
            "matched": 0,
            "skipped": 0,
            "current_mst": "",
            "output_file": "",
            "recent_logs": [],
            "error": None,
        }

    def _append_log(self, msg: str) -> None:
        stamp = datetime.now().strftime("%H:%M:%S")
        line = f"[{stamp}] {msg}"
        with self._lock:
            logs: list[str] = self._state["recent_logs"]
            logs.append(line)
            if len(logs) > 200:
                self._state["recent_logs"] = logs[-200:]

    def get_status(self) -> dict[str, Any]:
        with self._lock:
            return {
                **self._state,
                "recent_logs": list(self._state["recent_logs"]),
            }

    def cancel(self) -> dict[str, Any]:
        self._cancel_flag.set()
        with self._lock:
            if self._state["status"] == "running":
                self._state["status"] = "cancelled"
        self._append_log("Đã nhận yêu cầu hủy tra cứu MST.")
        return {"ok": True, "status": "cancelled"}

    def _detect_mst_column(self, headers: list[str], requested_col: str) -> int:
        """Return 1-based column index of the MST column in the worksheet."""
        req = (requested_col or "auto").strip()
        if req and req.lower() != "auto":
            for idx, h in enumerate(headers, start=1):
                if h.strip().lower() == req.lower():
                    return idx
            raise ValueError(f"Không tìm thấy cột MST '{req}' trong file Excel.")

        mst_aliases = CANONICAL_HEADER_CANDIDATES["MST"]
        lower_headers = [h.strip().lower() for h in headers]
        for alias in mst_aliases:
            if alias in lower_headers:
                return lower_headers.index(alias) + 1
        for idx, h_low in enumerate(lower_headers, start=1):
            if "mã số thuế" in h_low or "ma so thue" in h_low or "mst" in h_low:
                return idx
        raise ValueError(
            "Không tự động tìm thấy cột Mã số thuế (MST / mst_khdn / Mã số thuế(*)) trong file Excel."
        )

    def _extract_mst_rows(
        self, target_path: Path, mst_column: str
    ) -> tuple[int, list[tuple[int, str]]]:
        """Read (row_idx, cleaned_mst) pairs quickly under shared file lock."""
        with get_file_lock(target_path):
            wb = openpyxl.load_workbook(target_path, read_only=True, data_only=True)
            try:
                ws = wb.active
                row_iter = ws.iter_rows(values_only=True)
                try:
                    header_row = next(row_iter)
                except StopIteration as exc:
                    raise ValueError("File Excel rỗng, không có dòng tiêu đề.") from exc

                headers = [str(c).strip() if c is not None else "" for c in header_row]
                mst_col_1based = self._detect_mst_column(headers, mst_column)

                mst_items: list[tuple[int, str]] = []
                for row_idx, row_vals in enumerate(row_iter, start=2):
                    if not row_vals or mst_col_1based - 1 >= len(row_vals):
                        continue
                    raw_mst = row_vals[mst_col_1based - 1]
                    cleaned = clean_tax_code(raw_mst)
                    if cleaned:
                        mst_items.append((row_idx, cleaned))
                return mst_col_1based, mst_items
            finally:
                wb.close()

    async def start_job(
        self,
        file_path: str = "",
        mst_column: str = "auto",
        province_filter: str = "Hà Nội",
        only_active: bool = True,
        overwrite_mode: str = "append_red",
        save_in_place: bool = True,
        output_path: str = "",
        enrich_industry: bool = True,
        industry_use_ai: bool = True,
        gemini_api_key: str | None = None,
        groq_api_key: str | None = None,
    ) -> dict[str, Any]:
        with self._lock:
            if (
                self._state["status"] == "running"
                and self._worker_thread
                and self._worker_thread.is_alive()
            ):
                raise RuntimeError("Đang có tiến trình tra cứu MST chạy ngầm. Vui lòng đợi hoặc bấm Hủy.")

        if file_path and file_path.strip():
            target_path = unified_data_hub.resolve_hub_file(file_path)
        else:
            target_path = excel_service.get_active_file_path().resolve()

        norm_mode = "fill_empty_only" if overwrite_mode == "empty_only" else overwrite_mode
        if norm_mode not in ("append_red", "fill_empty_only"):
            raise ValueError("overwrite_mode chỉ nhận 'append_red', 'empty_only' hoặc 'fill_empty_only'.")
        overwrite_mode = norm_mode

        mst_col_1based, mst_items = await asyncio.to_thread(
            self._extract_mst_rows, target_path, mst_column
        )

        job_id = f"enr_{secrets.token_hex(4)}"
        if save_in_place:
            out_path = target_path
        elif output_path and output_path.strip():
            raw_out = Path(output_path.strip()).expanduser()
            if not raw_out.is_absolute():
                raw_out = (DATA_KH_DIR / raw_out).resolve()
            else:
                raw_out = raw_out.resolve()
            if raw_out.suffix.lower() != ".xlsx":
                raw_out = raw_out.with_suffix(".xlsx")
            home_dir = Path.home().resolve()
            if not (raw_out.is_relative_to(home_dir) or raw_out.is_relative_to(DATA_KH_DIR.resolve())):
                raise ValueError("Đường dẫn lưu file .xlsx phải nằm trong thư mục người dùng hoặc Data_KH.")
            out_path = raw_out
        else:
            out_path = (DATA_KH_DIR / f"{target_path.stem}_da_cap_nhat.xlsx").resolve()

        self._cancel_flag.clear()
        self._last_req_ts = 0.0

        with self._lock:
            self._state = {
                "job_id": job_id,
                "status": "running",
                "processed": 0,
                "total": len(mst_items),
                "matched": 0,
                "skipped": 0,
                "current_mst": "",
                "output_file": str(out_path),
                "recent_logs": [],
                "error": None,
            }

        self._append_log(
            f"Bắt đầu tra cứu {len(mst_items)} MST trên '{target_path.name}' "
            f"(Tỉnh/TP: '{province_filter or 'Tất cả'}', Chỉ đang hoạt động: {only_active}, "
            f"Bổ sung lĩnh vực: {enrich_industry}, Chế độ: {overwrite_mode})"
        )

        def _thread_entry() -> None:
            asyncio.run(
                self._run_job(
                    job_id=job_id,
                    target_path=target_path,
                    out_path=out_path,
                    mst_col_1based=mst_col_1based,
                    mst_items=mst_items,
                    province_filter=province_filter,
                    only_active=only_active,
                    overwrite_mode=overwrite_mode,
                    save_in_place=save_in_place,
                    enrich_industry=enrich_industry,
                    industry_use_ai=industry_use_ai,
                    gemini_api_key=gemini_api_key,
                    groq_api_key=groq_api_key,
                )
            )

        self._worker_thread = threading.Thread(target=_thread_entry, daemon=True)
        self._worker_thread.start()

        return {
            "ok": True,
            "job_id": job_id,
            "status": "running",
            "total": len(mst_items),
        }

    async def _throttled_fetch(
        self,
        client: httpx.AsyncClient,
        mst: str,
        rate_lock: asyncio.Lock,
    ) -> dict[str, str] | None:
        if self.min_interval_sec > 0:
            async with rate_lock:
                now = time.monotonic()
                wait_s = self.min_interval_sec - (now - self._last_req_ts)
                if wait_s > 0:
                    await asyncio.sleep(wait_s)
                self._last_req_ts = time.monotonic()
        return await fetch_vietqr_business(client, mst)

    def _batch_enrich_industries_with_ai(
        self,
        entries: list[tuple[int, dict[str, str]]],
        gemini_api_key: str | None = None,
        groq_api_key: str | None = None,
    ) -> dict[int, tuple[str, str]]:
        """Phân loại hàng loạt Lĩnh vực hoạt động & Kinh doanh chính bằng Groq/Gemini cho các DN thiếu ngành."""
        if not entries:
            return {}

        from app.services.groq_service import call_groq_json, resolve_groq_api_key

        resolved_groq = resolve_groq_api_key(body_key=groq_api_key)
        resolved_gemini = (gemini_api_key or "").strip() or None
        if not resolved_gemini:
            import os

            resolved_gemini = os.getenv("GEMINI_API_KEY", "").strip() or None

        if not resolved_groq and not resolved_gemini:
            return {}

        results: dict[int, tuple[str, str]] = {}
        sys_prompt = (
            "Bạn là chuyên gia phân loại ngành nghề doanh nghiệp B2B Việt Nam (VSIC). "
            "Từ tên doanh nghiệp và địa chỉ, hãy suy luận ngắn gọn, chính xác:\n"
            "- 'sector': Lĩnh vực hoạt động (2-6 từ, VD: 'Xây dựng & Kiến trúc', 'Công nghệ thông tin & Phần mềm', 'Thương mại & Xuất nhập khẩu')\n"
            "- 'main_industry': Kinh doanh chính (1 cụm mô tả ngắn gọn, VD: 'Thi công xây dựng công trình dân dụng & hạ tầng')\n"
            "Trả về JSON object dạng {\"items\": [{\"row\": <số dòng>, \"sector\": \"...\", \"main_industry\": \"...\"}]}."
        )

        for start in range(0, len(entries), 15):
            chunk = entries[start : start + 15]
            lines = [
                f"- row={r_idx} | ten={info.get('company_name', '')} | dc={info.get('address', '')[:80]}"
                for r_idx, info in chunk
            ]
            user_prompt = "Phân loại các doanh nghiệp sau:\n" + "\n".join(lines)
            parsed_items: list[dict[str, Any]] = []

            if resolved_groq:
                try:
                    raw, _ = call_groq_json(
                        api_key=resolved_groq,
                        system_prompt=sys_prompt,
                        user_prompt=user_prompt,
                        fast=True,
                        temperature=0.2,
                    )
                    if isinstance(raw.get("items"), list):
                        parsed_items = raw["items"]
                except Exception:
                    parsed_items = []

            if not parsed_items and resolved_gemini:
                try:
                    import json as _json
                    import os
                    from google import genai
                    from google.genai import types

                    model_name = os.getenv("GEMINI_MODEL", "gemini-2.5-flash").strip() or "gemini-2.5-flash"
                    client = genai.Client(api_key=resolved_gemini)
                    resp = client.models.generate_content(
                        model=model_name,
                        contents=user_prompt,
                        config=types.GenerateContentConfig(
                            system_instruction=sys_prompt,
                            response_mime_type="application/json",
                            temperature=0.2,
                        ),
                    )
                    raw_g = _json.loads((getattr(resp, "text", None) or "{}").strip())
                    if isinstance(raw_g.get("items"), list):
                        parsed_items = raw_g["items"]
                except Exception:
                    parsed_items = []

            for entry in parsed_items:
                if not isinstance(entry, dict):
                    continue
                try:
                    r_id = int(entry.get("row", 0))
                except (TypeError, ValueError):
                    continue
                sec = str(entry.get("sector") or "").strip()
                main_ind = str(entry.get("main_industry") or "").strip()
                if r_id > 0 and (sec or main_ind):
                    results[r_id] = (sec or main_ind, main_ind or sec)
        return results

    def _apply_updates_to_workbook(
        self,
        target_path: Path,
        out_path: Path,
        enriched_by_row: dict[int, dict[str, str]],
        overwrite_mode: str,
        enrich_industry: bool = True,
    ) -> None:
        """Write enriched fields into target/output workbook using CellRichText red additions."""
        lock_a = get_file_lock(target_path)
        lock_b = get_file_lock(out_path)
        active_columns = dict(TARGET_ENRICH_COLUMNS if enrich_industry else BASE_ENRICH_COLUMNS)
        with lock_a, lock_b:
            create_workbook_backup(target_path)
            if out_path != target_path and out_path.exists():
                create_workbook_backup(out_path)

            wb = openpyxl.load_workbook(target_path, data_only=False, rich_text=True)
            try:
                ws = wb.active
                headers = [
                    str(ws.cell(row=1, column=c).value).strip()
                    if ws.cell(row=1, column=c).value is not None
                    else ""
                    for c in range(1, ws.max_column + 1)
                ]

                col_map: dict[str, int] = {}
                lower_map = {h.lower(): idx + 1 for idx, h in enumerate(headers) if h}
                for col_title in active_columns:
                    if col_title.lower() in lower_map:
                        col_map[col_title] = lower_map[col_title.lower()]
                    else:
                        new_col_idx = len(headers) + 1
                        headers.append(col_title)
                        ws.cell(row=1, column=new_col_idx, value=col_title)
                        lower_map[col_title.lower()] = new_col_idx
                        col_map[col_title] = new_col_idx

                red_inline = InlineFont(color="FF0000")

                for row_idx, info in enriched_by_row.items():
                    if row_idx < 2 or row_idx > ws.max_row:
                        continue
                    for col_title, field_key in active_columns.items():
                        new_val = str(info.get(field_key) or "").strip()
                        if not new_val:
                            continue
                        col_idx = col_map[col_title]
                        cell = ws.cell(row=row_idx, column=col_idx)
                        raw_old = cell.value
                        old_plain = str(raw_old).strip() if raw_old is not None else ""

                        if not old_plain:
                            cell.value = CellRichText(TextBlock(red_inline, new_val))
                        elif overwrite_mode == "append_red" and new_val.lower() not in old_plain.lower():
                            cell.value = CellRichText(
                                f"{old_plain}, ",
                                TextBlock(red_inline, new_val),
                            )

                out_path.parent.mkdir(parents=True, exist_ok=True)
                wb.save(out_path)
            finally:
                wb.close()

    async def _run_job(
        self,
        job_id: str,
        target_path: Path,
        out_path: Path,
        mst_col_1based: int,
        mst_items: list[tuple[int, str]],
        province_filter: str,
        only_active: bool,
        overwrite_mode: str,
        save_in_place: bool,
        enrich_industry: bool = True,
        industry_use_ai: bool = True,
        gemini_api_key: str | None = None,
        groq_api_key: str | None = None,
    ) -> None:
        del mst_col_1based
        prov_norm = (province_filter or "").strip().lower()
        enriched_by_row: dict[int, dict[str, str]] = {}
        sem = asyncio.Semaphore(3)
        rate_lock = asyncio.Lock()

        try:
            async with httpx.AsyncClient(
                headers={"Accept": "application/json", "User-Agent": "TelesaleCopilot/1.0"}
            ) as client:

                async def process_one(row_idx: int, mst: str) -> None:
                    if self._cancel_flag.is_set():
                        return
                    async with sem:
                        if self._cancel_flag.is_set():
                            return
                        with self._lock:
                            self._state["current_mst"] = mst

                        info = await self._throttled_fetch(client, mst, rate_lock)
                        if self._cancel_flag.is_set():
                            return

                        matched_here = False
                        if info:
                            active_ok = _is_business_active(info["status"]) if only_active else True
                            prov_ok = (prov_norm in info["address"].lower()) if prov_norm else True
                            if active_ok and prov_ok:
                                raw_had_industry = bool((info.get("main_industry") or "").strip())
                                if enrich_industry and (not info.get("business_sector") or not info.get("main_industry")):
                                    sec, main_ind = infer_business_sector_from_text(
                                        info.get("company_name", ""),
                                        info.get("main_industry", ""),
                                    )
                                    if not info.get("business_sector"):
                                        info["business_sector"] = sec
                                    if not info.get("main_industry"):
                                        info["main_industry"] = main_ind
                                    if not raw_had_industry:
                                        info["_needs_ai_industry"] = "1"
                                enriched_by_row[row_idx] = info
                                matched_here = True
                                added_fields = [
                                    label
                                    for label, k in (
                                        ("Tên Cty", "company_name"),
                                        ("Đại diện", "representative"),
                                        ("SĐT", "phone"),
                                        ("Lĩnh vực", "business_sector"),
                                        ("Ngành", "main_industry"),
                                    )
                                    if (enrich_industry or k not in ("business_sector", "main_industry")) and info.get(k)
                                ]
                                src_tag = info.get("source") or "VietQR"
                                self._append_log(
                                    f"Dòng {row_idx} ({mst}) [{src_tag}]: Khớp '{info['company_name'][:35]}' -> Bổ sung {', '.join(added_fields) or 'trạng thái'}"
                                )
                            else:
                                self._append_log(
                                    f"Dòng {row_idx} ({mst}): Bỏ qua do bộ lọc (Trạng thái='{info['status']}', ĐC='{info['address'][:30]}')"
                                )
                        else:
                            self._append_log(f"Dòng {row_idx} ({mst}): Không tìm thấy dữ liệu từ cả 3 nguồn (VietQR / Esgoo / Xinvoice)")

                        with self._lock:
                            self._state["processed"] += 1
                            if matched_here:
                                self._state["matched"] += 1
                            else:
                                self._state["skipped"] += 1

                # Execute in ordered chunks of 6 for predictable progress and fast cancellation
                chunk_size = 6
                for start_i in range(0, len(mst_items), chunk_size):
                    if self._cancel_flag.is_set():
                        break
                    batch = mst_items[start_i : start_i + chunk_size]
                    await asyncio.gather(*(process_one(r_idx, m) for r_idx, m in batch))

            if self._cancel_flag.is_set():
                with self._lock:
                    self._state["status"] = "cancelled"
                    self._state["current_mst"] = ""
                self._append_log("Tiến trình tra cứu MST đã dừng theo lệnh hủy (không ghi đè file).")
                return

            if enriched_by_row and enrich_industry and industry_use_ai:
                ai_candidates = [
                    (r_idx, info)
                    for r_idx, info in enriched_by_row.items()
                    if info.get("_needs_ai_industry") == "1"
                ]
                if ai_candidates:
                    ai_map = await asyncio.to_thread(
                        self._batch_enrich_industries_with_ai,
                        ai_candidates,
                        gemini_api_key,
                        groq_api_key,
                    )
                    if ai_map:
                        for r_idx, (sec, main_ind) in ai_map.items():
                            if r_idx in enriched_by_row:
                                enriched_by_row[r_idx]["business_sector"] = sec
                                enriched_by_row[r_idx]["main_industry"] = main_ind
                        self._append_log(
                            f"AI đã phân tích & chuẩn hóa Lĩnh vực hoạt động / Kinh doanh chính cho {len(ai_map)} doanh nghiệp."
                        )

            for info in enriched_by_row.values():
                info.pop("_needs_ai_industry", None)

            if enriched_by_row:
                await asyncio.to_thread(
                    self._apply_updates_to_workbook,
                    target_path,
                    out_path,
                    enriched_by_row,
                    overwrite_mode,
                    enrich_industry,
                )
                # Invalidate hub cache and reload active Copilot leads if active file was updated
                unified_data_hub._row_count_cache.clear()
                try:
                    current_active = excel_service.get_active_file_path().resolve()
                    if save_in_place and current_active == out_path.resolve():
                        await asyncio.to_thread(excel_service.load_local_file, str(out_path))
                except Exception:
                    pass
                self._append_log(
                    f"Hoàn tất! Đã ghi bổ sung chữ đỏ cho {len(enriched_by_row)} doanh nghiệp vào '{out_path.name}'."
                )
            else:
                self._append_log("Hoàn tất tra cứu nhưng không có doanh nghiệp nào khớp bộ lọc để cập nhật.")

            with self._lock:
                if self._state["job_id"] == job_id:
                    self._state["status"] = "completed"
                    self._state["current_mst"] = ""

        except Exception as exc:
            with self._lock:
                if self._state["job_id"] == job_id:
                    self._state["status"] = "error"
                    self._state["error"] = str(exc)
                    self._state["current_mst"] = ""
            self._append_log(f"Lỗi tiến trình tra cứu MST: {exc}")


mst_enrichment_service = MstEnrichmentService()
