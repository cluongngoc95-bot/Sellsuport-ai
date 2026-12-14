import { useTelesaleStore } from '../../store/useTelesaleStore';
import { useUnifiedWorkspaceStore } from '../../store/useUnifiedWorkspaceStore';
import type {
  CompiledContextResponse,
  ContextCategory,
  ContextImageAsset,
  ContextKnowledgeItem,
  ContextListResponse,
} from '../../types/unifiedContract';

async function safeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(input, init);
  } catch {
    throw new Error(
      'Không kết nối được tới máy chủ WebApp (port 8000). Vui lòng tải lại trang hoặc chạy lại launch_desktop.sh / start.sh.'
    );
  }
}

async function readContextJson<T>(res: Response): Promise<T> {
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const err = (await res.json()) as { detail?: string; message?: string };
      if (err.detail) msg = err.detail;
      else if (err.message) msg = err.message;
    } catch {
      // Ignore parse error
    }
    throw new Error(msg);
  }
  return (await res.json()) as T;
}

export async function fetchContextItems(params?: {
  category?: string;
  onlyEnabled?: boolean;
  search?: string;
}): Promise<ContextListResponse> {
  const qs = new URLSearchParams();
  if (params?.category && params.category !== 'all') {
    qs.set('category', params.category);
  }
  if (params?.onlyEnabled) {
    qs.set('only_enabled', 'true');
  }
  if (params?.search?.trim()) {
    qs.set('search', params.search.trim());
  }
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  const res = await safeFetch(`/api/context/items${suffix}`);
  const data = await readContextJson<ContextListResponse>(res);
  // Only overwrite full store list when fetching unfiltered or all items
  if (!params?.category || params.category === 'all') {
    if (!params?.search?.trim() && !params?.onlyEnabled) {
      useUnifiedWorkspaceStore
        .getState()
        .setContextData(data.items, data.stats);
    }
  } else {
    // Keep stats fresh in store
    const prevItems = useUnifiedWorkspaceStore.getState().contextItems;
    useUnifiedWorkspaceStore.getState().setContextData(prevItems, data.stats);
  }
  return data;
}

export async function refreshGlobalContextSummary(): Promise<ContextListResponse> {
  return fetchContextItems();
}

export async function fetchCompiledContext(
  productContext = ''
): Promise<CompiledContextResponse> {
  const qs = productContext.trim()
    ? `?product_context=${encodeURIComponent(productContext.trim())}`
    : '';
  const res = await safeFetch(`/api/context/compiled${qs}`);
  return readContextJson<CompiledContextResponse>(res);
}

export async function createContextItem(payload: {
  category: ContextCategory;
  title: string;
  content: string;
  tags: string[];
  pinned: boolean;
  enabled: boolean;
}): Promise<{ ok: boolean; item: ContextKnowledgeItem }> {
  const res = await safeFetch('/api/context/items', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await readContextJson<{ ok: boolean; item: ContextKnowledgeItem }>(res);
  void refreshGlobalContextSummary().catch(() => {});
  return data;
}

export async function updateContextItem(
  itemId: string,
  payload: Partial<{
    category: ContextCategory;
    title: string;
    content: string;
    tags: string[];
    pinned: boolean;
    enabled: boolean;
  }>
): Promise<{ ok: boolean; item: ContextKnowledgeItem }> {
  const res = await safeFetch(`/api/context/items/${encodeURIComponent(itemId)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await readContextJson<{ ok: boolean; item: ContextKnowledgeItem }>(res);
  void refreshGlobalContextSummary().catch(() => {});
  return data;
}

export async function deleteContextItem(itemId: string): Promise<{ ok: boolean }> {
  const res = await safeFetch(`/api/context/items/${encodeURIComponent(itemId)}`, {
    method: 'DELETE',
  });
  const data = await readContextJson<{ ok: boolean }>(res);
  void refreshGlobalContextSummary().catch(() => {});
  return data;
}

export async function uploadContextImage(
  itemId: string,
  file: File,
  caption = ''
): Promise<{ ok: boolean; item: ContextKnowledgeItem; asset: ContextImageAsset }> {
  const formData = new FormData();
  formData.append('file', file);
  formData.append('caption', caption);
  const res = await safeFetch(
    `/api/context/items/${encodeURIComponent(itemId)}/images`,
    {
      method: 'POST',
      body: formData,
    }
  );
  const data = await readContextJson<{
    ok: boolean;
    item: ContextKnowledgeItem;
    asset: ContextImageAsset;
  }>(res);
  void refreshGlobalContextSummary().catch(() => {});
  return data;
}

export async function updateContextImageCaption(
  itemId: string,
  imageId: string,
  caption: string
): Promise<{ ok: boolean; item: ContextKnowledgeItem }> {
  const res = await safeFetch(
    `/api/context/items/${encodeURIComponent(itemId)}/images/${encodeURIComponent(imageId)}`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ caption }),
    }
  );
  const data = await readContextJson<{ ok: boolean; item: ContextKnowledgeItem }>(res);
  void refreshGlobalContextSummary().catch(() => {});
  return data;
}

export async function deleteContextImage(
  itemId: string,
  imageId: string
): Promise<{ ok: boolean; item: ContextKnowledgeItem }> {
  const res = await safeFetch(
    `/api/context/items/${encodeURIComponent(itemId)}/images/${encodeURIComponent(imageId)}`,
    {
      method: 'DELETE',
    }
  );
  const data = await readContextJson<{ ok: boolean; item: ContextKnowledgeItem }>(res);
  void refreshGlobalContextSummary().catch(() => {});
  return data;
}

export async function extractContextImageText(
  itemId: string,
  imageId: string
): Promise<{ ok: boolean; extracted_text: string; item: ContextKnowledgeItem; model?: string }> {
  const geminiKey = useTelesaleStore.getState().settings.geminiApiKey.trim();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (geminiKey) headers['X-Gemini-Api-Key'] = geminiKey;

  const res = await safeFetch(
    `/api/context/items/${encodeURIComponent(itemId)}/images/${encodeURIComponent(imageId)}/extract`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({ gemini_api_key: geminiKey || null }),
    }
  );
  const data = await readContextJson<{
    ok: boolean;
    extracted_text: string;
    item: ContextKnowledgeItem;
    model?: string;
  }>(res);
  void refreshGlobalContextSummary().catch(() => {});
  return data;
}

export async function syncContextItemToBattlecard(itemId: string): Promise<{
  ok: boolean;
  message: string;
  total_battlecards: number;
}> {
  const res = await safeFetch('/api/context/sync-battlecard', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ item_id: itemId }),
  });
  return readContextJson<{
    ok: boolean;
    message: string;
    total_battlecards: number;
  }>(res);
}
