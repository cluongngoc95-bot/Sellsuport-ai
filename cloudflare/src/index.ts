/**
 * Cloudflare Worker Entrypoint for Vietnamese Voice RAG Copilot.
 * Serves React SPA Static Assets + Full TypeScript API + Durable Object WebSocket Relay.
 */

import {
  D1TenantRepository,
  getDefaultKbSnapshot,
  validateBattlecardList,
} from './db/repository';
import { PhoneSessionDO } from './do/PhoneSessionDO';
import { getRagPipeline } from './rag/retriever';
import {
  AiHttpError,
  analyzePostCallCloud,
  generateSmartReplyCloud,
  generateSmartScriptCloud,
  resolveGeminiKey,
  resolveGroqKey,
  testGeminiKeyCloud,
  testGroqKeyCloud,
  transcribeAudioCloud,
} from './services/aiService';
import {
  executeHybridStt,
  matchBattlecardsText,
  MOCK_SCENARIO_TRANSCRIPTS,
  predictIntent,
  predictSentiment,
  scoreLeads,
  type SttTranscribeRequest,
} from './services/battlecardMl';
import type { Battlecard, Env, FaqItem, LeadRow } from './types';

export { PhoneSessionDO };

const SESSION_COOKIE = 'copilot_sid';

function parseCookies(cookieHeader: string | null): Record<string, string> {
  if (!cookieHeader) return {};
  const out: Record<string, string> = {};
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) {
      const k = part.slice(0, eq).trim();
      const v = part.slice(eq + 1).trim();
      if (k) out[k] = decodeURIComponent(v);
    }
  }
  return out;
}

function generateRandomHex(bytes = 12): string {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}

function generateSixDigitCode(): string {
  const arr = new Uint32Array(1);
  crypto.getRandomValues(arr);
  const num = (arr[0] % 900000) + 100000;
  return String(num);
}

function sanitizeSessionId(raw?: string | null): string | null {
  if (!raw) return null;
  const clean = raw.trim();
  if (/^[a-zA-Z0-9_-]{8,64}$/.test(clean)) return clean;
  return null;
}

function resolveSession(request: Request, url: URL): { sessionId: string; isNew: boolean } {
  const fromQuery = sanitizeSessionId(url.searchParams.get('sid'));
  if (fromQuery) return { sessionId: fromQuery, isNew: false };

  const fromHeader = sanitizeSessionId(request.headers.get('X-Session-Id'));
  if (fromHeader) return { sessionId: fromHeader, isNew: false };

  const cookies = parseCookies(request.headers.get('Cookie'));
  const fromCookie = sanitizeSessionId(cookies[SESSION_COOKIE]);
  if (fromCookie) return { sessionId: fromCookie, isNew: false };

  return { sessionId: `sid_${generateRandomHex(12)}`, isNew: true };
}

function withCorsAndSession(
  response: Response,
  request: Request,
  session: { sessionId: string; isNew: boolean }
): Response {
  // WebSocket 101 responses must not be reconstructed
  if (response.status === 101) return response;

  const headers = new Headers(response.headers);
  const origin = request.headers.get('Origin');
  if (origin) {
    headers.set('Access-Control-Allow-Origin', origin);
    headers.set('Access-Control-Allow-Credentials', 'true');
  }
  headers.set('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  headers.set(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, X-Session-Id, X-Gemini-Api-Key, X-Groq-Api-Key, X-Ai-Provider'
  );

  if (session.isNew) {
    const isHttps = new URL(request.url).protocol === 'https:';
    headers.append(
      'Set-Cookie',
      `${SESSION_COOKIE}=${session.sessionId}; Path=/; Max-Age=2592000; HttpOnly; SameSite=Lax${
        isHttps ? '; Secure' : ''
      }`
    );
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function getSessionStub(env: Env, sessionId: string): DurableObjectStub {
  const id = env.PHONE_SESSION.idFromName(sessionId);
  return env.PHONE_SESSION.get(id);
}

function getRegistryStub(env: Env): DurableObjectStub {
  const id = env.PHONE_SESSION.idFromName('global-pairing-registry');
  return env.PHONE_SESSION.get(id);
}

async function doJson<T>(
  stub: DurableObjectStub,
  path: string,
  method = 'GET',
  body?: unknown
): Promise<T> {
  const res = await stub.fetch(`https://do.internal${path}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return (await res.json()) as T;
}

async function loadActiveBattlecards(
  env: Env,
  stub: DurableObjectStub,
  sessionId: string
): Promise<Battlecard[]> {
  if (env.DB) {
    const d1Cards = await new D1TenantRepository(env.DB, sessionId).getBattlecards();
    if (d1Cards && d1Cards.length > 0) return d1Cards;
  }
  return doJson<Battlecard[]>(stub, '/internal/data/battlecards');
}

async function loadActiveFaqs(stub: DurableObjectStub): Promise<FaqItem[]> {
  try {
    const data = await doJson<{ items?: FaqItem[] }>(stub, '/internal/data/context');
    return data.items && data.items.length > 0 ? data.items : getDefaultKbSnapshot().faqs;
  } catch {
    return getDefaultKbSnapshot().faqs;
  }
}

async function enforceAiRateLimit(stub: DurableObjectStub): Promise<void> {
  const check = await doJson<{ allowed: boolean }>(stub, '/internal/ratelimit', 'POST', {
    bucket: 'ai_generation',
    limit: 25,
    window_ms: 60_000,
  });
  if (!check.allowed) {
    throw new AiHttpError(
      429,
      'Bạn đang gửi yêu cầu AI quá nhanh (giới hạn 25 lượt/phút/phiên để bảo vệ hạn mức miễn phí). Vui lòng đợi vài giây.'
    );
  }
}

async function readJsonBody<T>(request: Request): Promise<T> {
  const text = await request.text();
  if (!text.trim()) return {} as T;
  return JSON.parse(text) as T;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method.toUpperCase();
    const session = resolveSession(request, url);

    if (method === 'OPTIONS') {
      return withCorsAndSession(new Response(null, { status: 204 }), request, session);
    }

    try {
      // -----------------------------------------------------------------------
      // 1. WebSocket Routes -> Forward directly to User's PhoneSessionDO
      // -----------------------------------------------------------------------
      if (path.startsWith('/ws/')) {
        const stub = getSessionStub(env, session.sessionId);
        return stub.fetch(request);
      }

      // -----------------------------------------------------------------------
      // 2. API Routes (/api/*)
      // -----------------------------------------------------------------------
      if (path.startsWith('/api/')) {
        const stub = getSessionStub(env, session.sessionId);
        const ragPipeline = getRagPipeline(env);

        // Health & Cloud Pairing Routes
        if (path === '/api/health' && method === 'GET') {
          const cloud = await doJson<{ agent_connected: boolean }>(stub, '/internal/cloud/status');
          return withCorsAndSession(
            Response.json({
              status: 'ok',
              service: 'vietnamese-voice-rag-copilot',
              env: env.APP_ENV || 'cloudflare',
              runtime: 'cloudflare-workers',
              d1_bound: Boolean(env.DB),
              workers_ai_bound: Boolean(env.AI),
              session_id: session.sessionId,
              agent_connected: cloud.agent_connected,
            }),
            request,
            session
          );
        }

        if (path === '/api/cloud/status' && method === 'GET') {
          const status = await doJson<Record<string, unknown>>(stub, '/internal/cloud/status');
          return withCorsAndSession(
            Response.json({ ...status, session_id: session.sessionId }),
            request,
            session
          );
        }

        if (path === '/api/cloud/pair/create' && method === 'POST') {
          const code = generateSixDigitCode();
          const agentToken = `agt_${generateRandomHex(18)}`;
          const expiresAt = Date.now() + 10 * 60 * 1000; // 10 minutes TTL

          const registry = getRegistryStub(env);
          await doJson(registry, '/internal/registry/register', 'POST', {
            code,
            session_id: session.sessionId,
            agent_token: agentToken,
            expires_at: expiresAt,
          });
          await doJson(stub, '/internal/cloud/set-pairing', 'POST', {
            code,
            agent_token: agentToken,
            expires_at: expiresAt,
          });

          return withCorsAndSession(
            Response.json({
              ok: true,
              code,
              session_id: session.sessionId,
              expires_at: expiresAt,
              ttl_seconds: 600,
              command_hint: `python -m app.cloud_agent --url ${url.origin} --code ${code}`,
            }),
            request,
            session
          );
        }

        if (path === '/api/cloud/pair/claim' && method === 'POST') {
          const body = await readJsonBody<{ code?: string }>(request);
          const registry = getRegistryStub(env);
          const claimRes = await registry.fetch('https://do.internal/internal/registry/claim', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code: body.code || '' }),
          });
          const claimData = (await claimRes.json()) as {
            ok: boolean;
            session_id?: string;
            agent_token?: string;
            detail?: string;
          };
          if (!claimRes.ok || !claimData.ok || !claimData.session_id || !claimData.agent_token) {
            return withCorsAndSession(
              Response.json(
                { ok: false, detail: claimData.detail || 'Mã ghép nối không hợp lệ.' },
                { status: 404 }
              ),
              request,
              session
            );
          }
          const wsProto = url.protocol === 'https:' ? 'wss:' : 'ws:';
          const wsUrl = `${wsProto}//${url.host}/ws/agent?sid=${encodeURIComponent(
            claimData.session_id
          )}&token=${encodeURIComponent(claimData.agent_token)}`;
          return withCorsAndSession(
            Response.json({
              ok: true,
              session_id: claimData.session_id,
              agent_token: claimData.agent_token,
              ws_url: wsUrl,
            }),
            request,
            session
          );
        }

        if (path === '/api/cloud/pair/disconnect' && method === 'POST') {
          const res = await doJson(stub, '/internal/cloud/disconnect-agent', 'POST', {});
          return withCorsAndSession(Response.json(res), request, session);
        }

        // Hybrid RAG Routes
        if (path === '/api/rag/status' && method === 'GET') {
          const [cards, faqs] = await Promise.all([
            loadActiveBattlecards(env, stub, session.sessionId),
            loadActiveFaqs(stub),
          ]);
          const status = await ragPipeline.status(cards, faqs);
          return withCorsAndSession(Response.json(status), request, session);
        }

        if (path === '/api/rag/query' && method === 'POST') {
          const body = await readJsonBody<{
            query?: string;
            top_k?: number;
            category?: string | null;
          }>(request);
          const queryText = String(body.query || '').trim();
          if (!queryText) {
            return withCorsAndSession(
              Response.json({ detail: 'Trường query không được rỗng.' }, { status: 422 }),
              request,
              session
            );
          }
          const [cards, faqs] = await Promise.all([
            loadActiveBattlecards(env, stub, session.sessionId),
            loadActiveFaqs(stub),
          ]);
          const result = await ragPipeline.query(queryText, {
            topK: body.top_k ?? 3,
            category: body.category ?? null,
            cards,
            faqs,
          });
          return withCorsAndSession(Response.json(result), request, session);
        }

        if (path === '/api/rag/reindex' && method === 'POST') {
          const [cards, faqs] = await Promise.all([
            loadActiveBattlecards(env, stub, session.sessionId),
            loadActiveFaqs(stub),
          ]);
          await ragPipeline.ensureIndexed(cards, faqs);
          const count = await ragPipeline.reindex();
          const status = await ragPipeline.status();
          return withCorsAndSession(
            Response.json({ ok: true, ...status, chunk_count: count }),
            request,
            session
          );
        }

        // Battlecards & Hybrid STT Routes
        if (path === '/api/battlecards' && method === 'GET') {
          const cards = await loadActiveBattlecards(env, stub, session.sessionId);
          return withCorsAndSession(Response.json(cards), request, session);
        }

        if (path === '/api/battlecards' && method === 'PUT') {
          const raw = await readJsonBody<unknown>(request);
          let validated: Battlecard[];
          try {
            validated = validateBattlecardList(raw);
          } catch (err) {
            return withCorsAndSession(
              Response.json(
                { detail: err instanceof Error ? err.message : 'Dữ liệu battlecards không hợp lệ' },
                { status: 422 }
              ),
              request,
              session
            );
          }
          await doJson(stub, '/internal/data/battlecards', 'PUT', validated);
          if (env.DB) {
            await new D1TenantRepository(env.DB, session.sessionId).saveBattlecards(validated);
          }
          await ragPipeline.ensureIndexed(validated);
          return withCorsAndSession(Response.json(validated), request, session);
        }

        if (path === '/api/battlecards/match' && method === 'POST') {
          const body = await readJsonBody<{ text?: string }>(request);
          const cards = await loadActiveBattlecards(env, stub, session.sessionId);
          const { matched, keywordsHit } = matchBattlecardsText(body.text || '', cards);
          const mlPred = predictIntent(body.text || '', cards);
          const finalMatched =
            matched.length > 0 ? matched : mlPred.matched_card ? [mlPred.matched_card] : [];
          const finalHits =
            keywordsHit.length > 0
              ? keywordsHit
              : mlPred.matched_card
                ? [`ML:${mlPred.predicted_class} (${Math.round(mlPred.confidence * 100)}%)`]
                : [];
          return withCorsAndSession(
            Response.json({ matched: finalMatched, keywords_hit: finalHits, ml: mlPred }),
            request,
            session
          );
        }

        if (path === '/api/stt/modes' && method === 'GET') {
          return withCorsAndSession(
            Response.json({
              default_mode: 'browser_webspeech',
              modes: [
                {
                  id: 'browser_webspeech',
                  source: 'browser',
                  label: 'Browser Web Speech API',
                  requires_hardware: false,
                  description: 'Mặc định trên Cloudflare: nhận diện giọng nói trực tiếp từ trình duyệt.',
                },
                {
                  id: 'local_lightweight',
                  source: 'local',
                  label: 'Local Agent STT (Silero VAD + Faster-Whisper)',
                  requires_hardware: true,
                  description: 'Nhận diện qua Local Agent ghép nối với máy người dùng.',
                },
                {
                  id: 'mock_transcript',
                  source: 'mock',
                  label: 'Mock Transcript Demo',
                  requires_hardware: false,
                  description: 'Chạy kịch bản mẫu tức thì không cần micro hay thiết bị.',
                },
              ],
              mock_scenarios: Object.keys(MOCK_SCENARIO_TRANSCRIPTS),
            }),
            request,
            session
          );
        }

        if (path === '/api/stt/transcribe' && method === 'POST') {
          const body = await readJsonBody<SttTranscribeRequest>(request);
          const cards = await loadActiveBattlecards(env, stub, session.sessionId);
          try {
            const sttRes = await executeHybridStt(body, cards, ragPipeline);
            return withCorsAndSession(Response.json(sttRes), request, session);
          } catch (err) {
            return withCorsAndSession(
              Response.json(
                { detail: err instanceof Error ? err.message : 'STT mode không hợp lệ' },
                { status: 400 }
              ),
              request,
              session
            );
          }
        }

        // Audio Bridge Routes (Proxy to Local Agent if paired, or return graceful cloud summary)
        if (path === '/api/audio/devices' && method === 'GET') {
          const phoneStatus = await doJson<Record<string, unknown>>(stub, '/internal/phone/status');
          const bridge = (phoneStatus.audio_bridge as Record<string, unknown>) || {};
          return withCorsAndSession(
            Response.json({
              ok: true,
              sources: [],
              ...bridge,
            }),
            request,
            session
          );
        }

        if ((path === '/api/audio/route' || path === '/api/audio/unmute') && method === 'POST') {
          const payload = await readJsonBody<Record<string, unknown>>(request);
          const action = path === '/api/audio/route' ? 'audio_route' : 'audio_unmute';
          const res = await doJson<Record<string, unknown>>(
            stub,
            '/internal/phone/command',
            'POST',
            { action, payload }
          );
          return withCorsAndSession(Response.json({ ok: true, ...res }), request, session);
        }

        // Phone & Bluetooth Routes
        if (path === '/api/phone/status' && method === 'GET') {
          const res = await doJson(stub, '/internal/phone/status');
          return withCorsAndSession(Response.json(res), request, session);
        }

        if (path === '/api/phone/mock' && method === 'POST') {
          const body = await readJsonBody<Record<string, unknown>>(request);
          const res = await doJson(stub, '/internal/phone/mock', 'POST', body);
          return withCorsAndSession(Response.json(res), request, session);
        }

        if (path === '/api/phone/dial' && method === 'POST') {
          const body = await readJsonBody<Record<string, unknown>>(request);
          const doRes = await stub.fetch('https://do.internal/internal/phone/dial', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          });
          return withCorsAndSession(
            new Response(doRes.body, {
              status: doRes.status,
              headers: { 'Content-Type': 'application/json' },
            }),
            request,
            session
          );
        }

        if (path === '/api/phone/hangup' && method === 'POST') {
          const body = await readJsonBody<Record<string, unknown>>(request);
          const res = await doJson(stub, '/internal/phone/hangup', 'POST', body);
          return withCorsAndSession(Response.json(res), request, session);
        }

        if (path.startsWith('/api/phone/') && method === 'POST') {
          const action = path.replace('/api/phone/', '');
          const payload = await readJsonBody<Record<string, unknown>>(request);
          const res = await doJson(stub, '/internal/phone/command', 'POST', { action, payload });
          return withCorsAndSession(Response.json(res), request, session);
        }

        // AI Routes (/api/ai/*)
        if (path === '/api/ai/providers' && method === 'GET') {
          return withCorsAndSession(
            Response.json({
              gemini_env_configured: resolveGeminiKey(env) !== null,
              groq_env_configured: resolveGroqKey(env) !== null,
              offline_rag_fallback_ready: true,
              gemini_model: env.GEMINI_MODEL || 'gemini-2.5-flash',
              groq_model: env.GROQ_MODEL || 'openai/gpt-oss-120b',
              groq_fast_model: env.GROQ_FAST_MODEL || 'openai/gpt-oss-20b',
            }),
            request,
            session
          );
        }

        if (path === '/api/ai/battlecard-event' && method === 'POST') {
          const body = await readJsonBody<{
            text?: string;
            speaker?: string | null;
            manual?: boolean;
            card_id?: string | null;
          }>(request);
          const text = String(body.text || '').trim();
          const manual = Boolean(body.manual);
          const cards = await loadActiveBattlecards(env, stub, session.sessionId);
          const sentiment = predictSentiment(text);

          if (!manual && body.speaker && body.speaker !== 'customer') {
            return withCorsAndSession(
              Response.json({ fired: false, reason: 'speaker_filtered', card: null, sentiment }),
              request,
              session
            );
          }
          if (!manual && !text) {
            return withCorsAndSession(
              Response.json({ fired: false, reason: 'empty_segment', card: null, sentiment }),
              request,
              session
            );
          }

          let hitCard: Battlecard | null = null;
          let matchedKeyword = '';
          let stage = 'keyword';
          let confidence = 0.9;
          let latencyMs = 0.2;

          if (manual) {
            hitCard = cards.find((c) => c.id === body.card_id) ?? null;
            if (!hitCard) {
              return withCorsAndSession(
                Response.json({ fired: false, reason: 'card_not_found', card: null, sentiment }),
                request,
                session
              );
            }
            matchedKeyword = 'Mở thủ công';
            stage = 'manual';
          } else {
            const kw = matchBattlecardsText(text, cards);
            if (kw.matched.length > 0) {
              hitCard = kw.matched[0];
              matchedKeyword = kw.keywordsHit[0] || hitCard.id;
              stage = 'keyword';
            } else {
              const ml = predictIntent(text, cards, 0.36);
              if (ml.matched_card) {
                hitCard = ml.matched_card;
                matchedKeyword = 'ML intent';
                stage = 'ml';
                confidence = ml.confidence;
                latencyMs = ml.latency_ms;
              } else if (text.length >= 6) {
                const rag = await ragPipeline.query(text, {
                  topK: 1,
                  category: 'objections',
                  cards,
                });
                if (rag.hits.length > 0 && rag.hits[0].score >= 0.34) {
                  hitCard = cards.find((c) => c.id === rag.hits[0].doc_id) ?? null;
                  matchedKeyword = 'Hybrid RAG';
                  stage = 'hybrid_rag';
                  confidence = Math.min(0.99, rag.hits[0].score);
                  latencyMs = rag.latency_ms;
                }
              }
            }
          }

          if (!hitCard) {
            return withCorsAndSession(
              Response.json({ fired: false, reason: 'no_match', card: null, sentiment }),
              request,
              session
            );
          }

          const cd = await doJson<{ allowed: boolean; remaining_seconds: number }>(
            stub,
            '/internal/battlecard/cooldown',
            'POST',
            { card_id: hitCard.id, manual }
          );
          if (!cd.allowed) {
            return withCorsAndSession(
              Response.json({
                fired: false,
                reason: 'cooldown',
                card: hitCard,
                remaining_seconds: cd.remaining_seconds,
                sentiment,
              }),
              request,
              session
            );
          }

          return withCorsAndSession(
            Response.json({
              fired: true,
              reason: stage,
              stage,
              card: hitCard,
              matched_keyword: matchedKeyword,
              matched_text: manual ? 'Mở tay' : text,
              confidence,
              latency_ms: latencyMs,
              sentiment,
            }),
            request,
            session
          );
        }

        if (path === '/api/ai/smart-reply' && method === 'POST') {
          await enforceAiRateLimit(stub);
          const body = await readJsonBody<{
            lead_info?: LeadRow;
            transcript?: string;
            manual_notes?: string;
            product_context?: string;
            provider?: string;
          }>(request);
          const [cards, faqs] = await Promise.all([
            loadActiveBattlecards(env, stub, session.sessionId),
            loadActiveFaqs(stub),
          ]);
          const reply = await generateSmartReplyCloud({
            env,
            leadInfo: body.lead_info,
            transcript: body.transcript || '',
            manualNotes: body.manual_notes || '',
            productContext: body.product_context || '',
            provider: request.headers.get('X-Ai-Provider') || body.provider,
            geminiKey: resolveGeminiKey(env, request.headers.get('X-Gemini-Api-Key')),
            groqKey: resolveGroqKey(env, request.headers.get('X-Groq-Api-Key')),
            ragPipeline,
            cards,
            faqs,
          });
          return withCorsAndSession(Response.json(reply), request, session);
        }

        if ((path === '/api/ai/post-call' || path === '/api/ai/summarize') && method === 'POST') {
          await enforceAiRateLimit(stub);
          const body = await readJsonBody<{
            lead_info?: LeadRow;
            lead?: LeadRow;
            transcript?: string;
            manual_notes?: string;
            product_context?: string;
            provider?: string;
            gemini_api_key?: string;
            groq_api_key?: string;
          }>(request);
          const leadInfo = body.lead_info ?? body.lead;
          const [cards, faqs] = await Promise.all([
            loadActiveBattlecards(env, stub, session.sessionId),
            loadActiveFaqs(stub),
          ]);
          const result = await analyzePostCallCloud({
            env,
            leadInfo,
            transcript: body.transcript || '',
            manualNotes: body.manual_notes || '',
            productContext: body.product_context || '',
            provider: request.headers.get('X-Ai-Provider') || body.provider,
            geminiKey: resolveGeminiKey(
              env,
              request.headers.get('X-Gemini-Api-Key'),
              body.gemini_api_key
            ),
            groqKey: resolveGroqKey(
              env,
              request.headers.get('X-Groq-Api-Key'),
              body.groq_api_key
            ),
            ragPipeline,
            cards,
            faqs,
          });

          const leadKey = String(leadInfo?.ID || 'demo');
          await doJson(stub, '/internal/data/call-log', 'POST', {
            lead_key: leadKey,
            event_type: 'post_call',
            payload: result,
          });
          if (env.DB) {
            await new D1TenantRepository(env.DB, session.sessionId).logCallEvent(
              leadKey,
              'post_call',
              result
            );
          }

          if (path === '/api/ai/summarize') {
            return withCorsAndSession(
              Response.json({
                ...result,
                status: result.suggested_status,
                note: result.concise_note,
                summary: result.call_feedback,
                next_action: result.followup_message,
              }),
              request,
              session
            );
          }
          return withCorsAndSession(Response.json(result), request, session);
        }

        if (path === '/api/ai/smart-script' && method === 'POST') {
          await enforceAiRateLimit(stub);
          const body = await readJsonBody<{
            lead_info?: LeadRow;
            scenario?: string;
            product_context?: string;
            provider?: string;
          }>(request);
          const [cards, faqs] = await Promise.all([
            loadActiveBattlecards(env, stub, session.sessionId),
            loadActiveFaqs(stub),
          ]);
          const scriptRes = await generateSmartScriptCloud({
            env,
            leadInfo: body.lead_info,
            scenario: body.scenario || 'cold',
            productContext: body.product_context || '',
            provider: request.headers.get('X-Ai-Provider') || body.provider,
            geminiKey: resolveGeminiKey(env, request.headers.get('X-Gemini-Api-Key')),
            groqKey: resolveGroqKey(env, request.headers.get('X-Groq-Api-Key')),
            ragPipeline,
            cards,
            faqs,
          });
          return withCorsAndSession(Response.json(scriptRes), request, session);
        }

        if (path === '/api/ai/test-key' && method === 'POST') {
          const body = await readJsonBody<{ gemini_api_key?: string }>(request);
          const key = resolveGeminiKey(
            env,
            request.headers.get('X-Gemini-Api-Key'),
            body.gemini_api_key
          );
          if (!key) throw new AiHttpError(400, 'Thiếu Gemini API Key.');
          const res = await testGeminiKeyCloud(key, env.GEMINI_MODEL || 'gemini-2.5-flash');
          return withCorsAndSession(Response.json(res), request, session);
        }

        if (path === '/api/ai/test-groq-key' && method === 'POST') {
          const body = await readJsonBody<{ groq_api_key?: string }>(request);
          const key = resolveGroqKey(env, request.headers.get('X-Groq-Api-Key'), body.groq_api_key);
          if (!key) throw new AiHttpError(400, 'Thiếu Groq API Key.');
          const res = await testGroqKeyCloud(key, env.GROQ_MODEL || 'openai/gpt-oss-120b');
          return withCorsAndSession(Response.json(res), request, session);
        }

        if (path === '/api/ai/transcribe' && method === 'POST') {
          await enforceAiRateLimit(stub);
          const formData = await request.formData();
          const fileEntry = formData.get('file');
          if (!fileEntry || typeof fileEntry === 'string') {
            throw new AiHttpError(400, 'Thiếu tệp âm thanh (file).');
          }
          const audioFile = fileEntry as File;
          const bytes = await audioFile.arrayBuffer();
          if (bytes.byteLength === 0) {
            throw new AiHttpError(400, 'Tệp âm thanh bị rỗng.');
          }
          const language = String(formData.get('language') || 'vi');
          const groqKey = resolveGroqKey(env, request.headers.get('X-Groq-Api-Key'));
          const tr = await transcribeAudioCloud({
            env,
            groqKey,
            audioBytes: bytes,
            filename: audioFile.name || 'audio.webm',
            contentType: audioFile.type || 'audio/webm',
            language,
          });
          return withCorsAndSession(Response.json(tr), request, session);
        }

        // ML Routes (/api/ml/*)
        if (path === '/api/ml/status' && method === 'GET') {
          const cards = await loadActiveBattlecards(env, stub, session.sessionId);
          return withCorsAndSession(
            Response.json({
              ready: true,
              engine: 'cloudflare-edge-lexical-ml',
              intent_classes: cards.length,
              sentiment_classes: ['positive', 'neutral', 'resistant'],
              lead_scorer_ready: true,
            }),
            request,
            session
          );
        }

        if (path === '/api/ml/retrain' && method === 'POST') {
          const cards = await loadActiveBattlecards(env, stub, session.sessionId);
          return withCorsAndSession(
            Response.json({
              retrained: true,
              status: {
                ready: true,
                engine: 'cloudflare-edge-lexical-ml',
                intent_classes: cards.length,
              },
            }),
            request,
            session
          );
        }

        if (path === '/api/ml/predict-intent' && method === 'POST') {
          const body = await readJsonBody<{ text?: string; threshold?: number }>(request);
          const cards = await loadActiveBattlecards(env, stub, session.sessionId);
          return withCorsAndSession(
            Response.json({
              intent: predictIntent(body.text || '', cards, body.threshold ?? 0.28),
              sentiment: predictSentiment(body.text || ''),
            }),
            request,
            session
          );
        }

        if (path === '/api/ml/score-leads' && method === 'POST') {
          const body = await readJsonBody<{ leads?: LeadRow[] }>(request);
          let leads = body.leads;
          if (!Array.isArray(leads)) {
            const stored = await doJson<{ leads: LeadRow[] }>(stub, '/internal/data/leads');
            leads = stored.leads;
          }
          return withCorsAndSession(Response.json(scoreLeads(leads)), request, session);
        }

        // Leads & Data Hub Routes (D1 + DO SQLite backed; accepts client-parsed JSON batches)
        if (path === '/api/leads' && method === 'GET') {
          if (env.DB) {
            const d1Leads = await new D1TenantRepository(env.DB, session.sessionId).getLeads();
            if (d1Leads) {
              return withCorsAndSession(
                Response.json({
                  leads: d1Leads,
                  total: d1Leads.length,
                  file: 'cloudflare_d1_leads',
                }),
                request,
                session
              );
            }
          }
          const res = await doJson(stub, '/internal/data/leads');
          return withCorsAndSession(Response.json(res), request, session);
        }

        if (path === '/api/leads/load' && method === 'POST') {
          const body = await readJsonBody<{ leads?: LeadRow[] }>(request);
          const res = await doJson<{ leads: LeadRow[]; total: number; file: string; last_synced: string }>(
            stub,
            '/internal/data/leads',
            'POST',
            { leads: body.leads }
          );
          if (env.DB && Array.isArray(res.leads)) {
            await new D1TenantRepository(env.DB, session.sessionId).replaceLeads(res.leads);
          }
          return withCorsAndSession(Response.json(res), request, session);
        }

        if (path.startsWith('/api/leads/') && method === 'PATCH') {
          const ref = decodeURIComponent(path.slice('/api/leads/'.length));
          const updates = await readJsonBody<Record<string, unknown>>(request);
          const doRes = await stub.fetch('https://do.internal/internal/data/leads', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ref, updates }),
          });
          const data = (await doRes.json()) as { saved?: boolean; lead?: LeadRow };
          if (doRes.ok && env.DB) {
            const all = await doJson<{ leads: LeadRow[] }>(stub, '/internal/data/leads');
            await new D1TenantRepository(env.DB, session.sessionId).replaceLeads(all.leads);
          }
          return withCorsAndSession(
            Response.json(data, { status: doRes.status }),
            request,
            session
          );
        }

        // Context KB Routes (/api/context/*)
        if (path === '/api/context/items' && method === 'GET') {
          const data = await doJson<{ items: FaqItem[] }>(stub, '/internal/data/context');
          return withCorsAndSession(Response.json(data), request, session);
        }

        if (path === '/api/context/items' && method === 'POST') {
          const body = await readJsonBody<FaqItem>(request);
          const created = await doJson<FaqItem>(stub, '/internal/data/context', 'POST', body);
          const faqs = await loadActiveFaqs(stub);
          await ragPipeline.ensureIndexed(undefined, faqs);
          return withCorsAndSession(Response.json(created), request, session);
        }

        if (path.startsWith('/api/context/items/') && (method === 'PUT' || method === 'PATCH')) {
          const itemId = decodeURIComponent(path.slice('/api/context/items/'.length).split('/')[0]);
          const body = await readJsonBody<FaqItem>(request);
          const updated = await doJson<FaqItem>(stub, '/internal/data/context', 'POST', {
            ...body,
            id: itemId,
          });
          const faqs = await loadActiveFaqs(stub);
          await ragPipeline.ensureIndexed(undefined, faqs);
          return withCorsAndSession(Response.json(updated), request, session);
        }

        if (path.startsWith('/api/context/items/') && method === 'DELETE') {
          const itemId = decodeURIComponent(path.slice('/api/context/items/'.length).split('/')[0]);
          const deleted = await doJson(
            stub,
            `/internal/data/context?id=${encodeURIComponent(itemId)}`,
            'DELETE'
          );
          const faqs = await loadActiveFaqs(stub);
          await ragPipeline.ensureIndexed(undefined, faqs);
          return withCorsAndSession(Response.json(deleted), request, session);
        }

        if (path === '/api/context/compiled' && method === 'GET') {
          const faqs = await loadActiveFaqs(stub);
          const compiled = faqs
            .filter((f) => f.enabled !== false)
            .map((f) => `### ${f.title}\n${f.content}`)
            .join('\n\n');
          return withCorsAndSession(
            Response.json({ compiled_text: compiled, item_count: faqs.length }),
            request,
            session
          );
        }

        return withCorsAndSession(
          Response.json({ detail: `Route không tồn tại trên Cloudflare Worker: ${method} ${path}` }, { status: 404 }),
          request,
          session
        );
      }

      // -----------------------------------------------------------------------
      // 3. Static React SPA Assets (served from ../frontend/dist)
      // -----------------------------------------------------------------------
      if (env.ASSETS) {
        return env.ASSETS.fetch(request);
      }
      return new Response('Vietnamese Voice RAG Copilot Worker is running.', { status: 200 });
    } catch (err) {
      if (err instanceof AiHttpError) {
        return withCorsAndSession(
          Response.json({ detail: err.message }, { status: err.statusCode }),
          request,
          session
        );
      }
      return withCorsAndSession(
        Response.json(
          { detail: err instanceof Error ? err.message : 'Lỗi máy chủ Cloudflare Worker.' },
          { status: 500 }
        ),
        request,
        session
      );
    }
  },
} satisfies ExportedHandler<Env>;
