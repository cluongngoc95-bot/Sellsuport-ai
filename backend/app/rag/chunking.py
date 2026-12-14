"""Vietnamese diacritic-aware tokenization and overlapping word-boundary chunking."""

from __future__ import annotations

import re
import unicodedata

DEFAULT_CHUNK_SIZE = 450
DEFAULT_CHUNK_OVERLAP = 80


def tokenize_vi_preserved(text: str) -> list[str]:
    """Tokenize Vietnamese text preserving tone/diacritic marks (e.g., 'bận' != 'bàn')."""
    if not isinstance(text, str):
        return []
    normalized = unicodedata.normalize("NFC", text.lower())
    return re.findall(r"[^\W_]+", normalized, flags=re.UNICODE)


def tokenize_vi_folded(text: str) -> list[str]:
    """Tokenize Vietnamese text with diacritics stripped and 'đ' -> 'd' for unaccented recall."""
    if not isinstance(text, str):
        return []
    nfd = unicodedata.normalize("NFD", text.lower())
    stripped = "".join(ch for ch in nfd if unicodedata.category(ch) != "Mn").replace("đ", "d")
    return re.findall(r"[a-z0-9]+", stripped)


def chunk_text(
    text: str,
    chunk_size: int = DEFAULT_CHUNK_SIZE,
    chunk_overlap: int = DEFAULT_CHUNK_OVERLAP,
) -> list[str]:
    """Split text into overlapping word-boundary chunks with strict parameter validation."""
    if chunk_size <= 0:
        raise ValueError("chunk_size must be positive")
    if chunk_overlap < 0 or chunk_overlap >= chunk_size:
        raise ValueError("chunk_overlap must be >= 0 and smaller than chunk_size")
    if not isinstance(text, str):
        return []
    clean = " ".join(text.split())
    if not clean:
        return []

    chunks: list[str] = []
    start = 0
    while start < len(clean):
        end = min(start + chunk_size, len(clean))
        if end < len(clean):
            boundary = clean.rfind(" ", start + chunk_size // 2, end)
            if boundary > start:
                end = boundary
        piece = clean[start:end].strip()
        if piece:
            chunks.append(piece)
        if end >= len(clean):
            break
        next_start = max(start + 1, end - chunk_overlap)
        start = next_start
    return chunks
