import { create } from 'zustand';
import type {
  ContextKnowledgeItem,
  ContextStats,
  EnrichmentStatusResponse,
  HubFileItem,
  HybridSttMode,
  LayoutScrollMode,
  ThemeMode,
  UiScaleMode,
  WorkspaceTab,
} from '../types/unifiedContract';

const THEME_STORAGE_KEY = 'telesale_ui_theme_v2';
const SCALE_STORAGE_KEY = 'telesale_ui_scale';
const LAYOUT_STORAGE_KEY = 'telesale_ui_layout_mode';
const BT_SILENT_AUTO_READ_KEY = 'telesale_bt_silent_auto_read';

function loadInitialSilentCallAutoRead(): boolean {
  try {
    const raw = localStorage.getItem(BT_SILENT_AUTO_READ_KEY);
    if (raw === 'false') return false;
  } catch {
    // Ignore storage errors
  }
  return true;
}

function loadInitialThemeMode(): ThemeMode {
  try {
    const raw = localStorage.getItem(THEME_STORAGE_KEY);
    if (raw === 'dark' || raw === 'light' || raw === 'professional' || raw === 'system') return raw;
  } catch {
    // Ignore storage errors
  }
  return 'professional';
}

function loadInitialLayoutMode(): LayoutScrollMode {
  try {
    const raw = localStorage.getItem(LAYOUT_STORAGE_KEY);
    if (raw === 'auto' || raw === 'cockpit' || raw === 'scroll') return raw;
  } catch {
    // Ignore storage errors
  }
  return 'auto';
}

function loadInitialUiScale(): UiScaleMode {
  try {
    const raw = localStorage.getItem(SCALE_STORAGE_KEY);
    if (
      raw === 'auto' ||
      raw === 'compact' ||
      raw === 'normal' ||
      raw === 'large'
    ) {
      return raw;
    }
  } catch {
    // Ignore storage errors
  }
  return 'auto';
}

function persistPreference(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Ignore storage quota errors
  }
}

export function resolveEffectiveTheme(mode: ThemeMode): 'dark' | 'light' | 'professional' {
  if (mode === 'light' || mode === 'dark' || mode === 'professional') return mode;
  if (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-color-scheme: light)').matches
  ) {
    return 'light';
  }
  return 'dark';
}

export interface UnifiedWorkspaceStoreState {
  activeWorkspaceTab: WorkspaceTab;
  setActiveWorkspaceTab: (tab: WorkspaceTab) => void;

  // UI Theme & Smart Scale Preferences
  themeMode: ThemeMode;
  setThemeMode: (mode: ThemeMode) => void;
  toggleTheme: () => void;
  uiScale: UiScaleMode;
  setUiScale: (scale: UiScaleMode) => void;
  layoutMode: LayoutScrollMode;
  setLayoutMode: (mode: LayoutScrollMode) => void;

  // Data Hub
  activeHubFile: string | null;
  activeHubPath: string | null;
  hubFiles: HubFileItem[];
  columnMapping: Record<string, string>;
  hubPreviewHeaders: string[];
  hubPreviewRows: Record<string, unknown>[];
  hubPreviewTotal: number;
  setHubFilesData: (payload: {
    active_file: string | null;
    active_path: string | null;
    files: HubFileItem[];
  }) => void;
  setHubActiveSelection: (payload: {
    active_file: string | null;
    active_path: string | null;
    column_mapping?: Record<string, string>;
  }) => void;
  setHubPreviewData: (payload: {
    active_file?: string | null;
    headers: string[];
    column_mapping: Record<string, string>;
    rows: Record<string, unknown>[];
    total: number;
  }) => void;

  // Enrichment live status
  enrichmentStatus: EnrichmentStatusResponse | null;
  setEnrichmentStatus: (status: EnrichmentStatusResponse | null) => void;

  // Context Knowledge Base live summary & items
  contextItems: ContextKnowledgeItem[];
  contextStats: ContextStats | null;
  setContextData: (items: ContextKnowledgeItem[], stats: ContextStats) => void;

  // Hybrid STT Mode
  hybridSttMode: HybridSttMode;
  setHybridSttMode: (mode: HybridSttMode) => void;

  // Bluetooth silent call reading (reads call audio via PipeWire even without speakers)
  silentCallAutoRead: boolean;
  setSilentCallAutoRead: (enabled: boolean) => void;
  btSilentSessionTrigger: number;
  triggerBtSilentSession: () => void;
}

export const useUnifiedWorkspaceStore = create<UnifiedWorkspaceStoreState>(
  (set) => ({
    activeWorkspaceTab: 'copilot',
    setActiveWorkspaceTab: (activeWorkspaceTab) => set({ activeWorkspaceTab }),

    themeMode: loadInitialThemeMode(),
    setThemeMode: (themeMode) => {
      persistPreference(THEME_STORAGE_KEY, themeMode);
      set({ themeMode });
    },
    toggleTheme: () =>
      set((state) => {
        const currentEffective = resolveEffectiveTheme(state.themeMode);
        const nextMode: ThemeMode = currentEffective === 'light'
          ? 'professional'
          : currentEffective === 'professional'
            ? 'dark'
            : 'light';
        persistPreference(THEME_STORAGE_KEY, nextMode);
        return { themeMode: nextMode };
      }),
    uiScale: loadInitialUiScale(),
    setUiScale: (uiScale) => {
      persistPreference(SCALE_STORAGE_KEY, uiScale);
      set({ uiScale });
    },
    layoutMode: loadInitialLayoutMode(),
    setLayoutMode: (layoutMode) => {
      persistPreference(LAYOUT_STORAGE_KEY, layoutMode);
      set({ layoutMode });
    },

    activeHubFile: null,
    activeHubPath: null,
    hubFiles: [],
    columnMapping: {},
    hubPreviewHeaders: [],
    hubPreviewRows: [],
    hubPreviewTotal: 0,

    setHubFilesData: (payload) =>
      set({
        activeHubFile: payload.active_file,
        activeHubPath: payload.active_path,
        hubFiles: payload.files,
      }),

    setHubActiveSelection: (payload) =>
      set((state) => ({
        activeHubFile: payload.active_file,
        activeHubPath: payload.active_path,
        columnMapping: payload.column_mapping ?? state.columnMapping,
      })),

    setHubPreviewData: (payload) =>
      set((state) => ({
        activeHubFile:
          payload.active_file !== undefined
            ? payload.active_file
            : state.activeHubFile,
        hubPreviewHeaders: payload.headers,
        columnMapping: payload.column_mapping,
        hubPreviewRows: payload.rows,
        hubPreviewTotal: payload.total,
      })),

    enrichmentStatus: null,
    setEnrichmentStatus: (enrichmentStatus) => set({ enrichmentStatus }),

    contextItems: [],
    contextStats: null,
    setContextData: (contextItems, contextStats) =>
      set({ contextItems, contextStats }),

    hybridSttMode: 'mock_transcript',
    setHybridSttMode: (hybridSttMode) => set({ hybridSttMode }),

    silentCallAutoRead: loadInitialSilentCallAutoRead(),
    setSilentCallAutoRead: (enabled) => {
      persistPreference(BT_SILENT_AUTO_READ_KEY, String(enabled));
      set({ silentCallAutoRead: enabled });
    },
    btSilentSessionTrigger: 0,
    triggerBtSilentSession: () =>
      set((state) => ({
        btSilentSessionTrigger: state.btSilentSessionTrigger + 1,
      })),
  })
);
