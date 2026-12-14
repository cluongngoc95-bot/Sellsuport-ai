import { Check, Database, Headset, Radio, RotateCcw } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { CloudPairingControl } from './components/CloudPairingControl';
import { SttModeSelector } from './components/SttModeSelector';
import { AiPostCallPanel } from './modules/ai/AiPostCallPanel';
import { BattlecardPanel } from './modules/battlecards/BattlecardPanel';
import { BluetoothPhoneDevice } from './modules/phone/BluetoothPhoneDevice';
import { formatDuration, hangupPhoneCall } from './modules/phone/phoneApi';
import { ThemeLayoutControl } from './modules/ui/ThemeLayoutControl';
import { useTelesaleStore } from './store/useTelesaleStore';
import {
  resolveEffectiveTheme,
  useUnifiedWorkspaceStore,
} from './store/useUnifiedWorkspaceStore';

interface RagStatusSummary {
  status: string;
  document_count: number;
  chunk_count: number;
  embedding_provider: string;
  bm25_weight: number;
  vector_weight: number;
}

export function App() {
  const callState = useTelesaleStore((s) => s.callState);

  const [speechListening, setSpeechListening] = useState(false);
  const [callElapsedSeconds, setCallElapsedSeconds] = useState(0);
  const [ragStatus, setRagStatus] = useState<RagStatusSummary | null>(null);
  const [justReset, setJustReset] = useState(false);
  const [systemPrefersLight, setSystemPrefersLight] = useState<boolean>(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: light)').matches
      : false
  );

  const themeMode = useUnifiedWorkspaceStore((s) => s.themeMode);
  const uiScale = useUnifiedWorkspaceStore((s) => s.uiScale);
  const layoutMode = useUnifiedWorkspaceStore((s) => s.layoutMode);

  useEffect(() => {
    if (callState !== 'OFFHOOK') {
      setCallElapsedSeconds(0);
      return;
    }
    const startedAt = Date.now();
    const update = () => setCallElapsedSeconds(Math.floor((Date.now() - startedAt) / 1000));
    update();
    const timerId = window.setInterval(update, 250);
    return () => window.clearInterval(timerId);
  }, [callState]);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    const mq = window.matchMedia('(prefers-color-scheme: light)');
    const onChange = (e: MediaQueryListEvent) => setSystemPrefersLight(e.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const effectiveTheme =
    themeMode === 'system'
      ? systemPrefersLight
        ? 'light'
        : 'dark'
      : resolveEffectiveTheme(themeMode);

  useEffect(() => {
    const root = document.documentElement;
    root.classList.remove('light', 'dark', 'professional');
    root.classList.add(effectiveTheme === 'dark' ? 'dark' : 'light');
    root.style.colorScheme = effectiveTheme === 'dark' ? 'dark' : 'light';

    const meta = document.querySelector('meta[name="color-scheme"]');
    if (meta) {
      meta.setAttribute(
        'content',
        themeMode === 'system'
          ? 'light dark'
          : effectiveTheme === 'dark'
            ? 'dark'
            : 'light'
      );
    }

    root.setAttribute('data-ui-scale', uiScale);
    root.setAttribute('data-layout-mode', layoutMode);
  }, [effectiveTheme, themeMode, uiScale, layoutMode]);

  useEffect(() => {
    let cancelled = false;
    void fetch('/api/rag/status')
      .then((res) => (res.ok ? res.json() : null))
      .then((data: RagStatusSummary | null) => {
        if (!cancelled && data) setRagStatus(data);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const handleResetWorkspace = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    if (event.shiftKey) {
      window.location.reload();
      return;
    }
    const store = useTelesaleStore.getState();
    store.clearTranscript();
    store.clearPendingAiNote();
    if (store.settings.mockPhone && store.callState !== 'IDLE') {
      store.setCallState('IDLE');
      void hangupPhoneCall('mock').catch(() => {});
    }
    window.dispatchEvent(new Event('telesale:reset-workspace'));
    setJustReset(true);
    window.setTimeout(() => setJustReset(false), 1600);
  }, []);

  return (
    <div className="app-shell app-workspace-bg flex flex-col text-slate-100">
      {/* Focused AI Call & RAG Header */}
      <header className="sticky top-0 z-40 flex h-[54px] shrink-0 items-center justify-between gap-3 border-b border-slate-200 bg-white/95 px-3 text-slate-900 backdrop-blur-md dark:border-slate-800 dark:bg-slate-900/95 dark:text-slate-100 sm:px-4">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-sky-500/25 to-indigo-500/25 text-sky-300 ring-1 ring-sky-400/30 shadow-inner">
            <Headset className="h-4.5 w-4.5" />
          </div>
          <div className="min-w-0">
            <h1 className="truncate text-sm font-bold tracking-tight text-slate-900 dark:text-white">
              Vietnamese Voice RAG Copilot
            </h1>
            <p className="truncate text-[11px] text-slate-400">
              Bluetooth HFP Phone ⇄ Hybrid STT ⇄ Real-Time Hybrid RAG
            </p>
          </div>
        </div>

        {/* Live RAG & Call Status Telemetry */}
        <div className="hidden items-center gap-2 md:flex">
          <span
            className="inline-flex items-center gap-1.5 rounded-full border border-sky-500/35 bg-sky-500/10 px-2.5 py-1 text-[11px] font-semibold text-sky-300"
            title="Diacritic-Aware Hybrid RAG Index (Okapi BM25 + Dense Vector)"
          >
            <Database className="h-3.5 w-3.5" />
            <span>
              {ragStatus
                ? `Hybrid RAG · ${ragStatus.chunk_count} chunks (${ragStatus.embedding_provider})`
                : 'Hybrid RAG · BM25 + Dense'}
            </span>
          </span>

          <span
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 font-mono text-[11px] font-bold ${
              callState === 'OFFHOOK'
                ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-300'
                : callState === 'RINGING'
                  ? 'border-amber-500/50 bg-amber-500/15 text-amber-300'
                  : 'border-slate-700 bg-slate-900 text-slate-400'
            }`}
          >
            <Radio className={`h-3 w-3 ${callState === 'OFFHOOK' ? 'animate-pulse' : ''}`} />
            <span>
              {callState === 'OFFHOOK' ? `LIVE ${formatDuration(callElapsedSeconds)}` : callState}
            </span>
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <CloudPairingControl />
          <button
            type="button"
            onClick={handleResetWorkspace}
            title="Đặt lại toàn bộ phiên làm việc hiện tại: xóa hội thoại, tắt mic/kịch bản đang phát và làm mới thẻ gợi ý & tóm tắt AI (Giữ Shift + Bấm để tải lại toàn trang)"
            className="header-reset-page-btn inline-flex items-center gap-1.5 rounded-lg border border-rose-500/60 bg-rose-500/15 px-2.5 py-1.5 text-xs font-bold text-rose-200 shadow-sm transition hover:bg-rose-500/25"
          >
            {justReset ? (
              <>
                <Check className="h-3.5 w-3.5 shrink-0" />
                <span>Đã đặt lại</span>
              </>
            ) : (
              <>
                <RotateCcw className="h-3.5 w-3.5 shrink-0" />
                <span>Đặt lại</span>
              </>
            )}
          </button>
          <ThemeLayoutControl />
        </div>
      </header>

      {/* Main 3-Column AI Voice Call Cockpit: Smartphone UI | Live STT & RAG Battlecards | AI Call Assistant */}
      <main className="grid min-h-0 flex-1 grid-cols-1 gap-2.5 overflow-y-auto p-2.5 lg:grid-cols-[315px_minmax(0,1fr)_350px] lg:overflow-hidden">
        {/* Left: Realistic Bluetooth HFP Smartphone UI */}
        <div className="min-h-[540px] lg:min-h-0 lg:overflow-hidden">
          <BluetoothPhoneDevice
            speechListening={speechListening}
            callElapsedSeconds={callElapsedSeconds}
          />
        </div>

        {/* Center: Hybrid STT Controls + Live Transcript + Real-time RAG Battlecards */}
        <section className="flex min-h-[520px] flex-col gap-2 lg:min-h-0 lg:overflow-hidden">
          <SttModeSelector />
          <div className="min-h-0 flex-1 overflow-hidden">
            <BattlecardPanel onSpeechListeningChange={setSpeechListening} />
          </div>
        </section>

        {/* Right: AI Live Smart Reply & Post-Call Structured Summary */}
        <aside className="min-h-[420px] lg:min-h-0 lg:overflow-hidden">
          <AiPostCallPanel />
        </aside>
      </main>
    </div>
  );
}

export default App;
