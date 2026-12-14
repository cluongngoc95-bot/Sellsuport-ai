"""Typed records for the local SQLite data core."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any


@dataclass(frozen=True)
class LeadPage:
    leads: list[dict[str, Any]]
    total: int
    page: int
    page_size: int


@dataclass(frozen=True)
class ExcelSyncState:
    file_path: str
    source_file_hash: str
    headers: list[str]
    column_mapping: dict[str, str]
    dirty: bool
    last_synced: str


class DataCoreValidationError(ValueError):
    def __init__(self, message: str, *, code: str, details: dict[str, Any] | None = None) -> None:
        super().__init__(message)
        self.code = code
        self.details = details or {}


class ExcelSyncConflictError(RuntimeError):
    """The workbook changed outside the app while SQLite has unsynced edits."""

