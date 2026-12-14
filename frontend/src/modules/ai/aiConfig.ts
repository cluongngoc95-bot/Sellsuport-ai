import type { LeadRow } from '../../types/contract';

export const AUTO_AI_STORAGE_KEY = 'telesale_copilot_auto_ai_postcall';
export const GROQ_KEY_STORAGE_KEY = 'telesale_copilot_groq_api_key';
export const AI_PROVIDER_STORAGE_KEY = 'telesale_copilot_ai_provider';
export const AUTO_SUGGEST_STORAGE_KEY = 'telesale_copilot_auto_suggest';

const AUTO_AI_EVENT = 'telesale:auto-ai-postcall-changed';
const AI_PROVIDER_EVENT = 'telesale:ai-provider-changed';
const AUTO_SUGGEST_EVENT = 'telesale:auto-suggest-changed';

export function loadAutoSuggestEnabled(): boolean {
  try {
    return localStorage.getItem(AUTO_SUGGEST_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

export function saveAutoSuggestEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(AUTO_SUGGEST_STORAGE_KEY, String(enabled));
  } catch {
    // Ignore storage errors.
  }
  window.dispatchEvent(new CustomEvent<boolean>(AUTO_SUGGEST_EVENT, { detail: enabled }));
}

export function subscribeAutoSuggestEnabled(listener: (enabled: boolean) => void): () => void {
  const handler = (event: Event) => {
    const enabled = (event as CustomEvent<boolean>).detail;
    if (typeof enabled === 'boolean') listener(enabled);
  };
  window.addEventListener(AUTO_SUGGEST_EVENT, handler);
  return () => window.removeEventListener(AUTO_SUGGEST_EVENT, handler);
}

export type AiProviderChoice = 'auto' | 'groq' | 'gemini';

export interface PostCallResponse {
  suggested_status: string;
  concise_note: string;
  followup_message: string;
  call_feedback: string;
  lead_potential_stars?: number;
  lead_potential_label?: string;
  provider_used?: string | null;
  model_used?: string | null;
}

export interface SmartReplyResponse {
  detected_intent: string;
  reply_script: string;
  next_question: string;
  provider_used?: string | null;
  model_used?: string | null;
}

export interface SmartScriptResponse {
  script: string;
  key_angle: string;
  provider_used?: string | null;
  model_used?: string | null;
}

export interface TestKeyResponse {
  valid: boolean;
  model?: string;
  default_model?: string;
  models?: string[];
  message: string;
}

export interface AiProvidersStatusResponse {
  gemini_env_configured: boolean;
  groq_env_configured: boolean;
  gemini_model: string;
  groq_model: string;
  groq_fast_model: string;
}

export function loadAutoAiEnabled(): boolean {
  try {
    const raw = localStorage.getItem(AUTO_AI_STORAGE_KEY);
    if (raw === null) return true;
    return raw === 'true';
  } catch {
    return true;
  }
}

export function saveAutoAiEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(AUTO_AI_STORAGE_KEY, enabled ? 'true' : 'false');
  } catch {
    // Ignore storage errors
  }
  window.dispatchEvent(new CustomEvent<boolean>(AUTO_AI_EVENT, { detail: enabled }));
}

export function subscribeAutoAiEnabled(listener: (enabled: boolean) => void): () => void {
  const handler = (event: Event) => {
    const custom = event as CustomEvent<boolean>;
    if (typeof custom.detail === 'boolean') {
      listener(custom.detail);
    }
  };
  window.addEventListener(AUTO_AI_EVENT, handler);
  return () => window.removeEventListener(AUTO_AI_EVENT, handler);
}

export function loadGroqApiKey(): string {
  try {
    return localStorage.getItem(GROQ_KEY_STORAGE_KEY) ?? '';
  } catch {
    return '';
  }
}

export function saveGroqApiKey(key: string): void {
  try {
    localStorage.setItem(GROQ_KEY_STORAGE_KEY, key.trim());
  } catch {
    // Ignore storage errors
  }
  window.dispatchEvent(new CustomEvent(AI_PROVIDER_EVENT));
}

export function loadAiProvider(): AiProviderChoice {
  try {
    const raw = localStorage.getItem(AI_PROVIDER_STORAGE_KEY);
    if (raw === 'groq' || raw === 'gemini' || raw === 'auto') return raw;
    return 'auto';
  } catch {
    return 'auto';
  }
}

export function saveAiProvider(provider: AiProviderChoice): void {
  try {
    localStorage.setItem(AI_PROVIDER_STORAGE_KEY, provider);
  } catch {
    // Ignore storage errors
  }
  window.dispatchEvent(new CustomEvent(AI_PROVIDER_EVENT));
}

export function subscribeAiProviderConfig(listener: () => void): () => void {
  window.addEventListener(AI_PROVIDER_EVENT, listener);
  return () => window.removeEventListener(AI_PROVIDER_EVENT, listener);
}

function buildAiHeaders(params: {
  geminiApiKey?: string;
  groqApiKey?: string;
  provider?: AiProviderChoice;
}): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  const gemini = (params.geminiApiKey ?? '').trim();
  const groq = (params.groqApiKey ?? loadGroqApiKey()).trim();
  const provider = params.provider ?? loadAiProvider();

  if (gemini) headers['X-Gemini-Api-Key'] = gemini;
  if (groq) headers['X-Groq-Api-Key'] = groq;
  headers['X-Ai-Provider'] = provider;
  return headers;
}

async function parseApiError(res: Response): Promise<string> {
  try {
    const data = (await res.json()) as { detail?: string; message?: string };
    if (data.detail) return data.detail;
    if (data.message) return data.message;
  } catch {
    // Fallback
  }
  return `Lỗi máy chủ AI (${res.status})`;
}

export async function fetchAiProvidersStatus(): Promise<AiProvidersStatusResponse> {
  const res = await fetch('/api/ai/providers');
  if (!res.ok) {
    throw new Error(await parseApiError(res));
  }
  return (await res.json()) as AiProvidersStatusResponse;
}

export async function runPostCallApi(params: {
  leadInfo: LeadRow | null;
  transcript: string;
  manualNotes: string;
  productContext: string;
  geminiApiKey: string;
  groqApiKey?: string;
  provider?: AiProviderChoice;
}): Promise<PostCallResponse> {
  const res = await fetch('/api/ai/post-call', {
    method: 'POST',
    headers: buildAiHeaders({
      geminiApiKey: params.geminiApiKey,
      groqApiKey: params.groqApiKey,
      provider: params.provider,
    }),
    body: JSON.stringify({
      lead_info: params.leadInfo ?? {},
      transcript: params.transcript,
      manual_notes: params.manualNotes,
      product_context: params.productContext,
      provider: params.provider ?? loadAiProvider(),
    }),
  });

  if (!res.ok) {
    throw new Error(await parseApiError(res));
  }
  return (await res.json()) as PostCallResponse;
}

export async function runSmartReplyApi(params: {
  leadInfo: LeadRow | null;
  transcript: string;
  manualNotes?: string;
  productContext: string;
  geminiApiKey: string;
  groqApiKey?: string;
  provider?: AiProviderChoice;
}): Promise<SmartReplyResponse> {
  const res = await fetch('/api/ai/smart-reply', {
    method: 'POST',
    headers: buildAiHeaders({
      geminiApiKey: params.geminiApiKey,
      groqApiKey: params.groqApiKey,
      provider: params.provider,
    }),
    body: JSON.stringify({
      lead_info: params.leadInfo ?? {},
      transcript: params.transcript,
      manual_notes: params.manualNotes ?? '',
      product_context: params.productContext,
      provider: params.provider ?? loadAiProvider(),
    }),
  });

  if (!res.ok) {
    throw new Error(await parseApiError(res));
  }
  return (await res.json()) as SmartReplyResponse;
}

export async function runSmartScriptApi(params: {
  leadInfo: LeadRow | null;
  scenario: string;
  productContext: string;
  geminiApiKey: string;
  groqApiKey?: string;
  provider?: AiProviderChoice;
}): Promise<SmartScriptResponse> {
  const res = await fetch('/api/ai/smart-script', {
    method: 'POST',
    headers: buildAiHeaders({
      geminiApiKey: params.geminiApiKey,
      groqApiKey: params.groqApiKey,
      provider: params.provider,
    }),
    body: JSON.stringify({
      lead_info: params.leadInfo ?? {},
      scenario: params.scenario,
      product_context: params.productContext,
      provider: params.provider ?? loadAiProvider(),
    }),
  });

  if (!res.ok) {
    throw new Error(await parseApiError(res));
  }
  return (await res.json()) as SmartScriptResponse;
}

export async function testGeminiKeyApi(geminiApiKey: string): Promise<TestKeyResponse> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (geminiApiKey.trim()) {
    headers['X-Gemini-Api-Key'] = geminiApiKey.trim();
  }

  const res = await fetch('/api/ai/test-key', {
    method: 'POST',
    headers,
    body: JSON.stringify({ gemini_api_key: geminiApiKey.trim() || null }),
  });

  if (!res.ok) {
    throw new Error(await parseApiError(res));
  }
  return (await res.json()) as TestKeyResponse;
}

export async function testGroqKeyApi(groqApiKey: string): Promise<TestKeyResponse> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (groqApiKey.trim()) {
    headers['X-Groq-Api-Key'] = groqApiKey.trim();
  }

  const res = await fetch('/api/ai/test-groq-key', {
    method: 'POST',
    headers,
    body: JSON.stringify({ groq_api_key: groqApiKey.trim() || null }),
  });

  if (!res.ok) {
    throw new Error(await parseApiError(res));
  }
  return (await res.json()) as TestKeyResponse;
}
