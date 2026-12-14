/**
 * Vietnamese diacritic-aware tokenization and overlapping word-boundary chunking.
 * Exact TypeScript port of backend/app/rag/chunking.py for Cloudflare Workers (<1ms CPU).
 */

export const DEFAULT_CHUNK_SIZE = 450;
export const DEFAULT_CHUNK_OVERLAP = 80;

/**
 * Tokenize Vietnamese text preserving tone/diacritic marks (e.g., "bận" !== "bàn").
 */
export function tokenizeViPreserved(text: string): string[] {
  if (typeof text !== 'string' || !text) return [];
  const normalized = text.toLowerCase().normalize('NFC');
  return normalized.match(/[\p{L}\p{N}]+/gu) ?? [];
}

/**
 * Strip Vietnamese diacritics and convert "đ" -> "d" for unaccented / regional dialect recall.
 */
export function foldVietnamese(text: string): string {
  if (typeof text !== 'string' || !text) return '';
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{Mn}+/gu, '')
    .replace(/đ/g, 'd');
}

/**
 * Tokenize Vietnamese text with diacritics stripped ("đang bận" -> ["dang", "ban"]).
 */
export function tokenizeViFolded(text: string): string[] {
  const stripped = foldVietnamese(text);
  return stripped.match(/[a-z0-9]+/g) ?? [];
}

/**
 * Normalized space-joined folded Vietnamese string for exact phrase boundary matching.
 */
export function normalizeViPhrase(text: string): string {
  return tokenizeViFolded(text).join(' ');
}

/**
 * Split text into overlapping word-boundary chunks.
 */
export function chunkText(
  text: string,
  chunkSize = DEFAULT_CHUNK_SIZE,
  chunkOverlap = DEFAULT_CHUNK_OVERLAP
): string[] {
  if (chunkSize <= 0) {
    throw new Error('chunkSize must be positive');
  }
  if (chunkOverlap < 0 || chunkOverlap >= chunkSize) {
    throw new Error('chunkOverlap must be >= 0 and smaller than chunkSize');
  }
  if (typeof text !== 'string') return [];
  const clean = text.trim().replace(/\s+/g, ' ');
  if (!clean) return [];

  const chunks: string[] = [];
  let start = 0;
  while (start < clean.length) {
    let end = Math.min(start + chunkSize, clean.length);
    if (end < clean.length) {
      const minBoundary = start + Math.floor(chunkSize / 2);
      const boundary = clean.lastIndexOf(' ', end);
      if (boundary >= minBoundary && boundary > start) {
        end = boundary;
      }
    }
    const piece = clean.slice(start, end).trim();
    if (piece) {
      chunks.push(piece);
    }
    if (end >= clean.length) break;
    start = Math.max(start + 1, end - chunkOverlap);
  }
  return chunks;
}
