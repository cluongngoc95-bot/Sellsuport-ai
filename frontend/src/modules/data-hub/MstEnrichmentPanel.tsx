import {
  AlertCircle,
  CheckCircle2,
  FolderDown,
  Loader2,
  Play,
  RefreshCw,
  Search,
  Square,
  Table,
  Terminal,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useUnifiedWorkspaceStore } from '../../store/useUnifiedWorkspaceStore';
import type { EnrichmentOverwriteMode } from '../../types/unifiedContract';
import {
  cancelEnrichmentJob,
  emitFocusHubTable,
  exportHubXlsxWithPicker,
  fetchEnrichmentStatus,
  fetchHubFiles,
  fetchHubPreview,
  selectHubFile,
  startEnrichmentJob,
  syncLeadsToCopilotStore,
} from './dataHubApi';

export function MstEnrichmentPanel() {
  const activeHubFile = useUnifiedWorkspaceStore((s) => s.activeHubFile);
  const activeHubPath = useUnifiedWorkspaceStore((s) => s.activeHubPath);
  const hubPreviewHeaders = useUnifiedWorkspaceStore(
    (s) => s.hubPreviewHeaders
  );
  const enrichmentStatus = useUnifiedWorkspaceStore((s) => s.enrichmentStatus);
  const setEnrichmentStatus = useUnifiedWorkspaceStore(
    (s) => s.setEnrichmentStatus
  );
  const setHubFilesData = useUnifiedWorkspaceStore((s) => s.setHubFilesData);
  const setHubActiveSelection = useUnifiedWorkspaceStore((s) => s.setHubActiveSelection);
  const setHubPreviewData = useUnifiedWorkspaceStore((s) => s.setHubPreviewData);

  const [mstColumn, setMstColumn] = useState<string>('');
  const [provinceFilter, setProvinceFilter] = useState<string>('Hà Nội');
  const [onlyActive, setOnlyActive] = useState<boolean>(true);
  const [enrichIndustry, setEnrichIndustry] = useState<boolean>(true);
  const [industryUseAi, setIndustryUseAi] = useState<boolean>(true);
  const [overwriteMode, setOverwriteMode] =
    useState<EnrichmentOverwriteMode>('append_red');
  const [saveInPlace, setSaveInPlace] = useState<boolean>(true);
  const [customOutputPath, setCustomOutputPath] = useState<string>('');
  const [isExporting, setIsExporting] = useState<boolean>(false);
  const [isShowingTable, setIsShowingTable] = useState<boolean>(false);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const prevStatusRef = useRef<string | null>(null);

  const refreshAllAfterCompletion = useCallback(async () => {
    await Promise.allSettled([
      syncLeadsToCopilotStore(),
      fetchHubFiles().then(setHubFilesData),
      fetchHubPreview(0).then((preview) =>
        setHubPreviewData({
          active_file: preview.active_file,
          headers: preview.headers,
          column_mapping: preview.column_mapping,
          rows: preview.rows,
          total: preview.total,
        })
      ),
    ]);
  }, [setHubFilesData, setHubPreviewData]);

  // Initial fetch (async callback only, no synchronous setState in effect)
  useEffect(() => {
    let cancelled = false;
    void fetchEnrichmentStatus()
      .then((res) => {
        if (cancelled) return;
        prevStatusRef.current = res.status;
        setEnrichmentStatus(res);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [setEnrichmentStatus]);

  const currentStatus = enrichmentStatus?.status ?? 'idle';

  // Poll every 1200ms while running
  useEffect(() => {
    if (currentStatus !== 'running') return;
    const timer = window.setInterval(() => {
      void fetchEnrichmentStatus()
        .then((next) => {
          const prev = prevStatusRef.current;
          prevStatusRef.current = next.status;
          setEnrichmentStatus(next);
          if (prev === 'running' && next.status === 'completed') {
            void refreshAllAfterCompletion();
          }
        })
        .catch(() => {});
    }, 1200);
    return () => window.clearInterval(timer);
  }, [currentStatus, refreshAllAfterCompletion, setEnrichmentStatus]);

  const handleRefreshStatus = async () => {
    try {
      const res = await fetchEnrichmentStatus();
      prevStatusRef.current = res.status;
      setEnrichmentStatus(res);
      setLocalError(null);
    } catch (err) {
      setLocalError(
        err instanceof Error ? err.message : 'Không thể kiểm tra trạng thái MST.'
      );
    }
  };

  const handleStart = async () => {
    const filePath = activeHubPath ?? activeHubFile ?? '';
    if (!filePath) {
      setLocalError('Vui lòng chọn hoặc tải lên file Excel trước.');
      return;
    }
    setSubmitting(true);
    setLocalError(null);
    setSaveNotice(null);
    try {
      await startEnrichmentJob({
        file_path: filePath,
        mst_column: mstColumn,
        province_filter: provinceFilter.trim(),
        only_active: onlyActive,
        overwrite_mode: overwriteMode,
        save_in_place: saveInPlace,
        output_path: !saveInPlace ? customOutputPath.trim() : '',
        enrich_industry: enrichIndustry,
        industry_use_ai: industryUseAi,
      });
      const statusRes = await fetchEnrichmentStatus();
      prevStatusRef.current = statusRes.status;
      setEnrichmentStatus(statusRes);
    } catch (err) {
      setLocalError(
        err instanceof Error ? err.message : 'Không thể bắt đầu tra cứu MST.'
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleSaveResultAs = async () => {
    setIsExporting(true);
    setLocalError(null);
    setSaveNotice(null);
    try {
      const targetOut = enrichmentStatus?.output_file || activeHubPath || undefined;
      const baseName =
        (targetOut ? targetOut.split(/[/\\]/).pop() : activeHubFile) || 'ket_qua_mst.xlsx';
      const suggested = baseName.toLowerCase().endsWith('.xlsx')
        ? baseName
        : `${baseName}.xlsx`;
      const res = await exportHubXlsxWithPicker({
        filePath: targetOut,
        suggestedName: suggested,
      });
      if (res.saved && !res.cancelled) {
        setSaveNotice(`Đã lưu kết quả .xlsx: ${res.fileName || suggested}`);
      }
    } catch (err) {
      setLocalError(
        err instanceof Error ? err.message : 'Không thể lưu file kết quả .xlsx.'
      );
    } finally {
      setIsExporting(false);
    }
  };

  const handleShowResultToTable = async () => {
    setIsShowingTable(true);
    setLocalError(null);
    try {
      const targetOut = enrichmentStatus?.output_file;
      if (targetOut && targetOut !== activeHubPath) {
        const selected = await selectHubFile(targetOut);
        if (selected.ok) {
          setHubActiveSelection({
            active_file: selected.active_file,
            active_path: selected.active_path,
            column_mapping: selected.column_mapping,
          });
        }
      }
      await refreshAllAfterCompletion();
      emitFocusHubTable();
      setSaveNotice('Đã chiếu kết quả mới nhất ra bảng bên phải.');
    } catch (err) {
      setLocalError(
        err instanceof Error ? err.message : 'Không thể chiếu kết quả ra bảng.'
      );
    } finally {
      setIsShowingTable(false);
    }
  };

  const handleCancel = async () => {
    setSubmitting(true);
    setLocalError(null);
    try {
      await cancelEnrichmentJob();
      const statusRes = await fetchEnrichmentStatus();
      prevStatusRef.current = statusRes.status;
      setEnrichmentStatus(statusRes);
    } catch (err) {
      setLocalError(
        err instanceof Error ? err.message : 'Không thể dừng tra cứu MST.'
      );
    } finally {
      setSubmitting(false);
    }
  };

  const isRunning = currentStatus === 'running';
  const total = enrichmentStatus?.total ?? 0;
  const processed = enrichmentStatus?.processed ?? 0;
  const percent =
    total > 0 ? Math.min(100, Math.round((processed / total) * 100)) : 0;
  const hasFile = Boolean(activeHubPath || activeHubFile);

  return (
    <section className="flex flex-col gap-3 rounded-xl border border-slate-800 bg-slate-900/90 p-3.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-amber-500/15 text-amber-400">
            <Search className="h-4 w-4" />
          </div>
          <div>
            <h2 className="text-sm font-semibold text-slate-100">
              Tra cứu &amp; Làm giàu MST VietQR
            </h2>
            <p className="text-[11px] text-slate-400">
              Tra tự động 3 nguồn (VietQR / Esgoo / Xinvoice GDT) &amp; lĩnh vực KD
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={() => void handleRefreshStatus()}
          className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 px-2 py-1 text-[11px] text-slate-300 transition hover:bg-slate-700"
          title="Làm mới trạng thái"
        >
          <RefreshCw className="h-3 w-3" />
        </button>
      </div>

      {/* Config Form */}
      <div className="space-y-2.5 text-xs">
        <div>
          <label className="mb-1 block text-[11px] font-medium text-slate-400">
            Cột Mã số thuế (MST)
          </label>
          <select
            value={mstColumn}
            onChange={(e) => setMstColumn(e.target.value)}
            disabled={isRunning}
            className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-100 focus:border-sky-500 focus:outline-none disabled:opacity-60"
          >
            <option value="">Tự động nhận diện cột MST</option>
            {hubPreviewHeaders.map((header) => (
              <option key={header} value={header}>
                {header}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label className="mb-1 block text-[11px] font-medium text-slate-400">
            Lọc Tỉnh / Thành phố (để trống = Toàn quốc)
          </label>
          <div className="flex items-center gap-1.5">
            <input
              type="text"
              value={provinceFilter}
              onChange={(e) => setProvinceFilter(e.target.value)}
              disabled={isRunning}
              placeholder="Ví dụ: Hà Nội, TP.HCM..."
              className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-100 placeholder:text-slate-600 focus:border-sky-500 focus:outline-none disabled:opacity-60"
            />
            {provinceFilter && (
              <button
                type="button"
                onClick={() => setProvinceFilter('')}
                disabled={isRunning}
                className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 px-2 py-1.5 text-[11px] text-slate-300 transition hover:bg-slate-700 disabled:opacity-60"
                title="Xóa lọc tỉnh để quét toàn quốc"
              >
                <X className="h-3 w-3" />
                <span>Toàn quốc</span>
              </button>
            )}
          </div>
        </div>

        <div className="grid grid-cols-2 gap-1.5 rounded-lg border border-slate-800 bg-slate-950/70 p-1">
          <button
            type="button"
            disabled={isRunning}
            onClick={() => setOverwriteMode('append_red')}
            className={`rounded-md px-2 py-1.5 text-[11px] font-medium transition ${
              overwriteMode === 'append_red'
                ? 'bg-rose-500/20 text-rose-200 ring-1 ring-rose-500/40'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            Ghi bổ sung chữ đỏ
          </button>
          <button
            type="button"
            disabled={isRunning}
            onClick={() => setOverwriteMode('empty_only')}
            className={`rounded-md px-2 py-1.5 text-[11px] font-medium transition ${
              overwriteMode === 'empty_only'
                ? 'bg-sky-500/20 text-sky-200 ring-1 ring-sky-500/40'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            Chỉ điền ô trống
          </button>
        </div>

        <div className="flex flex-col gap-1.5 rounded-lg border border-slate-800 bg-slate-950/60 p-2.5">
          <label className="flex cursor-pointer items-center justify-between gap-2 text-[11px] text-slate-200">
            <span>Chỉ DN đang hoạt động</span>
            <input
              type="checkbox"
              checked={onlyActive}
              disabled={isRunning}
              onChange={(e) => setOnlyActive(e.target.checked)}
              className="h-3.5 w-3.5 rounded border-slate-600 bg-slate-900 accent-emerald-500"
            />
          </label>
          <label className="flex cursor-pointer items-center justify-between gap-2 text-[11px] text-slate-200">
            <span title="Điền thêm 2 cột: Lĩnh vực hoạt động & Ngành nghề kinh doanh chính (chữ đỏ)">
              Bổ sung lĩnh vực hoạt động, kinh doanh chính
            </span>
            <input
              type="checkbox"
              checked={enrichIndustry}
              disabled={isRunning}
              onChange={(e) => setEnrichIndustry(e.target.checked)}
              className="h-3.5 w-3.5 rounded border-slate-600 bg-slate-900 accent-amber-500"
            />
          </label>
          {enrichIndustry && (
            <label className="flex cursor-pointer items-center justify-between gap-2 pl-2.5 text-[10px] text-slate-400">
              <span>Dùng AI phân tích ngành khi API không có sẵn</span>
              <input
                type="checkbox"
                checked={industryUseAi}
                disabled={isRunning}
                onChange={(e) => setIndustryUseAi(e.target.checked)}
                className="h-3 w-3 rounded border-slate-600 bg-slate-900 accent-violet-500"
              />
            </label>
          )}
          <label className="flex cursor-pointer items-center justify-between gap-2 text-[11px] text-slate-200">
            <span>Cập nhật trực tiếp file đang mở</span>
            <input
              type="checkbox"
              checked={saveInPlace}
              disabled={isRunning}
              onChange={(e) => setSaveInPlace(e.target.checked)}
              className="h-3.5 w-3.5 rounded border-slate-600 bg-slate-900 accent-sky-500"
            />
          </label>
          {!saveInPlace && (
            <div className="mt-1 border-t border-slate-800/80 pt-1.5">
              <label className="mb-1 block text-[10px] font-medium text-slate-400">
                Vị trí / Tên file kết quả mới (.xlsx) trên máy (tùy chọn)
              </label>
              <input
                type="text"
                value={customOutputPath}
                onChange={(e) => setCustomOutputPath(e.target.value)}
                disabled={isRunning}
                placeholder="VD: /home/admin/Desktop/ket_qua_mst.xlsx"
                className="w-full rounded-md border border-slate-700 bg-slate-950 px-2 py-1 text-[11px] text-slate-100 placeholder:text-slate-600 focus:border-sky-500 focus:outline-none disabled:opacity-60"
              />
            </div>
          )}
        </div>
      </div>

      {/* Start / Save As / Cancel Buttons */}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => void handleStart()}
          disabled={isRunning || submitting || !hasFile}
          className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-amber-500 px-3 py-2 text-xs font-semibold text-slate-950 transition hover:bg-amber-400 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {isRunning ? (
            <>
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              <span>Đang tra cứu ({percent}%)</span>
            </>
          ) : (
            <>
              <Play className="h-3.5 w-3.5" />
              <span>Chạy tra cứu MST</span>
            </>
          )}
        </button>

        <button
          type="button"
          onClick={() => void handleSaveResultAs()}
          disabled={isRunning || isExporting || !hasFile}
          title="Chọn thư mục và lưu kết quả ra file .xlsx"
          className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-emerald-500/45 bg-emerald-500/15 px-3 py-2 text-xs font-semibold text-emerald-200 transition hover:bg-emerald-500/25 disabled:cursor-not-allowed disabled:opacity-45"
        >
          {isExporting ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <FolderDown className="h-3.5 w-3.5" />
          )}
          <span>Lưu .xlsx...</span>
        </button>

        {isRunning && (
          <button
            type="button"
            onClick={() => void handleCancel()}
            disabled={submitting}
            className="inline-flex items-center gap-1 rounded-lg border border-rose-500/50 bg-rose-500/15 px-3 py-2 text-xs font-semibold text-rose-200 transition hover:bg-rose-500/25 disabled:opacity-50"
          >
            <Square className="h-3.5 w-3.5" />
            <span>Dừng</span>
          </button>
        )}
      </div>

      {saveNotice && (
        <div className="flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1.5 text-[11px] text-emerald-200">
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
          <span className="truncate">{saveNotice}</span>
        </div>
      )}

      {/* Errors */}
      {(localError || enrichmentStatus?.error) && (
        <div className="flex items-start gap-2 rounded-lg border border-rose-500/40 bg-rose-500/10 px-2.5 py-2 text-[11px] text-rose-200">
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" />
          <span>{localError ?? enrichmentStatus?.error}</span>
        </div>
      )}

      {/* Progress & Stats */}
      {enrichmentStatus && enrichmentStatus.status !== 'idle' && (
        <div className="space-y-2 rounded-lg border border-slate-800 bg-slate-950/70 p-2.5 text-[11px]">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1 font-semibold text-slate-200">
              {enrichmentStatus.status === 'completed' ? (
                <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
              ) : (
                <Loader2
                  className={`h-3.5 w-3.5 ${
                    isRunning
                      ? 'animate-spin text-amber-400'
                      : 'text-slate-400'
                  }`}
                />
              )}
              <span>
                Trạng thái: {enrichmentStatus.status.toUpperCase()} ({processed}/
                {total})
              </span>
            </span>
            <span className="font-mono font-bold text-amber-300">
              {percent}%
            </span>
          </div>

          <div className="h-2 w-full overflow-hidden rounded-full bg-slate-800">
            <div
              className={`h-full transition-all duration-300 ${
                enrichmentStatus.status === 'completed'
                  ? 'bg-emerald-500'
                  : enrichmentStatus.status === 'error'
                    ? 'bg-rose-500'
                    : 'bg-amber-400'
              }`}
              style={{ width: `${percent}%` }}
            />
          </div>

          <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-400">
            <span className="text-emerald-300">
              Khớp: {enrichmentStatus.matched}
            </span>
            <span>Bỏ qua: {enrichmentStatus.skipped}</span>
            {enrichmentStatus.current_mst && (
              <span className="font-mono text-sky-300">
                MST: {enrichmentStatus.current_mst}
              </span>
            )}
          </div>

          {enrichmentStatus.output_file && (
            <div className="truncate text-[10px] text-slate-400" title={enrichmentStatus.output_file}>
              File đầu ra: {enrichmentStatus.output_file}
            </div>
          )}

          {enrichmentStatus.status !== 'running' && (
            <div className="flex flex-wrap items-center gap-1.5 pt-1">
              <button
                type="button"
                onClick={() => void handleShowResultToTable()}
                disabled={isShowingTable}
                className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-sky-500/45 bg-sky-500/15 px-2.5 py-1.5 text-[11px] font-semibold text-sky-200 transition hover:bg-sky-500/25 disabled:opacity-50"
              >
                {isShowingTable ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Table className="h-3.5 w-3.5 text-sky-400" />
                )}
                <span>Show kết quả ra bảng</span>
              </button>
              <button
                type="button"
                onClick={() => void handleSaveResultAs()}
                disabled={isExporting}
                className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-emerald-500/45 bg-emerald-500/15 px-2.5 py-1.5 text-[11px] font-semibold text-emerald-200 transition hover:bg-emerald-500/25 disabled:opacity-50"
              >
                <FolderDown className="h-3.5 w-3.5 text-emerald-400" />
                <span>Lưu .xlsx...</span>
              </button>
            </div>
          )}
        </div>
      )}

      {/* Console Log */}
      <div className="rounded-lg border border-slate-800 bg-slate-950 p-2">
        <div className="mb-1 flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-slate-400">
          <Terminal className="h-3 w-3 text-sky-400" />
          <span>Console Tra cứu MST</span>
        </div>
        <div className="max-h-32 min-h-[56px] overflow-y-auto font-mono text-[11px] leading-relaxed text-slate-300">
          {enrichmentStatus?.recent_logs &&
          enrichmentStatus.recent_logs.length > 0 ? (
            enrichmentStatus.recent_logs.map((line, idx) => (
              <div key={`${idx}-${line.slice(0, 16)}`} className="truncate">
                {line}
              </div>
            ))
          ) : (
            <div className="text-slate-600">
              Chưa có nhật ký chạy tra cứu MST.
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
