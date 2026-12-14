import {
  ArrowDownUp,
  Building2,
  CheckCircle2,
  Cpu,
  Eye,
  EyeOff,
  KeyRound,
  LayoutGrid,
  Monitor,
  Moon,
  Phone,
  Save,
  ShieldCheck,
  Sparkles,
  Sun,
  Type,
  X,
  Zap,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTelesaleStore } from '../../store/useTelesaleStore';
import { useUnifiedWorkspaceStore } from '../../store/useUnifiedWorkspaceStore';
import {
  loadAutoCaptureOnCall,
  loadDirectSttEngine,
  saveAutoCaptureOnCall,
  saveDirectSttEngine,
} from '../battlecards/useSpeechListener';
import { MstEnrichmentPanel } from '../data-hub/MstEnrichmentPanel';
import type {
  LayoutScrollMode,
  ThemeMode,
  UiScaleMode,
} from '../../types/unifiedContract';
import {
  type AiProviderChoice,
  type AiProvidersStatusResponse,
  fetchAiProvidersStatus,
  loadAiProvider,
  loadAutoAiEnabled,
  loadGroqApiKey,
  saveAiProvider,
  saveAutoAiEnabled,
  loadAutoSuggestEnabled,
  saveAutoSuggestEnabled,
  saveGroqApiKey,
  subscribeAutoAiEnabled,
  testGeminiKeyApi,
  testGroqKeyApi,
} from './aiConfig';

interface SettingsModalProps {
  open?: boolean;
  onClose?: () => void;
}

type SettingsSection = 'all' | 'ai' | 'display';
function SettingsModalContent({ onClose, inline = false, section = 'all' }: { onClose: () => void; inline?: boolean; section?: SettingsSection }) {
  const settings = useTelesaleStore((s) => s.settings);
  const updateSettings = useTelesaleStore((s) => s.updateSettings);
  const themeMode = useUnifiedWorkspaceStore((s) => s.themeMode);
  const setThemeMode = useUnifiedWorkspaceStore((s) => s.setThemeMode);
  const uiScale = useUnifiedWorkspaceStore((s) => s.uiScale);
  const setUiScale = useUnifiedWorkspaceStore((s) => s.setUiScale);
  const layoutMode = useUnifiedWorkspaceStore((s) => s.layoutMode);
  const setLayoutMode = useUnifiedWorkspaceStore((s) => s.setLayoutMode);

  const [geminiKey, setGeminiKey] = useState<string>(() => settings.geminiApiKey);
  const [groqKey, setGroqKey] = useState<string>(loadGroqApiKey);
  const [aiProvider, setAiProvider] = useState<AiProviderChoice>(loadAiProvider);
  const [deepgramKey, setDeepgramKey] = useState<string>(() => settings.deepgramApiKey);
  const [productContext, setProductContext] = useState<string>(
    () => settings.productContext
  );
  const [mockPhone, setMockPhone] = useState<boolean>(() => settings.mockPhone);
  const [autoRunAi, setAutoRunAi] = useState<boolean>(loadAutoAiEnabled);
  const [isDirty, setIsDirty] = useState(false);
  const [saved, setSaved] = useState(false);

  const [showGeminiKey, setShowGeminiKey] = useState<boolean>(false);
  const [showGroqKey, setShowGroqKey] = useState<boolean>(false);
  const [showDeepgramKey, setShowDeepgramKey] = useState<boolean>(false);

  const [backendStatus, setBackendStatus] = useState<AiProvidersStatusResponse | null>(
    null
  );

  const [isTestingGemini, setIsTestingGemini] = useState<boolean>(false);
  const [geminiFeedback, setGeminiFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);

  const [isTestingGroq, setIsTestingGroq] = useState<boolean>(false);
  const [groqFeedback, setGroqFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);

  useEffect(() => {
    let active = true;
    fetchAiProvidersStatus()
      .then((res) => {
        if (active) setBackendStatus(res);
      })
      .catch(() => {
        // Ignore if backend is offline
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    return subscribeAutoAiEnabled((enabled) => {
      setAutoRunAi(enabled);
    });
  }, []);

  const handleSave = (e: React.FormEvent) => {
    e.preventDefault();
    updateSettings({
      geminiApiKey: geminiKey.trim(),
      deepgramApiKey: deepgramKey.trim(),
      productContext: productContext.trim(),
      mockPhone,
    });
    saveGroqApiKey(groqKey);
    saveAiProvider(aiProvider);
    saveAutoAiEnabled(autoRunAi);
    setIsDirty(false);
    setSaved(true);
    if (!inline) onClose();
  };

  const handleTestGemini = async () => {
    setIsTestingGemini(true);
    setGeminiFeedback(null);
    try {
      const res = await testGeminiKeyApi(geminiKey);
      setGeminiFeedback({
        type: 'success',
        message: res.message || 'Gemini API key hợp lệ.',
      });
    } catch (err) {
      setGeminiFeedback({
        type: 'error',
        message: err instanceof Error ? err.message : 'Không thể kiểm tra Gemini key.',
      });
    } finally {
      setIsTestingGemini(false);
    }
  };

  const handleTestGroq = async () => {
    setIsTestingGroq(true);
    setGroqFeedback(null);
    try {
      const res = await testGroqKeyApi(groqKey);
      setGroqFeedback({
        type: 'success',
        message: res.message || 'Groq API key hợp lệ.',
      });
    } catch (err) {
      setGroqFeedback({
        type: 'error',
        message: err instanceof Error ? err.message : 'Không thể kiểm tra Groq key.',
      });
    } finally {
      setIsTestingGroq(false);
    }
  };

  return (
    <div className={inline ? 'w-full' : 'fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4 backdrop-blur-sm'}>
      <div className={inline ? 'panel-surface w-full overflow-hidden rounded-xl border border-slate-800/90 p-5' : 'max-h-[92vh] w-full max-w-lg overflow-y-auto rounded-2xl border border-slate-800 bg-slate-900 p-5 shadow-2xl'}>
        <div className="mb-4 flex items-center justify-between border-b border-slate-800 pb-3">
          <div className="flex items-center gap-2">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-indigo-500/15 text-indigo-400">
              <KeyRound className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-slate-100">
                AI &amp; giao diện
              </h2>
              <p className="text-[11px] text-slate-400">
                Cấu hình dùng chung cho các màn hình trong ứng dụng.
              </p>
            </div>
          </div>

          {!inline && <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 transition hover:bg-slate-800 hover:text-slate-100"
            aria-label="Đóng cài đặt"
          >
            <X className="h-4 w-4" />
          </button>}
        </div>

        <form onSubmit={handleSave} className="space-y-3.5">
          {section !== 'ai' && <>
          {/* Theme & Display Scale */}
          <div className="space-y-2.5 rounded-xl border border-slate-800 bg-slate-950/60 p-3">
            <div>
              <label className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-slate-200">
                <Building2 className="h-3.5 w-3.5 text-blue-500" />
                <span>Theme giao diện ứng dụng</span>
              </label>
              <div className="grid grid-cols-2 gap-1.5 rounded-lg border border-slate-800 bg-slate-950 p-1 sm:grid-cols-4">
                {(
                  [
                    { id: 'professional', label: 'Doanh nghiệp', icon: Building2 },
                    { id: 'light', label: 'Sáng', icon: Sun },
                    { id: 'dark', label: 'Tối', icon: Moon },
                    { id: 'system', label: 'Theo máy', icon: Monitor },
                  ] as Array<{ id: ThemeMode; label: string; icon: typeof Sun }>
                ).map((item) => {
                  const Icon = item.icon;
                  const active = themeMode === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => { setThemeMode(item.id); setIsDirty(true); setSaved(false); }}
                      title={item.id === 'professional' ? 'Giao diện Doanh nghiệp mặc định: thanh điều hướng xanh navy trang trọng, thẻ sáng sắc nét, bố cục 3 cột đầy đủ.' : `Dùng theme ${item.label.toLowerCase()} hiện có.`}
                      className={`inline-flex items-center justify-center gap-1.5 rounded-md px-2 py-1.5 text-[11px] font-semibold transition ${
                        active
                          ? 'bg-sky-500/20 text-sky-200 ring-1 ring-sky-500/40'
                          : 'text-slate-400 hover:bg-slate-800/70 hover:text-slate-200'
                      }`}
                    >
                      <Icon className="h-3.5 w-3.5" />
                      <span>{item.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div>
              <label className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-slate-200">
                <Type className="h-3.5 w-3.5 text-sky-400" />
                <span>Cỡ chữ &amp; Bố cục thông minh</span>
              </label>
              <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
                {(
                  [
                    { id: 'auto', label: 'Tự động' },
                    { id: 'compact', label: 'Nhỏ gọn' },
                    { id: 'normal', label: 'Tiêu chuẩn' },
                    { id: 'large', label: 'Chữ lớn' },
                  ] as Array<{ id: UiScaleMode; label: string }>
                ).map((item) => {
                  const active = uiScale === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => { setUiScale(item.id); setIsDirty(true); setSaved(false); }}
                      className={`rounded-md border px-2 py-1.5 text-[11px] font-semibold transition ${
                        active
                          ? 'border-sky-500/50 bg-sky-500/20 text-sky-200'
                          : 'border-slate-800 bg-slate-950 text-slate-400 hover:border-slate-700 hover:text-slate-200'
                      }`}
                    >
                      {item.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div>
              <label className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-slate-200">
                <ArrowDownUp className="h-3.5 w-3.5 text-emerald-400" />
                <span>Chế độ Khung &amp; Cuộn trang</span>
              </label>
              <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-3">
                {(
                  [
                    { id: 'auto', label: 'Tự động thông minh', icon: Sparkles },
                    { id: 'cockpit', label: 'Ghim 1 màn hình', icon: LayoutGrid },
                    { id: 'scroll', label: 'Cuộn trang mượt', icon: ArrowDownUp },
                  ] as Array<{ id: LayoutScrollMode; label: string; icon: typeof Sparkles }>
                ).map((item) => {
                  const Icon = item.icon;
                  const active = layoutMode === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => { setLayoutMode(item.id); setIsDirty(true); setSaved(false); }}
                      className={`inline-flex items-center justify-center gap-1.5 rounded-md border px-2 py-1.5 text-[11px] font-semibold transition ${
                        active
                          ? 'border-sky-500/50 bg-sky-500/20 text-sky-200'
                          : 'border-slate-800 bg-slate-950 text-slate-400 hover:border-slate-700 hover:text-slate-200'
                      }`}
                    >
                      <Icon className="h-3 w-3 shrink-0" />
                      <span>{item.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
          </>}

          {section !== 'display' && <>
          {/* AI Provider Switcher */}
          <div>
            <label className="mb-1 flex items-center gap-1.5 text-xs font-medium text-slate-200">
              <Cpu className="h-3.5 w-3.5 text-amber-400" />
              <span>Bộ xử lý AI ưu tiên</span>
            </label>
            <div className="grid grid-cols-3 gap-1.5 rounded-lg border border-slate-800 bg-slate-950 p-1">
              {(
                [
                  { id: 'auto', label: 'Tự động (Auto)' },
                  { id: 'groq', label: 'Groq (Siêu tốc)' },
                  { id: 'gemini', label: 'Gemini Flash' },
                ] as const
              ).map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => { setAiProvider(item.id); setIsDirty(true); setSaved(false); }}
                  className={`rounded-md px-2 py-1.5 text-[11px] font-semibold transition ${
                    aiProvider === item.id
                      ? 'bg-indigo-600 text-white shadow-sm'
                      : 'text-slate-400 hover:bg-slate-900 hover:text-slate-200'
                  }`}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>

          {/* Groq API Key */}
          <div>
            <div className="mb-1 flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <label className="text-xs font-medium text-slate-200">
                  Groq API Key
                </label>
                {backendStatus?.groq_env_configured && !groqKey.trim() && (
                  <span className="inline-flex items-center gap-1 rounded border border-emerald-500/40 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-medium text-emerald-300">
                    <Zap className="h-2.5 w-2.5" />
                    <span>.env sẵn sàng</span>
                  </span>
                )}
              </div>
              <button
                type="button"
                onClick={() => void handleTestGroq()}
                disabled={isTestingGroq}
                className="inline-flex items-center gap-1 rounded border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-300 transition hover:bg-amber-500/20 disabled:opacity-50"
              >
                <ShieldCheck className="h-3 w-3" />
                <span>{isTestingGroq ? 'Đang kiểm tra...' : 'Kiểm tra Groq'}</span>
              </button>
            </div>
            <div className="relative">
              <input
                type={showGroqKey ? 'text' : 'password'}
                value={groqKey}
                onChange={(e) => { setGroqKey(e.target.value); setIsDirty(true); setSaved(false); }}
                placeholder={
                  backendStatus?.groq_env_configured
                    ? 'Đang dùng GROQ_API_KEY từ backend/.env (nhập để ghi đè)'
                    : 'gsk_...'
                }
                className="w-full rounded-lg border border-slate-700 bg-slate-950 py-2 pl-3 pr-9 text-xs text-slate-100 placeholder-slate-500 focus:border-amber-500 focus:outline-none"
              />
              <button
                type="button"
                onClick={() => setShowGroqKey((v) => !v)}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-200"
                aria-label={showGroqKey ? 'Ẩn Groq API Key' : 'Hiện Groq API Key'}
              >
                {showGroqKey ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </button>
            </div>
            {groqFeedback && (
              <p
                className={`mt-1 text-[11px] ${
                  groqFeedback.type === 'success' ? 'text-emerald-300' : 'text-rose-300'
                }`}
              >
                {groqFeedback.message}
              </p>
            )}
          </div>

          {/* Gemini API Key */}
          <div>
            <div className="mb-1 flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <label className="text-xs font-medium text-slate-200">
                  Gemini API Key
                </label>
                {backendStatus?.gemini_env_configured && !geminiKey.trim() && (
                  <span className="rounded border border-emerald-500/40 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-medium text-emerald-300">
                    .env sẵn sàng
                  </span>
                )}
              </div>
              <button
                type="button"
                onClick={() => void handleTestGemini()}
                disabled={isTestingGemini}
                className="inline-flex items-center gap-1 rounded border border-indigo-500/40 bg-indigo-500/10 px-2 py-0.5 text-[11px] font-medium text-indigo-300 transition hover:bg-indigo-500/20 disabled:opacity-50"
              >
                <ShieldCheck className="h-3 w-3" />
                <span>{isTestingGemini ? 'Đang kiểm tra...' : 'Kiểm tra Gemini'}</span>
              </button>
            </div>
            <div className="relative">
              <input
                type={showGeminiKey ? 'text' : 'password'}
                value={geminiKey}
                onChange={(e) => { setGeminiKey(e.target.value); setIsDirty(true); setSaved(false); }}
                placeholder="AIza... (tùy chọn khi đã dùng Groq)"
                className="w-full rounded-lg border border-slate-700 bg-slate-950 py-2 pl-3 pr-9 text-xs text-slate-100 placeholder-slate-500 focus:border-indigo-500 focus:outline-none"
              />
              <button
                type="button"
                onClick={() => setShowGeminiKey((v) => !v)}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-200"
                aria-label={showGeminiKey ? 'Ẩn Gemini API Key' : 'Hiện Gemini API Key'}
              >
                {showGeminiKey ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </button>
            </div>
            {geminiFeedback && (
              <p
                className={`mt-1 text-[11px] ${
                  geminiFeedback.type === 'success' ? 'text-emerald-300' : 'text-rose-300'
                }`}
              >
                {geminiFeedback.message}
              </p>
            )}
          </div>

          {/* Deepgram API Key */}
          <div>
            <label className="mb-1 block text-xs font-medium text-slate-200">
              Deepgram API Key <span className="text-slate-500">(tùy chọn cho STT)</span>
            </label>
            <div className="relative">
              <input
                type={showDeepgramKey ? 'text' : 'password'}
                value={deepgramKey}
                onChange={(e) => { setDeepgramKey(e.target.value); setIsDirty(true); setSaved(false); }}
                placeholder="Nhập Deepgram key cho chế độ nhận diện giọng nói nâng cao..."
                className="w-full rounded-lg border border-slate-700 bg-slate-950 py-2 pl-3 pr-9 text-xs text-slate-100 placeholder-slate-500 focus:border-indigo-500 focus:outline-none"
              />
              <button
                type="button"
                onClick={() => setShowDeepgramKey((v) => !v)}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-200"
                aria-label={showDeepgramKey ? 'Ẩn Deepgram API Key' : 'Hiện Deepgram API Key'}
              >
                {showDeepgramKey ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </button>
            </div>
          </div>

          {/* Product Context */}
          <div>
            <label className="mb-1 block text-xs font-medium text-slate-200">
              Bối cảnh Sản phẩm / Văn phong thương hiệu (Product Context)
            </label>
            <textarea
              rows={3}
              value={productContext}
              onChange={(e) => { setProductContext(e.target.value); setIsDirty(true); setSaved(false); }}
              placeholder="Mô tả sản phẩm, điểm mạnh, lợi ích nổi bật và văn phong xưng hô để AI soạn tóm tắt & kịch bản sát thực tế..."
              className="w-full resize-none rounded-lg border border-slate-700 bg-slate-950 p-2.5 text-xs leading-relaxed text-slate-100 placeholder-slate-500 focus:border-indigo-500 focus:outline-none"
            />
          </div>

          {/* Toggles */}
          <div className="space-y-2 rounded-xl border border-slate-800 bg-slate-950/60 p-3">
            <label className="flex cursor-pointer items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <Sparkles className="h-4 w-4 text-indigo-400" />
                <div>
                  <div className="text-xs font-medium text-slate-200">
                    Tự động chạy AI sau cuộc gọi
                  </div>
                  <div className="text-[11px] text-slate-400">
                    Tự tóm tắt &amp; soạn ghi chú ngay khi cúp máy (khi transcript &gt; 20 ký tự).
                  </div>
                </div>
              </div>
              <input
                type="checkbox"
                checked={autoRunAi}
                onChange={(e) => { setAutoRunAi(e.target.checked); setIsDirty(true); setSaved(false); }}
                className="h-4 w-4 rounded border-slate-600 bg-slate-900 accent-indigo-500"
              />
            </label>

            {section === 'all' && <div className="border-t border-slate-800/80 pt-2">
              <label className="flex cursor-pointer items-center justify-between gap-3">
                <div className="flex items-center gap-2">
                  <Phone className="h-4 w-4 text-sky-400" />
                  <div>
                    <div className="text-xs font-medium text-slate-200">
                      Chế độ Mock Phone (giả lập gọi không cần ADB)
                    </div>
                    <div className="text-[11px] text-slate-400">
                      Dùng nút giả lập cuộc gọi khi không cắm điện thoại Android.
                    </div>
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={mockPhone}
                  onChange={(e) => { setMockPhone(e.target.checked); setIsDirty(true); setSaved(false); }}
                  className="h-4 w-4 rounded border-slate-600 bg-slate-900 accent-sky-500"
                />
              </label>
            </div>}
          </div>

          </>}

          {/* Actions */}
          <div className="flex items-center justify-end gap-2 pt-1">
            {inline && saved && !isDirty && <span className="text-xs text-emerald-400">Đã lưu cài đặt.</span>}
            {!inline && <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-slate-700 bg-slate-800 px-3.5 py-1.5 text-xs font-medium text-slate-300 transition hover:bg-slate-700"
            >
              Hủy
            </button>}
            <button
              type="submit"
              disabled={!isDirty}
              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-1.5 text-xs font-semibold text-white transition hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-45"
            >
              <Save className="h-3.5 w-3.5" />
              <span>{inline ? 'Lưu thay đổi' : 'Lưu cài đặt'}</span>
              <CheckCircle2 className="hidden h-3 w-3" />
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

export function SettingsModal({ open, onClose }: SettingsModalProps) {
  const isSettingsOpen = useTelesaleStore((s) => s.isSettingsOpen);
  const setSettingsOpen = useTelesaleStore((s) => s.setSettingsOpen);

  const visible = open ?? isSettingsOpen;
  if (!visible) return null;

  const handleClose = () => {
    if (onClose) onClose();
    else setSettingsOpen(false);
  };

  return <SettingsModalContent onClose={handleClose} />;
}

export function SettingsPage() {
  const [sttEngine, setSttEngine] = useState(loadDirectSttEngine);
  const [autoCapture, setAutoCapture] = useState(loadAutoCaptureOnCall);
  const [autoSuggest, setAutoSuggest] = useState(loadAutoSuggestEnabled);
  const [settingsSection, setSettingsSection] = useState<'ai' | 'calls' | 'display'>('ai');
  const phoneSettings = useTelesaleStore((s) => s.settings);
  const updateSettings = useTelesaleStore((s) => s.updateSettings);

  useEffect(() => {
    const onEngine = (event: Event) => setSttEngine((event as CustomEvent<typeof sttEngine>).detail);
    const onCapture = (event: Event) => setAutoCapture((event as CustomEvent<boolean>).detail);
    const onSuggest = (event: Event) => setAutoSuggest((event as CustomEvent<boolean>).detail);
    window.addEventListener('telesale:direct-stt-engine-changed', onEngine);
    window.addEventListener('telesale:auto-capture-changed', onCapture);
    window.addEventListener('telesale:auto-suggest-changed', onSuggest);
    return () => {
      window.removeEventListener('telesale:direct-stt-engine-changed', onEngine);
      window.removeEventListener('telesale:auto-capture-changed', onCapture);
      window.removeEventListener('telesale:auto-suggest-changed', onSuggest);
    };
  }, []);

  return (
    <section aria-label="Cài đặt chung" className="setup-page min-h-0 flex-1 overflow-y-auto px-3 py-4 text-slate-100 sm:px-5">
      <div className="mx-auto max-w-7xl space-y-4">
        <header className="border-b border-slate-800 pb-3">
          <h1 className="text-lg font-semibold text-slate-100">Cài đặt chung</h1>
          <p className="mt-1 text-xs text-slate-400">Quản lý cách ứng dụng kết nối, nhận dạng tiếng nói, dùng AI và gửi chăm sóc khách hàng.</p>
        </header>

        <div className="grid min-h-[600px] gap-4 md:grid-cols-[220px_minmax(0,1fr)]">
          <nav aria-label="Nhóm cài đặt" className="flex flex-row gap-2 overflow-x-auto md:flex-col md:overflow-visible">
            {([['ai', '1. AI & API Keys'], ['calls', '2. Cuộc gọi & Âm thanh'], ['display', '3. Giao diện & Hiển thị']] as const).map(([id, title]) => <button key={id} type="button" onClick={() => setSettingsSection(id)} className={`rounded-lg border px-3 py-2.5 text-left text-xs font-semibold transition ${settingsSection === id ? 'border-sky-500/50 bg-sky-500/15 text-sky-200' : 'border-slate-800 bg-slate-950/60 text-slate-400 hover:text-slate-200'}`}>{title}</button>)}
          </nav>
          <div className="min-w-0 space-y-4">
          {(settingsSection === 'ai' || settingsSection === 'display') && <SettingsModalContent inline section={settingsSection === 'display' ? 'display' : 'ai'} onClose={() => {}} />}

          {settingsSection === 'calls' && <>
          <section className="panel-surface space-y-3 rounded-xl border border-slate-800/90 p-5">
            <div>
              <h2 className="text-sm font-semibold text-slate-100">Cuộc gọi &amp; nhận dạng</h2>
              <p className="mt-1 text-xs text-slate-400">Các lựa chọn này áp dụng cho mọi cuộc gọi trên bàn tư vấn.</p>
            </div>

            <label className="block text-xs font-medium text-slate-200">
              Bộ nhận dạng tiếng nói
              <select
                value={sttEngine}
                onChange={(event) => { const value = event.target.value as typeof sttEngine; setSttEngine(value); saveDirectSttEngine(value); }}
                className="mt-1.5 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 focus:border-sky-500 focus:outline-none"
              >
                <option value="auto">Tự động · ưu tiên nhận dạng streaming nhanh</option>
                <option value="pho-whisper">PhoWhisper local · dùng CPU/máy</option>
                <option value="groq">Groq Whisper</option>
                <option value="deepgram">Deepgram cloud</option>
              </select>
            </label>

            <label className="flex cursor-pointer items-center justify-between gap-3 rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2.5 text-xs text-slate-200">
              <span><strong className="block font-medium">Tự bắt đầu ghi khi cuộc gọi được kết nối</strong><span className="mt-0.5 block text-slate-400">Dừng ghi khi kết thúc cuộc gọi.</span></span>
              <input type="checkbox" checked={autoCapture} onChange={(event) => { setAutoCapture(event.target.checked); saveAutoCaptureOnCall(event.target.checked); }} className="h-4 w-4 accent-sky-500" />
            </label>

            <label className="flex cursor-pointer items-center justify-between gap-3 rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2.5 text-xs text-slate-200">
              <span><strong className="block font-medium">Tự mở tab Đang gọi</strong><span className="mt-0.5 block text-slate-400">Chuyển sang Đang gọi &amp; AI Trực tiếp khi bấm Gọi hoặc Bắt đầu nghe. Mặc định tắt.</span></span>
              <input type="checkbox" checked={phoneSettings.autoOpenCallTab} onChange={(event) => updateSettings({ autoOpenCallTab: event.target.checked })} className="h-4 w-4 accent-sky-500" />
            </label>

            <label className="flex cursor-pointer items-center justify-between gap-3 rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2.5 text-xs text-slate-200">
              <span><strong className="block font-medium">Chế độ Mock Phone</strong><span className="mt-0.5 block text-slate-400">Giả lập cuộc gọi khi chưa kết nối điện thoại Android.</span></span>
              <input type="checkbox" checked={phoneSettings.mockPhone} onChange={(event) => updateSettings({ mockPhone: event.target.checked })} className="h-4 w-4 accent-sky-500" />
            </label>

            <label className="flex cursor-pointer items-center justify-between gap-3 rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2.5 text-xs text-slate-200">
              <span><strong className="block font-medium">Gợi ý đối đáp tự động</strong><span className="mt-0.5 block text-slate-400">Đợi khách nói xong rồi gợi ý theo kho tri thức đang bật.</span></span>
              <input type="checkbox" checked={autoSuggest} onChange={(event) => { setAutoSuggest(event.target.checked); saveAutoSuggestEnabled(event.target.checked); }} className="h-4 w-4 accent-sky-500" />
            </label>

          </section>
          </>}

          {settingsSection === 'ai' && <section className="panel-surface rounded-xl border border-slate-800/90 p-4">
          <div className="mb-3">
            <h2 className="text-sm font-semibold text-slate-100">Tra cứu &amp; làm giàu dữ liệu</h2>
            <p className="mt-1 text-xs text-slate-400">Cấu hình tra cứu MST, tỉnh thành và cách cập nhật tệp nguồn.</p>
          </div>
          <MstEnrichmentPanel />
          </section>}
          </div>
        </div>
      </div>
    </section>
  );
}
