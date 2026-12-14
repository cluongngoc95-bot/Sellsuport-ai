/**
 * SQLite-backed Durable Object for Per-User Cloud Session, WebSocket Hibernation Relay,
 * Browser <-> Local Agent 6-digit Pairing, Cooldown Gating, Rate Limiting, and Embedded SQLite Persistence.
 */

import { DurableObject } from 'cloudflare:workers';
import {
  getDefaultKbSnapshot,
  normalizePhoneDigits,
  nowIso,
  SEED_DEMO_LEADS,
  validateBattlecardList,
} from '../db/repository';
import type { Battlecard, CallState, Env, FaqItem, LeadRow, TransportMode } from '../types';

type KvRow = {
  value: string;
};

type PairingRow = {
  code: string;
  session_id: string;
  agent_token: string;
  expires_at: number;
};

type RateLimitRow = {
  count: number;
  reset_at: number;
};

export function normalizeVnPhone(raw: string): string {
  const trimmed = String(raw || '').trim();
  const hasPlus = trimmed.startsWith('+');
  const digits = trimmed.replace(/\D+/g, '');
  if (digits.length < 3 || digits.length > 16) {
    throw new Error('Số điện thoại không hợp lệ.');
  }
  if (hasPlus && digits.startsWith('84') && digits.length >= 10) {
    return `0${digits.slice(2)}`;
  }
  return digits;
}

export class PhoneSessionDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);

    // Initialize embedded SQLite tables (zero network latency, supported on Workers Free)
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS kv_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS call_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        lead_key TEXT NOT NULL,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS rate_limits (
        bucket TEXT PRIMARY KEY,
        count INTEGER NOT NULL,
        reset_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pairing_codes (
        code TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        agent_token TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
    `);

    // Auto-respond to WebSocket 'ping' frames at the Cloudflare edge WITHOUT waking the Durable Object
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  private getKv<T>(key: string, fallback: T): T {
    const rows = this.ctx.storage.sql
      .exec<KvRow>('SELECT value FROM kv_state WHERE key = ?', key)
      .toArray();
    if (rows.length === 0) return fallback;
    try {
      return JSON.parse(rows[0].value) as T;
    } catch {
      return fallback;
    }
  }

  private setKv(key: string, value: unknown): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO kv_state (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      key,
      JSON.stringify(value)
    );
  }

  private deleteKv(key: string): void {
    this.ctx.storage.sql.exec('DELETE FROM kv_state WHERE key = ?', key);
  }

  private isAgentConnected(): boolean {
    return this.ctx.getWebSockets('agent').length > 0;
  }

  private getCallState(): CallState {
    return this.getKv<CallState>('call_state', 'IDLE');
  }

  private getMockMode(): boolean {
    // Default to true on Cloud when no Local Agent is paired yet so 1-click Web Demo works out of the box
    const fallback = !this.isAgentConnected();
    return this.getKv<boolean>('mock_mode', fallback);
  }

  private getTransportMode(): TransportMode {
    return this.getKv<TransportMode>('transport_mode', 'auto');
  }

  private broadcastToTag(tag: string, payload: Record<string, unknown>): void {
    const raw = JSON.stringify(payload);
    for (const sock of this.ctx.getWebSockets(tag)) {
      try {
        sock.send(raw);
      } catch {
        // Ignore stale closing sockets
      }
    }
  }

  private sendToAgent(payload: Record<string, unknown>): boolean {
    const agents = this.ctx.getWebSockets('agent');
    if (agents.length === 0) return false;
    const raw = JSON.stringify(payload);
    let sent = false;
    for (const sock of agents) {
      try {
        sock.send(raw);
        sent = true;
      } catch {
        // Ignore dead socket
      }
    }
    return sent;
  }

  private buildStateWsPayload(reason?: string): Record<string, unknown> {
    const state = this.getCallState();
    const mock = this.getMockMode();
    const phone = this.getKv<string | null>('active_phone', null);
    const nowMs = Date.now();
    return {
      type: 'call_state',
      state,
      call_state: state,
      phone,
      mock,
      agent_connected: this.isAgentConnected(),
      ...(reason ? { reason } : {}),
      timestamp: Number((nowMs / 1000).toFixed(3)),
      timestamp_ms: nowMs,
    };
  }

  private buildPhoneStatus(): Record<string, unknown> {
    const agentOnline = this.isAgentConnected();
    const mockMode = this.getMockMode();
    const callState = this.getCallState();
    const transportMode = this.getTransportMode();
    const cachedHw = this.getKv<Record<string, unknown> | null>('agent_hw_status', null);

    if (agentOnline && cachedHw && !mockMode) {
      return {
        ...cachedHw,
        mock_mode: false,
        call_state: callState,
        transport_mode: transportMode,
        cloud_agent_connected: true,
      };
    }

    return {
      adb_installed: agentOnline ? Boolean(cachedHw?.adb_installed) : false,
      connected: mockMode || agentOnline,
      adb_connected: agentOnline ? Boolean(cachedHw?.adb_connected) : false,
      device_id: mockMode ? 'cloud-mock-phone' : (cachedHw?.device_id ?? null),
      device_model: mockMode
        ? 'Cloud Demo Smartphone'
        : agentOnline
          ? (cachedHw?.device_model ?? 'Local Agent Bridge')
          : null,
      connection_type: mockMode ? 'mock' : agentOnline ? (cachedHw?.connection_type ?? 'bluetooth') : null,
      mock_mode: mockMode,
      call_state: callState,
      usb_cable_detected: false,
      usb_devices: [],
      transport_mode: mockMode ? 'mock' : transportMode,
      active_transport: mockMode ? 'mock' : agentOnline ? 'bluetooth' : null,
      cloud_agent_connected: agentOnline,
      bluetooth: (agentOnline && cachedHw?.bluetooth) || {
        available: agentOnline,
        powered: agentOnline,
        tool_installed: agentOnline,
        scanning: false,
        connected: false,
        device_mac: null,
        device_name: null,
        hfp_ready: false,
        authorized_ready: false,
        idle_timeout_minutes: 10,
        idle_remaining_seconds: null,
        power_off_on_idle: false,
        devices: [],
      },
      audio_bridge: (agentOnline && cachedHw?.audio_bridge) || {
        pipewire_available: agentOnline,
        pw_record_available: agentOnline,
        backend_stt_ready: agentOnline,
        stt_engine: agentOnline ? 'local-agent' : 'browser_webspeech',
        recommended_source: null,
        monitor_active: false,
        uplink_active: false,
        virtual_mic_active: false,
      },
    };
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    // 1. WebSocket Upgrade Handling (WebSocket Hibernation API)
    if (request.headers.get('Upgrade')?.toLowerCase() === 'websocket') {
      return this.handleWebSocketUpgrade(request, url);
    }

    // 2. Global Pairing Code Registry Operations (when addressed via idFromName("global-pairing-registry"))
    if (path === '/internal/registry/register' && request.method === 'POST') {
      const body = (await request.json()) as PairingRow;
      const now = Date.now();
      this.ctx.storage.sql.exec('DELETE FROM pairing_codes WHERE expires_at < ?', now);
      this.ctx.storage.sql.exec(
        `INSERT INTO pairing_codes (code, session_id, agent_token, expires_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(code) DO UPDATE SET
           session_id = excluded.session_id,
           agent_token = excluded.agent_token,
           expires_at = excluded.expires_at`,
        body.code,
        body.session_id,
        body.agent_token,
        body.expires_at
      );
      return Response.json({ ok: true });
    }

    if (path === '/internal/registry/claim' && request.method === 'POST') {
      const { code } = (await request.json()) as { code?: string };
      const cleanCode = String(code || '').replace(/\s+/g, '');
      const now = Date.now();
      this.ctx.storage.sql.exec('DELETE FROM pairing_codes WHERE expires_at < ?', now);
      const rows = this.ctx.storage.sql
        .exec<PairingRow>(
          'SELECT code, session_id, agent_token, expires_at FROM pairing_codes WHERE code = ? AND expires_at >= ?',
          cleanCode,
          now
        )
        .toArray();
      if (rows.length === 0) {
        return Response.json(
          { ok: false, detail: 'Mã ghép nối không tồn tại hoặc đã hết hạn (10 phút).' },
          { status: 404 }
        );
      }
      // One-time claim
      this.ctx.storage.sql.exec('DELETE FROM pairing_codes WHERE code = ?', cleanCode);
      return Response.json({
        ok: true,
        session_id: rows[0].session_id,
        agent_token: rows[0].agent_token,
      });
    }

    // 3. Per-Session Rate Limiter (Protects Groq / Gemini Cloudflare Secrets)
    if (path === '/internal/ratelimit' && request.method === 'POST') {
      const { bucket = 'ai', limit = 25, window_ms = 60_000 } = (await request.json()) as {
        bucket?: string;
        limit?: number;
        window_ms?: number;
      };
      const now = Date.now();
      const rows = this.ctx.storage.sql
        .exec<RateLimitRow>('SELECT count, reset_at FROM rate_limits WHERE bucket = ?', bucket)
        .toArray();
      let count = 1;
      let resetAt = now + window_ms;
      if (rows.length > 0 && rows[0].reset_at > now) {
        count = rows[0].count + 1;
        resetAt = rows[0].reset_at;
      }
      this.ctx.storage.sql.exec(
        `INSERT INTO rate_limits (bucket, count, reset_at) VALUES (?, ?, ?)
         ON CONFLICT(bucket) DO UPDATE SET count = excluded.count, reset_at = excluded.reset_at`,
        bucket,
        count,
        resetAt
      );
      const allowed = count <= limit;
      return Response.json({
        allowed,
        remaining: Math.max(0, limit - count),
        reset_at: resetAt,
      });
    }

    // 4. Cloud Pairing Session Endpoints
    if (path === '/internal/cloud/status' && request.method === 'GET') {
      const activeCode = this.getKv<string | null>('pairing_code', null);
      const expiresAt = this.getKv<number | null>('pairing_expires_at', null);
      const validCode = expiresAt && expiresAt > Date.now() ? activeCode : null;
      return Response.json({
        mode: 'cloudflare',
        agent_connected: this.isAgentConnected(),
        agent_info: this.getKv<Record<string, unknown> | null>('agent_info', null),
        active_code: validCode,
        expires_at: validCode ? expiresAt : null,
      });
    }

    if (path === '/internal/cloud/set-pairing' && request.method === 'POST') {
      const body = (await request.json()) as {
        code: string;
        agent_token: string;
        expires_at: number;
      };
      this.setKv('pairing_code', body.code);
      this.setKv('agent_token', body.agent_token);
      this.setKv('pairing_expires_at', body.expires_at);
      return Response.json({ ok: true });
    }

    if (path === '/internal/cloud/disconnect-agent' && request.method === 'POST') {
      for (const sock of this.ctx.getWebSockets('agent')) {
        try {
          sock.close(1000, 'Disconnected by user');
        } catch {
          // Ignore
        }
      }
      this.deleteKv('agent_token');
      this.deleteKv('agent_info');
      this.deleteKv('pairing_code');
      this.broadcastToTag('phone-state', this.buildStateWsPayload('agent_disconnected'));
      return Response.json({ ok: true, message: 'Đã ngắt ghép nối Local Agent.' });
    }

    // 5. Phone & Device Control Endpoints
    if (path === '/internal/phone/status' && request.method === 'GET') {
      return Response.json(this.buildPhoneStatus());
    }

    if (path === '/internal/phone/mock' && request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as {
        enabled?: boolean;
        mock_mode?: boolean;
        mock?: boolean;
      };
      const nextMock = Boolean(body.enabled ?? body.mock_mode ?? body.mock ?? true);
      this.setKv('mock_mode', nextMock);
      if (!nextMock && !this.isAgentConnected()) {
        // Still allow switching mock_mode off so user sees pairing prompt when dialing real hardware
        this.setKv('call_state', 'IDLE');
      }
      this.broadcastToTag('phone-state', this.buildStateWsPayload('mock_toggled'));
      return Response.json({
        ok: true,
        success: true,
        mock: nextMock,
        mock_mode: nextMock,
        transport_mode: nextMock ? 'mock' : this.getTransportMode(),
        message: nextMock
          ? 'Đã bật chế độ Giả lập Demo trên Cloud.'
          : this.isAgentConnected()
            ? 'Đã chuyển sang điều khiển thiết bị thật qua Local Agent.'
            : 'Đã tắt Mock Mode. Hãy ghép nối Local Agent để gọi qua Bluetooth HFP / ADB thật.',
      });
    }

    if (path === '/internal/phone/dial' && request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as {
        phone_number?: string;
        phone?: string;
        lead_id?: string | null;
        mock?: boolean;
        transport?: TransportMode;
      };
      if (typeof body.mock === 'boolean') {
        this.setKv('mock_mode', body.mock);
      }
      if (body.transport === 'mock') {
        this.setKv('mock_mode', true);
      }
      const rawPhone = body.phone_number || body.phone || '';
      let normalized: string;
      try {
        normalized = normalizeVnPhone(rawPhone);
      } catch (err) {
        return Response.json(
          {
            ok: false,
            success: false,
            mock: this.getMockMode(),
            message: err instanceof Error ? err.message : 'Số điện thoại không hợp lệ.',
          },
          { status: 400 }
        );
      }

      const useMock = this.getMockMode() || body.transport === 'mock';
      if (useMock) {
        this.setKv('active_phone', normalized);
        this.setKv('call_state', 'OFFHOOK');
        this.broadcastToTag('phone-state', this.buildStateWsPayload('mock_dial'));
        return Response.json({
          ok: true,
          success: true,
          mock: true,
          mock_mode: true,
          phone_number: normalized,
          phone: normalized,
          lead_id: body.lead_id ?? null,
          call_state: 'OFFHOOK',
          connection_type: 'mock',
          message: `[CLOUD DEMO] Đang mô phỏng cuộc gọi tới ${normalized}`,
        });
      }

      if (!this.isAgentConnected()) {
        return Response.json(
          {
            ok: false,
            success: false,
            mock: false,
            call_state: 'IDLE',
            message:
              'Chưa kết nối Local Agent trên máy tính. Hãy bấm "Ghép nối Agent" trên thanh trên cùng hoặc bật chế độ Giả lập Demo.',
          },
          { status: 400 }
        );
      }

      this.setKv('active_phone', normalized);
      this.setKv('call_state', 'OFFHOOK');
      this.sendToAgent({
        type: 'command',
        action: 'dial',
        payload: {
          phone_number: normalized,
          lead_id: body.lead_id ?? null,
          transport: body.transport ?? this.getTransportMode(),
        },
      });
      this.broadcastToTag('phone-state', this.buildStateWsPayload('agent_dial'));
      return Response.json({
        ok: true,
        success: true,
        mock: false,
        phone_number: normalized,
        phone: normalized,
        lead_id: body.lead_id ?? null,
        call_state: 'OFFHOOK',
        connection_type: 'bluetooth',
        message: `Đã gửi lệnh quay số ${normalized} xuống Local Agent.`,
      });
    }

    if (path === '/internal/phone/hangup' && request.method === 'POST') {
      const useMock = this.getMockMode();
      this.setKv('call_state', 'IDLE');
      this.setKv('active_phone', null);
      if (!useMock && this.isAgentConnected()) {
        this.sendToAgent({ type: 'command', action: 'hangup', payload: {} });
      }
      this.broadcastToTag('phone-state', this.buildStateWsPayload('hangup'));
      return Response.json({
        ok: true,
        success: true,
        mock: useMock,
        call_state: 'IDLE',
        message: useMock ? '[CLOUD DEMO] Đã kết thúc cuộc gọi mô phỏng.' : 'Đã ngắt cuộc gọi qua Local Agent.',
      });
    }

    if (path === '/internal/phone/command' && request.method === 'POST') {
      const { action, payload } = (await request.json().catch(() => ({}))) as {
        action: string;
        payload?: Record<string, unknown>;
      };
      if (action === 'transport' && payload?.mode) {
        const mode = String(payload.mode) as TransportMode;
        this.setKv('transport_mode', mode);
        if (mode === 'mock') {
          this.setKv('mock_mode', true);
          this.broadcastToTag('phone-state', this.buildStateWsPayload('transport_mock'));
          return Response.json({
            ok: true,
            success: true,
            mock: true,
            mock_mode: true,
            transport_mode: 'mock',
            message: 'Đã chuyển sang chế độ Giả lập Demo.',
          });
        }
        this.setKv('mock_mode', false);
      }

      if (!this.isAgentConnected()) {
        return Response.json({
          ok: false,
          success: false,
          mock: this.getMockMode(),
          ...this.buildPhoneStatus(),
          message:
            'Tính năng Bluetooth HFP / ADB / PipeWire cần Local Agent chạy trên máy bạn. Bấm "Ghép nối Agent" ở góc trên để kết nối.',
        });
      }

      this.sendToAgent({ type: 'command', action, payload: payload ?? {} });
      return Response.json({
        ok: true,
        success: true,
        mock: false,
        ...this.buildPhoneStatus(),
        message: `Đã chuyển lệnh "${action}" tới Local Agent.`,
      });
    }

    // 6. Battlecard Speaker/Cooldown Gate
    if (path === '/internal/battlecard/cooldown' && request.method === 'POST') {
      const { card_id, manual, cooldown_ms = 1500 } = (await request.json()) as {
        card_id: string;
        manual?: boolean;
        cooldown_ms?: number;
      };
      const map = this.getKv<Record<string, number>>('bc_cooldowns', {});
      const now = Date.now();
      const prev = map[card_id];
      if (!manual && typeof prev === 'number' && now - prev < cooldown_ms) {
        return Response.json({
          allowed: false,
          remaining_seconds: Number(((cooldown_ms - (now - prev)) / 1000).toFixed(2)),
        });
      }
      map[card_id] = now;
      this.setKv('bc_cooldowns', map);
      return Response.json({ allowed: true, remaining_seconds: 0 });
    }

    // 7. Embedded Per-User SQLite Persistence (Leads, Custom Battlecards, Custom Context, Call Logs)
    if (path === '/internal/data/battlecards') {
      if (request.method === 'GET') {
        const custom = this.getKv<Battlecard[] | null>('custom_battlecards', null);
        return Response.json(custom ?? getDefaultKbSnapshot().battlecards);
      }
      if (request.method === 'PUT') {
        const raw = await request.json();
        const validated = validateBattlecardList(raw);
        this.setKv('custom_battlecards', validated);
        return Response.json(validated);
      }
    }

    if (path === '/internal/data/leads') {
      if (request.method === 'GET') {
        const leads = this.getKv<LeadRow[]>('leads_list', SEED_DEMO_LEADS);
        return Response.json({
          leads,
          total: leads.length,
          file: 'cloud_session_leads.json',
          last_synced: this.getKv<string>('leads_last_synced', nowIso()),
        });
      }
      if (request.method === 'POST') {
        const body = (await request.json().catch(() => ({}))) as { leads?: LeadRow[] };
        const incoming = Array.isArray(body.leads) && body.leads.length > 0 ? body.leads : SEED_DEMO_LEADS;
        const normalized = incoming.map((row, idx) => ({
          ...row,
          ID: String(row.ID || `LEAD-${idx + 1}`),
          row_index: typeof row.row_index === 'number' ? row.row_index : idx + 2,
          SDT: String(row.SDT ?? ''),
          Trang_Thai_Goi: String(row.Trang_Thai_Goi || 'Chưa gọi'),
        }));
        const synced = nowIso();
        this.setKv('leads_list', normalized);
        this.setKv('leads_last_synced', synced);
        return Response.json({
          leads: normalized,
          total: normalized.length,
          file: 'cloud_session_leads.json',
          last_synced: synced,
        });
      }
      if (request.method === 'PATCH') {
        const { ref, updates } = (await request.json()) as {
          ref: string;
          updates: Record<string, unknown>;
        };
        const leads = this.getKv<LeadRow[]>('leads_list', SEED_DEMO_LEADS);
        const idx = leads.findIndex(
          (l) =>
            String(l.row_index) === String(ref) ||
            String(l.ID) === String(ref) ||
            normalizePhoneDigits(l.SDT) === normalizePhoneDigits(ref)
        );
        if (idx === -1) {
          return Response.json({ detail: 'Không tìm thấy khách hàng.' }, { status: 404 });
        }
        const current = { ...leads[idx] };
        if (updates.increment_call_count) {
          current.So_Lan_Goi = Number(current.So_Lan_Goi || 0) + 1;
        }
        for (const [k, v] of Object.entries(updates)) {
          if (k !== 'increment_call_count' && v !== undefined) {
            current[k] = v;
          }
        }
        leads[idx] = current;
        const synced = nowIso();
        this.setKv('leads_list', leads);
        this.setKv('leads_last_synced', synced);
        return Response.json({
          saved: true,
          lead: current,
          file: 'cloud_session_leads.json',
          last_synced: synced,
        });
      }
    }

    if (path === '/internal/data/context') {
      if (request.method === 'GET') {
        const items = this.getKv<FaqItem[]>('custom_faqs', getDefaultKbSnapshot().faqs);
        return Response.json({ items });
      }
      if (request.method === 'POST') {
        const item = (await request.json()) as FaqItem;
        const items = this.getKv<FaqItem[]>('custom_faqs', getDefaultKbSnapshot().faqs);
        const nextId = String(item.id || `ctx_${Date.now()}`);
        const entry: FaqItem = {
          id: nextId,
          category: String(item.category || 'general'),
          title: String(item.title || 'Tài liệu mới'),
          content: String(item.content || ''),
          tags: Array.isArray(item.tags) ? item.tags.map(String) : [],
          enabled: item.enabled !== false,
        };
        const existingIdx = items.findIndex((x) => x.id === nextId);
        if (existingIdx >= 0) items[existingIdx] = entry;
        else items.push(entry);
        this.setKv('custom_faqs', items);
        return Response.json(entry);
      }
      if (request.method === 'DELETE') {
        const id = url.searchParams.get('id') || '';
        const items = this.getKv<FaqItem[]>('custom_faqs', getDefaultKbSnapshot().faqs).filter(
          (x) => x.id !== id
        );
        this.setKv('custom_faqs', items);
        return Response.json({ deleted: true, id });
      }
    }

    if (path === '/internal/data/call-log' && request.method === 'POST') {
      const { lead_key, event_type, payload } = (await request.json()) as {
        lead_key?: string;
        event_type?: string;
        payload?: unknown;
      };
      this.ctx.storage.sql.exec(
        'INSERT INTO call_logs (lead_key, event_type, payload_json, created_at) VALUES (?, ?, ?, ?)',
        String(lead_key || 'demo'),
        String(event_type || 'post_call'),
        JSON.stringify(payload ?? {}),
        nowIso()
      );
      return Response.json({ ok: true });
    }

    return Response.json({ detail: 'Unknown DO route' }, { status: 404 });
  }

  private handleWebSocketUpgrade(request: Request, url: URL): Response {
    const path = url.pathname;

    // Outbound connection from Local Agent running on user's machine
    if (path === '/ws/agent') {
      const providedToken =
        url.searchParams.get('token') ||
        request.headers.get('Authorization')?.replace(/^Bearer\s+/i, '') ||
        '';
      const expectedToken = this.getKv<string | null>('agent_token', null);
      if (!expectedToken || !providedToken || providedToken !== expectedToken) {
        return new Response('Unauthorized Local Agent token', { status: 401 });
      }

      // Close previous agent sockets if reconnecting
      for (const old of this.ctx.getWebSockets('agent')) {
        try {
          old.close(1000, 'Replaced by newer Local Agent connection');
        } catch {
          // Ignore
        }
      }

      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server, ['agent']);
      this.setKv('mock_mode', false);
      this.deleteKv('pairing_code');

      server.send(
        JSON.stringify({
          type: 'paired_ack',
          message: 'Đã ghép nối thành công với phiên Cloudflare Worker.',
          timestamp: Date.now(),
        })
      );
      this.broadcastToTag('phone-state', this.buildStateWsPayload('agent_connected'));
      return new Response(null, { status: 101, webSocket: client });
    }

    // Browser real-time phone state WebSocket (/ws/phone-state and /ws/phone)
    if (path === '/ws/phone-state' || path === '/ws/phone') {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server, ['browser', 'phone-state']);
      server.send(JSON.stringify(this.buildStateWsPayload('initial')));
      return new Response(null, { status: 101, webSocket: client });
    }

    // Browser Direct STT WebSocket (/ws/stt-direct)
    if (path === '/ws/stt-direct') {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server, ['browser', 'stt-direct']);

      if (this.isAgentConnected()) {
        server.send(
          JSON.stringify({
            type: 'ready',
            engine: 'local-agent',
            source_label: 'Local Agent PipeWire Bridge',
            source_type: 'bluetooth',
            muted: false,
          })
        );
        this.sendToAgent({
          type: 'command',
          action: 'start_stt_direct',
          payload: Object.fromEntries(url.searchParams.entries()),
        });
      } else {
        // Trigger seamless automatic Browser Web Speech fallback built into useSpeechListener.ts!
        server.send(
          JSON.stringify({
            type: 'error',
            fallback: 'browser-mic',
            message: 'Chưa nối Local Agent — tự động chuyển sang Mic trình duyệt (Web Speech).',
          })
        );
      }
      return new Response(null, { status: 101, webSocket: client });
    }

    // Browser Audio Level & Streaming STT aliases (/ws/audio-level, /ws/stt-stream, /ws/stt)
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    const channelTag = path === '/ws/audio-level' ? 'audio-level' : 'stt-stream';
    this.ctx.acceptWebSocket(server, ['browser', channelTag]);
    if (channelTag === 'stt-stream' && !this.isAgentConnected()) {
      server.send(
        JSON.stringify({
          type: 'info',
          message: 'Cloudflare Free dùng Web Speech trực tiếp trên trình duyệt để tối ưu hạn mức.',
        })
      );
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== 'string') return;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(message) as Record<string, unknown>;
    } catch {
      return;
    }

    const tags = this.ctx.getTags(ws);
    const msgType = String(parsed.type || '');

    if (tags.includes('agent')) {
      if (msgType === 'agent_hello') {
        this.setKv('agent_info', {
          hostname: parsed.hostname || 'local-machine',
          platform: parsed.platform || 'linux',
          connected_at: nowIso(),
        });
        if (parsed.phone_status && typeof parsed.phone_status === 'object') {
          this.setKv('agent_hw_status', parsed.phone_status);
        }
        this.broadcastToTag('phone-state', this.buildStateWsPayload('agent_ready'));
        return;
      }

      if (msgType === 'phone_status' && parsed.status && typeof parsed.status === 'object') {
        const statusObj = parsed.status as Record<string, unknown>;
        this.setKv('agent_hw_status', statusObj);
        const nextCallState = statusObj.call_state as CallState | undefined;
        if (
          nextCallState &&
          ['IDLE', 'RINGING', 'OFFHOOK'].includes(nextCallState) &&
          nextCallState !== this.getCallState()
        ) {
          this.setKv('call_state', nextCallState);
          this.broadcastToTag('phone-state', this.buildStateWsPayload('agent_state_change'));
        }
        return;
      }

      if (msgType === 'call_state') {
        const nextState = String(parsed.call_state || parsed.state || 'IDLE') as CallState;
        if (['IDLE', 'RINGING', 'OFFHOOK'].includes(nextState)) {
          const prev = this.getCallState();
          this.setKv('call_state', nextState);
          if (parsed.phone !== undefined) {
            this.setKv('active_phone', parsed.phone);
          }
          // Event-driven: only wake browsers when state actually changed
          if (prev !== nextState || parsed.force) {
            this.broadcastToTag('phone-state', this.buildStateWsPayload('agent_call_event'));
          }
        }
        return;
      }

      if (msgType === 'stt_transcript') {
        const text = String(parsed.text || '').trim();
        if (!text) return;
        const speaker =
          parsed.speaker === 'agent' || parsed.speaker === 'customer'
            ? parsed.speaker
            : 'customer';
        const isFinal = parsed.is_final !== false;

        this.broadcastToTag('stt-direct', {
          text,
          is_final: isFinal,
          speaker,
          engine: String(parsed.engine || 'local-agent'),
        });
        this.broadcastToTag('phone-state', {
          type: 'remote_transcript',
          text,
          is_final: isFinal,
          speaker,
          timestamp: Date.now() / 1000,
        });
        return;
      }

      if (msgType === 'audio_level') {
        this.broadcastToTag('stt-direct', { type: 'level', ...parsed });
        this.broadcastToTag('audio-level', { type: 'level', ...parsed });
        return;
      }
    }

    if (tags.includes('browser')) {
      if (msgType === 'get_state') {
        ws.send(JSON.stringify(this.buildStateWsPayload('requested')));
      }
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    const tags = this.ctx.getTags(ws);
    try {
      ws.close(code, reason || 'Closed');
    } catch {
      // Already closed
    }

    if (tags.includes('agent') && !this.isAgentConnected()) {
      this.broadcastToTag('phone-state', this.buildStateWsPayload('agent_offline'));
    }
    if (tags.includes('stt-direct') && this.ctx.getWebSockets('stt-direct').length === 0) {
      this.sendToAgent({ type: 'command', action: 'stop_stt_direct', payload: {} });
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    try {
      ws.close(1011, 'WebSocket internal error');
    } catch {
      // Ignore
    }
  }
}
