import type { LeadRow } from '../../types/contract';

export const STATUS_OPTIONS = [
  'Chưa gọi',
  'Không nghe máy',
  'Đang bận/Gọi lại',
  'Không nhu cầu',
  'Đã gửi tài liệu',
  'Quan tâm/Hẹn demo',
] as const;

export const LEAD_FILTER_TABS = [
  'Tất cả',
  'Chưa gọi',
  'Hẹn gọi lại',
  'Quan tâm',
  'Không nhu cầu',
] as const;

export type LeadFilterTab = (typeof LEAD_FILTER_TABS)[number];

export type FieldPresenceMode = 'all' | 'has' | 'missing';
export type FieldPresenceScope = 'any' | 'all3' | 'ksp' | 'note' | 'status';

export interface LeadFieldPresence {
  hasKsp: boolean;
  hasNote: boolean;
  hasStatus: boolean;
}

function isMeaningfulCell(val: unknown): boolean {
  if (val === null || val === undefined) return false;
  const s = String(val).trim();
  return s !== '' && s !== '—' && s !== '-' && s.toLowerCase() !== 'none' && s.toLowerCase() !== 'null';
}

/**
 * Kiểm tra một dòng dữ liệu (LeadRow hoặc raw Excel row) đã có hay chưa có:
 * - Key Selling Point (Keyselling Point, Key Selling Point, Diem_Cham_Hook, Hook...)
 * - Ghi chú (Ghi_Chu_Chi_Tiet, ghi_chu, Ghi chú, Note...)
 * - Tình trạng (Tình trạng, Trạng thái, Tình trạng hoạt động, Trang_Thai_Goi != "Chưa gọi"...)
 */
export function inspectLeadFieldPresence(row: Record<string, unknown>): LeadFieldPresence {
  let hasKsp = false;
  let hasNote = false;
  let hasStatus = false;

  for (const [rawKey, val] of Object.entries(row)) {
    const k = rawKey.trim().toLowerCase();
    if (!isMeaningfulCell(val)) continue;
    const strVal = String(val).trim();

    if (
      k === 'diem_cham_hook' ||
      k.includes('keyselling') ||
      k.includes('key selling') ||
      k.includes('key_selling') ||
      k.includes('điểm chạm') ||
      k.includes('diem cham') ||
      k === 'hook'
    ) {
      // Bỏ qua chuỗi placeholder khi không có hook thật
      if (!strVal.toLowerCase().startsWith('chưa có')) {
        hasKsp = true;
      }
      continue;
    }

    if (
      k === 'ghi_chu_chi_tiet' ||
      k === 'ghi_chu' ||
      k === 'ghi chú' ||
      k === 'ghi chu' ||
      k === 'note' ||
      k === 'notes' ||
      k.includes('ghi chú') ||
      k.includes('ghi_chu')
    ) {
      hasNote = true;
      continue;
    }

    if (
      k === 'tình trạng' ||
      k === 'tinh trang' ||
      k === 'tinh_trang' ||
      k === 'trạng thái' ||
      k === 'trang thai' ||
      k === 'tình trạng hoạt động' ||
      k === 'trang_thai_email' ||
      k === 'status'
    ) {
      if (strVal.toLowerCase() !== 'chưa gọi') {
        hasStatus = true;
      }
      continue;
    }

    if (k === 'trang_thai_goi') {
      if (strVal.toLowerCase() !== 'chưa gọi') {
        hasStatus = true;
      }
    }
  }

  return { hasKsp, hasNote, hasStatus };
}

export function matchesFieldPresenceFilter(
  row: Record<string, unknown>,
  mode: FieldPresenceMode,
  scope: FieldPresenceScope = 'any'
): boolean {
  if (mode === 'all') return true;
  const { hasKsp, hasNote, hasStatus } = inspectLeadFieldPresence(row);

  if (mode === 'has') {
    if (scope === 'ksp') return hasKsp;
    if (scope === 'note') return hasNote;
    if (scope === 'status') return hasStatus;
    if (scope === 'all3') return hasKsp && hasNote && hasStatus;
    return hasKsp || hasNote || hasStatus;
  }

  // mode === 'missing'
  if (scope === 'ksp') return !hasKsp;
  if (scope === 'note') return !hasNote;
  if (scope === 'status') return !hasStatus;
  if (scope === 'all3') return !hasKsp || !hasNote || !hasStatus;
  return !hasKsp && !hasNote && !hasStatus;
}

export const QUICK_TAGS = [
  '[Đã gửi tài liệu]',
  '[Đúng người quyết định]',
  '[Đang dùng bên khác]',
  '[Hẹn gọi lại chiều]',
  '[Sai số/Không nghe máy]',
] as const;

export interface LeadsApiResponse {
  headers: string[];
  leads: LeadRow[];
  file: string;
  file_path?: string;
  last_synced?: string;
  count?: number;
}

export interface PatchLeadResponse {
  lead: LeadRow;
  saved: boolean;
  file?: string;
  last_synced?: string;
  backup_created?: string | null;
}

export interface SyncMeta {
  file: string;
  lastSynced: string;
}

export interface LeadMlScore {
  ID: string;
  row_index?: number;
  score: number;
  tier: 'HOT' | 'WARM' | 'COLD';
  win_probability: number;
  reasons: string[];
  recommended_action: string;
}

export interface ScoreLeadsMlResponse {
  scores: LeadMlScore[];
  summary: {
    hot: number;
    warm: number;
    cold: number;
    avg_score: number;
  };
  latency_ms: number;
}

const SYNC_EVENT_NAME = 'telesale:leads-sync-meta';

export function emitLeadsSyncMeta(meta: SyncMeta): void {
  window.dispatchEvent(new CustomEvent<SyncMeta>(SYNC_EVENT_NAME, { detail: meta }));
}

export function subscribeLeadsSyncMeta(listener: (meta: SyncMeta) => void): () => void {
  const handler = (event: Event) => {
    const custom = event as CustomEvent<SyncMeta>;
    if (custom.detail) {
      listener(custom.detail);
    }
  };
  window.addEventListener(SYNC_EVENT_NAME, handler);
  return () => window.removeEventListener(SYNC_EVENT_NAME, handler);
}

export function matchesStatusFilter(statusRaw: string, filterTab: LeadFilterTab): boolean {
  if (filterTab === 'Tất cả') return true;
  const s = (statusRaw || '').trim().toLowerCase();

  if (filterTab === 'Chưa gọi') {
    return s === '' || s.includes('chưa gọi');
  }
  if (filterTab === 'Hẹn gọi lại') {
    return (
      s.includes('gọi lại') ||
      s.includes('đang bận') ||
      s.includes('hẹn gọi') ||
      s.includes('không nghe')
    );
  }
  if (filterTab === 'Quan tâm') {
    return (
      s.includes('quan tâm') ||
      s.includes('demo') ||
      s.includes('tài liệu') ||
      s.includes('chốt')
    );
  }
  if (filterTab === 'Không nhu cầu') {
    return s.includes('không nhu cầu') || s.includes('từ chối') || s.includes('sai số');
  }
  return true;
}

export function getStatusBadgeClass(statusRaw: string): string {
  const s = (statusRaw || '').trim().toLowerCase();
  if (!s || s.includes('chưa gọi')) {
    return 'border-slate-700 bg-slate-800/90 text-slate-300';
  }
  if (s.includes('quan tâm') || s.includes('demo')) {
    return 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300';
  }
  if (s.includes('tài liệu') || s.includes('email')) {
    return 'border-sky-500/40 bg-sky-500/15 text-sky-300';
  }
  if (s.includes('gọi lại') || s.includes('bận')) {
    return 'border-amber-500/40 bg-amber-500/15 text-amber-300';
  }
  if (s.includes('không nhu cầu') || s.includes('không nghe') || s.includes('sai số')) {
    return 'border-rose-500/40 bg-rose-500/15 text-rose-300';
  }
  return 'border-indigo-500/40 bg-indigo-500/15 text-indigo-300';
}

export function formatNowDateTime(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatNoteTimestamp(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `[${pad(d.getDate())}/${pad(d.getMonth() + 1)} ${pad(d.getHours())}:${pad(d.getMinutes())}]`;
}

export function formatSyncClock(value?: string | null): string {
  if (!value) return '--:--:--';
  const parts = value.trim().split(' ');
  return parts.length >= 2 ? parts[1] : value;
}

async function parseErrorMessage(res: Response): Promise<string> {
  try {
    const data = (await res.json()) as { detail?: string; message?: string };
    if (data.detail) return data.detail;
    if (data.message) return data.message;
  } catch {
    // Fallback to status text
  }
  return `Lỗi máy chủ (${res.status})`;
}

export class ApiHttpError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function fetchLeadsApi(): Promise<LeadsApiResponse> {
  const res = await fetch('/api/leads');
  if (!res.ok) {
    throw new ApiHttpError(res.status, await parseErrorMessage(res));
  }
  return (await res.json()) as LeadsApiResponse;
}

export async function loadLeadsByFileApi(file: File): Promise<LeadsApiResponse> {
  const form = new FormData();
  form.append('file', file);
  const res = await fetch('/api/leads/load', {
    method: 'POST',
    body: form,
  });
  if (!res.ok) {
    throw new ApiHttpError(res.status, await parseErrorMessage(res));
  }
  return (await res.json()) as LeadsApiResponse;
}

export async function loadLeadsByPathApi(filePath: string): Promise<LeadsApiResponse> {
  const res = await fetch('/api/leads/load', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ file_path: filePath }),
  });
  if (!res.ok) {
    throw new ApiHttpError(res.status, await parseErrorMessage(res));
  }
  return (await res.json()) as LeadsApiResponse;
}

export async function patchLeadApi(
  leadRef: string | number,
  payload: Record<string, unknown>
): Promise<PatchLeadResponse> {
  const res = await fetch(`/api/leads/${encodeURIComponent(String(leadRef))}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    throw new ApiHttpError(res.status, await parseErrorMessage(res));
  }
  return (await res.json()) as PatchLeadResponse;
}

export async function scoreLeadsMlApi(
  leads: LeadRow[]
): Promise<ScoreLeadsMlResponse> {
  const res = await fetch('/api/ml/score-leads', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ leads }),
  });
  if (!res.ok) {
    throw new ApiHttpError(res.status, await parseErrorMessage(res));
  }
  return (await res.json()) as ScoreLeadsMlResponse;
}

export interface ScriptSegment {
  type: 'text' | 'value' | 'fallback';
  content: string;
  varName?: string;
}

const INVALID_LITERAL_VALUES = new Set(['null', 'undefined', 'nan', 'none']);

const FRIENDLY_FALLBACKS: Record<string, string> = {
  danh_xung: 'Anh/Chị',
  ten_khach: 'Quý khách',
  chuc_vu: 'Quản lý',
  cong_ty: 'quý công ty',
  nganh_nghe: 'lĩnh vực của mình',
  diem_cham_hook: 'tối ưu quy trình kinh doanh',
  sdt: '[SĐT]',
};

export function resolveLeadVariable(
  lead: Record<string, unknown> | null | undefined,
  varName: string
): string {
  if (!lead) return '';
  const cleanName = varName.trim();
  if (!cleanName) return '';

  let raw: unknown = lead[cleanName];
  if (raw === undefined || raw === null || raw === '') {
    const lowerTarget = cleanName.toLowerCase();
    const matchedKey = Object.keys(lead).find(
      (k) => k.toLowerCase() === lowerTarget
    );
    if (matchedKey !== undefined) {
      raw = lead[matchedKey];
    }
  }

  if (raw === undefined || raw === null) return '';
  const str = String(raw).trim();
  if (!str || INVALID_LITERAL_VALUES.has(str.toLowerCase())) {
    return '';
  }
  return str;
}

export function getVariableFallbackLabel(varName: string): string {
  const cleanName = varName.trim();
  if (!cleanName) return '[Thông tin]';
  const friendly = FRIENDLY_FALLBACKS[cleanName.toLowerCase()];
  if (friendly) return friendly;
  return `[${cleanName.replace(/_/g, ' ')}]`;
}

export function interpolateScriptSegments(
  template: string,
  lead: Record<string, unknown> | null | undefined
): ScriptSegment[] {
  if (!template) return [];
  const parts = template.split(/(\{\{[^}]*\}\})/g);
  const segments: ScriptSegment[] = [];

  for (const part of parts) {
    if (!part) continue;
    const match = /^\{\{\s*([^}]*?)\s*\}\}$/.exec(part);
    if (!match) {
      segments.push({ type: 'text', content: part });
      continue;
    }
    const varName = match[1].trim();
    const resolved = resolveLeadVariable(lead, varName);
    if (resolved) {
      segments.push({ type: 'value', content: resolved, varName });
    } else {
      segments.push({
        type: 'fallback',
        content: getVariableFallbackLabel(varName),
        varName,
      });
    }
  }

  return segments;
}

export function interpolateScript(
  template: string,
  lead: Record<string, unknown> | null | undefined
): string {
  return interpolateScriptSegments(template, lead)
    .map((s) => s.content)
    .join('');
}
