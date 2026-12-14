import { create } from 'zustand';
import type {
  AppSettings,
  CallState,
  LeadRow,
  PendingAiNote,
} from '../types/contract';

const SETTINGS_STORAGE_KEY = 'telesale_copilot_settings';

const DEFAULT_SETTINGS: AppSettings = {
  geminiApiKey: '',
  deepgramApiKey: '',
  productContext:
    'Giải pháp AI Telesale Copilot & CRM tự động hóa quy trình chăm sóc khách hàng B2B, giúp tăng 25% tỷ lệ chốt lịch hẹn.',
  mockPhone: false,
  autoOpenCallTab: false,
};

function loadInitialSettings(): AppSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) return DEFAULT_SETTINGS;
    const parsed = JSON.parse(raw) as Partial<AppSettings>;
    // Provider credentials are backend-only; discard legacy browser-stored keys.
    const sanitized = { ...DEFAULT_SETTINGS, ...parsed, deepgramApiKey: '', geminiApiKey: '' };
    localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(sanitized));
    return sanitized;
  } catch {
    return DEFAULT_SETTINGS;
  }
}

function persistSettings(settings: AppSettings): void {
  try {
    localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify({
      ...settings,
      deepgramApiKey: '',
      geminiApiKey: '',
    }));
  } catch {
    // Ignore storage quota or private mode errors
  }
}

export interface TelesaleStoreState {
  callSubTab: 'prep' | 'live';
  setCallSubTab: (tab: 'prep' | 'live') => void;

  // Module Leads (Prompt 2)
  leads: LeadRow[];
  headers: string[];
  selectedLead: LeadRow | null;
  setLeads: (leads: LeadRow[], headers?: string[]) => void;
  setHeaders: (headers: string[]) => void;
  setSelectedLead: (lead: LeadRow | null) => void;
  updateLeadInStore: (id: string, patch: Partial<LeadRow>) => void;

  // Module Phone (Prompt 3)
  callState: CallState;
  callEndedSignal: number | null;
  setCallState: (nextState: CallState) => void;

  // Module STT & Battlecards (Prompt 4)
  liveTranscript: string;
  appendTranscript: (text: string, speaker?: 'agent' | 'customer' | 'unknown/mixed') => void;
  clearTranscript: () => void;

  // Module AI & Settings (Prompt 5)
  pendingAiNote: PendingAiNote | null;
  setPendingAiNote: (payload: PendingAiNote | null) => void;
  clearPendingAiNote: () => void;
  settings: AppSettings;
  updateSettings: (patch: Partial<AppSettings>) => void;
  isSettingsOpen: boolean;
  setSettingsOpen: (open: boolean) => void;
}

export const useTelesaleStore = create<TelesaleStoreState>((set) => ({
  callSubTab: 'prep',
  setCallSubTab: (callSubTab) => set({ callSubTab }),

  leads: [],
  headers: [],
  selectedLead: null,
  setLeads: (leads, headers) =>
    set((state) => {
      const nextSelected =
        state.selectedLead
          ? leads.find((l) => l.ID === state.selectedLead?.ID) ?? leads[0] ?? null
          : leads[0] ?? null;
      return {
        leads,
        headers: headers ?? state.headers,
        selectedLead: nextSelected,
      };
    }),
  setHeaders: (headers) => set({ headers }),
  setSelectedLead: (selectedLead) => set({ selectedLead }),
  updateLeadInStore: (id, patch) =>
    set((state) => {
      const leads = state.leads.map((lead) =>
        lead.ID === id ? ({ ...lead, ...patch } as LeadRow) : lead
      );
      const selectedLead =
        state.selectedLead?.ID === id
          ? ({ ...state.selectedLead, ...patch } as LeadRow)
          : state.selectedLead;
      return { leads, selectedLead };
    }),

  callState: 'IDLE',
  callEndedSignal: null,
  setCallState: (nextState) =>
    set((state) => {
      const didCallEnd = state.callState === 'OFFHOOK' && nextState === 'IDLE';
      return {
        callState: nextState,
        callEndedSignal: didCallEnd ? Date.now() : state.callEndedSignal,
      };
    }),

  liveTranscript: '',
  appendTranscript: (text, speaker) =>
    set((state) => {
      const clean = text.trim();
      if (!clean) return state;
      return {
        liveTranscript: state.liveTranscript
          ? `${state.liveTranscript}\n${speaker ? `[${speaker}] ` : ''}${clean}`
          : `${speaker ? `[${speaker}] ` : ''}${clean}`,
      };
    }),
  clearTranscript: () => set({ liveTranscript: '' }),

  pendingAiNote: null,
  setPendingAiNote: (pendingAiNote) => set({ pendingAiNote }),
  clearPendingAiNote: () => set({ pendingAiNote: null }),

  settings: loadInitialSettings(),
  updateSettings: (patch) =>
    set((state) => {
      const next = { ...state.settings, ...patch };
      persistSettings(next);
      return { settings: next };
    }),

  isSettingsOpen: false,
  setSettingsOpen: (isSettingsOpen) => set({ isSettingsOpen }),
}));
