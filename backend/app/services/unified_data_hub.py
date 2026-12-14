"""Unified Data Hub: Single Source of Truth over Data_KH, shared file RLock, and 2-way schema mapping."""

from __future__ import annotations

import re
import shutil
import threading
from datetime import datetime
from pathlib import Path
from typing import Any

import openpyxl
from openpyxl.worksheet.worksheet import Worksheet

from app.core.security import MAX_XLSX_UPLOAD_BYTES, validate_xlsx_upload

BACKEND_DIR = Path(__file__).resolve().parents[2]
APP_ROOT = BACKEND_DIR.parent
WORKSPACE_ROOT = APP_ROOT

COPILOT_DATA_DIR = APP_ROOT / "data"
DATA_KH_DIR = COPILOT_DATA_DIR / "customers"
BACKUPS_DIR = COPILOT_DATA_DIR / "backups"

MAX_UPLOAD_BYTES = MAX_XLSX_UPLOAD_BYTES
MOBILE_PREFIXES = ("03", "05", "07", "08", "09")
EMAIL_REGEX = re.compile(r"^[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}$")

EMAIL_DOMAIN_FIXES: dict[str, str] = {
    "example.c": "example.com",
    "example.co": "example.com",
}

# Canonical field -> ordered list of lowercase header aliases (highest priority first)
CANONICAL_HEADER_CANDIDATES: dict[str, tuple[str, ...]] = {
    "ID": ("id", "code kh", "ma_khcn", "thuc_hien_makhdn", "stt"),
    "Danh_Xung": ("danh_xung", "danh xưng", "xưng hô", "salutation"),
    "Ten_Khach": (
        "ten_khach",
        "tên khách",
        "tên khách hàng",
        "ten_khcn",
        "người đại diện",
        "nguoi dai dien",
        "người liên hệ",
        "họ và tên",
    ),
    "Chuc_Vu": (
        "chuc_vu",
        "chức vụ",
        "chuc vu",
        "chucdanh",
        "chức danh",
        "chucdanh_uutien",
    ),
    "Cong_Ty": (
        "cong_ty",
        "công ty",
        "ten_khdn",
        "tên công ty",
        "ten cong ty",
        "tên doanh nghiệp",
        "ten doanh nghiep",
        "tên kh",
        "ten kh",
        "tên đơn vị",
        "ten_don_vi",
    ),
    "SDT": (
        "sdt",
        "số điện thoại",
        "so dien thoai",
        "phone_khdn",
        "sdt_khcn",
        "điện thoại",
        "phone",
    ),
    "MST": (
        "mst",
        "mst_khdn",
        "mã số thuế",
        "mã số thuế(*)",
        "ma so thue",
        "mst_update",
        "tax_code",
    ),
    "Email": (
        "email",
        "email_khdn",
        "email_chuan",
        "thư điện tử",
    ),
    "Nganh_Nghe": (
        "nganh_nghe",
        "ngành nghề",
        "lĩnh vực hoạt động",
        "linh vuc hoat dong",
        "lĩnh vực",
        "linh vuc",
        "ngành nghề kinh doanh chính",
        "nganh nghe kinh doanh chinh",
        "ngành nghề chính",
        "nganh nghe chinh",
        "industry",
    ),
    "Diem_Cham_Hook": (
        "diem_cham_hook",
        "điểm chạm",
        "keyselling point",
        "doanh thu bctc năm gần nhất (tỷ vnđ)",
        "doanh_thu_gan_nhat",
        "phan_khuc_gan_nhat",
        "phân khúc",
    ),
    "Dia_Chi": (
        "dia_chi",
        "địa chỉ",
        "diachi_khdn_skhdt",
        "tinhtp_khdn_skhdt",
    ),
}


class SharedFileLockRegistry:
    """Global process-wide RLock registry keyed by resolved absolute file path."""

    def __init__(self) -> None:
        self._guard = threading.Lock()
        self._locks: dict[str, threading.RLock] = {}

    def get_lock(self, path: str | Path) -> threading.RLock:
        resolved = str(Path(path).expanduser().resolve())
        with self._guard:
            lock = self._locks.get(resolved)
            if lock is None:
                lock = threading.RLock()
                self._locks[resolved] = lock
            return lock


file_lock_registry = SharedFileLockRegistry()


def get_file_lock(path: str | Path) -> threading.RLock:
    """Return the shared re-entrant lock for a given Excel file path."""
    return file_lock_registry.get_lock(path)


def create_workbook_backup(target_path: Path, backups_dir: Path | None = None) -> str | None:
    """Create a timestamped backup copy of target_path inside data/backups/."""
    if not target_path.exists():
        return None
    bdir = backups_dir or BACKUPS_DIR
    bdir.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    backup_path = bdir / f"{target_path.stem}_{stamp}.xlsx"
    if backup_path.exists():
        micro_stamp = datetime.now().strftime("%Y%m%d_%H%M%S_%f")
        backup_path = bdir / f"{target_path.stem}_{micro_stamp}.xlsx"
    shutil.copy2(target_path, backup_path)
    return str(backup_path)


def normalize_single_phone(raw_token: str) -> str:
    """Normalize a single phone token to Vietnamese digits (9-12 digits starting with 0)."""
    txt = str(raw_token or "").strip()
    if txt.endswith(".0"):
        txt = txt[:-2]
    digits = re.sub(r"\D", "", txt)
    if not digits:
        return ""
    if digits.startswith("84") and len(digits) in (11, 12):
        digits = "0" + digits[2:]
    elif len(digits) == 9 and digits[0] in {"3", "5", "7", "8", "9"}:
        digits = "0" + digits
    if len(digits) < 9 or len(digits) > 12:
        return ""
    return digits


def extract_phones_from_values(*values: Any) -> dict[str, Any]:
    """Extract, normalize, and deduplicate phones, prioritizing 10-digit Vietnamese mobile numbers."""
    seen: set[str] = set()
    all_phones: list[str] = []
    mobile_phones: list[str] = []
    landline_phones: list[str] = []

    for val in values:
        if val is None:
            continue
        raw_str = str(val).strip()
        if not raw_str:
            continue
        for tok in re.split(r"[;,/\n|]+", raw_str):
            norm = normalize_single_phone(tok)
            if not norm or norm in seen:
                continue
            seen.add(norm)
            all_phones.append(norm)
            if len(norm) == 10 and norm.startswith(MOBILE_PREFIXES):
                mobile_phones.append(norm)
            else:
                landline_phones.append(norm)

    primary_mobile = mobile_phones[0] if mobile_phones else (all_phones[0] if all_phones else "")
    return {
        "all_phones": all_phones,
        "mobile_phones": mobile_phones,
        "landline_phones": landline_phones,
        "primary_phone": primary_mobile,
    }


def extract_emails_from_values(*values: Any) -> list[str]:
    """Extract, fix common domain typos, validate, and deduplicate email addresses."""
    seen: set[str] = set()
    valid: list[str] = []
    for val in values:
        if val is None:
            continue
        for tok in re.split(r"[;,\s\n|]+", str(val).strip()):
            candidate = tok.strip().strip("<>\"'").lower()
            if "@" in candidate:
                local, domain = candidate.rsplit("@", 1)
                domain = EMAIL_DOMAIN_FIXES.get(domain, domain)
                candidate = f"{local}@{domain}"
            if not candidate or candidate in seen:
                continue
            if EMAIL_REGEX.match(candidate):
                seen.add(candidate)
                valid.append(candidate)
    return valid


def clean_tax_code(raw_val: Any) -> str:
    """Normalize tax code string without losing leading zeros."""
    if raw_val is None:
        return ""
    if isinstance(raw_val, float) and raw_val.is_integer():
        s = str(int(raw_val))
    else:
        s = str(raw_val).strip()
        if s.endswith(".0"):
            s = s[:-2]
    s = s.strip()
    # Common case: 9-digit integer MST in Excel stripped leading '0' (Vietnamese MST is 10 or 13 digits)
    if s.isdigit() and len(s) == 9:
        s = "0" + s
    return s


def build_column_mapping(headers: list[str]) -> dict[str, str]:
    """Detect which raw Excel header maps to each canonical field."""
    lower_to_actual: dict[str, str] = {}
    for h in headers:
        h_clean = str(h or "").strip()
        if not h_clean:
            continue
        h_low = h_clean.lower()
        if h_low not in lower_to_actual:
            lower_to_actual[h_low] = h_clean

    mapping: dict[str, str] = {}
    for canonical, aliases in CANONICAL_HEADER_CANDIDATES.items():
        # Exact canonical name already in headers takes precedence
        if canonical in headers:
            mapping[canonical] = canonical
            continue
        for alias in aliases:
            if alias in lower_to_actual:
                mapping[canonical] = lower_to_actual[alias]
                break
            # Also match numbered duplicate headers like 'so dien thoai_2' if primary missing
            for h_low, actual in lower_to_actual.items():
                base_h = re.sub(r"_\d+$", "", h_low)
                if base_h == alias:
                    mapping[canonical] = actual
                    break
            if canonical in mapping:
                break
    return mapping


def find_all_phone_headers(headers: list[str]) -> list[str]:
    """Return all headers in the sheet that hold phone numbers (including _2, _3 duplicates)."""
    phone_aliases = set(CANONICAL_HEADER_CANDIDATES["SDT"])
    matched: list[str] = []
    for h in headers:
        h_low = re.sub(r"_\d+$", "", str(h or "").strip().lower())
        if h_low in phone_aliases or "dien thoai" in h_low or "điện thoại" in h_low or "sdt" in h_low or "phone" in h_low:
            matched.append(h)
    return matched


def find_all_email_headers(headers: list[str]) -> list[str]:
    """Return all headers in the sheet that hold email addresses."""
    email_aliases = set(CANONICAL_HEADER_CANDIDATES["Email"])
    matched: list[str] = []
    for h in headers:
        h_low = re.sub(r"_\d+$", "", str(h or "").strip().lower())
        if h_low in email_aliases or "email" in h_low:
            matched.append(h)
    return matched


def enrich_row_with_canonical_fields(
    row_data: dict[str, Any],
    headers: list[str],
    column_mapping: dict[str, str] | None = None,
    phone_headers: list[str] | None = None,
    email_headers: list[str] | None = None,
) -> dict[str, Any]:
    """Non-destructively populate LeadRow + KHDN canonical keys on row_data in-memory."""
    mapping = column_mapping if column_mapping is not None else build_column_mapping(headers)
    p_headers = phone_headers if phone_headers is not None else find_all_phone_headers(headers)
    e_headers = email_headers if email_headers is not None else find_all_email_headers(headers)

    def _mapped_str(canonical: str) -> str:
        # Check direct key first
        direct = row_data.get(canonical)
        if direct is not None and str(direct).strip() != "":
            return str(direct).strip()
        src_col = mapping.get(canonical)
        if src_col and row_data.get(src_col) is not None:
            return str(row_data[src_col]).strip()
        return ""

    row_idx = row_data.get("row_index", 0)

    # 1. ID
    raw_id = _mapped_str("ID")
    if not raw_id:
        raw_id = f"ROW_{row_idx}"
    if not row_data.get("ID"):
        row_data["ID"] = raw_id

    # 2. Company & Person & Position
    cong_ty = _mapped_str("Cong_Ty")
    ten_khach = _mapped_str("Ten_Khach")
    chuc_vu = _mapped_str("Chuc_Vu")
    danh_xung = _mapped_str("Danh_Xung") or "Anh/Chị"
    nganh_nghe = _mapped_str("Nganh_Nghe")
    dia_chi = _mapped_str("Dia_Chi")

    # 3. Phones (collect across all phone columns so multi-phone KHDN sheets work seamlessly)
    phone_vals = [row_data.get(h) for h in p_headers]
    if "SDT" in row_data:
        phone_vals.insert(0, row_data.get("SDT"))
    phone_info = extract_phones_from_values(*phone_vals)
    direct_sdt = str(row_data.get("SDT") or "").strip()
    best_phone = normalize_single_phone(direct_sdt) if direct_sdt else ""
    if not best_phone:
        best_phone = phone_info["primary_phone"] or direct_sdt

    # 4. Emails & MST
    email_vals = [row_data.get(h) for h in e_headers]
    valid_emails = extract_emails_from_values(*email_vals)
    primary_email = valid_emails[0] if valid_emails else _mapped_str("Email")
    mst_val = clean_tax_code(_mapped_str("MST"))

    # 5. Hook synthesis if missing
    hook_val = _mapped_str("Diem_Cham_Hook")
    if hook_val and mapping.get("Diem_Cham_Hook", "").lower().startswith("doanh thu"):
        hook_val = f"Doanh thu: {hook_val} tỷ VNĐ"
    if not hook_val and dia_chi:
        hook_val = f"Khu vực: {dia_chi}"

    header_set = set(headers)

    def _set_canonical(key: str, mapped_val: str, fallback_when_absent: str = "") -> None:
        existing = str(row_data.get(key) or "").strip() if key in row_data else ""
        if existing:
            return
        if mapped_val:
            row_data[key] = mapped_val
        elif key not in header_set:
            row_data[key] = fallback_when_absent

    _set_canonical("Danh_Xung", danh_xung if _mapped_str("Danh_Xung") else "", "Anh/Chị")
    _set_canonical(
        "Ten_Khach",
        ten_khach,
        cong_ty[:40] if cong_ty else "Đại diện DN",
    )
    _set_canonical("Chuc_Vu", chuc_vu, "Ban Giám đốc")
    _set_canonical("Cong_Ty", cong_ty, "")
    _set_canonical("SDT", best_phone, "")
    _set_canonical("Nganh_Nghe", nganh_nghe, "")
    _set_canonical("Diem_Cham_Hook", hook_val, "")

    # Also expose unified MST & Email fields if sheet has them or via canonical keys
    if "MST" not in row_data and mst_val:
        row_data["MST"] = mst_val
    elif "MST" in row_data and not str(row_data.get("MST") or "").strip() and mst_val:
        row_data["MST"] = mst_val

    if "Email" not in row_data and primary_email:
        row_data["Email"] = primary_email
    elif "Email" in row_data and not str(row_data.get("Email") or "").strip() and primary_email:
        row_data["Email"] = primary_email

    return row_data


def _fast_count_rows(xlsx_path: Path) -> int:
    """Count non-empty data rows quickly in read_only mode."""
    with get_file_lock(xlsx_path):
        try:
            wb = openpyxl.load_workbook(xlsx_path, read_only=True, data_only=True)
            try:
                ws = wb.active
                count = 0
                for idx, row in enumerate(ws.iter_rows(values_only=True), start=1):
                    if idx == 1:
                        continue
                    if row and any(v is not None and str(v).strip() != "" for v in row):
                        count += 1
                return count
            finally:
                wb.close()
        except Exception:
            return 0


class UnifiedDataHubService:
    """Centralized manager for customer Excel workbooks across Data_KH, Copilot, and Automation_MB."""

    def __init__(self) -> None:
        self._state_lock = threading.RLock()
        DATA_KH_DIR.mkdir(parents=True, exist_ok=True)
        self._row_count_cache: dict[tuple[str, float], int] = {}

    def _get_cached_row_count(self, path: Path, mtime: float) -> int:
        key = (str(path.resolve()), round(mtime, 3))
        cached = self._row_count_cache.get(key)
        if cached is not None:
            return cached
        cnt = _fast_count_rows(path)
        self._row_count_cache[key] = cnt
        return cnt

    def resolve_hub_file(self, filename_or_path: str) -> Path:
        """Resolve Excel files within the customer, backup, or bundled demo folders."""
        raw = str(filename_or_path or "").strip().strip('"').strip("'")
        if not raw:
            raise ValueError("Đường dẫn file .xlsx không được để trống.")

        cand = Path(raw).expanduser()
        if cand.is_absolute():
            resolved = cand.resolve()
            if not resolved.exists() or not resolved.is_file():
                raise FileNotFoundError(f"Không tìm thấy file Excel: {resolved}")
            if resolved.suffix.lower() != ".xlsx":
                raise ValueError("Chỉ hỗ trợ định dạng file .xlsx.")
            allowed = (
                resolved.is_relative_to(DATA_KH_DIR.resolve())
                or resolved.is_relative_to(BACKUPS_DIR.resolve())
                or resolved == (COPILOT_DATA_DIR / "mock_customers.xlsx").resolve()
            )
            if not allowed:
                raise ValueError(
                    "Chỉ cho phép chọn Excel trong data/customers/, data/backups/ hoặc file mẫu."
                )
            return resolved

        safe_name = Path(raw).name
        for base in (DATA_KH_DIR, BACKUPS_DIR):
            target = (base / safe_name).resolve()
            if target.exists() and target.is_file() and target.suffix.lower() == ".xlsx":
                return target

        demo = (COPILOT_DATA_DIR / "mock_customers.xlsx").resolve()
        if safe_name == demo.name and demo.is_file():
            return demo

        raise FileNotFoundError(f"Không tìm thấy file Excel '{raw}' trong kho dữ liệu.")

    def list_hub_files(self, active_path: Path | None = None) -> dict[str, Any]:
        """List available Excel files in data/customers/ and mock_customers.xlsx in data/."""
        DATA_KH_DIR.mkdir(parents=True, exist_ok=True)
        sources: list[tuple[str, Path]] = [
            ("Data_KH", DATA_KH_DIR),
            ("Mẫu Demo", COPILOT_DATA_DIR),
        ]
        seen_paths: set[str] = set()
        items: list[dict[str, Any]] = []

        for source_label, folder in sources:
            if not folder.exists():
                continue
            for f in sorted(folder.glob("*.xlsx")):
                if f.name.startswith("~$") or f.name.startswith(".~"):
                    continue
                if source_label == "Mẫu Demo" and f.name != "mock_customers.xlsx":
                    continue
                resolved_str = str(f.resolve())
                if resolved_str in seen_paths:
                    continue
                seen_paths.add(resolved_str)

                stat = f.stat()
                items.append(
                    {
                        "name": f.name,
                        "path": resolved_str,
                        "source": source_label,
                        "size_kb": round(stat.st_size / 1024.0, 1),
                        "modified_at": datetime.fromtimestamp(stat.st_mtime).strftime(
                            "%Y-%m-%dT%H:%M:%S"
                        ),
                        "row_count": self._get_cached_row_count(f, stat.st_mtime),
                    }
                )

        act_name = active_path.name if active_path and active_path.exists() else ""
        act_path_str = str(active_path.resolve()) if active_path and active_path.exists() else ""
        return {
            "active_file": act_name,
            "active_path": act_path_str,
            "files": items,
        }

    def save_upload_to_data_kh(self, original_filename: str, content: bytes) -> Path:
        """Validate and save an uploaded .xlsx file directly into Data_KH/ with backup protection."""
        safe_name = validate_xlsx_upload(original_filename, content, max_bytes=MAX_UPLOAD_BYTES)

        DATA_KH_DIR.mkdir(parents=True, exist_ok=True)
        dest = (DATA_KH_DIR / safe_name).resolve()
        if dest.parent != DATA_KH_DIR.resolve():
            raise ValueError("Tên file tải lên không hợp lệ.")

        with get_file_lock(dest):
            if dest.exists():
                create_workbook_backup(dest)
            dest.write_bytes(content)
            # Invalidate row count cache
            self._row_count_cache.clear()
        return dest


unified_data_hub = UnifiedDataHubService()
