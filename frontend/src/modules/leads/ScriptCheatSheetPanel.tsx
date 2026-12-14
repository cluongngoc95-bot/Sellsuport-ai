import {
  BookOpen,
  Briefcase,
  Building2,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Edit3,
  Layers,
  Loader2,
  RotateCcw,
  Save,
  ScrollText,
  Sparkles,
  Tag,
  Wand2,
  X,
} from 'lucide-react';
import { Fragment, useEffect, useMemo, useState } from 'react';
import { useTelesaleStore } from '../../store/useTelesaleStore';
import { useUnifiedWorkspaceStore } from '../../store/useUnifiedWorkspaceStore';
import { runSmartScriptApi } from '../ai/aiConfig';
import { interpolateScriptSegments } from './leadsUtils';

interface ScriptTemplate {
  id: string;
  label: string;
  content: string;
}

const SCRIPT_STORAGE_KEY = 'telesale_copilot_script_templates_v1';
const SCRIPT_FONT_STORAGE_KEY = 'telesale_copilot_script_font_size_v1';
const SCRIPT_FONT_CLASSES = [
  'text-[14px] leading-relaxed',
  'text-[15.5px] leading-relaxed',
  'text-[17.5px] leading-relaxed',
] as const;

function loadFontSizeIndex(): number {
  try {
    const raw = localStorage.getItem(SCRIPT_FONT_STORAGE_KEY);
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed >= 0 && parsed < SCRIPT_FONT_CLASSES.length) {
      return parsed;
    }
  } catch {
    // Ignore storage errors
  }
  return 1;
}

const DEFAULT_TEMPLATES: ScriptTemplate[] = [
  {
    id: 'cold',
    label: 'Mở đầu lạnh',
    content:
      'Dạ em chào {{Danh_Xung}} {{Ten_Khach}}, em gọi cho {{Danh_Xung}} từ giải pháp AI Telesale Copilot ạ.\n\nEm có theo dõi thông tin bên {{Cong_Ty}} trong mảng {{Nganh_Nghe}}, thấy mình đang có kế hoạch {{Diem_Cham_Hook}}.\n\nBên em hiện hỗ trợ các {{Chuc_Vu}} tự động hóa nhắc lịch và nâng tỷ lệ chốt hẹn thêm 25% mà không cần đổi file Excel đang dùng. {{Danh_Xung}} cho em xin 1 phút chia sẻ nhanh nhé?',
  },
  {
    id: 'followup',
    label: 'Gọi lại',
    content:
      'Dạ em chào {{Danh_Xung}} {{Ten_Khach}}, em là bên AI Telesale Copilot trước có trao đổi với {{Danh_Xung}} ở {{Cong_Ty}} đây ạ.\n\nHôm nay em gọi lại đúng hẹn để cập nhật phần giải pháp hỗ trợ {{Diem_Cham_Hook}} như đã trao đổi lần trước.\n\nKhông biết khung giờ này {{Danh_Xung}} đã tiện trao đổi 3 phút về cách triển khai thực tế bên {{Cong_Ty}} chưa ạ?',
  },
  {
    id: 'followup_doc',
    label: 'Gửi tài liệu',
    content:
      'Dạ vâng, em hiểu {{Danh_Xung}} {{Ten_Khach}} đang bận xử lý công việc tại {{Cong_Ty}}.\n\nĐể không làm mất thời gian của {{Danh_Xung}}, em xin phép gửi trước tài liệu và case study ngành {{Nganh_Nghe}} liên quan trực tiếp đến {{Diem_Cham_Hook}} qua email nhé.\n\nLúc nào rảnh {{Danh_Xung}} xem qua, chiều mai em liên hệ lại xin ý kiến {{Danh_Xung}} ạ!',
  },
];

const CORE_COLUMNS = new Set([
  'Danh_Xung',
  'Ten_Khach',
  'Chuc_Vu',
  'Cong_Ty',
  'Nganh_Nghe',
  'Diem_Cham_Hook',
  'row_index',
]);

function loadTemplatesFromStorage(): ScriptTemplate[] {
  try {
    const raw = localStorage.getItem(SCRIPT_STORAGE_KEY);
    if (!raw) return DEFAULT_TEMPLATES;
    const parsed = JSON.parse(raw) as ScriptTemplate[];
    if (!Array.isArray(parsed) || parsed.length === 0) return DEFAULT_TEMPLATES;
    return parsed;
  } catch {
    return DEFAULT_TEMPLATES;
  }
}

function saveTemplatesToStorage(templates: ScriptTemplate[]): void {
  try {
    localStorage.setItem(SCRIPT_STORAGE_KEY, JSON.stringify(templates));
  } catch {
    // Ignore storage quota errors
  }
}

export function ScriptCheatSheetPanel() {
  const selectedLead = useTelesaleStore((s) => s.selectedLead);
  const headers = useTelesaleStore((s) => s.headers);
  const productContext = useTelesaleStore((s) => s.settings.productContext);
  const geminiApiKey = useTelesaleStore((s) => s.settings.geminiApiKey);
  const contextStats = useUnifiedWorkspaceStore((s) => s.contextStats);
  const setActiveWorkspaceTab = useUnifiedWorkspaceStore((s) => s.setActiveWorkspaceTab);

  const [templates, setTemplates] = useState<ScriptTemplate[]>(loadTemplatesFromStorage);
  const [activeTabId, setActiveTabId] = useState<string>('cold');
  const [isEditing, setIsEditing] = useState<boolean>(false);
  const [draftContent, setDraftContent] = useState<string>('');
  const [showExtraFields, setShowExtraFields] = useState<boolean>(false);
  const [fontSizeIdx, setFontSizeIdx] = useState<number>(loadFontSizeIndex);
  const [copiedScript, setCopiedScript] = useState<boolean>(false);
  const [copiedSdt, setCopiedSdt] = useState<boolean>(false);
  const [isGeneratingAi, setIsGeneratingAi] = useState<boolean>(false);
  const [aiError, setAiError] = useState<string | null>(null);
  const [aiScriptResult, setAiScriptResult] = useState<{
    leadId: string;
    scenario: string;
    script: string;
    keyAngle: string;
    provider?: string | null;
  } | null>(null);

  useEffect(() => {
    const onApplyContextScript = (event: Event) => {
      const detail = (
        event as CustomEvent<{ title?: string; content?: string }>
      ).detail;
      if (!detail?.content && !detail?.title) return;
      const customContent = detail.content?.trim() || detail.title?.trim() || '';
      setTemplates((prev) => {
        const exists = prev.some((t) => t.id === 'context_custom');
        const nextList = exists
          ? prev.map((t) =>
              t.id === 'context_custom'
                ? { ...t, label: 'Từ Bối cảnh', content: customContent }
                : t
            )
          : [
              ...prev,
              {
                id: 'context_custom',
                label: 'Từ Bối cảnh',
                content: customContent,
              },
            ];
        saveTemplatesToStorage(nextList);
        return nextList;
      });
      setActiveTabId('context_custom');
      setIsEditing(false);
    };
    window.addEventListener('telesale:apply-context-script', onApplyContextScript);
    return () =>
      window.removeEventListener('telesale:apply-context-script', onApplyContextScript);
  }, []);

  const activeTemplate = useMemo(
    () => templates.find((t) => t.id === activeTabId) ?? templates[0],
    [templates, activeTabId]
  );

  const extraEntries = useMemo(() => {
    if (!selectedLead) return [];
    const orderedKeys =
      headers.length > 0
        ? [
            ...headers,
            ...Object.keys(selectedLead).filter((k) => !headers.includes(k)),
          ]
        : Object.keys(selectedLead);

    return orderedKeys
      .filter((key) => !CORE_COLUMNS.has(key))
      .map((key) => ({
        key,
        value: selectedLead[key],
      }));
  }, [selectedLead, headers]);

  const availableVariables = useMemo(() => {
    const base = [
      'Danh_Xung',
      'Ten_Khach',
      'Chuc_Vu',
      'Cong_Ty',
      'Nganh_Nghe',
      'Diem_Cham_Hook',
      'SDT',
    ];
    const extras = headers.filter((h) => !base.includes(h));
    return [...base, ...extras];
  }, [headers]);

  const renderInterpolatedScript = (content: string) => {
    const segments = interpolateScriptSegments(content, selectedLead);
    return segments.map((seg, idx) => {
      if (seg.type === 'text') {
        return <Fragment key={idx}>{seg.content}</Fragment>;
      }
      if (seg.type === 'fallback') {
        return (
          <span
            key={idx}
            className="script-value-fallback mx-0.5 inline-block rounded border border-dashed border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 text-xs font-medium text-amber-300/80"
          >
            {seg.content}
          </span>
        );
      }
      return (
        <mark
          key={idx}
          className="script-value-highlight mx-0.5 inline-block rounded border border-amber-400/40 bg-amber-400/20 px-1.5 py-0.5 font-semibold text-amber-200"
        >
          {seg.content}
        </mark>
      );
    });
  };

  const handleStartEdit = () => {
    setDraftContent(activeTemplate.content);
    setIsEditing(true);
  };

  const handleSaveTemplate = () => {
    const updated = templates.map((t) =>
      t.id === activeTemplate.id ? { ...t, content: draftContent } : t
    );
    setTemplates(updated);
    saveTemplatesToStorage(updated);
    setIsEditing(false);
  };

  const handleResetTemplate = () => {
    const defaultMatch = DEFAULT_TEMPLATES.find((t) => t.id === activeTemplate.id);
    if (!defaultMatch) return;
    const updated = templates.map((t) =>
      t.id === activeTemplate.id ? { ...t, content: defaultMatch.content } : t
    );
    setTemplates(updated);
    saveTemplatesToStorage(updated);
    setDraftContent(defaultMatch.content);
    setIsEditing(false);
  };

  const insertVariableTag = (varName: string) => {
    setDraftContent((prev) => `${prev}${prev.endsWith(' ') || prev === '' ? '' : ' '}{{${varName}}}`);
  };

  const handleGenerateAiScript = async () => {
    if (!selectedLead || isGeneratingAi) return;
    setIsGeneratingAi(true);
    setAiError(null);
    setIsEditing(false);
    try {
      const res = await runSmartScriptApi({
        leadInfo: selectedLead,
        scenario: activeTabId,
        productContext,
        geminiApiKey,
      });
      setAiScriptResult({
        leadId: selectedLead.ID,
        scenario: activeTabId,
        script: res.script,
        keyAngle: res.key_angle,
        provider: res.provider_used,
      });
    } catch (err) {
      setAiError(err instanceof Error ? err.message : 'Không thể tạo kịch bản AI.');
    } finally {
      setIsGeneratingAi(false);
    }
  };

  const activeAiScript =
    selectedLead &&
    aiScriptResult &&
    aiScriptResult.leadId === selectedLead.ID &&
    aiScriptResult.scenario === activeTabId
      ? aiScriptResult
      : null;

  const updateFontSizeIdx = (delta: number) => {
    setFontSizeIdx((prev) => {
      const next = Math.max(0, Math.min(SCRIPT_FONT_CLASSES.length - 1, prev + delta));
      try {
        localStorage.setItem(SCRIPT_FONT_STORAGE_KEY, String(next));
      } catch {
        // Ignore storage errors
      }
      return next;
    });
  };

  const handleCopyScript = async () => {
    const text = activeAiScript
      ? activeAiScript.script
      : interpolateScriptSegments(activeTemplate.content, selectedLead)
          .map((seg) => seg.content)
          .join('');
    if (!text.trim()) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedScript(true);
      window.setTimeout(() => setCopiedScript(false), 1800);
    } catch {
      // Ignore clipboard errors
    }
  };

  const handleCopySdt = async () => {
    const phone = String(selectedLead?.SDT ?? '').trim();
    if (!phone) return;
    try {
      await navigator.clipboard.writeText(phone);
      setCopiedSdt(true);
      window.setTimeout(() => setCopiedSdt(false), 1800);
    } catch {
      // Ignore clipboard errors
    }
  };

  const scriptFontClass = SCRIPT_FONT_CLASSES[fontSizeIdx];

  return (
    <section className="panel-surface flex h-full min-h-0 flex-col gap-3 rounded-xl border border-slate-800/90 p-3.5">
      {/* KHỐI 1: THẺ THÔNG TIN CỐT LÕI (CHEAT-SHEET 0.5s) */}
      <div className="shrink-0 rounded-xl border border-slate-800 bg-slate-950/90 p-3.5 shadow-inner">
        <div className="mb-2 flex items-center justify-between">
          <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-sky-400">
            <Sparkles className="h-3.5 w-3.5" />
            <span>Cheat-Sheet Khách Hàng</span>
          </div>
          {selectedLead && (
            <button
              type="button"
              onClick={() => void handleCopySdt()}
              disabled={!selectedLead.SDT}
              title="Bấm để copy số điện thoại"
              className="inline-flex items-center gap-1 rounded bg-slate-800 px-2 py-0.5 font-mono text-[11px] font-semibold text-slate-200 transition hover:bg-slate-700 hover:text-sky-200 disabled:pointer-events-none"
            >
              <span>{selectedLead.SDT || 'Không có SĐT'}</span>
              {selectedLead.SDT &&
                (copiedSdt ? (
                  <Check className="h-3 w-3 text-emerald-400" />
                ) : (
                  <Copy className="h-3 w-3 text-slate-400" />
                ))}
            </button>
          )}
        </div>

        {!selectedLead ? (
          <div className="py-4 text-center text-xs text-slate-500">
            Chọn khách hàng ở danh sách bên trái để hiển thị thông tin cốt lõi.
          </div>
        ) : (
          <div className="space-y-2.5">
            {/* Tên lớn độ tương phản cao */}
            <div>
              <h2 className="text-xl font-extrabold leading-tight tracking-tight text-white">
                {selectedLead.Danh_Xung ? `${selectedLead.Danh_Xung} ` : ''}
                {selectedLead.Ten_Khach || '(Chưa rõ tên)'}
              </h2>
              <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs">
                {selectedLead.Chuc_Vu && (
                  <span className="inline-flex items-center gap-1 rounded-md border border-sky-500/30 bg-sky-500/15 px-2 py-0.5 font-semibold text-sky-200">
                    <Briefcase className="h-3 w-3 text-sky-400" />
                    {selectedLead.Chuc_Vu}
                  </span>
                )}
                {selectedLead.Cong_Ty && (
                  <span className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-800 px-2 py-0.5 font-semibold text-slate-100">
                    <Building2 className="h-3 w-3 text-slate-400" />
                    {selectedLead.Cong_Ty}
                  </span>
                )}
                {selectedLead.Nganh_Nghe && (
                  <span className="inline-flex items-center gap-1 rounded-md border border-indigo-500/30 bg-indigo-500/15 px-2 py-0.5 font-medium text-indigo-200">
                    <Layers className="h-3 w-3 text-indigo-400" />
                    {selectedLead.Nganh_Nghe}
                  </span>
                )}
              </div>
            </div>

            {/* Hộp Highlight Điểm Chạm / Hook */}
            <div className="script-hook-card rounded-lg border border-amber-400/50 bg-gradient-to-r from-amber-500/15 via-amber-500/10 to-orange-500/10 px-3 py-2">
              <div className="mb-0.5 flex items-center gap-1 text-[10px] font-bold uppercase tracking-wider text-amber-300">
                <Tag className="h-3 w-3" />
                <span>Điểm chạm / Hook bắt chuyện</span>
              </div>
              <p className="text-sm font-semibold leading-snug text-amber-100">
                {selectedLead.Diem_Cham_Hook || 'Chưa có thông tin điểm chạm'}
              </p>
            </div>

            {/* Bảng thu gọn các cột phụ động trong Excel */}
            {extraEntries.length > 0 && (
              <div className="rounded-lg border border-slate-800 bg-slate-900/70">
                <button
                  type="button"
                  onClick={() => setShowExtraFields((prev) => !prev)}
                  className="flex w-full items-center justify-between px-2.5 py-1.5 text-[11px] font-medium text-slate-300 transition hover:text-white"
                >
                  <span>
                    Thông tin cột phụ từ Excel ({extraEntries.length} cột)
                  </span>
                  {showExtraFields ? (
                    <ChevronUp className="h-3.5 w-3.5 text-slate-400" />
                  ) : (
                    <ChevronDown className="h-3.5 w-3.5 text-slate-400" />
                  )}
                </button>
                {showExtraFields && (
                  <div className="max-h-36 overflow-y-auto border-t border-slate-800 px-2.5 py-1.5">
                    <dl className="grid grid-cols-1 gap-1 text-[11px]">
                      {extraEntries.map(({ key, value }) => (
                        <div
                          key={key}
                          className="flex items-start justify-between gap-2 border-b border-slate-800/60 py-0.5 last:border-b-0"
                        >
                          <dt className="shrink-0 font-mono text-slate-400">{key}</dt>
                          <dd className="text-right font-medium text-slate-200 break-words">
                            {value !== undefined && value !== '' ? String(value) : '—'}
                          </dd>
                        </div>
                      ))}
                    </dl>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* KHỐI 2: KỊCH BẢN CÁ NHÂN HÓA ĐỘNG */}
      <div className="flex min-h-0 flex-1 flex-col rounded-xl border border-slate-800 bg-slate-950/60 p-3">
        {/* Header & Template Switcher */}
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-amber-400">
            <ScrollText className="h-3.5 w-3.5" />
            <span>Kịch bản cá nhân hóa</span>
          </div>

          <div className="flex items-center gap-1">
            {isEditing ? (
              <>
                <button
                  type="button"
                  onClick={handleResetTemplate}
                  title="Khôi phục mẫu kịch bản mặc định"
                  className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-800 px-2 py-1 text-[11px] font-medium text-slate-300 hover:bg-slate-700"
                >
                  <RotateCcw className="h-3 w-3" />
                  <span>Mặc định</span>
                </button>
                <button
                  type="button"
                  onClick={handleSaveTemplate}
                  className="inline-flex items-center gap-1 rounded-md bg-emerald-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-emerald-500"
                >
                  <Save className="h-3 w-3" />
                  <span>Lưu mẫu</span>
                </button>
              </>
            ) : (
              <>
                <div
                  className="inline-flex items-center rounded-md border border-slate-700/80 bg-slate-900 p-0.5"
                  title="Tăng/giảm cỡ chữ kịch bản dễ đọc khi gọi"
                >
                  <button
                    type="button"
                    onClick={() => updateFontSizeIdx(-1)}
                    disabled={fontSizeIdx === 0}
                    className="rounded px-1.5 py-0.5 text-[10px] font-bold text-slate-300 hover:bg-slate-800 hover:text-white disabled:opacity-35"
                  >
                    A-
                  </button>
                  <button
                    type="button"
                    onClick={() => updateFontSizeIdx(1)}
                    disabled={fontSizeIdx === SCRIPT_FONT_CLASSES.length - 1}
                    className="rounded px-1.5 py-0.5 text-[10px] font-bold text-slate-300 hover:bg-slate-800 hover:text-white disabled:opacity-35"
                  >
                    A+
                  </button>
                </div>
                <button
                  type="button"
                  onClick={() => void handleCopyScript()}
                  disabled={!selectedLead}
                  title="Copy toàn bộ nội dung kịch bản đã điền thông tin"
                  className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-800 px-2 py-1 text-[11px] font-medium text-slate-200 transition hover:border-sky-500/50 hover:bg-slate-700 disabled:opacity-45"
                >
                  {copiedScript ? (
                    <Check className="h-3 w-3 text-emerald-400" />
                  ) : (
                    <Copy className="h-3 w-3 text-slate-400" />
                  )}
                  <span className="hidden sm:inline">{copiedScript ? 'Đã copy' : 'Copy'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setActiveWorkspaceTab('context')}
                  title="Mở tab Dữ liệu bối cảnh để AI hiểu rõ ưu đãi & kịch bản hơn"
                  className="inline-flex items-center gap-1 rounded-md border border-sky-500/35 bg-sky-500/10 px-1.5 py-1 text-[10px] font-semibold text-sky-300 transition hover:bg-sky-500/20"
                >
                  <BookOpen className="h-3 w-3" />
                  <span>{contextStats?.enabled_count ?? 0}</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleGenerateAiScript()}
                  disabled={!selectedLead || isGeneratingAi}
                  title="Dùng Groq / Gemini AI viết kịch bản riêng cho khách hàng này"
                  className="inline-flex items-center gap-1 rounded-md border border-indigo-500/40 bg-indigo-500/15 px-2 py-1 text-[11px] font-semibold text-indigo-200 transition hover:bg-indigo-500/25 disabled:opacity-45"
                >
                  {isGeneratingAi ? (
                    <Loader2 className="h-3 w-3 animate-spin text-indigo-300" />
                  ) : (
                    <Wand2 className="h-3 w-3 text-indigo-300" />
                  )}
                  <span>{isGeneratingAi ? 'Đang viết...' : 'AI Viết riêng'}</span>
                </button>
                <button
                  type="button"
                  onClick={handleStartEdit}
                  className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-800 px-2 py-1 text-[11px] font-medium text-slate-200 transition hover:border-amber-500/50 hover:bg-slate-700"
                >
                  <Edit3 className="h-3 w-3 text-amber-400" />
                  <span>Sửa mẫu</span>
                </button>
              </>
            )}
          </div>
        </div>

        {/* Script Mode Tabs */}
        <div className="mb-2.5 flex gap-1.5">
          {templates.map((tpl) => {
            const isActive = tpl.id === activeTemplate.id;
            return (
              <button
                key={tpl.id}
                type="button"
                onClick={() => {
                  setActiveTabId(tpl.id);
                  if (isEditing) {
                    setDraftContent(tpl.content);
                  }
                }}
                className={`flex-1 rounded-lg px-2.5 py-1.5 text-xs font-semibold transition ${
                  isActive
                    ? 'bg-slate-200 text-slate-700 ring-1 ring-slate-300'
                    : 'bg-slate-800/80 text-slate-400 hover:bg-slate-800 hover:text-slate-200'
                }`}
                data-active={isActive}
              >
                {tpl.label}
              </button>
            );
          })}
        </div>

        {aiError && (
          <div className="mb-2 rounded-lg border border-rose-500/40 bg-rose-500/10 px-2.5 py-1.5 text-[11px] text-rose-200">
            {aiError}
          </div>
        )}

        {/* Script Body or Editor */}
        {isEditing ? (
          <div className="flex min-h-0 flex-1 flex-col gap-2">
            <div className="flex flex-wrap items-center gap-1">
              <span className="text-[10px] font-medium text-slate-400">Chèn biến:</span>
              {availableVariables.map((v) => (
                <button
                  key={v}
                  type="button"
                  onClick={() => insertVariableTag(v)}
                  className="rounded border border-slate-700 bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-amber-300 hover:border-amber-500/50 hover:bg-slate-700"
                >
                  {`{{${v}}}`}
                </button>
              ))}
            </div>
            <textarea
              value={draftContent}
              onChange={(e) => setDraftContent(e.target.value)}
              className="min-h-0 flex-1 resize-none rounded-lg border border-amber-500/40 bg-slate-950 p-3 font-sans text-sm leading-relaxed text-slate-100 focus:border-amber-400 focus:outline-none"
              placeholder="Nhập mẫu kịch bản sử dụng {{Ten_Cot}}..."
            />
          </div>
        ) : activeAiScript ? (
          <div className="min-h-0 flex-1 overflow-y-auto rounded-lg border border-indigo-500/40 bg-indigo-950/20 p-3.5">
            <div className="mb-2 flex items-center justify-between gap-2 border-b border-indigo-500/20 pb-1.5">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold text-indigo-300">
                <Sparkles className="h-3.5 w-3.5" />
                <span>
                  Kịch bản AI riêng
                  {activeAiScript.provider ? ` (${activeAiScript.provider.toUpperCase()})` : ''}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setAiScriptResult(null)}
                className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] text-slate-400 hover:bg-slate-800 hover:text-white"
              >
                <X className="h-3 w-3" />
                <span>Về mẫu</span>
              </button>
            </div>
            {activeAiScript.keyAngle && (
              <div className="mb-2 rounded border border-indigo-500/30 bg-indigo-500/10 px-2.5 py-1.5 text-xs font-medium text-indigo-200">
                Góc tiếp cận: {activeAiScript.keyAngle}
              </div>
            )}
            <div className={`whitespace-pre-wrap text-slate-100 ${scriptFontClass}`}>
              {activeAiScript.script}
            </div>
          </div>
        ) : (
          <div className="min-h-0 flex-1 overflow-y-auto rounded-lg border border-slate-800/90 bg-slate-900/70 p-3.5">
            {!selectedLead ? (
              <p className="text-xs text-slate-500">
                Chọn một khách hàng để xem kịch bản tự động điền biến cá nhân hóa.
              </p>
            ) : (
              <div className={`whitespace-pre-wrap text-slate-100 ${scriptFontClass}`}>
                {renderInterpolatedScript(activeTemplate.content)}
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
