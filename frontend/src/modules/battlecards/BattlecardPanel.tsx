import {
  AlertCircle,
  Brain,
  CheckCircle2,
  FlaskConical,
  HelpCircle,
  Mic,
  MicOff,
  Pencil,
  RefreshCw,
  Send,
  ShieldAlert,
  Sparkles,
  Trash2,
  Zap,
} from 'lucide-react';
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { DemoSpeakingInterimDetail } from '../../components/SttModeSelector';
import { useTelesaleStore } from '../../store/useTelesaleStore';
import type { Battlecard } from '../../types/contract';
import type { HybridSttResponse } from '../../types/unifiedContract';
import { BattlecardEditorModal } from './BattlecardEditorModal';
import {
  FALLBACK_BATTLECARDS,
  fetchBattlecards,
  getCardPalette,
} from './battlecardTheme';
import {
  BattlecardTrigger,
  type CompiledMatcher,
  compileMatcher,
  highlightSpans,
  matchKeywords,
} from './keywordMatcher';
import {
  type SpeechChunk,
  type SttMode,
  useSpeechListener,
} from './useSpeechListener';

interface ActiveAlertState {
  card: Battlecard;
  matchedKeyword: string;
  matchedText: string;
  latencyMs?: number;
  manual?: boolean;
  mlConfidence?: number;
}

interface SentimentState {
  sentiment: 'positive' | 'neutral' | 'resistant';
  label_vi: string;
  confidence: number;
}

interface MlPredictResponse {
  fired: boolean;
  reason: string;
  card: Battlecard | null;
  stage?: string;
  matched_keyword?: string;
  matched_text?: string;
  confidence?: number;
  latency_ms?: number;
  sentiment: SentimentState;
}

const QUICK_SIM_SAMPLES = [
  'team 15 sale giá cao mà phải hỏi sếp đã',
  'sợ nhân viên ngại dùng rườm rà',
  'cho test thử PoC 1 tuần trên Excel nhé',
  'thứ năm 9h30 gửi email đặt lịch demo cho anh',
  'đang bận sáng mai gọi lại nhé',
];

function renderHighlightedLine(
  line: string,
  matcher: CompiledMatcher
): ReactNode {
  const spans = highlightSpans(line, matcher);
  if (spans.length === 0) return line;
  const parts: ReactNode[] = [];
  let cursor = 0;
  spans.forEach((span, idx) => {
    if (span.start > cursor) {
      parts.push(line.slice(cursor, span.start));
    }
    parts.push(
      <mark
        key={`${span.start}-${idx}`}
        className="transcript-keyword-mark"
      >
        {line.slice(span.start, span.end)}
      </mark>
    );
    cursor = span.end;
  });
  if (cursor < line.length) {
    parts.push(line.slice(cursor));
  }
  return parts;
}

interface BattlecardPanelProps {
  onSpeechListeningChange?: (listening: boolean) => void;
  onAlertActivated?: () => void;
  hideListeningButton?: boolean;
}

export function BattlecardPanel({ onSpeechListeningChange, onAlertActivated, hideListeningButton = false }: BattlecardPanelProps = {}) {
  const liveTranscript = useTelesaleStore((s) => s.liveTranscript);
  const appendTranscript = useTelesaleStore((s) => s.appendTranscript);
  const clearTranscript = useTelesaleStore((s) => s.clearTranscript);
  const isDemoMode = useTelesaleStore((s) => s.settings.mockPhone);

  const [cards, setCards] = useState<Battlecard[]>(FALLBACK_BATTLECARDS);
  const [activeAlert, setActiveAlert] = useState<ActiveAlertState | null>(null);
  const [isPulsing, setIsPulsing] = useState(false);
  const [showSimulator, setShowSimulator] = useState(false);
  const [simInput, setSimInput] = useState('');
  const [demoInterimText, setDemoInterimText] = useState('');
  const [isEditorOpen, setIsEditorOpen] = useState(false);
  const [cooldownBanner, setCooldownBanner] = useState<string | null>(null);
  const [sentimentState, setSentimentState] = useState<SentimentState | null>(null);

  const matcher = useMemo(() => compileMatcher(cards), [cards]);
  const matcherRef = useRef<CompiledMatcher>(matcher);
  useEffect(() => {
    matcherRef.current = matcher;
  }, [matcher]);

  const triggerRef = useRef<BattlecardTrigger>(new BattlecardTrigger());
  const pulseTimerRef = useRef<number | null>(null);
  const cooldownNoteTimerRef = useRef<number | null>(null);
  const transcriptBoxRef = useRef<HTMLDivElement | null>(null);
  const activeChipRef = useRef<HTMLButtonElement | null>(null);
  const prevTranscriptLenRef = useRef<number>(0);

  useEffect(() => {
    if (activeAlert?.card.id && activeChipRef.current) {
      activeChipRef.current.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }, [activeAlert?.card.id]);

  // Nạp danh sách Battlecard từ backend khi khởi tạo & khi Kho Bối cảnh đồng bộ sang
  useEffect(() => {
    let cancelled = false;
    const reload = () => {
      fetchBattlecards()
        .then((loaded) => {
          if (!cancelled && loaded.length > 0) {
            setCards(loaded);
          }
        })
        .catch(() => {
          // Giữ FALLBACK_BATTLECARDS nếu backend chưa chạy
        });
    };
    reload();
    window.addEventListener('telesale:battlecards-updated', reload);
    return () => {
      cancelled = true;
      window.removeEventListener('telesale:battlecards-updated', reload);
    };
  }, []);

  const flashPulse = useCallback(() => {
    if (pulseTimerRef.current !== null) {
      window.clearTimeout(pulseTimerRef.current);
    }
    setIsPulsing(false);
    window.requestAnimationFrame(() => {
      setIsPulsing(true);
    });
    pulseTimerRef.current = window.setTimeout(() => {
      setIsPulsing(false);
      pulseTimerRef.current = null;
    }, 1100);
  }, []);

  useEffect(() => {
    return () => {
      if (pulseTimerRef.current !== null) {
        window.clearTimeout(pulseTimerRef.current);
      }
      if (cooldownNoteTimerRef.current !== null) {
        window.clearTimeout(cooldownNoteTimerRef.current);
      }
    };
  }, []);

  const evaluateUtterance = useCallback(
    (text: string, isFinal = false): boolean => {
      const t0 = performance.now();
      const hit = matchKeywords(text, matcherRef.current);
      if (!hit) return false;
      const now = performance.now();
      const decision = triggerRef.current.evaluate(hit.card.id, now, isFinal);
      const latencyMs = Math.max(0.1, Number((now - t0).toFixed(2)));
      if (decision.fired) {
        setCooldownBanner(null);
        setActiveAlert({
          card: hit.card,
          matchedKeyword: hit.keyword,
          matchedText: hit.matchedText,
          latencyMs,
          manual: false,
        });
        flashPulse();
      }
      return true;
    },
    [flashPulse]
  );

  const runMlIntentAndSentiment = useCallback(
    async (text: string, allowCardPopup: boolean) => {
      const trimmed = text.trim();
      if (trimmed.length < 6) return;
      try {
        const res = await fetch('/api/ai/battlecard-event', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: trimmed, speaker: 'customer' }),
        });
        if (!res.ok) return;
        const data = (await res.json()) as MlPredictResponse;
        if (data.sentiment) {
          setSentimentState(data.sentiment);
        }
        if (allowCardPopup && data.fired && data.card) {
          const card = data.card;
          const decision = triggerRef.current.evaluate(card.id, performance.now(), true);
          if (decision.fired) {
            setCooldownBanner(null);
            setActiveAlert({
              card,
              matchedKeyword: data.matched_keyword ?? 'ML intent',
              matchedText: data.matched_text ?? 'ML ngữ nghĩa',
              latencyMs: data.latency_ms,
              manual: false,
              mlConfidence: data.confidence,
            });
            flashPulse();
          }
        }
      } catch {
        // Ignore transient ML backend errors
      }
    },
    [flashPulse]
  );

  const handleSpeechChunk = useCallback(
    (chunk: SpeechChunk) => {
      // Ignore only the agent's dedicated secondary microphone channel;
      // customer Bluetooth HFP audio and single-mic Browser Web Speech both trigger RAG cards continuously.
      if (chunk.speaker === 'agent') return;
      const matchedExact = evaluateUtterance(chunk.text, chunk.isFinal);
      if (chunk.isFinal && !matchedExact) {
        void runMlIntentAndSentiment(chunk.text, true);
      } else if (chunk.isFinal) {
        void runMlIntentAndSentiment(chunk.text, false);
      }
    },
    [evaluateUtterance, runMlIntentAndSentiment]
  );

  // Theo dõi xuyên suốt mọi dòng mới xuất hiện trên Live Transcript để đảm bảo tự động bắt từ khóa liên tục cả cuộc gọi
  useEffect(() => {
    if (!liveTranscript) {
      prevTranscriptLenRef.current = 0;
      return;
    }
    if (liveTranscript.length <= prevTranscriptLenRef.current) {
      prevTranscriptLenRef.current = liveTranscript.length;
      return;
    }
    prevTranscriptLenRef.current = liveTranscript.length;
    const lines = liveTranscript
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    const latestLine = lines[lines.length - 1];
    if (!latestLine || latestLine.startsWith('[agent]')) return;
    const cleanText = latestLine
      .replace(/^\[(customer|unknown\/mixed)\]\s*/i, '')
      .trim();
    if (!cleanText) return;
    const matched = evaluateUtterance(cleanText, true);
    if (!matched) {
      void runMlIntentAndSentiment(cleanText, true);
    }
  }, [evaluateUtterance, liveTranscript, runMlIntentAndSentiment]);

  const speech = useSpeechListener({ onTranscriptChunk: handleSpeechChunk });

  useEffect(() => {
    onSpeechListeningChange?.(speech.isListening);
  }, [onSpeechListeningChange, speech.isListening]);

  useEffect(() => {
    if (activeAlert) onAlertActivated?.();
  }, [activeAlert, onAlertActivated]);

  useEffect(() => {
    const onToggleFromCallBar = () => speech.toggleListening();
    const onSetAudioMode = (event: Event) => {
      const nextMode = (event as CustomEvent<SttMode>).detail;
      if (nextMode === 'direct' || nextMode === 'browser' || nextMode === 'deepgram') {
        speech.setMode(nextMode);
      }
    };
    const onResetWorkspace = () => {
      speech.stopListening();
      speech.clearError();
      triggerRef.current = new BattlecardTrigger();
      setActiveAlert(null);
      setDemoInterimText('');
      setSimInput('');
      setShowSimulator(false);
      setCooldownBanner(null);
      setSentimentState(null);
    };
    window.addEventListener('telesale:toggle-listening', onToggleFromCallBar);
    window.addEventListener('telesale:set-audio-mode', onSetAudioMode);
    window.addEventListener('telesale:reset-workspace', onResetWorkspace);
    return () => {
      window.removeEventListener('telesale:toggle-listening', onToggleFromCallBar);
      window.removeEventListener('telesale:set-audio-mode', onSetAudioMode);
      window.removeEventListener('telesale:reset-workspace', onResetWorkspace);
    };
  }, [speech.clearError, speech.setMode, speech.stopListening, speech.toggleListening]);

  // Lắng nghe luồng "Phát kịch bản nói" từng chữ một (kèm "...") như khách đang nói thật
  useEffect(() => {
    const onDemoInterim = (event: Event) => {
      const detail = (event as CustomEvent<DemoSpeakingInterimDetail>).detail;
      if (!detail || detail.done || !detail.text) {
        setDemoInterimText('');
        return;
      }
      setDemoInterimText(detail.text);
      // Bắt từ khóa & nhảy kịch bản ngay giữa câu khi khách đang nói tới từ khóa!
      evaluateUtterance(detail.text, false);
    };
    window.addEventListener('telesale:demo-speaking-interim', onDemoInterim);
    return () => window.removeEventListener('telesale:demo-speaking-interim', onDemoInterim);
  }, [evaluateUtterance]);

  // Lắng nghe kết quả chốt câu từ nút "Phát kịch bản nói" (SttModeSelector)
  useEffect(() => {
    const onSttDemoResult = (event: Event) => {
      const detail = (event as CustomEvent<HybridSttResponse>).detail;
      if (!detail) return;
      const triggered = detail.battlecard_triggered;
      if (triggered && typeof triggered.id === 'string') {
        const cardFromList = cards.find((c) => c.id === triggered.id);
        const resolvedCard: Battlecard = cardFromList ?? {
          id: String(triggered.id),
          title: String(triggered.title ?? triggered.id),
          color: String(triggered.color ?? 'amber'),
          keywords: Array.isArray(triggered.keywords)
            ? triggered.keywords.map((k) => String(k))
            : [],
          bullet_points: Array.isArray(triggered.bullet_points)
            ? triggered.bullet_points.map((b) => String(b))
            : [],
          next_question: String(triggered.next_question ?? ''),
        };
        const matchedKeywords = Array.isArray(triggered.matched_keywords)
          ? triggered.matched_keywords.map((k) => String(k))
          : [];
        const matchedLabel =
          matchedKeywords[0] ??
          (triggered.match_stage === 'hybrid_rag'
            ? 'Hybrid RAG'
            : resolvedCard.keywords[0] ?? 'RAG Hit');
        triggerRef.current.manual(resolvedCard.id);
        setCooldownBanner(null);
        setActiveAlert({
          card: resolvedCard,
          matchedKeyword: matchedLabel,
          matchedText: matchedLabel,
          latencyMs: detail.latency_ms,
          manual: false,
          mlConfidence:
            typeof triggered.confidence === 'number' ? triggered.confidence : undefined,
        });
        flashPulse();
        if (detail.transcript?.trim()) {
          void runMlIntentAndSentiment(detail.transcript, false);
        }
        return;
      }

      if (detail.transcript?.trim()) {
        const matchedExact = evaluateUtterance(detail.transcript);
        void runMlIntentAndSentiment(detail.transcript, !matchedExact);
      }
    };

    window.addEventListener('telesale:stt-demo-result', onSttDemoResult);
    return () => window.removeEventListener('telesale:stt-demo-result', onSttDemoResult);
  }, [cards, evaluateUtterance, flashPulse, runMlIntentAndSentiment]);

  const handleManualSelect = (card: Battlecard) => {
    triggerRef.current.manual(card.id);
    setCooldownBanner(null);
    setActiveAlert({
      card,
      matchedKeyword: card.keywords[0] ?? 'Mở thủ công',
      matchedText: 'Mở tay',
      manual: true,
    });
    flashPulse();
  };

  const runSimulation = (rawText: string, commitToTranscript: boolean) => {
    const trimmed = rawText.trim();
    if (!trimmed) return;
    const matchedExact = evaluateUtterance(trimmed, commitToTranscript);
    if (commitToTranscript) {
      void runMlIntentAndSentiment(trimmed, !matchedExact);
      appendTranscript(trimmed, 'customer');
      setSimInput('');
    }
  };

  // Hiển thị xuyên suốt cuộc hội thoại gần nhất (tối đa 18 lượt nói) + dòng interim đang nói
  const recentLines = useMemo(() => {
    const lines = liveTranscript
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    return lines.slice(-18);
  }, [liveTranscript]);

  // Tự cuộn hộp Live Transcript xuống dòng mới nhất (kể cả khi đang phát từng chữ "...")
  useEffect(() => {
    const el = transcriptBoxRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [recentLines, speech.interimText, demoInterimText]);

  const activePalette = getCardPalette(activeAlert?.card.color);

  return (
    <section className="panel-surface flex h-full min-h-0 flex-col gap-2 overflow-y-auto rounded-xl border border-slate-800/90 p-3">
      {/* 1. Thanh điều khiển nghe cuộc gọi tối giản (1 dòng duy nhất) */}
      <div className="battlecard-audio-controls flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-700/80 bg-slate-950/65 px-2.5 py-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {!hideListeningButton && (
            <button
              type="button"
              onClick={speech.toggleListening}
              data-listening={speech.isListening ? 'true' : 'false'}
              data-speaking={
                speech.isListening && (speech.isVadSpeaking || speech.signalLevel >= 8)
                  ? 'true'
                  : 'false'
              }
              className={`mic-live-wave-btn inline-flex items-center gap-2 rounded-lg border px-3 py-1.5 text-xs font-bold transition ${
                speech.isListening
                  ? 'border-emerald-500 bg-emerald-950/75 text-emerald-100 shadow-md shadow-emerald-500/20'
                  : 'border-emerald-500/50 bg-emerald-500/15 text-emerald-200 hover:bg-emerald-500/25'
              }`}
              title={
                speech.isListening
                  ? 'Micro đang thu âm (dải sóng nhảy theo giọng nói của bạn) — bấm vào đây để Dừng nghe.'
                  : 'Bật micro để AI nghe trực tiếp cuộc gọi, hiện sóng âm ngay trên nút khi bạn nói và tự động bật thẻ gợi ý xử lý từ chối.'
              }
            >
              {speech.isListening ? (
                <>
                  <span className="relative flex h-2.5 w-2.5 shrink-0">
                    <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-rose-400 opacity-85" />
                    <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-rose-500" />
                  </span>

                  {/* Dải sóng âm nhảy trực tiếp ngay bên trong diện tích nút bấm khi người dùng nói */}
                  <span
                    aria-hidden="true"
                    className="flex h-4 w-14 items-end justify-between gap-[2px] px-0.5"
                  >
                    {speech.audioBars.slice(0, 10).map((val, idx) => {
                      const activeVoice = speech.isVadSpeaking || speech.signalLevel >= 8;
                      const heightPct = activeVoice
                        ? Math.max(20, Math.min(100, Math.round(val)))
                        : 18;
                      return (
                        <span
                          key={idx}
                          className={`mic-wave-bar w-[3px] rounded-full transition-all duration-75 ${
                            activeVoice && val >= 14 ? 'is-speaking' : 'is-idle'
                          }`}
                          style={{ height: `${heightPct}%` }}
                        />
                      );
                    })}
                  </span>

                  <span className="whitespace-nowrap">
                    {speech.isVadSpeaking || speech.signalLevel >= 8
                      ? 'Đang nói · Dừng'
                      : 'Đang thu · Dừng'}
                  </span>
                  <MicOff className="h-3.5 w-3.5 shrink-0 opacity-80" />
                </>
              ) : (
                <>
                  <Mic className="h-3.5 w-3.5 shrink-0" />
                  <span>Bật mic nghe</span>
                </>
              )}
            </button>
          )}

          <label className="sr-only" htmlFor="call-audio-mode">
            Nguồn thu âm
          </label>
          <select
            id="call-audio-mode"
            value={speech.mode === 'speakerphone' ? 'browser' : speech.mode}
            onChange={(event) => speech.setMode(event.target.value as SttMode)}
            title="Chọn nguồn thu âm: Micro trình duyệt (Web Speech miễn phí), Âm thanh Bluetooth HFP 2 chiều (Groq Whisper / tự động fallback Web Speech), hoặc Micro AI tiếng Việt."
            className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-[11px] font-semibold text-slate-200 focus:border-sky-500 focus:outline-none"
          >
            <option value="browser">Micro trình duyệt (Web Speech)</option>
            <option value="direct">Âm thanh Bluetooth / Cáp (2 chiều)</option>
            <option value="deepgram">Micro AI tiếng Việt (Cloud)</option>
          </select>

          {speech.isListening && (
            <span
              title="Bộ nhận dạng giọng nói đang hoạt động cho cuộc gọi này"
              className="rounded-md border border-sky-500/35 bg-sky-500/10 px-2 py-1 text-[10px] font-bold uppercase text-sky-300"
            >
              {speech.mode === 'browser'
                ? 'Web Speech'
                : speech.activeDirectEngine === 'groq'
                  ? 'Groq Whisper'
                  : speech.activeDirectEngine === 'pho-whisper'
                    ? 'PhoWhisper'
                    : 'Cloud STT'}
            </span>
          )}

          {speech.mode === 'direct' && (
            <button
              type="button"
              onClick={() => void speech.refreshDirectSources()}
              title="Quét lại danh sách thiết bị âm thanh Bluetooth HFP / USB đang nối vào máy tính."
              className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2 py-1.5 text-[11px] text-slate-300 hover:border-slate-600 hover:text-white"
            >
              <RefreshCw className="h-3 w-3" />
              <span>Quét nguồn</span>
            </button>
          )}
        </div>

        {/* Nút công cụ: Gõ thử (chỉ hiện khi bật Demo) & Sửa thẻ RAG */}
        <div className="flex items-center gap-1.5">
          {isDemoMode && (
            <button
              type="button"
              onClick={() => setShowSimulator((current) => !current)}
              title="Mở ô gõ nhanh câu khách hàng nói để kiểm thử bộ bắt từ khóa và Hybrid RAG mà không cần nói qua micro."
              className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-[11px] font-semibold transition ${
                showSimulator
                  ? 'border-amber-400/70 bg-amber-500/20 text-amber-200'
                  : 'border-slate-700 bg-slate-900 text-slate-300 hover:border-slate-500 hover:text-white'
              }`}
            >
              <FlaskConical className="h-3.5 w-3.5" />
              <span>{showSimulator ? 'Ẩn ô gõ thử' : 'Gõ thử câu khách'}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => setIsEditorOpen(true)}
            title="Xem hoặc chỉnh sửa từ khóa nhận diện và nội dung thẻ gợi ý xử lý từ chối (RAG Battlecards)."
            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-[11px] font-semibold text-slate-300 transition hover:border-sky-500/50 hover:text-white"
          >
            <Pencil className="h-3.5 w-3.5 text-sky-400" />
            <span>Sửa thẻ RAG</span>
          </button>
        </div>
      </div>

      {/* Thông báo lỗi thu âm nếu có */}
      {speech.error && (
        <div className="flex items-center justify-between gap-2 rounded-lg border border-rose-500/40 bg-rose-950/50 px-2.5 py-1 text-xs text-rose-200">
          <div className="flex items-center gap-1.5 truncate">
            <AlertCircle className="h-3.5 w-3.5 shrink-0 text-rose-400" />
            <span className="truncate">{speech.error}</span>
          </div>
          <button
            type="button"
            onClick={speech.clearError}
            title="Đóng thông báo lỗi; không thay đổi cấu hình thu âm."
            className="text-[11px] text-rose-300 underline hover:text-rose-100"
          >
            Đóng
          </button>
        </div>
      )}

      {/* Ô Test Giả Lập (Text Simulator — chỉ hiện khi bật Giả lập Demo) */}
      {isDemoMode && showSimulator && (
        <div className="rounded-lg border border-amber-500/40 bg-slate-950/80 p-2">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              runSimulation(simInput, true);
            }}
            className="flex items-center gap-1.5"
          >
            <input
              type="text"
              value={simInput}
              title="Nhập câu giả lập để xem hệ thống nhận diện từ khóa và kích hoạt thẻ nào."
              onChange={(e) => {
                const val = e.target.value;
                setSimInput(val);
                // Chạy realtime ngay khi gõ giống hệt interim transcript
                evaluateUtterance(val);
              }}
              placeholder='Gõ thử câu khách nói (VD: "anh đang họp ko nhu cầu đâu")...'
              className="min-w-0 flex-1 rounded-md border border-slate-700 bg-slate-900 px-2.5 py-1 text-xs text-slate-100 placeholder:text-slate-500 focus:border-amber-400 focus:outline-none"
            />
            <button
              type="submit"
              title="Chạy kiểm tra câu đang nhập và thêm câu đó vào transcript thử nghiệm."
              className="inline-flex shrink-0 items-center gap-1 rounded-md bg-amber-500 px-2.5 py-1 text-xs font-semibold text-slate-950 hover:bg-amber-400"
            >
              <Send className="h-3 w-3" />
              Test
            </button>
          </form>
          <div className="mt-1.5 flex flex-wrap items-center gap-1">
            {QUICK_SIM_SAMPLES.map((sample) => (
              <button
                key={sample}
                type="button"
                onClick={() => runSimulation(sample, true)}
                title="Chạy nhanh tình huống mẫu này để kiểm tra bộ từ khóa."
                className="rounded border border-slate-800 bg-slate-900/90 px-1.5 py-0.5 text-[10px] text-slate-400 hover:border-amber-500/50 hover:text-amber-200"
              >
                {sample}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* 2. Vùng Active Alert Card (Nổi bật màu sắc theo từng kịch bản) */}
      <div className="battlecard-alert-region min-h-[10rem] flex-[1.15] overflow-y-auto">
        {activeAlert ? (
          <div
            data-card-color={activePalette.colorKey}
            data-pulsing={isPulsing ? 'true' : 'false'}
            className="battlecard-response-card flex min-h-full flex-col justify-between rounded-xl p-3.5 transition-all duration-200"
          >
            <div>
              <div className="mb-2 flex flex-wrap items-center justify-between gap-1.5">
                <div className="flex items-center gap-1.5">
                  <ShieldAlert className="battlecard-accent-icon h-4.5 w-4.5 shrink-0" />
                  <h3 className="text-sm font-extrabold tracking-tight text-white md:text-[15px]">
                    {activeAlert.card.title}
                  </h3>
                </div>
                <div className="flex items-center gap-1.5">
                  <span className="battlecard-trigger-badge inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-bold shadow-sm">
                    {!activeAlert.manual && <Zap className="h-3 w-3 shrink-0" />}
                    <span>
                      {activeAlert.manual
                        ? 'Đang xem thủ công'
                        : activeAlert.mlConfidence !== undefined
                          ? `AI Ngữ nghĩa (${Math.round(activeAlert.mlConfidence * 100)}%)`
                          : `Tự động bắt: "${activeAlert.matchedText}"`}
                    </span>
                  </span>
                  {activeAlert.latencyMs !== undefined && !activeAlert.manual && (
                    <span className="rounded bg-slate-950/75 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-emerald-300">
                      {activeAlert.latencyMs}ms
                    </span>
                  )}
                </div>
              </div>

              {/* 3 gạch đầu dòng siêu ngắn chữ lớn dễ liếc mắt */}
              <ul className="my-1.5 space-y-1.5">
                {activeAlert.card.bullet_points.slice(0, 3).map((point, idx) => (
                  <li
                    key={idx}
                    className="flex items-start gap-2 text-sm leading-snug font-semibold text-slate-100 md:text-[15px]"
                  >
                    <CheckCircle2 className="battlecard-accent-icon mt-0.5 h-4 w-4 shrink-0" />
                    <span>{point}</span>
                  </li>
                ))}
              </ul>
            </div>

            {/* Câu hỏi mở chuyển hướng */}
            {activeAlert.card.next_question && (
              <div className="battlecard-next-question mt-2 flex items-start gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs">
                <HelpCircle className="battlecard-accent-icon mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span className="font-semibold italic">
                  {activeAlert.card.next_question}
                </span>
              </div>
            )}
          </div>
        ) : (
          <div className="battlecard-empty-state flex h-full flex-col items-center justify-center rounded-xl border border-dashed border-slate-700/80 bg-slate-950/40 px-4 py-3 text-center">
            <Sparkles className="mb-1 h-5 w-5 text-sky-400/80" />
            <p className="text-xs font-medium text-slate-300">
              Sẵn sàng bắt từ khóa từ chối (&lt;300ms) — Bấm{' '}
              <span className="font-semibold text-emerald-400">Bật mic nghe</span> để nói trực tiếp,
              chọn thẻ bên dưới, hoặc bật{' '}
              <span className="font-semibold text-amber-400">Giả lập Demo</span> ở góc phải trên để phát kịch bản mẫu
            </p>
          </div>
        )}
      </div>

      {/* Dãy nút kịch bản: tự động highlight rực rỡ nút kịch bản đang kích hoạt (cả tự động lẫn bấm tay) */}
      <div className="flex max-h-[6.5rem] flex-wrap items-center gap-1 overflow-y-auto py-0.5 pr-0.5">
        {cards.map((card) => {
          const pal = getCardPalette(card.color);
          const isActive = activeAlert?.card.id === card.id;
          return (
            <button
              key={card.id}
              type="button"
              ref={isActive ? activeChipRef : null}
              aria-pressed={isActive}
              data-card-color={pal.colorKey}
              data-active={isActive ? 'true' : 'false'}
              onClick={() => handleManualSelect(card)}
              title={
                isActive
                  ? `ĐANG KÍCH HOẠT: "${card.title}"`
                  : `Bấm để xem kịch bản: "${card.title}" (hoặc hệ thống sẽ tự động nhảy sang khi nghe thấy từ khóa)`
              }
              className="battlecard-chip-btn inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[10.5px] font-medium transition-all duration-150"
            >
              {isActive && <Zap className="h-3 w-3 shrink-0" />}
              <span>{card.title}</span>
            </button>
          );
        })}
      </div>

      {/* 3. Hộp Live Transcript thu gọn (3-4 dòng gần nhất, tự cuộn, tô vàng từ khóa) */}
      <div className="battlecard-transcript flex min-h-[8rem] flex-[0.85] flex-col rounded-lg border border-slate-800 bg-slate-950/75 px-2.5 py-1.5">
        <div className="mb-1 flex items-center justify-between text-[10px] text-slate-400">
          <div className="flex items-center gap-1.5">
            <span className="font-semibold tracking-wider uppercase">
              Live Transcript · Hội thoại trực tiếp
            </span>
            {speech.mode === 'direct' && speech.isListening && speech.activeDirectSourceLabel && (
              <span
                title={speech.activeDirectSourceLabel}
                className="hidden max-w-[260px] truncate rounded border border-emerald-500/35 bg-emerald-500/10 px-1.5 py-0.5 text-[9px] font-semibold text-emerald-300 xl:inline-block"
              >
                {speech.activeDirectSourceLabel}
              </span>
            )}
            {speech.isListening && speech.activeSpeaker && (
              <span
                className={`transcript-speaker-badge inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[9px] font-bold ${
                  speech.activeSpeaker === 'agent'
                    ? 'transcript-speaker-badge--agent border-sky-500/45 bg-sky-500/15 text-sky-300'
                    : 'transcript-speaker-badge--customer border-emerald-500/45 bg-emerald-500/15 text-emerald-300'
                }`}
              >
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-current" />
                <span>
                  {speech.activeSpeaker === 'agent'
                    ? speech.voiceStatus === 'transcribing'
                      ? 'Bạn · Đang dịch...'
                      : 'Bạn đang nói...'
                    : speech.voiceStatus === 'transcribing'
                      ? 'Khách · Đang dịch...'
                      : 'Khách đang nói...'}
                </span>
              </span>
            )}
            {sentimentState && (
              <span
                className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[9px] font-semibold ${
                  sentimentState.sentiment === 'positive'
                    ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                    : sentimentState.sentiment === 'resistant'
                      ? 'border-rose-500/40 bg-rose-500/15 text-rose-300'
                      : 'border-amber-500/40 bg-amber-500/15 text-amber-300'
                }`}
                title="ML phân tích tâm lý khách hàng theo thời gian thực"
              >
                <Brain className="h-2.5 w-2.5" />
                <span>
                  {sentimentState.label_vi} ({Math.round(sentimentState.confidence * 100)}%)
                </span>
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            {cooldownBanner && (
              <span className="text-amber-300">{cooldownBanner}</span>
            )}
            {liveTranscript && (
              <button
                type="button"
                onClick={() => {
                  clearTranscript();
                  triggerRef.current.reset();
                  setSentimentState(null);
                }}
                className="inline-flex items-center gap-0.5 text-slate-400 hover:text-rose-300"
                title="Xóa toàn bộ nội dung Live Transcript hiện tại để bắt đầu phiên gọi mới"
              >
                <Trash2 className="h-3 w-3" />
                <span>Xóa hội thoại</span>
              </button>
            )}
          </div>
        </div>
        <div
          ref={transcriptBoxRef}
          className="max-h-none min-h-0 flex-1 space-y-1.5 overflow-y-auto text-sm leading-relaxed text-slate-200"
        >
          {recentLines.length === 0 && !speech.interimText && !demoInterimText ? (
            <p className="text-[11px] text-slate-500 italic">
              Chưa có hội thoại. Nội dung khách nói sẽ hiện tại đây, tự tô sáng từ khóa từ chối và nhảy thẻ gợi ý...
            </p>
          ) : (
            <>
              {recentLines.map((line, idx) => {
                const isAgent = line.startsWith('[agent]');
                const isCustomer = line.startsWith('[customer]');
                const isMixed = line.startsWith('[unknown/mixed]');
                const cleanLine = line
                  .replace(/^\[(customer|agent|unknown\/mixed)\]\s*/i, '')
                  .trim();
                return (
                  <div key={`${idx}-${line.slice(0, 12)}`} className="flex items-start gap-1.5 break-words">
                    {isCustomer ? (
                      <span className="transcript-speaker-badge transcript-speaker-badge--customer mt-0.5 shrink-0 rounded bg-emerald-500/20 px-1.5 py-0.5 text-[10px] font-bold text-emerald-300">
                        Khách
                      </span>
                    ) : isAgent ? (
                      <span className="transcript-speaker-badge transcript-speaker-badge--agent mt-0.5 shrink-0 rounded bg-sky-500/20 px-1.5 py-0.5 text-[10px] font-bold text-sky-300">
                        Bạn
                      </span>
                    ) : isMixed ? (
                      <span className="transcript-speaker-badge transcript-speaker-badge--mixed mt-0.5 shrink-0 rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-bold text-amber-300">
                        2 bên
                      </span>
                    ) : (
                      <span className="mr-0.5 text-slate-500">•</span>
                    )}
                    <span className="min-w-0 flex-1">
                      {renderHighlightedLine(cleanLine || line, matcher)}
                    </span>
                  </div>
                );
              })}
              {(demoInterimText || speech.interimText) && (
                <div className="transcript-live-speaking flex items-start gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/10 px-2.5 py-1.5 text-sm font-medium">
                  <span className="mt-0.5 inline-flex shrink-0 items-center gap-1 rounded bg-sky-600 px-1.5 py-0.5 text-[10px] font-bold text-white">
                    Đang nói
                  </span>
                  <div className="min-w-0 flex-1 break-words">
                    {renderHighlightedLine(demoInterimText || speech.interimText, matcher)}
                    <span
                      aria-label="Đang nói tiếp"
                      className="ml-1 inline-block animate-pulse font-extrabold tracking-widest text-amber-500"
                    >
                      ...
                    </span>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {/* Modal Sửa Battlecard */}
      {isEditorOpen && (
        <BattlecardEditorModal
          cards={cards}
          onClose={() => setIsEditorOpen(false)}
          onSaved={(saved) => {
            setCards(saved);
            setActiveAlert((prev) => {
              if (!prev) return null;
              const updated = saved.find((c) => c.id === prev.card.id);
              return updated
                ? { ...prev, card: updated }
                : saved[0]
                  ? { ...prev, card: saved[0] }
                  : null;
            });
          }}
        />
      )}
    </section>
  );
}
