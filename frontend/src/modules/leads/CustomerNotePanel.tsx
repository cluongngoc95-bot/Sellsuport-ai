import {
  AlertTriangle,
  ArrowRight,
  Calculator,
  CalendarDays,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  FileEdit,
  Save,
  Sparkles,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTelesaleStore } from '../../store/useTelesaleStore';
import { useUnifiedWorkspaceStore } from '../../store/useUnifiedWorkspaceStore';
import type { LeadRow, PendingAiNote } from '../../types/contract';
import {
  emitLeadsSyncMeta,
  formatNoteTimestamp,
  formatNowDateTime,
  patchLeadApi,
  QUICK_TAGS,
  STATUS_OPTIONS,
} from './leadsUtils';

type ManualLeadTier = 'HOT' | 'WARM' | 'COLD';

const MANUAL_TIER_PREFIX = '[Phân loại thủ công: ';
const MANUAL_TIER_PATTERN = /^\[Phân loại thủ công:\s*(HOT|WARM|COLD)\](?:\r?\n)?/i;

function getManualLeadTier(note: string): ManualLeadTier | null {
  const match = note.match(/^\[Phân loại thủ công:\s*(HOT|WARM|COLD)\]/i);
  const tier = match?.[1]?.toUpperCase();
  return tier === 'HOT' || tier === 'WARM' || tier === 'COLD' ? tier : null;
}

function setManualLeadTier(note: string, tier: ManualLeadTier | null): string {
  const body = note.replace(MANUAL_TIER_PATTERN, '');
  if (!tier) return body;
  return `${MANUAL_TIER_PREFIX}${tier}]${body ? `\n${body}` : ''}`;
}

const CALCULATOR_TOKEN_PATTERN = /(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?|[()+\-*/%]/gi;

function evaluateCalculatorExpression(expression: string): number | null {
  const normalized = expression.replace(/[×]/g, '*').replace(/[÷]/g, '/').replace(/\s+/g, '');
  if (!normalized) return null;
  const tokens = normalized.match(CALCULATOR_TOKEN_PATTERN);
  if (!tokens || tokens.join('') !== normalized) return null;
  const parsedTokens = tokens;

  let index = 0;
  const peek = () => parsedTokens[index];

  function parseExpression(): number {
    let value = parseTerm();
    while (peek() === '+' || peek() === '-') {
      const operation = parsedTokens[index++];
      const right = parseTerm();
      value = operation === '+' ? value + right : value - right;
    }
    return value;
  }

  function parseTerm(): number {
    let value = parseUnary();
    while (peek() === '*' || peek() === '/') {
      const operation = parsedTokens[index++];
      const right = parseUnary();
      if (operation === '/' && right === 0) throw new Error('division-by-zero');
      value = operation === '*' ? value * right : value / right;
    }
    return value;
  }

  function parseUnary(): number {
    if (peek() === '+') {
      index += 1;
      return parseUnary();
    }
    if (peek() === '-') {
      index += 1;
      return -parseUnary();
    }
    let value = parsePrimary();
    while (peek() === '%') {
      index += 1;
      value /= 100;
    }
    return value;
  }

  function parsePrimary(): number {
    if (peek() === '(') {
      index += 1;
      const value = parseExpression();
      if (peek() !== ')') throw new Error('missing-closing-parenthesis');
      index += 1;
      return value;
    }
    const token = peek();
    if (!token || token === ')' || token === '(' || token === '+' || token === '-' || token === '*' || token === '/' || token === '%') {
      throw new Error('expected-number');
    }
    index += 1;
    const value = Number(token);
    if (!Number.isFinite(value)) throw new Error('invalid-number');
    return value;
  }

  try {
    const result = parseExpression();
    return index === parsedTokens.length && Number.isFinite(result) ? result : null;
  } catch {
    return null;
  }
}

function formatCalculatorValue(value: number): string {
  return String(Number(value.toPrecision(12)));
}

interface CustomerNoteFormProps {
  selectedLead: LeadRow;
  leads: LeadRow[];
  setSelectedLead: (lead: LeadRow | null) => void;
  updateLeadInStore: (id: string, patch: Partial<LeadRow>) => void;
}

function CustomerNoteForm({
  selectedLead,
  leads,
  setSelectedLead,
  updateLeadInStore,
}: CustomerNoteFormProps) {
  const clearPendingAiNote = useTelesaleStore((s) => s.clearPendingAiNote);
  const setCallSubTab = useTelesaleStore((s) => s.setCallSubTab);

  const [statusValue, setStatusValue] = useState<string>(() =>
    String(selectedLead.Trang_Thai_Goi || 'Chưa gọi')
  );
  const [noteValue, setNoteValue] = useState<string>(() =>
    String(selectedLead.Ghi_Chu_Chi_Tiet || '')
  );
  const manualLeadTier = getManualLeadTier(noteValue);
  const [incrementCall, setIncrementCall] = useState<boolean>(false);
  const [isAiDraft, setIsAiDraft] = useState<boolean>(false);
  const [isCalendarOpen, setIsCalendarOpen] = useState<boolean>(false);
  const [isCalculatorOpen, setIsCalculatorOpen] = useState<boolean>(false);
  const [calendarViewDate, setCalendarViewDate] = useState<Date>(() => new Date());
  const [calculatorExpression, setCalculatorExpression] = useState<string>('');
  const [lastCalculatorExpression, setLastCalculatorExpression] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState<boolean>(false);
  const [saveFeedback, setSaveFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const countBeforeCallRef = useRef<number>(Number(selectedLead.So_Lan_Goi ?? 0));

  const calculatorResult = useMemo(() => {
    return evaluateCalculatorExpression(calculatorExpression);
  }, [calculatorExpression]);
  const calculatorDivisionByZero = /[÷/]\s*-?0+(?:\.0*)?%?$/.test(calculatorExpression);

  const calendarDays = useMemo(() => {
    const year = calendarViewDate.getFullYear();
    const month = calendarViewDate.getMonth();
    const firstWeekday = (new Date(year, month, 1).getDay() + 6) % 7;
    const gridStart = new Date(year, month, 1 - firstWeekday);
    return Array.from({ length: 42 }, (_, index) =>
      new Date(gridStart.getFullYear(), gridStart.getMonth(), gridStart.getDate() + index)
    );
  }, [calendarViewDate]);

  const applyPendingAiNote = useCallback(
    (incomingNote: PendingAiNote) => {
      if (incomingNote.status?.trim()) {
        setStatusValue(incomingNote.status.trim());
      }
      if (incomingNote.note?.trim()) {
        const clean = incomingNote.note.trim();
        setNoteValue((prev) => {
          const existing = prev.trim();
          const stamp = formatNoteTimestamp();
          return existing ? `${existing}\n${stamp} ${clean}` : `${stamp} ${clean}`;
        });
      }
      setIsAiDraft(true);
      setSaveFeedback(null);
      clearPendingAiNote();
      requestAnimationFrame(() => {
        textareaRef.current?.focus();
      });
    },
    [clearPendingAiNote]
  );

  // Subscribe to callEndedSignal & pendingAiNote changes from Zustand store
  useEffect(() => {
    const initialAiNote = useTelesaleStore.getState().pendingAiNote;
    let timerId: number | null = null;
    if (initialAiNote) {
      timerId = window.setTimeout(() => applyPendingAiNote(initialAiNote), 0);
    }

    const unsubscribe = useTelesaleStore.subscribe((state, prevState) => {
      if (
        state.callEndedSignal !== null &&
        state.callEndedSignal !== prevState.callEndedSignal
      ) {
        const currentCount = Number(state.selectedLead?.So_Lan_Goi ?? 0);
        // Chỉ tự tích "+1 lần gọi" nếu PhoneControlPanel chưa cộng lượt gọi khi bấm Gọi ngay
        if (currentCount <= countBeforeCallRef.current) {
          setIncrementCall(true);
        }
        countBeforeCallRef.current = currentCount;
        requestAnimationFrame(() => {
          const el = textareaRef.current;
          if (el) {
            el.focus();
            const len = el.value.length;
            el.setSelectionRange(len, len);
          }
        });
      }

      if (state.pendingAiNote && state.pendingAiNote !== prevState.pendingAiNote) {
        applyPendingAiNote(state.pendingAiNote);
      }
    });

    return () => {
      if (timerId !== null) window.clearTimeout(timerId);
      unsubscribe();
    };
  }, [applyPendingAiNote]);

  const statusDropdownOptions = useMemo(() => {
    const options: string[] = [...STATUS_OPTIONS];
    if (statusValue && !options.includes(statusValue)) {
      options.push(statusValue);
    }
    return options;
  }, [statusValue]);

  const insertSnippet = useCallback((snippet: string) => {
    const el = textareaRef.current;
    if (!el) {
      setNoteValue((prev) => (prev.trim() ? `${prev.trimEnd()}\n${snippet} ` : `${snippet} `));
      return;
    }

    const start = el.selectionStart ?? el.value.length;
    const end = el.selectionEnd ?? el.value.length;
    const current = el.value;
    const before = current.slice(0, start);
    const after = current.slice(end);
    const needsLeadingSpace = before.length > 0 && !/[\s\n]$/.test(before);
    const insertion = `${needsLeadingSpace ? ' ' : ''}${snippet} `;
    const nextValue = `${before}${insertion}${after}`;
    setNoteValue(nextValue);

    requestAnimationFrame(() => {
      el.focus();
      const cursor = before.length + insertion.length;
      el.setSelectionRange(cursor, cursor);
    });
  }, []);

  const selectCalendarDate = (date: Date) => {
    const day = String(date.getDate()).padStart(2, '0');
    const month = String(date.getMonth() + 1).padStart(2, '0');
    insertSnippet(`Ngày hẹn: ${day}/${month}/${date.getFullYear()}`);
    setIsCalendarOpen(false);
  };

  const handleCalculatorKey = (key: string) => {
    if (key === 'C') {
      setCalculatorExpression('');
      setLastCalculatorExpression(null);
      return;
    }
    if (key === '⌫') {
      setCalculatorExpression((current) => current.slice(0, -1));
      setLastCalculatorExpression(null);
      return;
    }
    if (key === '=') {
      if (calculatorResult === null) return;
      setLastCalculatorExpression(calculatorExpression);
      setCalculatorExpression(formatCalculatorValue(calculatorResult));
      return;
    }
    if (key === '±') {
      const match = calculatorExpression.match(/(-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?%?)$/i);
      if (!match) return;
      const toggled = match[1].startsWith('-') ? match[1].slice(1) : `-${match[1]}`;
      setCalculatorExpression(`${calculatorExpression.slice(0, -match[1].length)}${toggled}`);
      setLastCalculatorExpression(null);
      return;
    }

    const operators = ['+', '-', '×', '÷'];
    if (lastCalculatorExpression) {
      if (operators.includes(key)) {
        setCalculatorExpression(`${calculatorExpression}${key}`);
      } else if (key === '%') {
        setCalculatorExpression(`${calculatorExpression}%`);
      } else if (key === '(') {
        setCalculatorExpression('(');
      } else {
        setCalculatorExpression(key === '.' ? '0.' : key);
      }
      setLastCalculatorExpression(null);
      return;
    }

    setCalculatorExpression((current) => {
      if (key === '(') {
        return current && /[\d)%]$/.test(current) ? `${current}×(` : `${current}(`;
      }
      if (key === ')') {
        const openCount = (current.match(/\(/g) ?? []).length;
        const closeCount = (current.match(/\)/g) ?? []).length;
        if (openCount <= closeCount || /[+\-×÷*/.(]$/.test(current)) return current;
        return `${current})`;
      }
      if (operators.includes(key)) {
        if (!current) return key === '-' ? '-' : current;
        return /[+\-×÷*/.]$/.test(current)
          ? `${current.slice(0, -1)}${key}`
          : `${current}${key}`;
      }
      if (key === '.') {
        const currentOperand = current.split(/[+\-×÷*/()]/).pop() ?? '';
        if (currentOperand.includes('.')) return current;
        return `${current}${currentOperand ? '' : '0'}.`;
      }
      if (key === '%') {
        if (!current || /[+\-×÷*/.(]$/.test(current) || current.endsWith('%')) return current;
        return `${current}%`;
      }
      return `${current}${key}`;
    });
  };

  const calendarMonthLabel = new Intl.DateTimeFormat('vi-VN', {
    month: 'long',
    year: 'numeric',
  }).format(calendarViewDate);
  const todayKey = `${new Date().getFullYear()}-${new Date().getMonth()}-${new Date().getDate()}`;

  const handleSave = useCallback(
    async (moveNext: boolean) => {
      if (isSaving) return;
      setIsSaving(true);
      setSaveFeedback(null);

      const leadRef =
        selectedLead.row_index !== undefined && selectedLead.row_index !== ''
          ? selectedLead.row_index
          : selectedLead.ID;

      const nextCallCount = incrementCall
        ? Number(selectedLead.So_Lan_Goi ?? 0) + 1
        : Number(selectedLead.So_Lan_Goi ?? 0);

      const shouldUpdateLastCall =
        incrementCall || statusValue !== 'Chưa gọi' || !selectedLead.Lan_Goi_Cuoi;

      const payload: Record<string, unknown> = {
        Trang_Thai_Goi: statusValue,
        Ghi_Chu_Chi_Tiet: noteValue,
        So_Lan_Goi: nextCallCount,
        increment_call_count: false,
      };
      if (shouldUpdateLastCall) {
        payload.Lan_Goi_Cuoi = formatNowDateTime();
      }

      try {
        const res = await patchLeadApi(leadRef, payload);
        updateLeadInStore(selectedLead.ID, res.lead);
        countBeforeCallRef.current = Number(res.lead.So_Lan_Goi ?? nextCallCount);
        setIncrementCall(false);
        setIsAiDraft(false);

        if (res.file || res.last_synced) {
          emitLeadsSyncMeta({
            file: res.file ?? '',
            lastSynced: res.last_synced ?? formatNowDateTime(),
          });
        }

        if (moveNext && leads.length > 0) {
          const currentIndex = leads.findIndex((l) => l.ID === selectedLead.ID);
          const nextLead =
            currentIndex >= 0 && currentIndex + 1 < leads.length
              ? leads[currentIndex + 1]
              : leads[0];
          if (nextLead && nextLead.ID !== selectedLead.ID) {
            setSelectedLead(nextLead);
          } else {
            setSaveFeedback({
              type: 'success',
              message: 'Đã lưu Excel (đây là khách cuối danh sách).',
            });
          }
          setCallSubTab('prep');
        } else {
          setSaveFeedback({
            type: 'success',
            message: 'Đã lưu & đồng bộ xuống file .xlsx.',
          });
        }
      } catch (err) {
        setSaveFeedback({
          type: 'error',
          message:
            err instanceof Error
              ? err.message
              : 'Lỗi không xác định khi lưu xuống file Excel.',
        });
      } finally {
        setIsSaving(false);
      }
    },
    [
      selectedLead,
      isSaving,
      incrementCall,
      statusValue,
      noteValue,
      leads,
      updateLeadInStore,
      setCallSubTab,
      setSelectedLead,
    ]
  );

  // Auto-dismiss success save toast after 3.5s
  useEffect(() => {
    if (!saveFeedback || saveFeedback.type !== 'success') return;
    const timer = window.setTimeout(() => setSaveFeedback(null), 3500);
    return () => window.clearTimeout(timer);
  }, [saveFeedback]);

  const isDirty = useMemo(() => {
    const savedStatus = String(selectedLead.Trang_Thai_Goi || 'Chưa gọi');
    const savedNote = String(selectedLead.Ghi_Chu_Chi_Tiet || '');
    return statusValue !== savedStatus || noteValue !== savedNote || incrementCall;
  }, [selectedLead.Trang_Thai_Goi, selectedLead.Ghi_Chu_Chi_Tiet, statusValue, noteValue, incrementCall]);

  // Ctrl + S (Save) & Alt + N (Save & Next) — active only in Copilot workspace
  const saveRef = useRef(handleSave);
  useEffect(() => {
    saveRef.current = handleSave;
  }, [handleSave]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (useUnifiedWorkspaceStore.getState().activeWorkspaceTab !== 'copilot') {
        return;
      }
      if (useTelesaleStore.getState().isSettingsOpen) {
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void saveRef.current(false);
      } else if (
        e.altKey &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.shiftKey &&
        (e.code === 'KeyN' || e.key.toLowerCase() === 'n')
      ) {
        e.preventDefault();
        void saveRef.current(true);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  return (
    <section className="panel-surface flex h-full min-h-0 flex-col rounded-xl border border-slate-800/90 p-3">
      {/* Header */}
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 text-sm font-semibold text-slate-100">
          <FileEdit className="h-4 w-4 shrink-0 text-emerald-400" />
          <span className="truncate">Ghi chú Khách hàng</span>
          {isDirty && (
            <span
              title="Có thay đổi chưa lưu xuống file Excel"
              className="inline-flex shrink-0 items-center gap-1 rounded-full border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-300"
            >
              <span className="h-1.5 w-1.5 rounded-full bg-amber-400" />
              Chưa lưu
            </span>
          )}
        </div>
        <span className="shrink-0 rounded border border-slate-700 bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-slate-300">
          {selectedLead.ID}
          {selectedLead.row_index ? ` • Row ${selectedLead.row_index}` : ''}
        </span>
      </div>

      {/* AI Draft Notification */}
      {isAiDraft && (
        <div className="mb-2 flex items-center gap-1.5 rounded-lg border border-violet-500/40 bg-violet-500/15 px-2.5 py-1 text-[11px] text-violet-200">
          <Sparkles className="h-3.5 w-3.5 shrink-0 text-violet-300" />
          <span>AI đã điền sẵn gợi ý — kiểm tra và bấm Lưu để ghi vào Excel.</span>
        </div>
      )}

      {/* Status + +1 Call Count */}
      <div className="mb-2 flex items-center gap-2">
        <div className="min-w-0 flex-1">
          <label className="mb-0.5 block text-[10px] font-medium uppercase tracking-wider text-slate-400">
            Trạng thái cuộc gọi
          </label>
          <select
            value={statusValue}
            onChange={(e) => setStatusValue(e.target.value)}
            className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs font-medium text-slate-100 focus:border-emerald-500 focus:outline-none"
          >
            {statusDropdownOptions.map((opt) => (
              <option key={opt} value={opt}>
                {opt}
              </option>
            ))}
          </select>
        </div>

        <label className="mt-4 flex shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-slate-700/80 bg-slate-950/80 px-2 py-1.5 text-[11px] text-slate-300 hover:border-slate-600">
          <input
            type="checkbox"
            checked={incrementCall}
            onChange={(e) => setIncrementCall(e.target.checked)}
            className="h-3.5 w-3.5 rounded border-slate-600 bg-slate-900 accent-emerald-500"
          />
          <span>+1 lần gọi</span>
        </label>
      </div>

      {/* Quick-Tags Bar */}
      <div className="mb-2">
        <div className="mb-1 flex items-center justify-between gap-2">
          <span className="text-[10px] font-medium uppercase tracking-wider text-slate-400">
            Mức độ tiềm năng
          </span>
          <span className="text-[9px] text-slate-500">Lưu cùng ghi chú</span>
        </div>
        <div className="grid grid-cols-3 gap-1" role="group" aria-label="Tự đánh nhãn khách hàng">
          {(['HOT', 'WARM', 'COLD'] as const).map((tier) => (
            <button
              key={tier}
              type="button"
              aria-pressed={manualLeadTier === tier}
              title={manualLeadTier === tier ? 'Bấm lần nữa để bỏ nhãn' : `Đánh nhãn ${tier}`}
              onClick={() =>
                setNoteValue((prev) =>
                  setManualLeadTier(prev, manualLeadTier === tier ? null : tier)
                )
              }
              className="lead-temperature-option rounded-md border px-2 py-1 text-[10px] font-semibold tracking-wide transition"
              data-tier={tier.toLowerCase()}
              data-selected={manualLeadTier === tier}
            >
              {tier}
            </button>
          ))}
        </div>
      </div>

      {/* Quick-Tags Bar */}
      <div className="mb-2">
        <div className="mb-1 flex items-center justify-between">
          <span className="text-[10px] font-medium uppercase tracking-wider text-slate-400">
            Quick-Tags (1 click)
          </span>
          <button
            type="button"
            onClick={() => insertSnippet(formatNoteTimestamp())}
            className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-800 px-1.5 py-0.5 text-[10px] font-medium text-sky-300 transition hover:border-sky-500/60 hover:bg-slate-700"
            title="Chèn thời gian hiện tại [DD/MM HH:mm] để giữ lịch sử gọi trước"
          >
            <Clock className="h-2.5 w-2.5" />
            <span>[DD/MM HH:mm]</span>
          </button>
        </div>
        <div className="flex flex-wrap gap-1">
          {QUICK_TAGS.map((tag) => (
            <button
              key={tag}
              type="button"
              onClick={() => insertSnippet(tag)}
              className="rounded border border-slate-700/80 bg-slate-800/80 px-1.5 py-0.5 text-[10px] font-medium text-slate-200 transition hover:border-emerald-500/50 hover:bg-emerald-500/15 hover:text-emerald-200"
            >
              {tag}
            </button>
          ))}
        </div>
      </div>

      {/* Specific Customer Note Textarea */}
      <div className="flex min-h-0 flex-1 gap-2">
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          <textarea
            ref={textareaRef}
            value={noteValue}
            onChange={(e) => setNoteValue(e.target.value)}
            placeholder="Ghi chú chi tiết nhu cầu, nỗi đau, lịch hẹn của khách hàng..."
            className="min-h-[88px] flex-1 resize-none rounded-lg border border-slate-700 bg-slate-950/90 p-2.5 text-xs leading-relaxed text-slate-100 placeholder-slate-500 focus:border-emerald-500 focus:outline-none"
          />
        </div>

        <div className="relative flex w-8 shrink-0 flex-col gap-1">
          <button
            type="button"
            onClick={() => {
              setIsCalculatorOpen(false);
              setIsCalendarOpen((open) => !open);
            }}
            aria-label="Mở lịch hẹn"
            aria-expanded={isCalendarOpen}
            aria-controls="note-appointment-calendar"
            title="Chọn ngày hẹn để chèn vào ghi chú"
            className="note-utility-button inline-flex h-8 w-8 items-center justify-center rounded-lg border transition"
          >
            <CalendarDays className="h-4 w-4" />
          </button>

          {isCalendarOpen && (
            <div
              id="note-appointment-calendar"
              role="dialog"
              aria-label="Lịch hẹn"
              className="note-calendar-popover absolute right-full top-0 z-40 mr-2 w-60 rounded-xl border p-3 shadow-xl"
            >
              <div className="mb-2 flex items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() => setCalendarViewDate((current) => new Date(current.getFullYear(), current.getMonth() - 1, 1))}
                  aria-label="Tháng trước"
                  className="note-calendar-nav inline-flex h-7 w-7 items-center justify-center rounded-md"
                >
                  <ChevronLeft className="h-4 w-4" />
                </button>
                <span className="note-calendar-month text-xs font-semibold capitalize">{calendarMonthLabel}</span>
                <button
                  type="button"
                  onClick={() => setCalendarViewDate((current) => new Date(current.getFullYear(), current.getMonth() + 1, 1))}
                  aria-label="Tháng sau"
                  className="note-calendar-nav inline-flex h-7 w-7 items-center justify-center rounded-md"
                >
                  <ChevronRight className="h-4 w-4" />
                </button>
              </div>
              <div className="mb-1 grid grid-cols-7 text-center text-[9px] font-semibold uppercase">
                {['T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'CN'].map((day) => (
                  <span key={day} className="note-calendar-weekday py-1">{day}</span>
                ))}
              </div>
              <div className="grid grid-cols-7 gap-0.5">
                {calendarDays.map((date) => {
                  const dateKey = `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
                  const isCurrentMonth = date.getMonth() === calendarViewDate.getMonth();
                  const isToday = dateKey === todayKey;
                  return (
                    <button
                      key={dateKey}
                      type="button"
                      onClick={() => selectCalendarDate(date)}
                      aria-label={`Chọn ngày ${date.getDate()} tháng ${date.getMonth() + 1} năm ${date.getFullYear()}`}
                      aria-current={isToday ? 'date' : undefined}
                      className="note-calendar-day h-7 rounded-md text-[11px] transition"
                      data-current-month={isCurrentMonth}
                      data-today={isToday}
                    >
                      {date.getDate()}
                    </button>
                  );
                })}
              </div>
              <div className="mt-2 flex items-center justify-between border-t pt-2">
                <button
                  type="button"
                  onClick={() => {
                    const today = new Date();
                    setCalendarViewDate(today);
                    selectCalendarDate(today);
                  }}
                  className="note-calendar-today rounded-md px-2 py-1 text-[10px] font-semibold"
                >
                  Hôm nay
                </button>
                <button
                  type="button"
                  onClick={() => setIsCalendarOpen(false)}
                  className="note-calendar-close rounded-md px-2 py-1 text-[10px] font-medium"
                >
                  Đóng
                </button>
              </div>
            </div>
          )}

          <button
            type="button"
            aria-label="Mở máy tính nhanh"
            aria-expanded={isCalculatorOpen}
            aria-controls="note-quick-calculator"
            title="Máy tính nhanh"
            onClick={() => {
              setIsCalendarOpen(false);
              setIsCalculatorOpen((open) => !open);
            }}
            className="note-utility-button inline-flex h-8 w-8 items-center justify-center rounded-lg border transition"
          >
            <Calculator className="h-4 w-4" />
          </button>

          {isCalculatorOpen && (
            <div
              id="note-quick-calculator"
              role="dialog"
              aria-label="Máy tính nhanh"
              className="note-calculator-popover absolute right-full top-0 z-30 mr-2 w-60 rounded-xl border p-3 shadow-xl"
            >
              <div className="mb-2 flex items-center justify-between">
                <span className="text-xs font-semibold">Máy tính nhanh</span>
                <button
                  type="button"
                  onClick={() => setIsCalculatorOpen(false)}
                  aria-label="Đóng máy tính"
                  className="note-calculator-close inline-flex h-6 w-6 items-center justify-center rounded-md"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
              <input
                type="text"
                inputMode="decimal"
                value={calculatorExpression}
                onChange={(event) => {
                  setCalculatorExpression(event.target.value.replace(/,/g, '.').replace(/[^\d.eE()+\-*/%×÷\s]/g, ''));
                  setLastCalculatorExpression(null);
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    handleCalculatorKey('=');
                  } else if (event.key === 'Escape') {
                    setIsCalculatorOpen(false);
                  }
                }}
                aria-label="Biểu thức máy tính"
                placeholder="Nhập phép tính"
                className="note-calculator-expression mb-2 w-full rounded-md border px-2.5 py-2 text-right text-base font-semibold"
              />
              <div className="note-calculator-result mb-2 flex min-h-9 items-center justify-end rounded-md px-2.5 py-1.5 text-sm font-semibold" aria-live="polite">
                {calculatorResult !== null
                  ? calculatorResult.toLocaleString('vi-VN', { maximumFractionDigits: 8 })
                  : calculatorDivisionByZero
                    ? 'Không thể chia cho 0'
                    : calculatorExpression
                      ? 'Phép tính chưa hoàn chỉnh'
                      : 'Kết quả sẽ hiển thị ở đây'}
              </div>
              <div className="grid grid-cols-5 gap-1">
                {[
                  { key: 'C', kind: 'utility' }, { key: '⌫', kind: 'utility' }, { key: '(', kind: 'utility' }, { key: ')', kind: 'utility' }, { key: '÷', kind: 'operator' },
                  { key: '7', kind: 'number' }, { key: '8', kind: 'number' }, { key: '9', kind: 'number' }, { key: '%', kind: 'operator' }, { key: '×', kind: 'operator' },
                  { key: '4', kind: 'number' }, { key: '5', kind: 'number' }, { key: '6', kind: 'number' }, { key: '±', kind: 'utility' }, { key: '-', kind: 'operator' },
                  { key: '1', kind: 'number' }, { key: '2', kind: 'number' }, { key: '3', kind: 'number' }, { key: '0', kind: 'number' }, { key: '+', kind: 'operator' },
                  { key: '.', kind: 'number' }, { key: '=', kind: 'equals' },
                ].map(({ key, kind }) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => handleCalculatorKey(key)}
                    aria-label={key === '⌫' ? 'Xóa ký tự cuối' : key === '±' ? 'Đổi dấu' : key}
                    className="note-calculator-key h-8 rounded-md border text-xs font-semibold transition"
                    data-kind={kind}
                  >
                    {key === '-' ? '−' : key}
                  </button>
                ))}
              </div>
              <button
                type="button"
                disabled={calculatorResult === null}
                onClick={() => {
                  if (calculatorResult === null) return;
                  const formattedResult = calculatorResult.toLocaleString('vi-VN', {
                    maximumFractionDigits: 8,
                  });
                  const expressionToInsert = lastCalculatorExpression ?? calculatorExpression;
                  insertSnippet(`${expressionToInsert} = ${formattedResult}`);
                  setIsCalculatorOpen(false);
                }}
                className="note-calculator-insert mt-2 w-full rounded-md border px-2 py-1.5 text-xs font-semibold disabled:cursor-not-allowed disabled:opacity-50"
              >
                Chèn kết quả vào ghi chú
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Save Feedback (423 Lock warning or Success) */}
      {saveFeedback && (
        <div
          className={`mt-2 flex items-start gap-1.5 rounded-lg border px-2.5 py-1.5 text-[11px] ${
            saveFeedback.type === 'success'
              ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-200'
              : 'border-rose-500/50 bg-rose-500/15 text-rose-200'
          }`}
        >
          {saveFeedback.type === 'success' ? (
            <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-400" />
          ) : (
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" />
          )}
          <span className="leading-snug">{saveFeedback.message}</span>
        </div>
      )}

      {/* Action Buttons */}
      <div className="mt-2 grid w-full min-w-0 grid-cols-2 gap-2">
        <button
          type="button"
          onClick={() => void handleSave(false)}
          disabled={isSaving}
          title="Lưu & Đồng bộ XLSX (Ctrl + S)"
          className="inline-flex min-w-0 items-center justify-center gap-1 truncate whitespace-nowrap rounded-lg bg-emerald-700 px-3 py-1.5 text-sm font-semibold text-white transition hover:bg-emerald-600 disabled:opacity-50"
        >
          <Save className="h-3.5 w-3.5" />
          <span className="min-w-0 truncate">{isSaving ? 'Đang lưu...' : 'Lưu'}</span>
          <kbd className="shrink-0 rounded bg-emerald-700/80 px-1 py-0.5 text-[9px] font-normal text-emerald-100">(Ctrl+S)</kbd>
        </button>

        <button
          type="button"
          onClick={() => void handleSave(true)}
          disabled={isSaving || leads.length <= 1}
          title="Lưu khách hiện tại và chuyển sang khách tiếp theo (Phím tắt: Alt + N)"
          className="inline-flex min-w-0 items-center justify-center gap-1 truncate whitespace-nowrap rounded-lg border border-blue-700 bg-blue-50 px-3 py-1.5 text-sm font-semibold text-blue-800 transition hover:bg-blue-100 disabled:opacity-40 dark:border-sky-500/40 dark:bg-sky-500/15 dark:text-sky-100 dark:hover:bg-sky-500/25"
        >
          <span className="min-w-0 truncate">Lưu &amp; Tiếp</span>
          <kbd className="shrink-0 rounded bg-sky-500/20 px-1 py-0.5 font-mono text-[9px] font-normal text-sky-200">(Alt+N)</kbd>
          <ArrowRight className="h-3.5 w-3.5" />
        </button>
      </div>
    </section>
  );
}

export function CustomerNotePanel() {
  const leads = useTelesaleStore((s) => s.leads);
  const selectedLead = useTelesaleStore((s) => s.selectedLead);
  const setSelectedLead = useTelesaleStore((s) => s.setSelectedLead);
  const updateLeadInStore = useTelesaleStore((s) => s.updateLeadInStore);

  if (!selectedLead) {
    return (
      <section className="panel-surface flex h-full min-h-0 flex-col rounded-xl border border-slate-800/90 p-3">
        <div className="mb-2 flex items-center gap-2 text-sm font-semibold text-slate-200">
          <FileEdit className="h-4 w-4 text-emerald-400" />
          <span>Ghi chú Khách hàng</span>
        </div>
        <div className="flex flex-1 items-center justify-center rounded-lg border border-dashed border-slate-800 bg-slate-950/40 p-4 text-center text-xs text-slate-500">
          Chọn một khách hàng ở cột bên trái để cập nhật trạng thái và ghi chú.
        </div>
      </section>
    );
  }

  return (
    <CustomerNoteForm
      key={`${selectedLead.ID}_${String(selectedLead.row_index ?? '')}`}
      selectedLead={selectedLead}
      leads={leads}
      setSelectedLead={setSelectedLead}
      updateLeadInStore={updateLeadInStore}
    />
  );
}
