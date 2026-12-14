import {
  ArrowDownUp,
  Check,
  LayoutGrid,
  Monitor,
  Moon,
  SlidersHorizontal,
  Sun,
  Type,
  X,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
  resolveEffectiveTheme,
  useUnifiedWorkspaceStore,
} from '../../store/useUnifiedWorkspaceStore';
import type {
  LayoutScrollMode,
  ThemeMode,
  UiScaleMode,
} from '../../types/unifiedContract';

const THEME_OPTIONS: Array<{
  id: ThemeMode;
  label: string;
  icon: typeof Sun;
}> = [
  { id: 'light', label: 'Sáng', icon: Sun },
  { id: 'dark', label: 'Tối', icon: Moon },
];

const LAYOUT_OPTIONS: Array<{
  id: LayoutScrollMode;
  title: string;
  desc: string;
  icon: typeof LayoutGrid;
}> = [
  {
    id: 'auto',
    title: 'Tự động thông minh',
    desc: 'Màn lớn ghim 1 khung; màn nhỏ/zoom cuộn trang mượt',
    icon: LayoutGrid,
  },
  {
    id: 'cockpit',
    title: 'Ghim 1 màn hình (Cockpit)',
    desc: 'Cố định 3 cột trong khung nhìn, cuộn riêng từng ô',
    icon: Monitor,
  },
  {
    id: 'scroll',
    title: 'Cuộn trang mượt (Thoáng)',
    desc: 'Mở rộng khung đọc thoải mái, ghim thanh điều hướng trên đỉnh',
    icon: ArrowDownUp,
  },
];

const SCALE_OPTIONS: Array<{
  id: UiScaleMode;
  label: string;
  desc: string;
}> = [
  { id: 'auto', label: 'Tự động', desc: 'Auto' },
  { id: 'compact', label: 'Nhỏ gọn (14px)', desc: '14px' },
  { id: 'normal', label: 'Chuẩn (16px)', desc: '16px' },
  { id: 'large', label: 'Chữ lớn (18px)', desc: '18px' },
];

export function ThemeLayoutControl() {
  const [showPopover, setShowPopover] = useState(false);
  const popoverRef = useRef<HTMLDivElement>(null);

  const themeMode = useUnifiedWorkspaceStore((s) => s.themeMode);
  const setThemeMode = useUnifiedWorkspaceStore((s) => s.setThemeMode);
  const uiScale = useUnifiedWorkspaceStore((s) => s.uiScale);
  const setUiScale = useUnifiedWorkspaceStore((s) => s.setUiScale);
  const layoutMode = useUnifiedWorkspaceStore((s) => s.layoutMode);
  const setLayoutMode = useUnifiedWorkspaceStore((s) => s.setLayoutMode);

  const effectiveTheme = resolveEffectiveTheme(themeMode);

  useEffect(() => {
    if (!showPopover) return;

    const onMouseDown = (e: MouseEvent) => {
      if (
        popoverRef.current &&
        !popoverRef.current.contains(e.target as Node)
      ) {
        setShowPopover(false);
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setShowPopover(false);
      }
    };

    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [showPopover]);

  const displayTriggerLabel = themeMode === 'dark' ? 'Tối' : 'Sáng';

  return (
    <div className="flex items-center gap-1.5">
      <div ref={popoverRef} className="relative">
        <button
          type="button"
          aria-expanded={showPopover}
          onClick={() => setShowPopover((v) => !v)}
          className="display-trigger-btn inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 transition hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
        >
          <SlidersHorizontal className="h-3.5 w-3.5 text-sky-400" />
          <span className="hidden sm:inline">{displayTriggerLabel}</span>
        </button>

        {showPopover && (
          <div className="topbar-popover absolute right-0 top-full z-50 mt-2 w-80 rounded-xl border border-slate-200 bg-white p-3 text-slate-900 shadow-2xl dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100">
            <div className="mb-3 flex items-center justify-between border-b border-slate-800 pb-2">
              <span className="text-xs font-bold text-slate-100">
                Bố cục, Cuộn trang &amp; Cỡ chữ
              </span>
              <button
                type="button"
                onClick={() => setShowPopover(false)}
                className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
                aria-label="Đóng tùy chọn hiển thị"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>

            <div className="space-y-4">
              <div>
                <div className="mb-1.5 text-[11px] font-semibold text-slate-500 dark:text-slate-400">Giao diện</div>
                <div className="grid grid-cols-2 gap-1.5">
                  {THEME_OPTIONS.filter((o) => o.id !== 'professional').map((item) => {
                    const Icon = item.icon;
                    const active = effectiveTheme === item.id || (themeMode === 'professional' && item.id === 'light');
                    return <button key={item.id} type="button" aria-pressed={active} onClick={() => setThemeMode(item.id)} className={`inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border px-2 py-1.5 text-xs font-semibold ${active ? 'border-blue-700 bg-blue-700 text-white dark:border-sky-500 dark:bg-sky-500/20 dark:text-sky-100' : 'border-slate-200 text-slate-600 dark:border-slate-700 dark:text-slate-300'}`}><Icon className="h-3.5 w-3.5" />{item.label}</button>;
                  })}
                </div>
              </div>
              {/* Section 1: Frame & Scroll Mode */}
              <div>
                <div className="mb-1.5 text-[11px] font-semibold text-slate-400">
                  Chế độ Khung &amp; Cuộn trang
                </div>
                <div className="space-y-1.5">
                  {LAYOUT_OPTIONS.map((opt) => {
                    const active = layoutMode === opt.id;
                    const Icon = opt.icon;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => setLayoutMode(opt.id)}
                        className={`flex w-full items-start justify-between gap-2.5 rounded-lg border px-2.5 py-2 text-left transition ${
                          active
                            ? 'border-sky-500/50 bg-sky-500/15 text-sky-100'
                            : 'border-slate-800 bg-slate-950/60 text-slate-300 hover:border-slate-700 hover:bg-slate-800/70'
                        }`}
                      >
                        <Icon className="mt-0.5 h-4 w-4 shrink-0 text-sky-400" />
                        <div className="min-w-0 flex-1">
                          <div className="text-xs font-semibold">
                            {opt.title}
                          </div>
                          <div className="text-[10px] text-slate-400">
                            {opt.desc}
                          </div>
                        </div>
                        {active && (
                          <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-sky-400" />
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Section 2: Font Size & UI Scale Grid */}
              <div>
                <div className="mb-1.5 flex items-center justify-between text-[11px] font-semibold text-slate-400">
                  <span>Cỡ chữ &amp; Mật độ</span>
                  <Type className="h-3 w-3 text-sky-400" />
                </div>
                <div className="grid grid-cols-2 gap-1.5">
                  {SCALE_OPTIONS.map((opt) => {
                    const active = uiScale === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => setUiScale(opt.id)}
                        className={`flex items-center justify-between rounded-lg border px-2 py-1.5 text-left text-xs transition ${
                          active
                            ? 'border-sky-500/50 bg-sky-500/15 text-sky-100'
                            : 'border-slate-800 bg-slate-950/60 text-slate-300 hover:border-slate-700 hover:bg-slate-800/70'
                        }`}
                      >
                        <span className="font-medium">{opt.label}</span>
                        {active && (
                          <Check className="h-3 w-3 shrink-0 text-sky-400" />
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Section 3: OS Preference Sync */}
              <div className="border-t border-slate-800 pt-2.5">
                <button
                  type="button"
                  onClick={() => setThemeMode('system')}
                  className={`flex w-full items-center justify-between rounded-lg border px-2.5 py-2 text-xs transition ${
                    themeMode === 'system'
                      ? 'border-sky-500/50 bg-sky-500/15 text-sky-100'
                      : 'border-slate-800 bg-slate-950/60 text-slate-300 hover:border-slate-700 hover:bg-slate-800/70'
                  }`}
                >
                  <div className="flex items-center gap-2">
                    <Monitor className="h-3.5 w-3.5 text-slate-400" />
                    <span className="font-medium">
                      Theo giao diện hệ điều hành (System)
                    </span>
                  </div>
                  {themeMode === 'system' && (
                    <Check className="h-3.5 w-3.5 text-sky-400" />
                  )}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
