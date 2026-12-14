"""SQLite WAL repository for leads, call history, and Excel schema mappings."""

from __future__ import annotations

import hashlib
import json
import sqlite3
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from app.db.models import DataCoreValidationError, ExcelSyncState, LeadPage

BACKEND_DIR = Path(__file__).resolve().parents[2]
PROJECT_DIR = BACKEND_DIR.parent
DEFAULT_DB_PATH = PROJECT_DIR / "data" / "telesale_core.db"


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _normalize_phone(value: Any) -> str:
    return "".join(ch for ch in str(value or "") if ch.isdigit())


def _json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, default=str, separators=(",", ":"))


class SQLiteManager:
    """Serialized sqlite3 access with WAL enabled and all values parameterized."""

    def __init__(self, db_path: str | Path = DEFAULT_DB_PATH) -> None:
        self.db_path = Path(db_path).expanduser().resolve()
        self._lock = threading.RLock()
        self._conn: sqlite3.Connection | None = None

    def _connection(self) -> sqlite3.Connection:
        if self._conn is None:
            self.db_path.parent.mkdir(parents=True, exist_ok=True)
            conn = sqlite3.connect(str(self.db_path), timeout=30.0, check_same_thread=False)
            conn.row_factory = sqlite3.Row
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute("PRAGMA foreign_keys=ON")
            conn.execute("PRAGMA busy_timeout=30000")
            self._conn = conn
        return self._conn

    def initialize(self) -> None:
        schema = """
        CREATE TABLE IF NOT EXISTS leads (
            lead_key TEXT PRIMARY KEY,
            public_id TEXT NOT NULL,
            file_path TEXT NOT NULL,
            source_file_hash TEXT NOT NULL,
            row_index INTEGER NOT NULL,
            normalized_phone TEXT NOT NULL DEFAULT '',
            contact_name TEXT NOT NULL DEFAULT '',
            company_name TEXT NOT NULL DEFAULT '',
            call_status TEXT NOT NULL DEFAULT '',
            data_json TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            UNIQUE(file_path, row_index)
        );
        CREATE INDEX IF NOT EXISTS idx_leads_page ON leads(file_path, row_index);
        CREATE INDEX IF NOT EXISTS idx_leads_status ON leads(file_path, call_status);
        CREATE INDEX IF NOT EXISTS idx_leads_phone ON leads(file_path, normalized_phone);

        CREATE TABLE IF NOT EXISTS call_logs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            lead_key TEXT NOT NULL,
            event_type TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_call_logs_lead ON call_logs(lead_key, created_at DESC);

        CREATE TABLE IF NOT EXISTS lead_column_mappings (
            file_path TEXT NOT NULL,
            source_file_hash TEXT NOT NULL,
            source_header TEXT NOT NULL,
            canonical_field TEXT NOT NULL,
            column_order INTEGER NOT NULL,
            PRIMARY KEY(file_path, source_file_hash, source_header)
        );

        CREATE TABLE IF NOT EXISTS excel_sync_state (
            file_path TEXT PRIMARY KEY,
            source_file_hash TEXT NOT NULL,
            headers_json TEXT NOT NULL,
            column_mapping_json TEXT NOT NULL,
            dirty INTEGER NOT NULL DEFAULT 0,
            last_synced TEXT NOT NULL
        );
        """
        with self._lock:
            conn = self._connection()
            conn.executescript(schema)
            conn.commit()

    def close(self) -> None:
        with self._lock:
            if self._conn is not None:
                self._conn.close()
                self._conn = None

    def get_sync_state(self, file_path: str | Path) -> ExcelSyncState | None:
        path = str(Path(file_path).resolve())
        self.initialize()
        with self._lock:
            row = self._connection().execute(
                "SELECT * FROM excel_sync_state WHERE file_path = ?", (path,)
            ).fetchone()
            if row is None:
                return None
            return ExcelSyncState(
                file_path=path,
                source_file_hash=str(row["source_file_hash"]),
                headers=json.loads(row["headers_json"]),
                column_mapping=json.loads(row["column_mapping_json"]),
                dirty=bool(row["dirty"]),
                last_synced=str(row["last_synced"]),
            )

    def replace_file_rows(
        self,
        file_path: str | Path,
        source_file_hash: str,
        headers: list[str],
        column_mapping: dict[str, str],
        leads: list[dict[str, Any]],
    ) -> dict[str, int]:
        path = str(Path(file_path).resolve())
        self.initialize()
        now = _now()
        seen_phones: set[str] = set()
        accepted: list[tuple[str, str, int, str, str, str, str, str]] = []
        duplicates = 0
        for position, lead in enumerate(leads, start=1):
            row_index = int(lead.get("row_index") or position + 1)
            public_id = str(lead.get("ID") or f"ROW_{row_index}").strip()
            phone = _normalize_phone(lead.get("SDT") or lead.get("phone"))
            if phone and phone in seen_phones:
                duplicates += 1
                continue
            if phone:
                seen_phones.add(phone)
            lead_key = hashlib.sha256(f"{path}\0{row_index}".encode("utf-8")).hexdigest()
            accepted.append(
                (
                    lead_key,
                    public_id,
                    row_index,
                    phone,
                    str(lead.get("Ten_Khach") or "").strip(),
                    str(lead.get("Cong_Ty") or "").strip(),
                    str(lead.get("Trang_Thai_Goi") or "").strip(),
                    _json(lead),
                )
            )

        with self._lock:
            conn = self._connection()
            try:
                conn.execute("BEGIN IMMEDIATE")
                conn.execute("DELETE FROM leads WHERE file_path = ?", (path,))
                conn.executemany(
                    """INSERT INTO leads (
                        lead_key, public_id, file_path, source_file_hash, row_index,
                        normalized_phone, contact_name, company_name, call_status,
                        data_json, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                    [
                        (
                            lead_key,
                            public_id,
                            path,
                            source_file_hash,
                            row_index,
                            phone,
                            name,
                            company,
                            status,
                            payload,
                            now,
                            now,
                        )
                        for (
                            lead_key,
                            public_id,
                            row_index,
                            phone,
                            name,
                            company,
                            status,
                            payload,
                        ) in accepted
                    ],
                )
                conn.execute(
                    "DELETE FROM lead_column_mappings WHERE file_path = ?", (path,)
                )
                conn.executemany(
                    """INSERT INTO lead_column_mappings
                    (file_path, source_file_hash, source_header, canonical_field, column_order)
                    VALUES (?, ?, ?, ?, ?)""",
                    [
                        (path, source_file_hash, header, canonical, idx)
                        for idx, header in enumerate(headers)
                        for canonical in [
                            next(
                                (field for field, mapped_header in column_mapping.items() if mapped_header == header),
                                header,
                            )
                        ]
                    ],
                )
                conn.execute(
                    """INSERT INTO excel_sync_state
                    (file_path, source_file_hash, headers_json, column_mapping_json, dirty, last_synced)
                    VALUES (?, ?, ?, ?, 0, ?)
                    ON CONFLICT(file_path) DO UPDATE SET
                        source_file_hash=excluded.source_file_hash,
                        headers_json=excluded.headers_json,
                        column_mapping_json=excluded.column_mapping_json,
                        dirty=0,
                        last_synced=excluded.last_synced""",
                    (path, source_file_hash, _json(headers), _json(column_mapping), now),
                )
                conn.commit()
            except Exception:
                conn.rollback()
                raise
        return {"imported": len(accepted), "duplicates": duplicates}

    def list_leads(
        self,
        file_path: str | Path,
        *,
        page: int = 1,
        page_size: int = 5000,
        search: str = "",
        status_filter: str = "",
    ) -> LeadPage:
        path = str(Path(file_path).resolve())
        self.initialize()
        where = ["file_path = ?"]
        params: list[Any] = [path]
        if status_filter.strip():
            where.append("call_status = ?")
            params.append(status_filter.strip())
        if search.strip():
            pattern = f"%{search.strip()}%"
            where.append("(public_id LIKE ? OR contact_name LIKE ? OR company_name LIKE ? OR normalized_phone LIKE ?)")
            params.extend((pattern, pattern, pattern, pattern))
        clause = " AND ".join(where)
        offset = (page - 1) * page_size
        with self._lock:
            conn = self._connection()
            total = int(
                conn.execute(f"SELECT COUNT(*) FROM leads WHERE {clause}", tuple(params)).fetchone()[0]
            )
            rows = conn.execute(
                f"SELECT data_json FROM leads WHERE {clause} ORDER BY row_index LIMIT ? OFFSET ?",
                (*params, page_size, offset),
            ).fetchall()
        return LeadPage(
            leads=[json.loads(row["data_json"]) for row in rows],
            total=total,
            page=page,
            page_size=page_size,
        )

    def update_lead(
        self,
        file_path: str | Path,
        lead_ref: str,
        updates: dict[str, Any],
        *,
        increment_call_count: bool = False,
    ) -> dict[str, Any] | None:
        path = str(Path(file_path).resolve())
        self.initialize()
        ref = str(lead_ref).strip()
        with self._lock:
            conn = self._connection()
            if ref.upper().startswith("ROW_"):
                row_ref = ref[4:]
            else:
                row_ref = ref
            row = conn.execute(
                """SELECT lead_key, row_index, data_json FROM leads
                WHERE file_path = ? AND (public_id = ? OR CAST(row_index AS TEXT) = ?)
                ORDER BY CASE WHEN public_id = ? THEN 0 ELSE 1 END LIMIT 1""",
                (path, ref, row_ref, ref),
            ).fetchone()
            if row is None:
                return None
            payload = json.loads(row["data_json"])
            state = conn.execute(
                "SELECT column_mapping_json FROM excel_sync_state WHERE file_path=?", (path,)
            ).fetchone()
            field_mapping = json.loads(state["column_mapping_json"]) if state else {}
            if increment_call_count and updates.get("So_Lan_Goi") is None:
                try:
                    payload["So_Lan_Goi"] = int(float(payload.get("So_Lan_Goi") or 0)) + 1
                except (TypeError, ValueError):
                    payload["So_Lan_Goi"] = 1
            for key, value in updates.items():
                if value is not None and key not in {"ID", "row_index", "increment_call_count"}:
                    payload[key] = value
                    source_header = field_mapping.get(key)
                    if source_header:
                        payload[source_header] = value
            now = _now()
            try:
                conn.execute("BEGIN IMMEDIATE")
                conn.execute(
                    """UPDATE leads SET data_json=?, call_status=?, contact_name=?, company_name=?,
                    updated_at=? WHERE lead_key=?""",
                    (
                        _json(payload),
                        str(payload.get("Trang_Thai_Goi") or "").strip(),
                        str(payload.get("Ten_Khach") or "").strip(),
                        str(payload.get("Cong_Ty") or "").strip(),
                        now,
                        row["lead_key"],
                    ),
                )
                conn.execute(
                    "INSERT INTO call_logs (lead_key, event_type, payload_json, created_at) VALUES (?, ?, ?, ?)",
                    (row["lead_key"], "lead_updated", _json(updates), now),
                )
                conn.execute(
                    "UPDATE excel_sync_state SET dirty=1 WHERE file_path=?", (path,)
                )
                conn.commit()
            except Exception:
                conn.rollback()
                raise
            payload["ID"] = payload.get("ID") or f"ROW_{row['row_index']}"
            payload["row_index"] = int(row["row_index"])
            return payload

    def rows_for_export(self, file_path: str | Path) -> list[dict[str, Any]]:
        path = str(Path(file_path).resolve())
        self.initialize()
        with self._lock:
            rows = self._connection().execute(
                "SELECT row_index, data_json FROM leads WHERE file_path=? ORDER BY row_index",
                (path,),
            ).fetchall()
        result: list[dict[str, Any]] = []
        for row in rows:
            payload = json.loads(row["data_json"])
            payload["row_index"] = int(row["row_index"])
            result.append(payload)
        return result

    def mark_synced(self, file_path: str | Path, source_file_hash: str) -> None:
        path = str(Path(file_path).resolve())
        now = _now()
        self.initialize()
        with self._lock:
            conn = self._connection()
            conn.execute("BEGIN IMMEDIATE")
            conn.execute(
                "UPDATE leads SET source_file_hash=?, updated_at=? WHERE file_path=?",
                (source_file_hash, now, path),
            )
            conn.execute(
                "UPDATE excel_sync_state SET source_file_hash=?, dirty=0, last_synced=? WHERE file_path=?",
                (source_file_hash, now, path),
            )
            conn.commit()


sqlite_manager = SQLiteManager()
