import {
  BookOpen,
  Check,
  Eye,
  FileText,
  Gift,
  ImagePlus,
  Loader2,
  MessageSquareWarning,
  Paperclip,
  Pin,
  PinOff,
  Plus,
  Power,
  RefreshCw,
  ScrollText,
  Search,
  ShieldAlert,
  Sparkles,
  Tag,
  Trash2,
  X,
} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
} from 'react';
import { useTelesaleStore } from '../../store/useTelesaleStore';
import { useUnifiedWorkspaceStore } from '../../store/useUnifiedWorkspaceStore';
import type {
  ContextCategory,
  ContextImageAsset,
  ContextKnowledgeItem,
} from '../../types/unifiedContract';
import {
  createContextItem,
  deleteContextImage,
  deleteContextItem,
  extractContextImageText,
  fetchCompiledContext,
  fetchContextItems,
  syncContextItemToBattlecard,
  updateContextImageCaption,
  updateContextItem,
  uploadContextImage,
} from './contextApi';

interface CategoryMeta {
  id: ContextCategory;
  label: string;
  shortLabel: string;
  desc: string;
  badgeClass: string;
  icon: typeof Gift;
}

const CONTEXT_CATEGORIES: CategoryMeta[] = [
  {
    id: 'offers',
    label: 'Ưu đãi & Chính sách đang có',
    shortLabel: 'Ưu đãi',
    desc: 'Khuyến mãi, lãi suất, gói dùng thử, thời hạn',
    badgeClass: 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300',
    icon: Gift,
  },
  {
    id: 'scripts',
    label: 'Kịch bản Sale & Điểm nhấn',
    shortLabel: 'Kịch bản Sale',
    desc: 'Lời chào, pitch giải pháp, góc tiếp cận',
    badgeClass: 'border-sky-500/40 bg-sky-500/15 text-sky-300',
    icon: ScrollText,
  },
  {
    id: 'objections',
    label: 'Tình huống phản ứng khi sale',
    shortLabel: 'Phản ứng / Từ chối',
    desc: 'Khách bận, chê đắt, bảo gửi tài liệu, đang dùng bên khác',
    badgeClass: 'border-amber-500/40 bg-amber-500/15 text-amber-300',
    icon: MessageSquareWarning,
  },
  {
    id: 'general',
    label: 'Tài liệu & Bối cảnh chung',
    shortLabel: 'Tài liệu chung',
    desc: 'Bảng giá, hồ sơ năng lực, case study, ảnh sản phẩm',
    badgeClass: 'border-violet-500/40 bg-violet-500/15 text-violet-300',
    icon: FileText,
  },
];

const CATEGORY_MAP: Record<ContextCategory, CategoryMeta> = {
  offers: CONTEXT_CATEGORIES[0],
  scripts: CONTEXT_CATEGORIES[1],
  objections: CONTEXT_CATEGORIES[2],
  general: CONTEXT_CATEGORIES[3],
};

interface PendingUpload {
  id: string;
  file: File;
  previewUrl: string;
  caption: string;
}

export function ContextKnowledgePage() {
  const productContext = useTelesaleStore((s) => s.settings.productContext);
  const setActiveWorkspaceTab = useUnifiedWorkspaceStore(
    (s) => s.setActiveWorkspaceTab
  );
  const contextItemsFromStore = useUnifiedWorkspaceStore(
    (s) => s.contextItems
  );
  const contextStats = useUnifiedWorkspaceStore((s) => s.contextStats);

  const [filterCategory, setFilterCategory] = useState<'all' | ContextCategory>(
    'all'
  );
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [isLoadingList, setIsLoadingList] = useState<boolean>(false);
  const [showComposer, setShowComposer] = useState<boolean>(false);

  // Composer state (Create or Edit)
  const [editingId, setEditingId] = useState<string | null>(null);
  const [category, setCategory] = useState<ContextCategory>('offers');
  const [title, setTitle] = useState<string>('');
  const [content, setContent] = useState<string>('');
  const [tagsInput, setTagsInput] = useState<string>('');
  const [pinned, setPinned] = useState<boolean>(false);
  const [enabled, setEnabled] = useState<boolean>(true);
  const [pendingUploads, setPendingUploads] = useState<PendingUpload[]>([]);
  const [captionDrafts, setCaptionDrafts] = useState<Record<string, string>>({});

  const [isSaving, setIsSaving] = useState<boolean>(false);
  const [uploadingImage, setUploadingImage] = useState<boolean>(false);
  const [extractingImageId, setExtractingImageId] = useState<string | null>(null);
  const [busyActionId, setBusyActionId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const [feedback, setFeedback] = useState<{
    type: 'success' | 'info' | 'error';
    text: string;
  } | null>(null);

  // AI Compiled Context Preview
  const [showCompiledPreview, setShowCompiledPreview] = useState<boolean>(false);
  const [compiledPromptText, setCompiledPromptText] = useState<string>('');
  const [compiledChars, setCompiledChars] = useState<number>(0);
  const [loadingCompiled, setLoadingCompiled] = useState<boolean>(false);

  // Image Lightbox
  const [lightboxImage, setLightboxImage] = useState<{
    url: string;
    title: string;
    caption: string;
  } | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const pendingUrlsRef = useRef<string[]>([]);

  useEffect(() => {
    pendingUrlsRef.current = pendingUploads.map((p) => p.previewUrl);
  }, [pendingUploads]);

  useEffect(() => {
    return () => {
      pendingUrlsRef.current.forEach((url) => URL.revokeObjectURL(url));
    };
  }, []);

  const loadList = useCallback(async (showSpinner = false) => {
    if (showSpinner) setIsLoadingList(true);
    try {
      await fetchContextItems();
    } catch (err) {
      setFeedback({
        type: 'error',
        text:
          err instanceof Error
            ? err.message
            : 'Không tải được kho dữ liệu bối cảnh.',
      });
    } finally {
      if (showSpinner) setIsLoadingList(false);
    }
  }, []);

  useEffect(() => {
    const t = window.setTimeout(() => {
      void loadList(false);
    }, 0);
    return () => window.clearTimeout(t);
  }, [loadList]);

  useEffect(() => {
    if (!feedback || feedback.type === 'error') return;
    const t = window.setTimeout(() => setFeedback(null), 4500);
    return () => window.clearTimeout(t);
  }, [feedback]);

  const editingItem: ContextKnowledgeItem | null = useMemo(
    () =>
      editingId
        ? contextItemsFromStore.find((item) => item.id === editingId) ?? null
        : null,
    [contextItemsFromStore, editingId]
  );

  const filteredItems = useMemo(() => {
    let list = contextItemsFromStore;
    if (filterCategory !== 'all') {
      list = list.filter((i) => i.category === filterCategory);
    }
    const q = searchQuery.trim().toLowerCase();
    if (q) {
      list = list.filter(
        (i) =>
          i.title.toLowerCase().includes(q) ||
          i.content.toLowerCase().includes(q) ||
          i.tags.some((t) => t.toLowerCase().includes(q)) ||
          i.images.some((img) => (img.caption || '').toLowerCase().includes(q))
      );
    }
    return list;
  }, [contextItemsFromStore, filterCategory, searchQuery]);

  const resetComposer = (nextCategory: ContextCategory = 'offers') => {
    pendingUploads.forEach((p) => URL.revokeObjectURL(p.previewUrl));
    setEditingId(null);
    setCategory(nextCategory);
    setTitle('');
    setContent('');
    setTagsInput('');
    setPinned(false);
    setEnabled(true);
    setPendingUploads([]);
    setCaptionDrafts({});
  };

  const handleEditItem = (item: ContextKnowledgeItem) => {
    setShowComposer(true);
    pendingUploads.forEach((p) => URL.revokeObjectURL(p.previewUrl));
    setPendingUploads([]);
    setEditingId(item.id);
    setCategory(item.category);
    setTitle(item.title);
    setContent(item.content);
    setTagsInput(item.tags.join(', '));
    setPinned(item.pinned);
    setEnabled(item.enabled);
    const nextDrafts: Record<string, string> = {};
    for (const img of item.images) {
      nextDrafts[img.id] = img.caption || '';
    }
    setCaptionDrafts(nextDrafts);
    window.setTimeout(() => titleInputRef.current?.focus(), 40);
  };

  const addImageFiles = async (files: FileList | File[]) => {
    const validFiles = Array.from(files).filter((f) =>
      f.type.startsWith('image/')
    );
    if (validFiles.length === 0) {
      setFeedback({
        type: 'error',
        text: 'Vui lòng chọn hoặc dán tệp hình ảnh (PNG, JPG, WEBP, GIF).',
      });
      return;
    }

    if (editingId) {
      setUploadingImage(true);
      setFeedback(null);
      try {
        let lastItem: ContextKnowledgeItem | null = null;
        for (const file of validFiles) {
          const res = await uploadContextImage(editingId, file, '');
          lastItem = res.item;
        }
        if (lastItem) {
          const nextDrafts: Record<string, string> = { ...captionDrafts };
          for (const img of lastItem.images) {
            if (nextDrafts[img.id] === undefined) {
              nextDrafts[img.id] = img.caption || '';
            }
          }
          setCaptionDrafts(nextDrafts);
        }
        await loadList(false);
        setFeedback({
          type: 'success',
          text: `Đã tải lên ${validFiles.length} hình ảnh đính kèm.`,
        });
      } catch (err) {
        setFeedback({
          type: 'error',
          text: err instanceof Error ? err.message : 'Tải ảnh thất bại.',
        });
      } finally {
        setUploadingImage(false);
      }
      return;
    }

    const queued: PendingUpload[] = validFiles.map((file) => ({
      id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      file,
      previewUrl: URL.createObjectURL(file),
      caption: '',
    }));
    setPendingUploads((prev) => [...prev, ...queued]);
  };

  const handlePasteInComposer = (e: ClipboardEvent<HTMLDivElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const pastedImages: File[] = [];
    for (const entry of Array.from(items)) {
      if (entry.kind === 'file' && entry.type.startsWith('image/')) {
        const f = entry.getAsFile();
        if (f) pastedImages.push(f);
      }
    }
    if (pastedImages.length > 0) {
      e.preventDefault();
      void addImageFiles(pastedImages);
    }
  };

  const handleDropFiles = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    if (e.dataTransfer.files?.length) {
      void addImageFiles(e.dataTransfer.files);
    }
  };

  const handleSaveItem = async (e: FormEvent) => {
    e.preventDefault();
    if (!title.trim()) {
      setFeedback({ type: 'error', text: 'Vui lòng nhập tiêu đề mục bối cảnh.' });
      return;
    }
    setIsSaving(true);
    setFeedback(null);
    const parsedTags = tagsInput
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);

    try {
      if (editingId) {
        await updateContextItem(editingId, {
          category,
          title: title.trim(),
          content: content.trim(),
          tags: parsedTags,
          pinned,
          enabled,
        });
        await loadList(false);
        setFeedback({
          type: 'success',
          text: 'Đã cập nhật dữ liệu bối cảnh & đồng bộ tới AI.',
        });
      } else {
        const created = await createContextItem({
          category,
          title: title.trim(),
          content: content.trim(),
          tags: parsedTags,
          pinned,
          enabled,
        });
        let finalItem = created.item;
        if (pendingUploads.length > 0) {
          for (const pending of pendingUploads) {
            const up = await uploadContextImage(
              finalItem.id,
              pending.file,
              pending.caption
            );
            finalItem = up.item;
          }
        }
        await loadList(false);
        handleEditItem(finalItem);
        setFeedback({
          type: 'success',
          text: 'Đã lưu mục bối cảnh mới! AI & các phân khu khác đã nhận dữ liệu.',
        });
      }
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Lưu dữ liệu thất bại.',
      });
    } finally {
      setIsSaving(false);
    }
  };

  const handleToggleItemEnabled = async (item: ContextKnowledgeItem) => {
    setBusyActionId(item.id);
    try {
      await updateContextItem(item.id, { enabled: !item.enabled });
      await loadList(false);
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Không đổi được trạng thái.',
      });
    } finally {
      setBusyActionId(null);
    }
  };

  const handleToggleItemPinned = async (item: ContextKnowledgeItem) => {
    setBusyActionId(item.id);
    try {
      await updateContextItem(item.id, { pinned: !item.pinned });
      await loadList(false);
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Không ghim được mục này.',
      });
    } finally {
      setBusyActionId(null);
    }
  };

  const handleDeleteItem = async (itemId: string) => {
    setBusyActionId(itemId);
    try {
      await deleteContextItem(itemId);
      if (editingId === itemId) resetComposer(category);
      setConfirmDeleteId(null);
      await loadList(false);
      setFeedback({ type: 'info', text: 'Đã xóa mục bối cảnh.' });
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Xóa mục bối cảnh thất bại.',
      });
    } finally {
      setBusyActionId(null);
    }
  };

  const handleSaveCaption = async (itemId: string, img: ContextImageAsset) => {
    setBusyActionId(img.id);
    try {
      await updateContextImageCaption(
        itemId,
        img.id,
        captionDrafts[img.id] ?? img.caption ?? ''
      );
      await loadList(false);
      setFeedback({ type: 'success', text: 'Đã lưu mô tả ảnh cho AI.' });
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Không lưu được mô tả ảnh.',
      });
    } finally {
      setBusyActionId(null);
    }
  };

  const handleExtractImageText = async (itemId: string, imageId: string) => {
    setExtractingImageId(imageId);
    setFeedback(null);
    try {
      const res = await extractContextImageText(itemId, imageId);
      setCaptionDrafts((prev) => ({
        ...prev,
        [imageId]: res.extracted_text,
      }));
      await loadList(false);
      setFeedback({
        type: 'success',
        text: `Gemini Vision (${res.model || 'Flash'}) đã đọc xong nội dung từ ảnh!`,
      });
    } catch (err) {
      setFeedback({
        type: 'error',
        text:
          err instanceof Error
            ? err.message
            : 'Không đọc được nội dung ảnh (cần Gemini API Key).',
      });
    } finally {
      setExtractingImageId(null);
    }
  };

  const handleDeleteExistingImage = async (itemId: string, imageId: string) => {
    setBusyActionId(imageId);
    try {
      await deleteContextImage(itemId, imageId);
      await loadList(false);
      setFeedback({ type: 'info', text: 'Đã xóa ảnh đính kèm.' });
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Không xóa được ảnh.',
      });
    } finally {
      setBusyActionId(null);
    }
  };

  const handleSyncToBattlecard = async (item: ContextKnowledgeItem) => {
    setBusyActionId(`bc_${item.id}`);
    setFeedback(null);
    try {
      const res = await syncContextItemToBattlecard(item.id);
      window.dispatchEvent(new CustomEvent('telesale:battlecards-updated'));
      setFeedback({
        type: 'success',
        text: res.message,
      });
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Không đồng bộ được sang Battlecard.',
      });
    } finally {
      setBusyActionId(null);
    }
  };

  const handleApplyToCopilotScript = (item: ContextKnowledgeItem) => {
    window.dispatchEvent(
      new CustomEvent('telesale:apply-context-script', {
        detail: {
          title: item.title,
          content: item.content,
        },
      })
    );
    setFeedback({
      type: 'success',
      text: `Đã nạp "${item.title}" vào tab Kịch bản trong Bàn Gọi!`,
    });
    setActiveWorkspaceTab('copilot');
  };

  const handleOpenCompiledPreview = async () => {
    const nextOpen = !showCompiledPreview;
    setShowCompiledPreview(nextOpen);
    if (!nextOpen) return;
    setLoadingCompiled(true);
    try {
      const res = await fetchCompiledContext(productContext);
      setCompiledPromptText(res.compiled_prompt);
      setCompiledChars(res.char_count);
    } catch (err) {
      setCompiledPromptText(
        err instanceof Error ? err.message : 'Không tải được bản xem trước.'
      );
    } finally {
      setLoadingCompiled(false);
    }
  };

  const activeCount = contextStats?.enabled_count ?? 0;
  const activeImagesCount = contextStats?.active_images_count ?? 0;

  return (
    <div className="context-grid text-slate-100">
      <div className="context-page-toolbar flex min-w-0 items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-4 py-3 dark:border-slate-800 dark:bg-slate-900"><div className="min-w-0"><h1 className="truncate text-base font-semibold text-slate-900 dark:text-white">Tri thức tư vấn</h1><p className="text-xs text-slate-500 dark:text-slate-400">{activeCount} mục đang dùng · {activeImagesCount} ảnh</p></div><button type="button" onClick={() => { resetComposer(); setShowComposer(true); }} className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg bg-blue-700 px-3 py-2 text-xs font-semibold text-white hover:bg-blue-600"><Plus className="h-3.5 w-3.5" />Thêm tri thức mới</button></div>
      {/* CỘT TRÁI: Nhập / Chỉnh sửa dữ liệu bối cảnh (Text + Hình ảnh) */}
      {showComposer && <div className="context-drawer-backdrop fixed inset-0 z-50 bg-slate-950/45" onClick={() => setShowComposer(false)}><section
        onPaste={handlePasteInComposer}
        onClick={(e) => e.stopPropagation()}
        className="context-drawer panel-surface flex min-h-0 flex-col gap-3 overflow-y-auto border-l border-slate-200 p-4 dark:border-slate-700"
      >
        <div className="flex items-center justify-between gap-2 border-b border-slate-800/80 pb-2.5">
          <div className="flex items-center gap-2">
            <BookOpen className="h-4 w-4 shrink-0 text-sky-400" />
            <div>
              <h2 className="text-sm font-semibold text-white">
                {editingId ? 'Chỉnh sửa dữ liệu bối cảnh' : 'Thêm dữ liệu bối cảnh'}
              </h2>
              <p className="text-[11px] text-slate-400">
                Nhập văn bản hoặc dán/tải ảnh để AI hiểu rõ ưu đãi & kịch bản
              </p>
            </div>
          </div>
          {editingId && (
            <button
              type="button"
              onClick={() => resetComposer(category)}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 text-[11px] font-medium text-slate-200 hover:border-sky-500/40 hover:text-white"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>Tạo mới</span>
            </button>
          )}
        </div>

        <form onSubmit={handleSaveItem} className="flex flex-col gap-3">
          {/* Chọn nhóm dữ liệu bối cảnh */}
          <div>
            <span className="mb-1.5 block text-[11px] font-semibold uppercase tracking-wider text-slate-400">
              Loại dữ liệu bối cảnh
            </span>
            <div className="grid grid-cols-2 gap-1.5">
              {CONTEXT_CATEGORIES.map((cat) => {
                const Icon = cat.icon;
                const selected = category === cat.id;
                return (
                  <button
                    key={cat.id}
                    type="button"
                    onClick={() => setCategory(cat.id)}
                    className={`flex items-start gap-2 rounded-lg border p-2 text-left transition ${
                      selected
                        ? 'border-sky-500/60 bg-sky-500/15 text-white'
                        : 'border-slate-800 bg-slate-950/60 text-slate-300 hover:border-slate-700 hover:bg-slate-900'
                    }`}
                  >
                    <Icon
                      className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${
                        selected ? 'text-sky-300' : 'text-slate-400'
                      }`}
                    />
                    <div className="min-w-0">
                      <div className="truncate text-[11px] font-semibold">
                        {cat.shortLabel}
                      </div>
                      <div className="line-clamp-1 text-[9px] text-slate-400">
                        {cat.desc}
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Tiêu đề */}
          <div>
            <label
              htmlFor="ctx-title-input"
              className="mb-1 block text-[11px] font-semibold text-slate-300"
            >
              Tiêu đề ngắn gọn
            </label>
            <input
              ref={titleInputRef}
              id="ctx-title-input"
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={
                category === 'offers'
                  ? 'VD: Ưu đãi vay tín chấp Q4 giảm 1.5%/năm...'
                  : category === 'scripts'
                    ? 'VD: Kịch bản mở đầu cho Giám đốc DN...'
                    : category === 'objections'
                      ? 'VD: Khách bảo đang dùng ngân hàng khác rồi...'
                      : 'VD: Bảng phí dịch vụ & Tài liệu giới thiệu...'
              }
              className="w-full rounded-lg border border-slate-700/80 bg-slate-950 px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-sky-500 focus:outline-none"
            />
          </div>

          {/* Nội dung Text */}
          <div>
            <label
              htmlFor="ctx-content-textarea"
              className="mb-1 block text-[11px] font-semibold text-slate-300"
            >
              Nội dung chi tiết (Text)
            </label>
            <textarea
              id="ctx-content-textarea"
              rows={6}
              value={content}
              onChange={(e) => setContent(e.target.value)}
              placeholder="Nhập chi tiết chương trình ưu đãi, điều kiện áp dụng, kịch bản mẫu, câu đối đáp khi khách phản ứng hoặc thông tin sản phẩm... Hỗ trợ dán trực tiếp Ctrl+V văn bản hoặc ảnh chụp màn hình."
              className="w-full resize-y rounded-lg border border-slate-700/80 bg-slate-950 px-3 py-2 text-xs leading-relaxed text-slate-100 placeholder:text-slate-500 focus:border-sky-500 focus:outline-none"
            />
          </div>

          {/* Từ khóa / Tags */}
          <div>
            <label
              htmlFor="ctx-tags-input"
              className="mb-1 flex items-center gap-1 text-[11px] font-semibold text-slate-300"
            >
              <Tag className="h-3 w-3 text-slate-400" />
              <span>Từ khóa nhận diện (cách nhau dấu phẩy)</span>
            </label>
            <input
              id="ctx-tags-input"
              type="text"
              value={tagsInput}
              onChange={(e) => setTagsInput(e.target.value)}
              placeholder="VD: ưu đãi, giảm giá, giá cao, gửi tài liệu"
              className="w-full rounded-lg border border-slate-700/80 bg-slate-950 px-3 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:border-sky-500 focus:outline-none"
            />
          </div>

          {/* Hình ảnh đính kèm (Upload / Drop / Paste Ctrl+V) */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="flex items-center gap-1 text-[11px] font-semibold text-slate-300">
                <Paperclip className="h-3 w-3 text-sky-400" />
                <span>Hình ảnh minh họa / Flyer / Bảng giá</span>
              </span>
              <span className="text-[10px] text-slate-400">
                Hỗ trợ Ctrl+V dán ảnh
              </span>
            </div>

            <div
              onDragOver={(e) => e.preventDefault()}
              onDrop={handleDropFiles}
              onClick={() => fileInputRef.current?.click()}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  fileInputRef.current?.click();
                }
              }}
              className="flex cursor-pointer flex-col items-center justify-center gap-1 rounded-lg border border-dashed border-slate-700 bg-slate-950/60 px-3 py-3 text-center transition hover:border-sky-500/60 hover:bg-sky-500/5"
            >
              <input
                ref={fileInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif"
                multiple
                className="hidden"
                onChange={(e) => {
                  if (e.target.files?.length) {
                    void addImageFiles(e.target.files);
                    e.target.value = '';
                  }
                }}
              />
              {uploadingImage ? (
                <Loader2 className="h-5 w-5 animate-spin text-sky-400" />
              ) : (
                <ImagePlus className="h-5 w-5 text-sky-400" />
              )}
              <span className="text-[11px] font-medium text-slate-200">
                Bấm chọn ảnh, kéo thả, hoặc nhấn Ctrl+V để dán ảnh
              </span>
              <span className="text-[10px] text-slate-400">
                PNG, JPG, WEBP tối đa 8MB • Gemini Vision đọc trực tiếp khi tư vấn
              </span>
            </div>

            {/* Staged pending uploads when creating a new item */}
            {!editingId && pendingUploads.length > 0 && (
              <div className="space-y-1.5">
                {pendingUploads.map((item) => (
                  <div
                    key={item.id}
                    className="flex items-center gap-2 rounded-lg border border-slate-800 bg-slate-900/70 p-2"
                  >
                    <img
                      src={item.previewUrl}
                      alt="Ảnh chờ tải lên"
                      className="h-12 w-12 shrink-0 rounded object-cover"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[10px] font-medium text-slate-200">
                        {item.file.name}
                      </div>
                      <input
                        type="text"
                        value={item.caption}
                        onChange={(e) => {
                          const val = e.target.value;
                          setPendingUploads((prev) =>
                            prev.map((p) =>
                              p.id === item.id ? { ...p, caption: val } : p
                            )
                          );
                        }}
                        placeholder="Ghi chú nội dung ảnh để AI đọc nhanh..."
                        className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-0.5 text-[10px] text-slate-200"
                      />
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        URL.revokeObjectURL(item.previewUrl);
                        setPendingUploads((prev) =>
                          prev.filter((p) => p.id !== item.id)
                        );
                      }}
                      className="rounded p-1 text-slate-400 hover:bg-rose-500/15 hover:text-rose-300"
                      title="Gỡ ảnh chờ"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}

            {/* Existing images when editing an item */}
            {editingItem && editingItem.images.length > 0 && (
              <div className="space-y-2">
                {editingItem.images.map((img) => {
                  const isExtracting = extractingImageId === img.id;
                  return (
                    <div
                      key={img.id}
                      className="rounded-lg border border-slate-800 bg-slate-900/75 p-2"
                    >
                      <div className="flex items-start gap-2">
                        <button
                          type="button"
                          onClick={() =>
                            setLightboxImage({
                              url: img.url,
                              title: editingItem.title,
                              caption: img.caption,
                            })
                          }
                          className="shrink-0 overflow-hidden rounded border border-slate-700 hover:border-sky-400"
                          title="Phóng to ảnh"
                        >
                          <img
                            src={img.url}
                            alt={img.original_name || 'Ảnh bối cảnh'}
                            className="h-14 w-14 object-cover"
                          />
                        </button>
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex items-center justify-between gap-1">
                            <span className="truncate text-[10px] font-medium text-slate-300">
                              {img.original_name || img.filename}
                            </span>
                            <div className="flex shrink-0 items-center gap-1">
                              <button
                                type="button"
                                disabled={isExtracting}
                                onClick={() =>
                                  void handleExtractImageText(editingItem.id, img.id)
                                }
                                title="Dùng Gemini Vision tự động đọc chữ, ưu đãi & số liệu trên ảnh"
                                className="inline-flex items-center gap-1 rounded border border-violet-500/40 bg-violet-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-violet-200 hover:bg-violet-500/25 disabled:opacity-50"
                              >
                                {isExtracting ? (
                                  <Loader2 className="h-3 w-3 animate-spin" />
                                ) : (
                                  <Sparkles className="h-3 w-3" />
                                )}
                                <span>AI đọc ảnh</span>
                              </button>
                              <button
                                type="button"
                                disabled={busyActionId === img.id}
                                onClick={() =>
                                  void handleDeleteExistingImage(editingItem.id, img.id)
                                }
                                className="rounded p-1 text-slate-400 hover:bg-rose-500/15 hover:text-rose-300"
                                title="Xóa ảnh này"
                              >
                                <Trash2 className="h-3 w-3" />
                              </button>
                            </div>
                          </div>
                          <textarea
                            rows={2}
                            value={captionDrafts[img.id] ?? img.caption ?? ''}
                            onChange={(e) =>
                              setCaptionDrafts((prev) => ({
                                ...prev,
                                [img.id]: e.target.value,
                              }))
                            }
                            placeholder="Mô tả hoặc nội dung trích xuất từ ảnh (AI & Groq đều đọc được)..."
                            className="w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 text-[10px] text-slate-200 focus:border-sky-500 focus:outline-none"
                          />
                          <div className="flex justify-end">
                            <button
                              type="button"
                              disabled={busyActionId === img.id}
                              onClick={() =>
                                void handleSaveCaption(editingItem.id, img)
                              }
                              className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-800 px-2 py-0.5 text-[10px] font-medium text-slate-200 hover:border-sky-500/50 hover:text-white"
                            >
                              <Check className="h-3 w-3" />
                              <span>Lưu mô tả ảnh</span>
                            </button>
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Công tắc kích hoạt & ghim */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2 text-xs">
            <label className="inline-flex cursor-pointer items-center gap-2 text-slate-200">
              <input
                type="checkbox"
                checked={enabled}
                onChange={(e) => setEnabled(e.target.checked)}
                className="h-3.5 w-3.5 rounded border-slate-600 bg-slate-900 text-sky-500"
              />
              <span>Kích hoạt cho AI sử dụng</span>
            </label>
            <label className="inline-flex cursor-pointer items-center gap-2 text-slate-200">
              <input
                type="checkbox"
                checked={pinned}
                onChange={(e) => setPinned(e.target.checked)}
                className="h-3.5 w-3.5 rounded border-slate-600 bg-slate-900 text-amber-500"
              />
              <span>Ghim ưu tiên hàng đầu</span>
            </label>
          </div>

          {feedback && (
            <div
              className={`rounded-lg border px-3 py-2 text-[11px] ${
                feedback.type === 'error'
                  ? 'border-rose-500/40 bg-rose-950/50 text-rose-200'
                  : feedback.type === 'success'
                    ? 'border-emerald-500/40 bg-emerald-950/40 text-emerald-200'
                    : 'border-sky-500/40 bg-sky-950/40 text-sky-200'
              }`}
            >
              {feedback.text}
            </div>
          )}

          <div className="flex items-center gap-2 pt-1">
            <button
              type="submit"
              disabled={isSaving}
              className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-sky-600 px-3 py-2 text-xs font-semibold text-white shadow-sm hover:bg-sky-500 disabled:opacity-50"
            >
              {isSaving ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Check className="h-3.5 w-3.5" />
              )}
              <span>
                {editingId ? 'Lưu cập nhật bối cảnh' : 'Lưu vào Kho Bối cảnh'}
              </span>
            </button>
            {editingId && (
              <button
                type="button"
                onClick={() => resetComposer(category)}
                className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-xs font-medium text-slate-300 hover:bg-slate-700"
              >
                Hủy
              </button>
            )}
          </div>
        </form>
      </section></div>}

      {/* CỘT PHẢI: Danh sách dữ liệu bối cảnh & Liên kết sang AI / Battlecard / Kịch bản / Chiến dịch */}
      <section className="panel-surface flex min-h-0 flex-col gap-3 rounded-xl border border-slate-800/90 p-3.5">
        {/* Banner trạng thái đồng bộ AI */}
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-sky-500/30 bg-sky-500/10 px-3 py-2">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-sky-200">
              <Sparkles className="h-3.5 w-3.5 shrink-0 text-sky-400" />
              <span>
                Đang nạp cho AI Copilot: {activeCount} mục bối cảnh
                {activeImagesCount > 0 ? ` • ${activeImagesCount} hình ảnh` : ''}
              </span>
            </div>
            <p className="text-[11px] text-slate-300">
              Tự động bơm vào Kịch bản AI, Đối đáp Real-time &amp; Tóm tắt sau gọi.
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => void handleOpenCompiledPreview()}
              className="inline-flex items-center gap-1 rounded-lg border border-sky-500/40 bg-slate-900/90 px-2.5 py-1 text-[11px] font-semibold text-sky-200 hover:bg-slate-800"
            >
              <Eye className="h-3.5 w-3.5" />
              <span>{showCompiledPreview ? 'Ẩn Prompt AI' : 'Xem Prompt AI'}</span>
            </button>
            <button
              type="button"
              onClick={() => void loadList(true)}
              disabled={isLoadingList}
              title="Làm mới danh sách"
              className="rounded-lg border border-slate-700 bg-slate-900 p-1.5 text-slate-300 hover:text-white"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${isLoadingList ? 'animate-spin' : ''}`}
              />
            </button>
          </div>
        </div>

        {/* Xem trước Compiled Prompt AI */}
        {showCompiledPreview && (
          <div className="rounded-lg border border-slate-700/80 bg-slate-950/90 p-2.5 text-[11px]">
            <div className="mb-1.5 flex items-center justify-between text-slate-300">
              <span className="font-semibold text-sky-300">
                Ngữ cảnh thực tế gửi vào AI ({compiledChars} ký tự)
              </span>
              <button
                type="button"
                onClick={() => setShowCompiledPreview(false)}
                className="text-slate-400 hover:text-white"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
            {loadingCompiled ? (
              <div className="flex items-center gap-2 py-3 text-slate-400">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                <span>Đang tổng hợp ngữ cảnh...</span>
              </div>
            ) : (
              <pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded border border-slate-800 bg-slate-900/70 p-2 font-mono text-[10px] leading-relaxed text-slate-200">
                {compiledPromptText}
              </pre>
            )}
          </div>
        )}

        {/* Thanh tìm kiếm & Tabs phân loại (Single-row accessible tabs) */}
        <div className="flex flex-col gap-2">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Tìm ưu đãi, kịch bản, tình huống phản ứng, từ khóa..."
              className="w-full rounded-lg border border-slate-700/80 bg-slate-950 py-1.5 pl-8 pr-3 text-xs text-slate-100 placeholder:text-slate-500 focus:border-sky-500 focus:outline-none"
            />
          </div>

          <div
            role="tablist"
            aria-label="Lọc theo nhóm dữ liệu bối cảnh"
            className="flex items-center gap-1 overflow-x-auto border-b border-slate-800 pb-1.5"
          >
            <button
              type="button"
              role="tab"
              aria-selected={filterCategory === 'all'}
              onClick={() => setFilterCategory('all')}
              className={`shrink-0 rounded-md border px-2.5 py-1 text-[11px] font-semibold transition ${
                filterCategory === 'all'
                  ? 'border-sky-500/50 bg-sky-500/20 text-sky-200'
                  : 'border-slate-800 bg-slate-900/70 text-slate-400 hover:text-slate-200'
              }`}
            >
              Tất cả ({contextStats?.total ?? contextItemsFromStore.length})
            </button>
            {CONTEXT_CATEGORIES.map((cat) => {
              const Icon = cat.icon;
              const isSelected = filterCategory === cat.id;
              const count = contextStats?.by_category?.[cat.id] ?? 0;
              return (
                <button
                  key={cat.id}
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  onClick={() => setFilterCategory(cat.id)}
                  className={`inline-flex shrink-0 items-center gap-1 rounded-md border px-2.5 py-1 text-[11px] font-semibold transition ${
                    isSelected
                      ? 'border-sky-500/50 bg-sky-500/20 text-sky-200'
                      : 'border-slate-800 bg-slate-900/70 text-slate-400 hover:text-slate-200'
                  }`}
                >
                  <Icon className="h-3 w-3" />
                  <span>
                    {cat.shortLabel} ({count})
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Danh sách các thẻ dữ liệu bối cảnh */}
        <div className="context-card-grid min-h-0 flex-1 overflow-y-auto pr-1">
          {filteredItems.length === 0 ? (
            <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-slate-800 bg-slate-950/40 px-4 py-10 text-center">
              <BookOpen className="mb-2 h-7 w-7 text-slate-500" />
              <p className="text-xs font-medium text-slate-300">
                Chưa có dữ liệu bối cảnh phù hợp
              </p>
              <p className="mt-1 text-[11px] text-slate-400">
                Hãy nhập ưu đãi, kịch bản hoặc dán hình ảnh sản phẩm ở cột bên trái để AI nắm ngữ cảnh tư vấn.
              </p>
            </div>
          ) : (
            filteredItems.map((item) => {
              const catMeta = CATEGORY_MAP[item.category] ?? CONTEXT_CATEGORIES[3];
              const CatIcon = catMeta.icon;
              const isEditingThis = editingId === item.id;
              return (
                <article
                  key={item.id}
                  className={`rounded-xl border p-3 transition ${
                    isEditingThis
                      ? 'border-sky-500/70 bg-sky-950/20'
                      : item.enabled
                        ? 'border-slate-800 bg-slate-950/65 hover:border-slate-700'
                        : 'border-slate-800/60 bg-slate-950/35 opacity-65'
                  }`}
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="mb-1 flex flex-wrap items-center gap-1.5">
                        <span
                          className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-semibold ${catMeta.badgeClass}`}
                        >
                          <CatIcon className="h-3 w-3" />
                          <span>{catMeta.shortLabel}</span>
                        </span>
                        {item.pinned && (
                          <span className="inline-flex items-center gap-0.5 rounded border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-300">
                            <Pin className="h-2.5 w-2.5" />
                            <span>Ưu tiên</span>
                          </span>
                        )}
                        {item.images.length > 0 && (
                          <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-300">
                            {item.images.length} ảnh
                          </span>
                        )}
                      </div>
                      <h3 className="text-xs font-bold text-white">{item.title}</h3>
                    </div>

                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        disabled={busyActionId === item.id}
                        onClick={() => void handleToggleItemPinned(item)}
                        title={item.pinned ? 'Bỏ ghim ưu tiên' : 'Ghim lên đầu cho AI'}
                        className={`rounded-md border p-1 transition ${
                          item.pinned
                            ? 'border-amber-500/40 bg-amber-500/15 text-amber-300'
                            : 'border-slate-800 bg-slate-900 text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        {item.pinned ? (
                          <Pin className="h-3 w-3" />
                        ) : (
                          <PinOff className="h-3 w-3" />
                        )}
                      </button>
                      <button
                        type="button"
                        disabled={busyActionId === item.id}
                        onClick={() => void handleToggleItemEnabled(item)}
                        className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[10px] font-semibold transition ${
                          item.enabled
                            ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25'
                            : 'border-slate-700 bg-slate-900 text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        <Power className="h-3 w-3" />
                        <span>{item.enabled ? 'Đang bật AI' : 'Đang tắt'}</span>
                      </button>
                    </div>
                  </div>

                  {item.content && (
                    <p className="mt-2 whitespace-pre-line text-xs leading-relaxed text-slate-300">
                      {item.content}
                    </p>
                  )}

                  {item.images.length > 0 && (
                    <div className="mt-2.5 flex flex-wrap gap-2">
                      {item.images.map((img) => (
                        <button
                          key={img.id}
                          type="button"
                          onClick={() =>
                            setLightboxImage({
                              url: img.url,
                              title: item.title,
                              caption: img.caption,
                            })
                          }
                          className="group relative overflow-hidden rounded-lg border border-slate-700 bg-slate-900 text-left hover:border-sky-400"
                          title={img.caption || img.original_name}
                        >
                          <img
                            src={img.url}
                            alt={img.caption || img.original_name}
                            className="h-16 w-24 object-cover transition group-hover:scale-105"
                          />
                          {img.caption && (
                            <div className="max-w-[96px] truncate bg-slate-950/90 px-1.5 py-0.5 text-[9px] text-slate-300">
                              {img.caption}
                            </div>
                          )}
                        </button>
                      ))}
                    </div>
                  )}

                  {item.tags.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-1">
                      {item.tags.map((tag) => (
                        <span
                          key={tag}
                          className="rounded-full border border-slate-800 bg-slate-900 px-2 py-0.5 text-[10px] text-slate-400"
                        >
                          #{tag}
                        </span>
                      ))}
                    </div>
                  )}

                  {/* Thanh thao tác kết nối sang các phân khu khác */}
                  <div className="mt-3 flex flex-wrap items-center justify-between gap-1.5 border-t border-slate-800/80 pt-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => handleEditItem(item)}
                        className="rounded-md border border-slate-700 bg-slate-900 px-2 py-1 text-[10px] font-semibold text-slate-200 hover:border-sky-500/50 hover:text-white"
                      >
                        Sửa / Thêm ảnh
                      </button>

                      {item.category === 'objections' && (
                        <button
                          type="button"
                          disabled={busyActionId === `bc_${item.id}`}
                          onClick={() => void handleSyncToBattlecard(item)}
                          className="inline-flex items-center gap-1 rounded-md border border-amber-500/40 bg-amber-500/15 px-2 py-1 text-[10px] font-semibold text-amber-200 hover:bg-amber-500/25 disabled:opacity-50"
                        >
                          {busyActionId === `bc_${item.id}` ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            <ShieldAlert className="h-3 w-3" />
                          )}
                          <span>Đẩy thành Battlecard</span>
                        </button>
                      )}

                      {item.category === 'scripts' && (
                        <button
                          type="button"
                          onClick={() => handleApplyToCopilotScript(item)}
                          className="inline-flex items-center gap-1 rounded-md border border-sky-500/40 bg-sky-500/15 px-2 py-1 text-[10px] font-semibold text-sky-200 hover:bg-sky-500/25"
                        >
                          <ScrollText className="h-3 w-3" />
                          <span>Nạp Kịch bản Bàn Gọi</span>
                        </button>
                      )}
                    </div>

                    {confirmDeleteId === item.id ? (
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          disabled={busyActionId === item.id}
                          onClick={() => void handleDeleteItem(item.id)}
                          className="rounded bg-rose-600 px-2 py-0.5 text-[10px] font-semibold text-white hover:bg-rose-500"
                        >
                          Xác nhận xóa
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(null)}
                          className="rounded border border-slate-700 px-1.5 py-0.5 text-[10px] text-slate-300"
                        >
                          Hủy
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(item.id)}
                        className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[10px] text-slate-400 hover:bg-rose-500/15 hover:text-rose-300"
                      >
                        <Trash2 className="h-3 w-3" />
                        <span>Xóa</span>
                      </button>
                    )}
                  </div>
                </article>
              );
            })
          )}
        </div>
      </section>

      {/* Lightbox xem ảnh phóng to */}
      {lightboxImage && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Xem ảnh dữ liệu bối cảnh"
          onClick={() => setLightboxImage(null)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/85 p-4 backdrop-blur-sm"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="max-h-[90vh] max-w-3xl overflow-hidden rounded-2xl border border-slate-700 bg-slate-900 shadow-2xl"
          >
            <div className="flex items-center justify-between border-b border-slate-800 px-4 py-2.5">
              <span className="truncate text-xs font-semibold text-white">
                {lightboxImage.title}
              </span>
              <button
                type="button"
                onClick={() => setLightboxImage(null)}
                className="rounded-lg p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="flex max-h-[70vh] items-center justify-center bg-slate-950 p-3">
              <img
                src={lightboxImage.url}
                alt={lightboxImage.title}
                className="max-h-[65vh] max-w-full rounded object-contain"
              />
            </div>
            {lightboxImage.caption && (
              <div className="border-t border-slate-800 px-4 py-2.5 text-xs whitespace-pre-line text-slate-200">
                {lightboxImage.caption}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
