export type WorkspaceTab = 'hub' | 'context' | 'copilot' | 'setup';
export type ThemeMode = 'professional' | 'light' | 'dark' | 'system';
export type UiScaleMode = 'auto' | 'compact' | 'normal' | 'large';
export type LayoutScrollMode = 'auto' | 'cockpit' | 'scroll';

// ==========================================
// Context Knowledge Base Types
// ==========================================

export type ContextCategory = 'offers' | 'scripts' | 'objections' | 'general';

export interface ContextImageAsset {
  id: string;
  filename: string;
  original_name: string;
  mime_type: string;
  size_bytes: number;
  caption: string;
  url: string;
  created_at: string;
}

export interface ContextKnowledgeItem {
  id: string;
  category: ContextCategory;
  title: string;
  content: string;
  tags: string[];
  pinned: boolean;
  enabled: boolean;
  images: ContextImageAsset[];
  created_at: string;
  updated_at: string;
}

export interface ContextStats {
  total: number;
  enabled_count: number;
  active_images_count: number;
  by_category: Record<string, number>;
}

export interface ContextListResponse {
  items: ContextKnowledgeItem[];
  stats: ContextStats;
  categories?: Record<string, string>;
  updated_at: string;
}

export interface CompiledContextResponse {
  compiled_prompt: string;
  char_count: number;
  stats: ContextStats;
}

// ==========================================
// Data Hub & MST Enrichment Types
// ==========================================

export interface HubFileItem {
  name: string;
  path: string;
  source: string;
  size_kb: number;
  modified_at: string;
  row_count: number;
}

export interface HubFilesResponse {
  active_file: string | null;
  active_path: string | null;
  files: HubFileItem[];
}

export interface LeadPaginationMeta {
  total: number;
  page: number;
  page_size: number;
  pages: number;
  search?: string;
  status_filter?: string;
}

export interface HubUploadResponse {
  ok: boolean;
  active_file: string;
  active_path: string;
  headers: string[];
  row_count: number;
  column_mapping: Record<string, string>;
}

export interface HubSelectResponse {
  ok: boolean;
  active_file: string;
  active_path: string;
  headers: string[];
  row_count: number;
  column_mapping: Record<string, string>;
  preview_rows?: Record<string, unknown>[];
}

export interface HubPreviewResponse {
  active_file: string | null;
  headers: string[];
  column_mapping: Record<string, string>;
  rows: Record<string, unknown>[];
  total: number;
}

export type EnrichmentJobState =
  | 'idle'
  | 'running'
  | 'completed'
  | 'cancelled'
  | 'error';

export type EnrichmentOverwriteMode = 'append_red' | 'empty_only';

export interface EnrichmentStartPayload {
  file_path: string;
  mst_column: string;
  province_filter: string;
  only_active: boolean;
  overwrite_mode: EnrichmentOverwriteMode | string;
  save_in_place: boolean;
  output_path?: string;
  enrich_industry?: boolean;
  industry_use_ai?: boolean;
}

export interface EnrichmentStartResponse {
  ok: boolean;
  job_id: string;
  status: EnrichmentJobState;
  total: number;
}

export interface EnrichmentStatusResponse {
  job_id: string | null;
  status: EnrichmentJobState;
  processed: number;
  total: number;
  matched: number;
  skipped: number;
  current_mst: string | null;
  output_file: string | null;
  recent_logs: string[];
  error: string | null;
}

// ==========================================
// Hybrid STT Contract Types
// ==========================================

export type HybridSttMode = 'browser_webspeech' | 'local_lightweight' | 'mock_transcript';

export interface HybridSttResponse {
  transcript: string;
  source: 'browser' | 'local' | 'mock';
  latency_ms: number;
  battlecard_triggered: Record<string, unknown> | null;
}

// ==========================================
// Pure Field Extraction & Validation Helpers
// ==========================================

function readFirstMatchingField(
  row: Record<string, unknown> | null | undefined,
  candidateKeys: string[]
): string {
  if (!row) return '';
  for (const key of candidateKeys) {
    const val = row[key];
    if (val !== undefined && val !== null && String(val).trim() !== '') {
      return String(val).trim();
    }
  }
  const entries = Object.entries(row);
  for (const [k, v] of entries) {
    const normalizedKey = k.toLowerCase().trim();
    if (
      candidateKeys.some((cand) => normalizedKey.includes(cand.toLowerCase())) &&
      v !== undefined &&
      v !== null &&
      String(v).trim() !== ''
    ) {
      return String(v).trim();
    }
  }
  return '';
}

export function extractLeadPhone(
  row: Record<string, unknown> | null | undefined
): string {
  return readFirstMatchingField(row, [
    'SDT',
    'phone_khdn',
    'So_Dien_Thoai',
    'Dien_Thoai',
    'Phone',
    'phone',
    'sdt',
    'tel',
  ]);
}

export function extractLeadEmail(
  row: Record<string, unknown> | null | undefined
): string {
  return readFirstMatchingField(row, [
    'Email',
    'email',
    'email_khdn',
    'Mail',
    'E_mail',
  ]);
}

export function extractLeadMst(
  row: Record<string, unknown> | null | undefined
): string {
  return readFirstMatchingField(row, [
    'MST',
    'mst',
    'mst_khdn',
    'Ma_So_Thue',
    'Tax_Code',
  ]);
}

export function normalizeVietnamPhone(phone: string): string {
  const digitsOnly = phone.replace(/[\s.\-()+]/g, '');
  if (!digitsOnly) return '';
  if (digitsOnly.startsWith('84') && digitsOnly.length === 11) {
    return `0${digitsOnly.slice(2)}`;
  }
  return digitsOnly;
}

export function isValidVietnamMobile(phone: string): boolean {
  const normalized = normalizeVietnamPhone(phone);
  return /^0(3|5|7|8|9)\d{8}$/.test(normalized);
}
