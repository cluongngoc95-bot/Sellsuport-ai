import type { CallState, LeadRow } from '../../types/contract';

export type ConnectionType = 'usb' | 'wifi' | 'bluetooth' | 'mock' | null;
export type TransportMode = 'auto' | 'usb' | 'bluetooth' | 'wifi' | 'mock';

export interface UsbDeviceInfo {
  id_vendor: string;
  id_product: string;
  manufacturer: string;
  product: string;
}

export interface BluetoothDeviceInfo {
  mac: string;
  name: string;
  paired: boolean;
  trusted: boolean;
  connected: boolean;
  icon: string;
  rssi: number | null;
  uuids: string[];
  has_hfp: boolean;
  is_phone: boolean;
}

export interface BluetoothStatus {
  available: boolean;
  powered: boolean;
  soft_blocked?: boolean;
  hard_blocked?: boolean;
  tool_installed?: boolean;
  adapter_name?: string | null;
  adapter_address?: string | null;
  scanning: boolean;
  connected: boolean;
  device_mac: string | null;
  device_name: string | null;
  hfp_ready: boolean;
  authorized_ready?: boolean;
  idle_timeout_minutes?: number;
  idle_remaining_seconds?: number | null;
  power_off_on_idle?: boolean;
  last_auto_disconnect?: {
    timestamp: number;
    device_name?: string | null;
    device_mac?: string | null;
    timeout_minutes?: number;
    powered_off?: boolean;
    reason?: string;
  } | null;
  rfcomm_shared_with_pipewire?: boolean;
  devices: BluetoothDeviceInfo[];
}

export interface DirectAudioSourceInfo {
  id: string;
  serial: string;
  name: string;
  description: string;
  source_type: 'bluetooth' | 'usb' | 'jack35' | 'virtual' | 'internal';
  is_phone_signal: boolean;
  mac: string | null;
  is_default: boolean;
  is_playback_monitor?: boolean;
  muted?: boolean;
  volume?: number;
}

export interface AudioBridgeSummary {
  pipewire_available: boolean;
  pw_record_available: boolean;
  backend_stt_ready?: boolean;
  stt_engine?: string;
  recommended_source: DirectAudioSourceInfo | null;
  monitor_active: boolean;
  uplink_active?: boolean;
  virtual_mic_active: boolean;
}

export interface PhoneStatusResponse {
  adb_installed: boolean;
  connected: boolean;
  adb_connected?: boolean;
  device_id: string | null;
  device_model: string | null;
  connection_type: ConnectionType;
  mock_mode: boolean;
  call_state?: CallState;
  usb_cable_detected?: boolean;
  usb_devices?: UsbDeviceInfo[];
  transport_mode?: TransportMode;
  active_transport?: ConnectionType;
  bluetooth?: BluetoothStatus;
  audio_bridge?: AudioBridgeSummary;
}

export interface PhoneActionResponse {
  ok: boolean;
  success: boolean;
  mock: boolean;
  mock_mode?: boolean;
  message: string;
  phone_number?: string;
  phone?: string;
  lead_id?: string | null;
  call_state?: CallState;
  connection_type?: ConnectionType;
  device_id?: string;
  transport_mode?: TransportMode;
  bluetooth?: BluetoothStatus;
  audio_bridge?: AudioBridgeSummary;
  devices?: BluetoothDeviceInfo[];
}

export interface MockToggleResponse {
  ok: boolean;
  success: boolean;
  mock_mode: boolean;
  transport_mode?: TransportMode;
  message: string;
}

export interface PhoneWsMessage {
  type?: string;
  state?: CallState;
  call_state?: CallState;
  phone?: string | null;
  mock?: boolean;
  agent_connected?: boolean;
  text?: string;
  is_final?: boolean;
  speaker?: 'customer' | 'agent';
  reason?: string;
  timeout_minutes?: number;
  device_name?: string | null;
  device_mac?: string | null;
  powered_off?: boolean;
  timestamp: number;
  timestamp_ms?: number;
}

interface PatchLeadReply {
  lead?: LeadRow;
  saved?: boolean;
  file?: string;
  last_synced?: string;
}

const LEADS_SYNC_EVENT = 'telesale:leads-sync-meta';

export function buildPhoneWsUrl(path = '/ws/phone-state'): string {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}${path}`;
}

export function formatDuration(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  if (hours > 0) {
    return `${pad(hours)}:${pad(mins)}:${pad(secs)}`;
  }
  return `${pad(mins)}:${pad(secs)}`;
}

export function formatCallTimestamp(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

async function readJsonSafe<T>(res: Response): Promise<T> {
  const text = await res.text();
  if (!text) {
    return {} as T;
  }
  return JSON.parse(text) as T;
}

export async function fetchPhoneStatus(): Promise<PhoneStatusResponse> {
  const res = await fetch('/api/phone/status');
  if (!res.ok) {
    throw new Error(`Không lấy được trạng thái điện thoại (${res.status})`);
  }
  return readJsonSafe<PhoneStatusResponse>(res);
}

export async function setPhoneTransportMode(mode: TransportMode): Promise<PhoneActionResponse> {
  const res = await fetch('/api/phone/transport', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode }),
  });
  return readJsonSafe<PhoneActionResponse>(res);
}

export async function scanBluetoothDevices(durationS = 5): Promise<PhoneActionResponse> {
  const res = await fetch('/api/phone/bluetooth/scan', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ duration_s: durationS }),
  });
  return readJsonSafe<PhoneActionResponse>(res);
}

export async function connectBluetoothDevice(mac: string): Promise<PhoneActionResponse> {
  const res = await fetch('/api/phone/bluetooth/connect', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mac }),
  });
  return readJsonSafe<PhoneActionResponse>(res);
}

export async function disconnectBluetoothDevice(mac?: string): Promise<PhoneActionResponse> {
  const res = await fetch('/api/phone/bluetooth/disconnect', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(mac ? { mac } : {}),
  });
  return readJsonSafe<PhoneActionResponse>(res);
}

export async function toggleBluetoothPower(enabled: boolean): Promise<PhoneActionResponse> {
  const res = await fetch('/api/phone/bluetooth/power', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled }),
  });
  return readJsonSafe<PhoneActionResponse>(res);
}

export async function authorizeBluetoothConnection(
  mac?: string,
  discoverableSeconds = 180
): Promise<PhoneActionResponse> {
  const res = await fetch('/api/phone/bluetooth/authorize', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...(mac ? { mac } : {}),
      discoverable_seconds: discoverableSeconds,
    }),
  });
  return readJsonSafe<PhoneActionResponse>(res);
}

export async function updateBluetoothIdleConfig(
  timeoutMinutes: number,
  powerOffOnIdle = false
): Promise<PhoneActionResponse> {
  const res = await fetch('/api/phone/bluetooth/idle-config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      timeout_minutes: timeoutMinutes,
      power_off_on_idle: powerOffOnIdle,
    }),
  });
  return readJsonSafe<PhoneActionResponse>(res);
}

export async function togglePhoneMockMode(enabled: boolean): Promise<MockToggleResponse> {
  const res = await fetch('/api/phone/mock', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled }),
  });
  const data = await readJsonSafe<MockToggleResponse>(res);
  if (!res.ok && !data.message) {
    throw new Error(`Không đổi được Mock Mode (${res.status})`);
  }
  return data;
}

export async function connectWifiAdb(ipPort: string): Promise<PhoneActionResponse> {
  const res = await fetch('/api/phone/connect-wifi', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ip_port: ipPort.trim() }),
  });
  return readJsonSafe<PhoneActionResponse>(res);
}

export async function dialPhoneNumber(
  phoneNumber: string,
  leadId?: string | null,
  transport?: TransportMode
): Promise<PhoneActionResponse> {
  const res = await fetch('/api/phone/dial', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      phone_number: phoneNumber,
      phone: phoneNumber,
      lead_id: leadId ?? null,
      ...(transport ? { transport } : {}),
    }),
  });
  return readJsonSafe<PhoneActionResponse>(res);
}

export async function hangupPhoneCall(transport?: TransportMode): Promise<PhoneActionResponse> {
  const res = await fetch('/api/phone/hangup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(transport ? { transport } : {}),
  });
  return readJsonSafe<PhoneActionResponse>(res);
}

export async function recordLeadDialAttempt(
  lead: LeadRow,
  calledAt: string
): Promise<LeadRow | null> {
  const rowRef =
    typeof lead.row_index === 'number' || typeof lead.row_index === 'string'
      ? lead.row_index
      : lead.ID;

  if (!rowRef && rowRef !== 0) {
    return null;
  }

  const res = await fetch(`/api/leads/${encodeURIComponent(String(rowRef))}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      increment_call_count: true,
      Lan_Goi_Cuoi: calledAt,
    }),
  });

  if (!res.ok) {
    return null;
  }

  const data = await readJsonSafe<PatchLeadReply>(res);
  if (data.file && data.last_synced) {
    window.dispatchEvent(
      new CustomEvent(LEADS_SYNC_EVENT, {
        detail: { file: data.file, lastSynced: data.last_synced },
      })
    );
  }
  return data.lead ?? null;
}
