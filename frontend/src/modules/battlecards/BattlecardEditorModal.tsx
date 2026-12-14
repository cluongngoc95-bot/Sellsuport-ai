import { Plus, Save, Trash2, X } from 'lucide-react';
import { useState } from 'react';
import type { Battlecard } from '../../types/contract';
import { CARD_PALETTES, getCardPalette, updateBattlecards } from './battlecardTheme';
import { stripDiacritics } from './keywordMatcher';

interface BattlecardEditorModalProps {
  cards: Battlecard[];
  onClose: () => void;
  onSaved: (cards: Battlecard[]) => void;
}

function slugifyId(title: string, existingIds: Set<string>): string {
  const base =
    stripDiacritics(title)
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 40) || 'nhom_moi';
  let candidate = base;
  let counter = 2;
  while (existingIds.has(candidate)) {
    candidate = `${base}_${counter}`;
    counter++;
  }
  return candidate;
}

function ensureThreeBullets(bullets: string[]): [string, string, string] {
  return [bullets[0] ?? '', bullets[1] ?? '', bullets[2] ?? ''];
}

export function BattlecardEditorModal({
  cards,
  onClose,
  onSaved,
}: BattlecardEditorModalProps) {
  const [drafts, setDrafts] = useState<Battlecard[]>(() =>
    cards.map((c) => ({
      ...c,
      keywords: [...c.keywords],
      bullet_points: [...c.bullet_points],
    }))
  );
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [keywordsText, setKeywordsText] = useState(() =>
    cards[0] ? cards[0].keywords.join(', ') : ''
  );
  const [bullets, setBullets] = useState<[string, string, string]>(() =>
    cards[0] ? ensureThreeBullets(cards[0].bullet_points) : ['', '', '']
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const current = drafts[selectedIdx] ?? null;

  const commitCurrentTextFields = (list: Battlecard[], idx: number): Battlecard[] => {
    const target = list[idx];
    if (!target) return list;
    const parsedKeywords = keywordsText
      .split(/[,;\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const parsedBullets = bullets.map((b) => b.trim()).filter(Boolean);
    const next = [...list];
    next[idx] = {
      ...target,
      keywords: parsedKeywords,
      bullet_points: parsedBullets,
    };
    return next;
  };

  const selectCard = (idx: number) => {
    const updated = commitCurrentTextFields(drafts, selectedIdx);
    setDrafts(updated);
    setSelectedIdx(idx);
    const target = updated[idx];
    if (target) {
      setKeywordsText(target.keywords.join(', '));
      setBullets(ensureThreeBullets(target.bullet_points));
    }
    setError(null);
  };

  const patchCurrent = (patch: Partial<Battlecard>) => {
    if (!current) return;
    setDrafts((prev) =>
      prev.map((item, i) => (i === selectedIdx ? { ...item, ...patch } : item))
    );
  };

  const handleAddGroup = () => {
    const updated = commitCurrentTextFields(drafts, selectedIdx);
    const ids = new Set(updated.map((c) => c.id));
    const newCard: Battlecard = {
      id: slugifyId('Tình huống mới', ids),
      title: 'Tình huống từ chối mới',
      color: 'blue',
      keywords: ['từ khóa mẫu'],
      bullet_points: [
        'Đồng cảm ngắn gọn với khách',
        'Nêu lợi ích cốt lõi trong 15 giây',
        'Đề xuất bước tiếp theo nhẹ nhàng',
      ],
      next_question: 'Anh/chị cho em hỏi thêm một ý nhỏ được không ạ?',
    };
    const next = [...updated, newCard];
    const newIdx = next.length - 1;
    setDrafts(next);
    setSelectedIdx(newIdx);
    setKeywordsText(newCard.keywords.join(', '));
    setBullets(ensureThreeBullets(newCard.bullet_points));
    setError(null);
  };

  const handleDeleteCurrent = () => {
    if (drafts.length <= 1) {
      setError('Cần giữ lại ít nhất 1 nhóm tình huống Battlecard.');
      return;
    }
    const next = drafts.filter((_, i) => i !== selectedIdx);
    const nextIdx = Math.max(0, selectedIdx - 1);
    setDrafts(next);
    setSelectedIdx(nextIdx);
    const target = next[nextIdx];
    if (target) {
      setKeywordsText(target.keywords.join(', '));
      setBullets(ensureThreeBullets(target.bullet_points));
    }
  };

  const handleSave = async () => {
    setError(null);
    const finalList = commitCurrentTextFields(drafts, selectedIdx);
    for (const c of finalList) {
      if (!c.title.trim()) {
        setError('Tiêu đề tình huống không được để trống.');
        return;
      }
      if (c.keywords.length === 0) {
        setError(`Nhóm "${c.title}" cần ít nhất 1 từ khóa kích hoạt.`);
        return;
      }
      if (c.bullet_points.length === 0) {
        setError(`Nhóm "${c.title}" cần ít nhất 1 gạch đầu dòng phản hồi.`);
        return;
      }
    }

    setSaving(true);
    try {
      const saved = await updateBattlecards(finalList);
      onSaved(saved);
      onClose();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Không thể lưu Battlecards.'
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-label="Chỉnh sửa từ khóa và kịch bản Battlecard"
    >
      <div className="flex max-h-[88vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-slate-700 bg-slate-900 text-slate-100 shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-800 px-5 py-3.5">
          <div>
            <h2 className="text-sm font-semibold text-slate-100">
              Sửa từ khóa &amp; Kịch bản phản xạ Battlecard
            </h2>
            <p className="text-xs text-slate-400">
              Tự động bắt cả có dấu, không dấu và từ viết tắt (ko, đắt, email...) dưới 300ms
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-slate-200"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="grid min-h-0 flex-1 grid-cols-1 divide-y divide-slate-800 overflow-y-auto md:grid-cols-[220px_1fr] md:divide-x md:divide-y-0">
          {/* Cột trái: Danh sách nhóm tình huống */}
          <div className="flex flex-col gap-1.5 bg-slate-950/40 p-3">
            <div className="mb-1 flex items-center justify-between">
              <span className="text-[11px] font-semibold tracking-wider text-slate-400 uppercase">
                Nhóm tình huống ({drafts.length})
              </span>
              <button
                type="button"
                onClick={handleAddGroup}
                className="inline-flex items-center gap-1 rounded-md bg-sky-500/20 px-2 py-1 text-xs font-medium text-sky-300 hover:bg-sky-500/30"
              >
                <Plus className="h-3.5 w-3.5" />
                Thêm
              </button>
            </div>
            <div className="flex flex-col gap-1 overflow-y-auto">
              {drafts.map((card, idx) => {
                const pal = getCardPalette(card.color);
                const active = idx === selectedIdx;
                return (
                  <button
                    key={card.id}
                    type="button"
                    onClick={() => selectCard(idx)}
                    className={`flex items-center justify-between rounded-lg border px-2.5 py-2 text-left text-xs font-medium transition ${
                      active ? pal.chipActive : pal.chipIdle
                    }`}
                  >
                    <span className="truncate">{card.title}</span>
                    <span className="ml-1.5 shrink-0 rounded bg-slate-900/70 px-1.5 py-0.5 text-[10px] text-slate-400">
                      {idx === selectedIdx
                        ? keywordsText
                            .split(/[,;\n]+/)
                            .filter((s) => s.trim()).length
                        : card.keywords.length}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Cột phải: Form chi tiết */}
          {current && (
            <div className="flex flex-col gap-3.5 overflow-y-auto p-4">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_150px]">
                <div>
                  <label className="mb-1 block text-xs font-medium text-slate-300">
                    Tiêu đề tình huống
                  </label>
                  <input
                    type="text"
                    value={current.title}
                    onChange={(e) => patchCurrent({ title: e.target.value })}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-slate-100 focus:border-sky-500 focus:outline-none"
                    placeholder="VD: Chê giá cao / Ngân sách"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-medium text-slate-300">
                    Màu cảnh báo
                  </label>
                  <select
                    value={current.color}
                    onChange={(e) => patchCurrent({ color: e.target.value })}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-sm text-slate-100 focus:border-sky-500 focus:outline-none"
                  >
                    {Object.entries(CARD_PALETTES).map(([key, val]) => (
                      <option key={key} value={key}>
                        {val.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <label className="mb-1 block text-xs font-medium text-slate-300">
                  Danh sách từ khóa kích hoạt (cách nhau bằng dấu phẩy hoặc xuống dòng)
                </label>
                <textarea
                  rows={2}
                  value={keywordsText}
                  onChange={(e) => setKeywordsText(e.target.value)}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs leading-relaxed text-slate-100 focus:border-sky-500 focus:outline-none"
                  placeholder="không có nhu cầu, chưa cần, đang ổn rồi..."
                />
              </div>

              <div>
                <label className="mb-1 block text-xs font-medium text-slate-300">
                  3 gạch đầu dòng phản xạ nhanh (ngắn gọn để liếc mắt đọc ngay)
                </label>
                <div className="flex flex-col gap-2">
                  {[0, 1, 2].map((bIdx) => (
                    <div key={bIdx} className="flex items-center gap-2">
                      <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-slate-800 text-xs font-bold text-slate-300">
                        {bIdx + 1}
                      </span>
                      <input
                        type="text"
                        value={bullets[bIdx]}
                        onChange={(e) => {
                          const next: [string, string, string] = [...bullets];
                          next[bIdx] = e.target.value;
                          setBullets(next);
                        }}
                        className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-slate-100 focus:border-sky-500 focus:outline-none"
                        placeholder={`Ý phản hồi ${bIdx + 1}...`}
                      />
                    </div>
                  ))}
                </div>
              </div>

              <div>
                <label className="mb-1 block text-xs font-medium text-slate-300">
                  Câu hỏi mở chuyển hướng
                </label>
                <input
                  type="text"
                  value={current.next_question}
                  onChange={(e) =>
                    patchCurrent({ next_question: e.target.value })
                  }
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-slate-100 focus:border-sky-500 focus:outline-none"
                  placeholder="Câu hỏi giữ mạch hội thoại..."
                />
              </div>

              <div className="flex justify-end pt-1">
                <button
                  type="button"
                  onClick={handleDeleteCurrent}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/40 bg-rose-500/10 px-2.5 py-1 text-xs text-rose-300 hover:bg-rose-500/20"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  Xóa nhóm này
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between gap-3 border-t border-slate-800 bg-slate-950/60 px-5 py-3">
          <div className="truncate text-xs text-rose-400">{error ?? ''}</div>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-slate-700 bg-slate-800 px-3.5 py-1.5 text-xs font-medium text-slate-300 hover:bg-slate-700"
            >
              Hủy
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={() => void handleSave()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-sky-500 px-4 py-1.5 text-xs font-semibold text-slate-950 transition hover:bg-sky-400 disabled:opacity-50"
            >
              <Save className="h-3.5 w-3.5" />
              {saving ? 'Đang lưu...' : 'Lưu Battlecards'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
