import { useTelesaleStore } from '../../store/useTelesaleStore';
import { loadGroqApiKey } from '../ai/aiConfig';
import { emitLeadsSyncMeta } from '../leads/leadsUtils';
import type { LeadRow } from '../../types/contract';
import type {
  EnrichmentStartPayload,
  EnrichmentStartResponse,
  EnrichmentStatusResponse,
  HubFilesResponse,
  HubPreviewResponse,
  HubSelectResponse,
  HubUploadResponse,
} from '../../types/unifiedContract';

async function parseApiResponse<T>(res: Response): Promise<T> {
  if (!res.ok) {
    let errorMsg = `HTTP ${res.status}`;
    try {
      const data = (await res.json()) as { detail?: unknown; message?: unknown };
      if (typeof data.detail === 'string' && data.detail.trim()) {
        errorMsg = data.detail;
      } else if (Array.isArray(data.detail) && data.detail.length > 0) {
        errorMsg = data.detail
          .map((item) =>
            typeof item === 'object' && item !== null && 'msg' in item
              ? String((item as { msg?: unknown }).msg ?? '')
              : String(item)
          )
          .filter(Boolean)
          .join('; ') || errorMsg;
      } else if (typeof data.message === 'string' && data.message.trim()) {
        errorMsg = data.message;
      }
    } catch {
      const text = await res.text().catch(() => '');
      if (text.trim()) errorMsg = text;
    }
    throw new Error(errorMsg);
  }
  return (await res.json()) as T;
}

export async function syncLeadsToCopilotStore(): Promise<void> {
  const res = await fetch('/api/leads');
  const data = await parseApiResponse<{
    leads: LeadRow[];
    headers?: string[];
    file?: string;
    last_synced?: string;
  }>(res);
  useTelesaleStore
    .getState()
    .setLeads(Array.isArray(data.leads) ? data.leads : [], data.headers);
  if (data.file || data.last_synced) {
    emitLeadsSyncMeta({
      file: data.file ?? '',
      lastSynced: data.last_synced ?? '',
    });
  }
}

export async function fetchHubFiles(): Promise<HubFilesResponse> {
  const res = await fetch('/api/hub/files');
  return parseApiResponse<HubFilesResponse>(res);
}

export async function uploadHubFile(file: File): Promise<HubUploadResponse> {
  const formData = new FormData();
  formData.append('file', file);
  const res = await fetch('/api/hub/upload', {
    method: 'POST',
    body: formData,
  });
  const data = await parseApiResponse<HubUploadResponse>(res);
  if (data.ok) {
    await syncLeadsToCopilotStore();
  }
  return data;
}

export async function selectHubFile(
  filePath: string
): Promise<HubSelectResponse> {
  const res = await fetch('/api/hub/select', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ file_path: filePath }),
  });
  const data = await parseApiResponse<HubSelectResponse>(res);
  if (data.ok) {
    await syncLeadsToCopilotStore();
  }
  return data;
}

export const FOCUS_HUB_TABLE_EVENT = 'telesale:focus-hub-table';

export function emitFocusHubTable(): void {
  window.dispatchEvent(new CustomEvent(FOCUS_HUB_TABLE_EVENT));
}

export async function fetchHubPreview(
  limit = 0
): Promise<HubPreviewResponse> {
  const res = await fetch(`/api/hub/preview?limit=${limit}`);
  if (res.status === 422 && limit === 0) {
    const fallbackRes = await fetch('/api/hub/preview?limit=500');
    return parseApiResponse<HubPreviewResponse>(fallbackRes);
  }
  return parseApiResponse<HubPreviewResponse>(res);
}

export interface SaveXlsxResult {
  saved: boolean;
  cancelled: boolean;
  fileName?: string;
}

interface SaveFilePickerHandle {
  name: string;
  createWritable: () => Promise<{
    write: (data: Blob) => Promise<void>;
    close: () => Promise<void>;
  }>;
}

export async function saveXlsxWithLocationPicker(
  blob: Blob,
  suggestedName = 'ket_qua.xlsx'
): Promise<SaveXlsxResult> {
  const safeName = suggestedName.toLowerCase().endsWith('.xlsx')
    ? suggestedName
    : `${suggestedName}.xlsx`;

  const picker = (
    window as unknown as {
      showSaveFilePicker?: (opts: {
        suggestedName?: string;
        types?: Array<{
          description: string;
          accept: Record<string, string[]>;
        }>;
      }) => Promise<SaveFilePickerHandle>;
    }
  ).showSaveFilePicker;

  if (typeof picker === 'function') {
    try {
      const handle = await picker({
        suggestedName: safeName,
        types: [
          {
            description: 'Excel Workbook (.xlsx)',
            accept: {
              'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['.xlsx'],
            },
          },
        ],
      });
      const writable = await handle.createWritable();
      await writable.write(blob);
      await writable.close();
      return { saved: true, cancelled: false, fileName: handle.name || safeName };
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        return { saved: false, cancelled: true };
      }
      // Fallback sang tải xuống trình duyệt nếu trình duyệt chặn picker (iframe/permission)
    }
  }

  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = safeName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
  return { saved: true, cancelled: false, fileName: safeName };
}

export async function exportHubXlsxWithPicker(options: {
  filePath?: string | null;
  rowIndices?: number[] | null;
  suggestedName?: string;
}): Promise<SaveXlsxResult> {
  const { filePath, rowIndices, suggestedName } = options;
  let res: Response;
  if (Array.isArray(rowIndices)) {
    res = await fetch('/api/hub/export-filtered', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        row_indices: rowIndices,
        filename: suggestedName || 'ket_qua_loc.xlsx',
      }),
    });
  } else {
    const qs = filePath ? `?file_path=${encodeURIComponent(filePath)}` : '';
    res = await fetch(`/api/hub/export${qs}`);
  }
  if (!res.ok) {
    let msg = `Không xuất được file .xlsx (HTTP ${res.status})`;
    try {
      const data = (await res.json()) as { detail?: string; message?: string };
      if (data.detail) msg = data.detail;
      else if (data.message) msg = data.message;
    } catch {
      // ignore
    }
    throw new Error(msg);
  }
  const blob = await res.blob();
  const baseName =
    suggestedName ||
    (filePath ? filePath.split(/[/\\]/).pop() : undefined) ||
    'ket_qua.xlsx';
  return saveXlsxWithLocationPicker(blob, baseName);
}

export async function startEnrichmentJob(
  payload: EnrichmentStartPayload
): Promise<EnrichmentStartResponse> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  const gemini = useTelesaleStore.getState().settings.geminiApiKey.trim();
  const groq = loadGroqApiKey().trim();
  if (gemini) headers['X-Gemini-Api-Key'] = gemini;
  if (groq) headers['X-Groq-Api-Key'] = groq;

  const res = await fetch('/api/enrichment/start', {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });
  return parseApiResponse<EnrichmentStartResponse>(res);
}

export async function fetchEnrichmentStatus(): Promise<EnrichmentStatusResponse> {
  const res = await fetch('/api/enrichment/status');
  return parseApiResponse<EnrichmentStatusResponse>(res);
}

export async function cancelEnrichmentJob(): Promise<{
  ok: boolean;
  status: string;
}> {
  const res = await fetch('/api/enrichment/cancel', {
    method: 'POST',
  });
  return parseApiResponse<{ ok: boolean; status: string }>(res);
}
