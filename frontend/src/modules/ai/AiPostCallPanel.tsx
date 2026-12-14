import {
  AlertCircle,
  BookOpen,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  FileText,
  HelpCircle,
  Lightbulb,
  Loader2,
  MessageSquareText,
  Sparkles,
  Star,
  Zap,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTelesaleStore } from '../../store/useTelesaleStore';
import {
  type AiProviderChoice,
  loadAiProvider,
  loadAutoAiEnabled,
  loadAutoSuggestEnabled,
  runPostCallApi,
  runSmartReplyApi,
  subscribeAutoSuggestEnabled,
  subscribeAiProviderConfig,
  subscribeAutoAiEnabled,
  type PostCallResponse,
  type SmartReplyResponse,
} from './aiConfig';

type ExtendedPostCallResponse = PostCallResponse & {
  summary?: string;
  objections_detected?: string[];
  next_action_date?: string | null;
  lead_potential_stars?: number;
  lead_potential_label?: string;
  context_sources?: Array<{ source_title?: string; source_id?: string; chunk_index?: number }>;
};

function resolveLeadPotential(res: ExtendedPostCallResponse): { stars: number; label: string } {
  if (
    typeof res.lead_potential_stars === 'number' &&
    res.lead_potential_stars >= 1 &&
    res.lead_potential_stars <= 5
  ) {
    return {
      stars: Math.round(res.lead_potential_stars),
      label: res.lead_potential_label?.trim() || `${Math.round(res.lead_potential_stars)}/5 sao`,
    };
  }
  const lower = (res.suggested_status || '').toLowerCase();
  const objCount = res.objections_detected?.length ?? 0;
  if (lower.includes('quan tâm') || lower.includes('demo')) {
    return objCount === 0
      ? { stars: 5, label: 'Rất tiềm năng · Sẵn sàng Demo' }
      : objCount <= 2
        ? { stars: 4, label: 'Tiềm năng cao · Cần tháo gỡ băn khoăn' }
        : { stars: 3, label: 'Tiềm năng khá · Cần tư vấn chuyên sâu' };
  }
  if (lower.includes('tài liệu') || lower.includes('email')) {
    return objCount === 0
      ? { stars: 4, label: 'Tiềm năng khá · Quan tâm xem tài liệu' }
      : { stars: 3, label: 'Cần nuôi dưỡng · Đang tham khảo tài liệu' };
  }
  if (lower.includes('không nhu cầu') || lower.includes('từ chối')) {
    return { stars: 1, label: 'Ít tiềm năng · Chưa có nhu cầu' };
  }
  return { stars: 2, label: 'Chưa rõ nhu cầu · Cần gọi lại xác nhận' };
}

async function copyTextToClipboard(rawText: string): Promise<boolean> {
  const text = rawText.trim();
  if (!text) return false;
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const temp = document.createElement('textarea');
    temp.value = text;
    document.body.appendChild(temp);
    temp.select();
    document.execCommand('copy');
    document.body.removeChild(temp);
    return true;
  }
}

function getStatusBadgeTone(status: string): string {
  const lower = status.toLowerCase();
  if (lower.includes('quan tâm') || lower.includes('demo')) {
    return 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300';
  }
  if (lower.includes('tài liệu') || lower.includes('email')) {
    return 'border-sky-500/40 bg-sky-500/15 text-sky-300';
  }
  if (lower.includes('bận') || lower.includes('gọi lại')) {
    return 'border-amber-500/40 bg-amber-500/15 text-amber-300';
  }
  if (lower.includes('không nhu cầu') || lower.includes('không nghe')) {
    return 'border-rose-500/40 bg-rose-500/15 text-rose-300';
  }
  return 'border-indigo-500/40 bg-indigo-500/15 text-indigo-300';
}

export function AiPostCallPanel({ compactHeader = false }: { compactHeader?: boolean } = {}) {
  const selectedLead = useTelesaleStore((s) => s.selectedLead);
  const liveTranscript = useTelesaleStore((s) => s.liveTranscript);

  const [autoRun, setAutoRun] = useState<boolean>(loadAutoAiEnabled);
  const [autoSuggest, setAutoSuggest] = useState<boolean>(loadAutoSuggestEnabled);
  const [providerPref, setProviderPref] = useState<AiProviderChoice>(loadAiProvider);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [loadingKind, setLoadingKind] = useState<'postcall' | 'reply'>('postcall');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [result, setResult] = useState<ExtendedPostCallResponse | null>(null);
  const [smartReply, setSmartReply] = useState<SmartReplyResponse | null>(null);
  const [activeView, setActiveView] = useState<'postcall' | 'reply'>('postcall');
  const [followupDraft, setFollowupDraft] = useState<string>('');
  const [quickInput, setQuickInput] = useState<string>('');
  const [showFeedback, setShowFeedback] = useState<boolean>(true);
  const [copiedToast, setCopiedToast] = useState<boolean>(false);
  const [copiedSummary, setCopiedSummary] = useState<boolean>(false);
  const [copiedFeedback, setCopiedFeedback] = useState<boolean>(false);

  const isLoadingRef = useRef(false);
  const selectedLeadKey = selectedLead
    ? `${selectedLead.ID}_${String(selectedLead.row_index ?? '')}`
    : null;
  const [trackedLeadKey, setTrackedLeadKey] = useState<string | null>(selectedLeadKey);

  // Reset AI outputs when switching to a different lead so Lead A's summary never leaks into Lead B
  if (trackedLeadKey !== selectedLeadKey) {
    setTrackedLeadKey(selectedLeadKey);
    setResult(null);
    setSmartReply(null);
    setFollowupDraft('');
    setQuickInput('');
    setErrorMsg(null);
    setShowFeedback(true);
    setCopiedSummary(false);
    setCopiedFeedback(false);
  }

  useEffect(() => {
    const onResetWorkspace = () => {
      setResult(null);
      setSmartReply(null);
      setFollowupDraft('');
      setQuickInput('');
      setErrorMsg(null);
      setCopiedToast(false);
      setCopiedSummary(false);
      setCopiedFeedback(false);
    };
    window.addEventListener('telesale:reset-workspace', onResetWorkspace);
    return () => window.removeEventListener('telesale:reset-workspace', onResetWorkspace);
  }, []);

  useEffect(() => {
    return subscribeAutoAiEnabled((enabled) => {
      setAutoRun(enabled);
    });
  }, []);

  useEffect(() => {
    return subscribeAiProviderConfig(() => {
      setProviderPref(loadAiProvider());
    });
  }, []);

  useEffect(() => subscribeAutoSuggestEnabled(setAutoSuggest), []);

  const quickInputRef = useRef(quickInput);
  useEffect(() => {
    quickInputRef.current = quickInput;
  }, [quickInput]);

  const triggerAnalysis = useCallback(async () => {
    if (isLoadingRef.current) return;

    const state = useTelesaleStore.getState();
    const transcriptText = state.liveTranscript.trim() || quickInputRef.current.trim();
    const manualNotesText = String(state.selectedLead?.Ghi_Chu_Chi_Tiet ?? '');

    if (!transcriptText.trim() && !manualNotesText.trim()) {
      setErrorMsg('Hãy bật nghe (STT) hoặc nhập nhanh nội dung cuộc gọi vào ô bên dưới để AI phân tích.');
      return;
    }

    isLoadingRef.current = true;
    setLoadingKind('postcall');
    setActiveView('postcall');
    setIsLoading(true);
    setErrorMsg(null);

    try {
      const data = await runPostCallApi({
        leadInfo: state.selectedLead,
        transcript: transcriptText,
        manualNotes: manualNotesText,
        productContext: state.settings.productContext,
        geminiApiKey: state.settings.geminiApiKey,
      });
      setResult(data);
      setFollowupDraft(data.followup_message);
      setShowFeedback(true);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Lỗi khi gọi AI hậu kỳ.'
      );
    } finally {
      isLoadingRef.current = false;
      setIsLoading(false);
    }
  }, []);

  const triggerSmartReply = useCallback(async (transcriptOverride?: string) => {
    if (isLoadingRef.current) return;

    const state = useTelesaleStore.getState();
    const transcriptText = transcriptOverride?.trim() || state.liveTranscript.trim() || quickInputRef.current.trim();
    if (!transcriptText) {
      setErrorMsg('Hãy bật nghe hoặc nhập nhanh câu khách vừa nói vào ô bên dưới để AI gợi ý đối đáp.');
      return;
    }

    isLoadingRef.current = true;
    setLoadingKind('reply');
    setActiveView('reply');
    setIsLoading(true);
    setErrorMsg(null);

    try {
      const data = await runSmartReplyApi({
        leadInfo: state.selectedLead,
        transcript: transcriptText,
        manualNotes: String(state.selectedLead?.Ghi_Chu_Chi_Tiet ?? ''),
        productContext: state.settings.productContext,
        geminiApiKey: state.settings.geminiApiKey,
      });
      setSmartReply(data);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Lỗi khi gọi AI gợi ý đối đáp.'
      );
    } finally {
      isLoadingRef.current = false;
      setIsLoading(false);
    }
  }, []);

  const autoRunRef = useRef(autoRun);
  useEffect(() => {
    autoRunRef.current = autoRun;
  }, [autoRun]);

  const autoSuggestRef = useRef(autoSuggest);
  useEffect(() => {
    autoSuggestRef.current = autoSuggest;
  }, [autoSuggest]);

  // Wait for a short pause after each completed STT update before spending an AI request.
  useEffect(() => {
    let timer: number | undefined;
    let pendingTranscript = '';
    let lastRequestedTranscript = '';
    const requestWhenReady = () => {
      if (!autoSuggestRef.current || !pendingTranscript || pendingTranscript === lastRequestedTranscript) return;
      if (isLoadingRef.current) {
        timer = window.setTimeout(requestWhenReady, 700);
        return;
      }
      lastRequestedTranscript = pendingTranscript;
      void triggerSmartReply(pendingTranscript);
    };
    const unsubscribe = useTelesaleStore.subscribe((state, prevState) => {
      if (state.liveTranscript === prevState.liveTranscript) return;
      if (!autoSuggestRef.current || state.callState !== 'OFFHOOK') return;
      pendingTranscript = state.liveTranscript.trim();
      if (pendingTranscript.length < 8) return;
      if (timer !== undefined) window.clearTimeout(timer);
      timer = window.setTimeout(requestWhenReady, 1100);
    });
    return () => {
      unsubscribe();
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [triggerSmartReply]);

  // Listen to callEndedSignal -> auto-run if enabled & liveTranscript > 20 chars
  useEffect(() => {
    const unsubscribe = useTelesaleStore.subscribe((state, prevState) => {
      if (
        state.callEndedSignal !== null &&
        state.callEndedSignal !== prevState.callEndedSignal &&
        autoRunRef.current &&
        state.liveTranscript.trim().length > 20
      ) {
        void triggerAnalysis();
      }
    });
    return unsubscribe;
  }, [triggerAnalysis]);

  const handleCopyFollowup = async () => {
    const ok = await copyTextToClipboard(followupDraft);
    if (!ok) return;
    setCopiedToast(true);
    window.setTimeout(() => setCopiedToast(false), 2200);
  };

  const handleCopySummary = async () => {
    if (!result) return;
    const potential = resolveLeadPotential(result);
    const starIcons = `${'★'.repeat(potential.stars)}${'☆'.repeat(5 - potential.stars)}`;
    const lines = [
      `Trạng thái đề xuất: ${result.suggested_status}`,
      `Đánh giá tiềm năng: ${starIcons} (${potential.stars}/5 - ${potential.label})`,
      `Tóm tắt cuộc gọi: ${result.summary || result.concise_note}`,
    ];
    if (result.objections_detected?.length) {
      lines.push(`Phản đối ghi nhận: ${result.objections_detected.join(', ')}`);
    }
    if (result.next_action_date) {
      lines.push(`Ngày hành động tiếp theo: ${result.next_action_date}`);
    }
    const ok = await copyTextToClipboard(lines.join('\n'));
    if (!ok) return;
    setCopiedSummary(true);
    window.setTimeout(() => setCopiedSummary(false), 2200);
  };

  const handleCopyCoachFeedback = async () => {
    if (!result?.call_feedback) return;
    const ok = await copyTextToClipboard(result.call_feedback);
    if (!ok) return;
    setCopiedFeedback(true);
    window.setTimeout(() => setCopiedFeedback(false), 2200);
  };

  const hasTranscript =
    liveTranscript.trim().length > 0 || quickInput.trim().length > 0;
  const hasContentForAi =
    hasTranscript ||
    String(selectedLead?.Ghi_Chu_Chi_Tiet ?? '').trim().length > 0;

  const rawEngine =
    activeView === 'reply' && smartReply?.provider_used
      ? smartReply.provider_used
      : activeView === 'postcall' && result?.provider_used
        ? result.provider_used
        : providerPref;
  const activeEngineLabel =
    rawEngine === 'hybrid-rag-local' ? 'HYBRID RAG' : rawEngine.toUpperCase();

  return (
    <section className="panel-surface flex h-full min-h-0 flex-col rounded-xl border border-slate-800/90 p-3">
      {/* Header */}
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 text-sm font-semibold text-slate-100">
          <Sparkles className="h-4 w-4 shrink-0 text-indigo-400" />
          {!compactHeader && <span className="truncate">AI Trợ lý</span>}
          <span className="rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[9px] font-bold text-amber-300">
            {activeEngineLabel}
          </span>
          <span
            title="Kho tri thức Hybrid RAG (battlecards + product FAQ)"
            className="inline-flex items-center gap-1 rounded border border-sky-500/35 bg-sky-500/10 px-1.5 py-0.5 text-[9px] font-semibold text-sky-300"
          >
            <BookOpen className="h-2.5 w-2.5" />
            <span>RAG KB</span>
          </span>
        </div>
      </div>

      {/* Quick manual input when live STT transcript is empty */}
      {liveTranscript.trim().length === 0 && (
        <div className="mb-2 shrink-0">
          <textarea
            rows={2}
            value={quickInput}
            onChange={(e) => setQuickInput(e.target.value)}
            placeholder="Nhập nhanh câu khách vừa nói hoặc ý chính cuộc gọi để bấm Gợi ý nói tiếp / Tóm tắt..."
            className="w-full resize-none rounded-lg border border-slate-700/80 bg-slate-950/80 px-2.5 py-1.5 text-[11px] leading-snug text-slate-100 placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none"
          />
        </div>
      )}

      {/* Suggestion mode and primary actions */}
      <div className="mb-1.5 flex shrink-0 items-center justify-between rounded-lg border border-slate-300 bg-slate-100 px-2 py-1 text-[10px] text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200">
        <span>{autoSuggest ? 'Tự động gợi ý sau mỗi lượt khách nói' : 'Sẵn sàng phân tích hội thoại & kho RAG'}</span>
        <span className="font-semibold text-slate-200">{autoRun ? 'Tự tóm tắt: bật' : 'Tự tóm tắt: tắt'}</span>
      </div>
      {/* Primary Action Buttons */}
      <div className="mb-2 grid shrink-0 grid-cols-2 gap-1.5">
        <button
          type="button"
          onClick={() => void triggerAnalysis()}
          disabled={isLoading || !hasContentForAi}
          title="Dùng LLM phân tích toàn bộ hội thoại để trích xuất trạng thái khách hàng, tóm tắt ý chính và soạn sẵn tin nhắn chăm sóc sau cuộc gọi."
          className="ai-send-action inline-flex items-center justify-center gap-1 rounded-lg bg-gradient-to-r from-indigo-600 to-violet-600 px-2 py-1.5 text-[11px] font-semibold text-white shadow-sm transition hover:from-indigo-500 hover:to-violet-500 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {isLoading && loadingKind === 'postcall' ? (
            <>
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              <span>Đang tóm tắt...</span>
            </>
          ) : (
            <>
              <Sparkles className="h-3.5 w-3.5 shrink-0" />
              <span className="truncate">Tóm tắt cuộc gọi</span>
            </>
          )}
        </button>

        <button
          type="button"
          onClick={() => void triggerSmartReply()}
          disabled={isLoading || !hasTranscript}
          title="Dựa trên câu khách vừa nói và kho tri thức RAG, AI đề xuất ngay câu đối đáp tự nhiên và câu hỏi mở tiếp theo."
          className="inline-flex items-center justify-center gap-1 rounded-lg border border-amber-500/40 bg-amber-500/15 px-2 py-1.5 text-[11px] font-semibold text-amber-200 transition hover:bg-amber-500/25 disabled:cursor-not-allowed disabled:opacity-45"
        >
          {isLoading && loadingKind === 'reply' ? (
            <>
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              <span>Đang gợi ý...</span>
            </>
          ) : (
            <>
              <Zap className="h-3.5 w-3.5 shrink-0 text-amber-300" />
              <span className="truncate">Gợi ý nói tiếp</span>
            </>
          )}
        </button>
      </div>

      {/* View Switcher if both results exist */}
      {result && smartReply && (
        <div className="mb-2 flex gap-1 rounded-lg border border-slate-800 bg-slate-950 p-0.5 text-[10px]">
          <button
            type="button"
            onClick={() => setActiveView('postcall')}
            className={`flex-1 rounded py-0.5 font-semibold transition ${
              activeView === 'postcall'
                ? 'bg-indigo-600/30 text-indigo-200'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            Hậu kỳ &amp; Ghi chú
          </button>
          <button
            type="button"
            onClick={() => setActiveView('reply')}
            className={`flex-1 rounded py-0.5 font-semibold transition ${
              activeView === 'reply'
                ? 'bg-amber-500/25 text-amber-200'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            Gợi ý đối đáp
          </button>
        </div>
      )}

      {/* Error Box */}
      {errorMsg && (
        <div className="mb-2 flex items-start gap-1.5 rounded-lg border border-rose-500/40 bg-rose-500/10 px-2.5 py-1.5 text-[11px] text-rose-200">
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" />
          <span className="leading-snug">{errorMsg}</span>
        </div>
      )}

      {/* Results Area */}
      <div className="min-h-0 flex-1 overflow-y-auto pr-0.5">
        {isLoading && ((activeView === 'postcall' && !result) || (activeView === 'reply' && !smartReply)) ? (
          <div className="flex h-full min-h-[120px] flex-col items-center justify-center gap-2 rounded-lg border border-slate-800 bg-slate-950/50 p-4 text-center text-xs text-slate-400">
            <Loader2 className="h-5 w-5 animate-spin text-indigo-400" />
            <span>
              {loadingKind === 'reply'
                ? 'AI & Hybrid RAG đang tạo câu đối đáp...'
                : 'AI đang tóm tắt cuộc gọi & soạn tin theo dõi...'}
            </span>
          </div>
        ) : activeView === 'reply' && smartReply ? (
          <div className="space-y-2">
            <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-2.5">
              <div className="mb-1 flex items-center justify-between gap-2">
                <span className="text-[10px] font-bold uppercase tracking-wider text-amber-300">
                  Ý định khách hàng
                </span>
                <span className="rounded bg-slate-950/70 px-1.5 py-0.5 text-[10px] text-amber-200">
                  {smartReply.detected_intent}
                </span>
              </div>
              <p className="text-xs font-medium leading-relaxed text-white">
                “{smartReply.reply_script}”
              </p>
            </div>

            {smartReply.next_question && (
              <div className="flex items-start gap-1.5 rounded-lg border border-sky-500/30 bg-sky-500/10 p-2.5 text-xs text-sky-200">
                <HelpCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-sky-400" />
                <div>
                  <div className="text-[10px] font-semibold uppercase tracking-wider text-sky-300">
                    Câu hỏi mở tiếp theo
                  </div>
                  <p className="mt-0.5 italic">{smartReply.next_question}</p>
                </div>
              </div>
            )}
          </div>
        ) : !result ? (
          <div className="flex h-full min-h-[120px] flex-col items-center justify-center rounded-lg border border-dashed border-slate-800 bg-slate-950/40 p-4 text-center text-xs text-slate-500">
            <p className="leading-relaxed">
              {hasContentForAi
                ? 'Bấm “Gợi ý nói tiếp” để nhận câu đối đáp ngay lập tức, hoặc bấm “Tóm tắt cuộc gọi” để trích xuất trạng thái & tin nhắn theo dõi.'
                : 'Hãy bấm “Phát câu khách nói”, bật mic hoặc nhập nhanh nội dung cuộc gọi ở ô trên để AI hỗ trợ.'}
            </p>
          </div>
        ) : (
          <div className="space-y-2.5">
            {/* Suggested Status + 5-Star Customer Potential + Concise Summary + Copy */}
            {(() => {
              const potential = resolveLeadPotential(result);
              return (
                <div className="rounded-lg border border-slate-800 bg-slate-950/70 p-2.5">
                  <div className="mb-2 flex flex-wrap items-center justify-between gap-1.5">
                    <span className="inline-flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wider text-indigo-300">
                      <FileText className="h-3 w-3" />
                      <span>Tóm tắt cuộc gọi</span>
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleCopySummary()}
                      title="Sao chép toàn bộ nội dung tóm tắt cuộc gọi, trạng thái đề xuất và điểm đánh giá tiềm năng 5 sao"
                      className="inline-flex items-center gap-1 rounded border border-indigo-500/40 bg-indigo-500/15 px-2 py-0.5 text-[11px] font-semibold text-indigo-200 transition hover:bg-indigo-500/25"
                    >
                      {copiedSummary ? (
                        <>
                          <Check className="h-3 w-3 text-emerald-400" />
                          <span className="text-emerald-200">Đã copy!</span>
                        </>
                      ) : (
                        <>
                          <Copy className="h-3 w-3" />
                          <span>Copy Nội Dung</span>
                        </>
                      )}
                    </button>
                  </div>

                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                      Đề xuất trạng thái
                    </span>
                    <span
                      className={`rounded border px-2 py-0.5 text-[11px] font-semibold ${getStatusBadgeTone(
                        result.suggested_status
                      )}`}
                    >
                      {result.suggested_status}
                    </span>
                  </div>

                  {/* Automatic 5-Star Customer Potential Evaluation Row */}
                  <div
                    className="potential-stars-row mb-2 flex flex-wrap items-center justify-between gap-1.5 rounded-md border border-amber-500/35 bg-amber-500/10 px-2 py-1.5"
                    title={`Đánh giá tiềm năng khách hàng tự động: ${potential.stars}/5 sao (${potential.label})`}
                  >
                    <span className="text-[10px] font-bold uppercase tracking-wider text-amber-300">
                      Tiềm năng KH
                    </span>
                    <div className="flex items-center gap-1.5">
                      <span
                        className="inline-flex items-center gap-0.5"
                        aria-label={`${potential.stars} trên 5 sao`}
                      >
                        {[1, 2, 3, 4, 5].map((idx) => {
                          const active = idx <= potential.stars;
                          return (
                            <Star
                              key={idx}
                              className={`h-3.5 w-3.5 ${
                                active
                                  ? 'potential-star-filled fill-amber-400 text-amber-400'
                                  : 'potential-star-empty text-slate-600'
                              }`}
                            />
                          );
                        })}
                      </span>
                      <span className="potential-stars-badge rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-bold text-amber-200">
                        {potential.stars}/5 · {potential.label}
                      </span>
                    </div>
                  </div>

                  <p className="mb-2 text-xs leading-relaxed text-slate-200">
                    {result.summary || result.concise_note}
                  </p>
                  {(result.objections_detected?.length || result.next_action_date) ? (
                    <div className="mb-2 space-y-1 text-[11px] text-slate-400">
                      {result.objections_detected?.length ? (
                        <p>Phản đối: {result.objections_detected.join(', ')}</p>
                      ) : null}
                      {result.next_action_date ? (
                        <p>Ngày hành động tiếp theo: {result.next_action_date}</p>
                      ) : null}
                    </div>
                  ) : null}
                  {result.context_sources?.length ? (
                    <p className="text-[10px] text-slate-500">
                      Nguồn:{' '}
                      {result.context_sources
                        .map((source) => source.source_title || source.source_id)
                        .filter(Boolean)
                        .join(' · ')}
                    </p>
                  ) : null}
                </div>
              );
            })()}

            {/* Editable Follow-up Message + Copy */}
            <div className="rounded-lg border border-slate-800 bg-slate-950/70 p-2.5">
              <div className="mb-1.5 flex flex-wrap items-center justify-between gap-1.5">
                <span className="inline-flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wider text-sky-400">
                  <MessageSquareText className="h-3 w-3" />
                  <span>Tin nhắn theo dõi cá nhân hóa</span>
                </span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => void handleCopyFollowup()}
                    className="inline-flex items-center gap-1 rounded border border-sky-500/40 bg-sky-500/15 px-2 py-0.5 text-[11px] font-semibold text-sky-200 transition hover:bg-sky-500/25"
                  >
                    {copiedToast ? (
                      <>
                        <Check className="h-3 w-3 text-emerald-400" />
                        <span className="text-emerald-200">Đã copy!</span>
                      </>
                    ) : (
                      <>
                        <Copy className="h-3 w-3" />
                        <span>Copy Nội Dung</span>
                      </>
                    )}
                  </button>
                </div>
              </div>
              <textarea
                rows={4}
                value={followupDraft}
                onChange={(e) => setFollowupDraft(e.target.value)}
                className="w-full resize-none rounded-md border border-slate-800 bg-slate-900/90 p-2 text-xs leading-relaxed text-slate-100 focus:border-sky-500 focus:outline-none"
              />
            </div>

            {/* Collapsible Call Feedback + Copy */}
            {result.call_feedback && (
              <div className="rounded-lg border border-slate-800/80 bg-slate-950/70">
                <div className="flex flex-wrap items-center justify-between gap-1.5 px-2.5 py-1.5">
                  <button
                    type="button"
                    onClick={() => setShowFeedback((prev) => !prev)}
                    title="Ẩn hoặc hiện nội dung góp ý cách xử lý cuộc gọi"
                    className="inline-flex min-w-0 flex-1 items-center gap-1.5 text-left text-[11px] font-semibold text-amber-300 hover:text-amber-200"
                  >
                    <Lightbulb className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                    <span className="truncate">Góp ý cách xử lý (Coach Feedback)</span>
                    {showFeedback ? (
                      <ChevronUp className="h-3.5 w-3.5 shrink-0" />
                    ) : (
                      <ChevronDown className="h-3.5 w-3.5 shrink-0" />
                    )}
                  </button>

                  <button
                    type="button"
                    onClick={() => void handleCopyCoachFeedback()}
                    title="Sao chép nội dung góp ý cách xử lý tình huống để lưu ghi chú hoặc chia sẻ với đội ngũ"
                    className="inline-flex shrink-0 items-center gap-1 rounded border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-[11px] font-semibold text-amber-200 transition hover:bg-amber-500/25"
                  >
                    {copiedFeedback ? (
                      <>
                        <Check className="h-3 w-3 text-emerald-400" />
                        <span className="text-emerald-200">Đã copy!</span>
                      </>
                    ) : (
                      <>
                        <Copy className="h-3 w-3" />
                        <span>Copy Nội Dung</span>
                      </>
                    )}
                  </button>
                </div>
                {showFeedback && (
                  <p className="border-t border-slate-800/80 px-2.5 py-2 text-xs leading-relaxed text-amber-100/95">
                    {result.call_feedback}
                  </p>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
