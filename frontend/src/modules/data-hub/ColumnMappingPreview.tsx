import React, { useEffect, useMemo, useRef, useState, useCallback } from 'react';
import {
  Table,
  RefreshCw,
  Loader2,
  AlertCircle,
  CheckCircle2,
  Phone,
  Mail,
  Hash,
  Building2,
  User,
  Search,
  Filter,
  FolderDown,
  Rows3,
  X,
  Save,
} from 'lucide-react';
import { useUnifiedWorkspaceStore } from '../../store/useUnifiedWorkspaceStore';
import {
  exportHubXlsxWithPicker,
  fetchHubPreview,
  FOCUS_HUB_TABLE_EVENT,
  syncLeadsToCopilotStore,
} from './dataHubApi';
import { isValidVietnamMobile } from '../../types/unifiedContract';
import {
  type FieldPresenceMode,
  type FieldPresenceScope,
  matchesFieldPresenceFilter,
  patchLeadApi,
} from '../leads/leadsUtils';

const LABEL_MAP: Record<string, { label: string; icon: React.ReactNode }> = {
  cong_ty: { label: 'Tên Công Ty', icon: <Building2 className="w-3.5 h-3.5 text-sky-400" /> },
  ten_khdn: { label: 'Tên Công Ty', icon: <Building2 className="w-3.5 h-3.5 text-sky-400" /> },
  sdt: { label: 'Số Điện Thoại', icon: <Phone className="w-3.5 h-3.5 text-emerald-400" /> },
  phone_khdn: { label: 'Số Điện Thoại', icon: <Phone className="w-3.5 h-3.5 text-emerald-400" /> },
  so_dien_thoai: { label: 'Số Điện Thoại', icon: <Phone className="w-3.5 h-3.5 text-emerald-400" /> },
  email: { label: 'Email', icon: <Mail className="w-3.5 h-3.5 text-indigo-400" /> },
  email_khdn: { label: 'Email', icon: <Mail className="w-3.5 h-3.5 text-indigo-400" /> },
  mst: { label: 'Mã Số Thuế', icon: <Hash className="w-3.5 h-3.5 text-amber-400" /> },
  mst_khdn: { label: 'Mã Số Thuế', icon: <Hash className="w-3.5 h-3.5 text-amber-400" /> },
  ten_khach: { label: 'Người Liên Hệ', icon: <User className="w-3.5 h-3.5 text-purple-400" /> },
  ten_lh: { label: 'Người Liên Hệ', icon: <User className="w-3.5 h-3.5 text-purple-400" /> },
};

export function ColumnMappingPreview() {
  const {
    activeHubFile,
    activeHubPath,
    columnMapping,
    hubPreviewHeaders,
    hubPreviewRows,
    hubPreviewTotal,
    setHubPreviewData,
  } = useUnifiedWorkspaceStore();

  const [loading, setLoading] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [presenceMode, setPresenceMode] = useState<FieldPresenceMode>('all');
  const [presenceScope, setPresenceScope] = useState<FieldPresenceScope>('any');
  const [showAllRows, setShowAllRows] = useState<boolean>(false);
  const [showMapping, setShowMapping] = useState<boolean>(false);
  const [highlightPulse, setHighlightPulse] = useState<boolean>(false);
  const [pendingCellEdits, setPendingCellEdits] = useState<Record<string, Record<string, string>>>({});
  const [editingCell, setEditingCell] = useState<string | null>(null);
  const [savingEdits, setSavingEdits] = useState(false);
  const tableScrollRef = useRef<HTMLDivElement>(null);

  const loadPreview = useCallback(async () => {
    if (!activeHubPath && !activeHubFile) return;
    setLoading(true);
    setError(null);
    try {
      const data = await fetchHubPreview(0);
      setHubPreviewData({
        active_file: data.active_file,
        headers: data.headers || [],
        column_mapping: data.column_mapping || {},
        rows: data.rows || [],
        total: data.total || 0,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Không thể tải dữ liệu xem trước.');
    } finally {
      setLoading(false);
    }
  }, [activeHubPath, activeHubFile, setHubPreviewData]);

  useEffect(() => {
    if (!activeHubPath && !activeHubFile) return;
    let cancelled = false;
    void fetchHubPreview(0)
      .then((data) => {
        if (cancelled) return;
        setHubPreviewData({
          active_file: data.active_file,
          headers: data.headers || [],
          column_mapping: data.column_mapping || {},
          rows: data.rows || [],
          total: data.total || 0,
        });
        setError(null);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(
          err instanceof Error ? err.message : 'Không thể tải dữ liệu xem trước.'
        );
      });
    return () => {
      cancelled = true;
    };
  }, [activeHubPath, activeHubFile, setHubPreviewData]);

  useEffect(() => {
    const onFocusTable = () => {
      setHighlightPulse(true);
      if (tableScrollRef.current) {
        tableScrollRef.current.scrollTo({ top: 0, behavior: 'smooth' });
      }
      window.setTimeout(() => setHighlightPulse(false), 1600);
    };
    window.addEventListener(FOCUS_HUB_TABLE_EVENT, onFocusTable);
    return () => window.removeEventListener(FOCUS_HUB_TABLE_EVENT, onFocusTable);
  }, []);

  const filteredRows = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return hubPreviewRows.filter((row) => {
      if (!matchesFieldPresenceFilter(row, presenceMode, presenceScope)) {
        return false;
      }
      if (!q) return true;
      return Object.values(row).some((v) =>
        String(v ?? '').toLowerCase().includes(q)
      );
    });
  }, [hubPreviewRows, searchQuery, presenceMode, presenceScope]);

  const DEFAULT_PREVIEW_ROWS = 50;
  const visibleRows = useMemo(
    () => (showAllRows ? filteredRows : filteredRows.slice(0, DEFAULT_PREVIEW_ROWS)),
    [filteredRows, showAllRows]
  );

  const isFiltered = presenceMode !== 'all' || searchQuery.trim().length > 0;

  const handleSaveAsXlsx = async () => {
    setExporting(true);
    setError(null);
    setSaveNotice(null);
    try {
      const rowIndices = isFiltered
        ? filteredRows
            .map((r) => Number(r.row_index))
            .filter((n) => Number.isInteger(n) && n >= 2)
        : null;
      const base = (activeHubFile || 'ket_qua').replace(/\.xlsx$/i, '');
      const suggestedName = isFiltered ? `${base}_da_loc.xlsx` : `${base}_ket_qua.xlsx`;
      const res = await exportHubXlsxWithPicker({
        filePath: activeHubPath,
        rowIndices,
        suggestedName,
      });
      if (res.saved && !res.cancelled) {
        setSaveNotice(`Đã lưu ${res.fileName || suggestedName}`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Không thể xuất file .xlsx.');
    } finally {
      setExporting(false);
    }
  };

  const handleSaveCellEdits = async () => {
    const entries = Object.entries(pendingCellEdits);
    if (!entries.length) return;
    setSavingEdits(true);
    setError(null);
    try {
      for (const [rowIndex, updates] of entries) {
        await patchLeadApi(rowIndex, updates);
      }
      setPendingCellEdits({});
      setEditingCell(null);
      setSaveNotice(`Đã lưu thay đổi của ${entries.length} dòng.`);
      await Promise.allSettled([loadPreview(), syncLeadsToCopilotStore()]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Không thể lưu thay đổi dữ liệu.');
    } finally {
      setSavingEdits(false);
    }
  };

  const formatKeyLabel = (key: string) => {
    const lower = key.toLowerCase();
    if (LABEL_MAP[lower]) {
      return LABEL_MAP[lower];
    }
    for (const [k, val] of Object.entries(LABEL_MAP)) {
      if (lower.includes(k)) {
        return val;
      }
    }
    return { label: key, icon: <Table className="w-3.5 h-3.5 text-slate-400" /> };
  };

  const isPhoneColumn = (colName: string) => {
    const l = colName.toLowerCase();
    return l.includes('sdt') || l.includes('phone') || l.includes('dien_thoai') || l.includes('tel');
  };

  const isEmailColumn = (colName: string) => {
    const l = colName.toLowerCase();
    return l.includes('email') || l.includes('mail');
  };

  const isMstColumn = (colName: string) => {
    const l = colName.toLowerCase();
    return l.includes('mst') || l.includes('tax') || l.includes('thue');
  };

  return (
    <div
      className={`panel-surface flex flex-col h-full border rounded-xl overflow-hidden shadow-xl text-slate-100 transition-all ${
        highlightPulse ? 'border-sky-400 ring-2 ring-sky-400/50' : 'border-slate-800/90'
      }`}
    >
      {/* Header bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 bg-slate-900/90 border-b border-slate-800">
        <div className="flex items-center space-x-3">
          <div className="p-2 bg-sky-500/10 border border-sky-500/20 rounded-lg text-sky-400">
            <Table className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-sm font-semibold text-slate-100">Ánh Xạ Cột &amp; Xem Trước Dữ Liệu</h2>
            <p className="text-xs text-slate-400">
              {activeHubFile ? (
                <>
                  Tệp đang chọn: <span className="text-sky-400 font-medium">{activeHubFile}</span> ({hubPreviewTotal} dòng)
                </>
              ) : (
                'Chưa chọn tệp dữ liệu nào'
              )}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          {Object.keys(pendingCellEdits).length > 0 && (
            <>
              <button
                type="button"
                onClick={() => { setPendingCellEdits({}); setEditingCell(null); }}
                disabled={savingEdits}
                className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
              >Hủy sửa</button>
              <button
                type="button"
                onClick={() => void handleSaveCellEdits()}
                disabled={savingEdits}
                className="inline-flex items-center gap-1.5 rounded-lg bg-slate-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-600 disabled:opacity-50"
              >
                {savingEdits ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
                {savingEdits ? 'Đang lưu…' : `Lưu thay đổi (${Object.values(pendingCellEdits).reduce((n, row) => n + Object.keys(row).length, 0)})`}
              </button>
            </>
          )}
          <button
            type="button"
            onClick={() => void handleSaveAsXlsx()}
            disabled={exporting || (!activeHubPath && !activeHubFile)}
            title="Lưu toàn bộ hoặc các dòng đang lọc ra file .xlsx (hỏi vị trí lưu)"
            className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-emerald-500/15 hover:bg-emerald-500/25 disabled:opacity-50 text-xs font-semibold text-emerald-200 rounded-lg border border-emerald-500/40 transition-colors cursor-pointer"
          >
            {exporting ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <FolderDown className="w-3.5 h-3.5 text-emerald-400" />
            )}
            <span>{isFiltered ? `Lưu ${filteredRows.length} dòng (.xlsx)...` : 'Lưu .xlsx...'}</span>
          </button>

          <button
            type="button"
            onClick={() => void loadPreview()}
            disabled={loading || (!activeHubPath && !activeHubFile)}
            className="flex items-center space-x-1.5 px-3 py-1.5 bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-xs font-medium rounded-lg border border-slate-700 transition-colors cursor-pointer"
          >
            {loading ? <Loader2 className="w-3.5 h-3.5 animate-spin text-sky-400" /> : <RefreshCw className="w-3.5 h-3.5 text-slate-300" />}
            <span>Làm mới</span>
          </button>
        </div>
      </div>

      {/* Save Success Banner */}
      {saveNotice && (
        <div className="flex items-center justify-between px-4 py-2 bg-emerald-500/10 border-b border-emerald-500/20 text-emerald-300 text-xs">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-400" />
            <span>{saveNotice}</span>
          </div>
          <button
            type="button"
            onClick={() => setSaveNotice(null)}
            className="text-emerald-300 hover:text-white"
            aria-label="Đóng thông báo lưu"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Error Banner */}
      {error && (
        <div className="flex items-center space-x-2 px-4 py-2.5 bg-rose-500/10 border-b border-rose-500/20 text-rose-300 text-xs">
          <AlertCircle className="w-4 h-4 shrink-0 text-rose-400" />
          <span>{error}</span>
        </div>
      )}

      <button type="button" aria-expanded={showMapping} onClick={() => setShowMapping((v) => !v)} className="flex w-full items-center justify-between gap-2 border-b border-slate-200 bg-slate-50 px-4 py-2 text-left text-xs font-semibold text-slate-700 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200">
        <span>{Object.keys(columnMapping).length >= 8 ? 'Đã khớp 8/8 cột' : `Đã khớp ${Object.keys(columnMapping).length}/8 cột`} — {showMapping ? 'Ẩn ánh xạ' : 'Sửa ánh xạ'}</span><span className="shrink-0">{showMapping ? '−' : '+'}</span>
      </button>
      {showMapping && <div className="p-3.5 bg-slate-950/40 border-b border-slate-800/80">
        <div className="flex items-center justify-between mb-2">
          <span className="text-[11px] font-medium text-slate-400 uppercase tracking-wider">Ánh xạ cột tự động (Auto Column Mapping)</span>
          <span className="text-xs text-slate-500">{Object.keys(columnMapping).length} trường được nhận diện</span>
        </div>

        {Object.keys(columnMapping).length === 0 ? (
          <div className="text-xs text-slate-500 italic py-1">Không có ánh xạ cột nào cho tệp hiện tại.</div>
        ) : (
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-2">
            {Object.entries(columnMapping).map(([targetKey, sourceCol]) => {
              const info = formatKeyLabel(targetKey);
              return (
                <div key={targetKey} className="flex flex-col p-2 bg-slate-900/80 border border-slate-800 rounded-lg">
                  <div className="flex items-center space-x-1.5 text-xs text-slate-400 mb-1">
                    {info.icon}
                    <span className="truncate">{info.label}</span>
                  </div>
                  <div className="text-xs font-semibold text-sky-300 truncate bg-slate-950/60 px-1.5 py-0.5 rounded border border-slate-800">
                    {sourceCol || <span className="text-slate-600 italic">Trống</span>}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>}

      {/* Filter Bar: Key Selling Point, Ghi chú, Tình trạng */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 bg-slate-900/80 border-b border-slate-800 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-slate-500" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Tìm tên, MST, SĐT, ghi chú..."
              className="w-52 rounded-lg border border-slate-700 bg-slate-950 py-1 pl-8 pr-6 text-xs text-slate-100 placeholder:text-slate-500 focus:border-sky-500 focus:outline-none"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                className="absolute right-1.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-white"
                aria-label="Xóa tìm kiếm"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>

          <div className="inline-flex items-center gap-1 rounded-lg border border-slate-800 bg-slate-950 p-0.5 text-[11px]">
            <Filter className="ml-1.5 w-3 h-3 text-sky-400 shrink-0" />
            {(
              [
                { id: 'all', label: 'Tất cả' },
                { id: 'has', label: 'Đã có' },
                { id: 'missing', label: 'Chưa có' },
              ] as Array<{ id: FieldPresenceMode; label: string }>
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setPresenceMode(opt.id)}
                className={`rounded-md px-2 py-0.5 font-semibold transition ${
                  presenceMode === opt.id
                    ? opt.id === 'has'
                      ? 'bg-emerald-500/20 text-emerald-200'
                      : opt.id === 'missing'
                        ? 'bg-amber-500/20 text-amber-200'
                        : 'bg-sky-500/20 text-sky-200'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <select
            aria-label="Lọc theo trường Key Selling Point, Ghi chú hoặc Tình trạng"
            value={presenceScope}
            onChange={(e) => setPresenceScope(e.target.value as FieldPresenceScope)}
            disabled={presenceMode === 'all'}
            className="rounded-lg border border-slate-700 bg-slate-950 px-2 py-1 text-[11px] font-medium text-slate-200 focus:border-sky-500 focus:outline-none disabled:opacity-50"
          >
            <option value="any">KSP / Ghi chú / Tình trạng (≥1 / Trống hết)</option>
            <option value="all3">Đủ cả 3 trường / Thiếu ≥1 trường</option>
            <option value="ksp">Chỉ cột Key Selling Point</option>
            <option value="note">Chỉ cột Ghi chú</option>
            <option value="status">Chỉ cột Tình trạng</option>
          </select>
        </div>

        <div className="flex items-center gap-2">
          <span className="text-[11px] text-slate-400">
            Đang chiếu <strong className="text-sky-300">{visibleRows.length}</strong> /{' '}
            {isFiltered ? `${filteredRows.length} lọc (${hubPreviewTotal} tổng)` : `${hubPreviewTotal} dòng`}
          </span>
          {filteredRows.length > DEFAULT_PREVIEW_ROWS && (
            <button
              type="button"
              onClick={() => setShowAllRows((prev) => !prev)}
              className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-semibold transition ${
                showAllRows
                  ? 'border-sky-500/50 bg-sky-500/15 text-sky-200 hover:bg-sky-500/25'
                  : 'border-slate-700 bg-slate-800 text-slate-200 hover:border-sky-500/50 hover:text-sky-200'
              }`}
            >
              <Rows3 className="h-3 w-3" />
              <span>
                {showAllRows
                  ? `Thu gọn ${DEFAULT_PREVIEW_ROWS} dòng`
                  : `Hiện tất cả (${filteredRows.length} dòng)`}
              </span>
            </button>
          )}
        </div>
      </div>

      {/* Table Section */}
      <div className="flex-1 flex flex-col min-h-0 bg-slate-950/70 relative">
        <div ref={tableScrollRef} className="flex-1 overflow-auto">
          {loading && hubPreviewRows.length === 0 ? (
            <div className="flex flex-col items-center justify-center h-48 space-y-2 text-slate-400">
              <Loader2 className="w-6 h-6 animate-spin text-sky-400" />
              <span className="text-xs">Đang tải dữ liệu xem trước...</span>
            </div>
          ) : hubPreviewHeaders.length === 0 ? (
            <div className="flex flex-col items-center justify-center h-48 space-y-2 text-slate-500">
              <Table className="w-8 h-8 opacity-40" />
              <span className="text-xs">Chưa có dữ liệu bảng để hiển thị. Hãy chọn tệp từ Data Hub.</span>
            </div>
          ) : filteredRows.length === 0 ? (
            <div className="flex flex-col items-center justify-center h-48 space-y-2 text-slate-400">
              <Filter className="w-7 h-7 opacity-40" />
              <span className="text-xs">Không có dòng nào khớp điều kiện lọc hiện tại.</span>
            </div>
          ) : (
            <table className="w-full text-left border-collapse text-xs">
              <thead className="sticky top-0 bg-slate-900 z-10 text-slate-300 border-b border-slate-800">
                <tr>
                  <th className="py-2.5 px-3 font-medium text-slate-500 w-12 text-center border-r border-slate-800">#</th>
                  {hubPreviewHeaders.map((header) => (
                    <th key={header} className="py-2.5 px-3 font-semibold text-slate-200 border-r border-slate-800 last:border-r-0 whitespace-nowrap">
                      {header}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/50">
                {visibleRows.map((row, idx) => (
                  <tr key={`${String(row.row_index ?? idx)}-${idx}`} className="hover:bg-slate-900/40 transition-colors">
                    <td className="py-2 px-3 text-center text-slate-500 font-mono border-r border-slate-800/50">
                      {row.row_index !== undefined ? String(row.row_index) : idx + 1}
                    </td>
                    {hubPreviewHeaders.map((header) => {
                      const val = row[header];
                      const strVal = val !== undefined && val !== null ? String(val) : '';
                      const rowKey = row.row_index !== undefined ? String(row.row_index) : '';
                      const cellKey = `${rowKey}:${header}`;
                      const draftValue = pendingCellEdits[rowKey]?.[header];
                      const currentValue = draftValue ?? strVal;

                      let cellHighlight = '';
                      let isValidMobile = false;

                      if (isPhoneColumn(header)) {
                        isValidMobile = isValidVietnamMobile(strVal);
                        cellHighlight = 'text-sky-300 bg-sky-500/10 font-medium';
                      } else if (isEmailColumn(header) || strVal.includes('@')) {
                        cellHighlight = 'text-emerald-300 bg-emerald-500/10';
                      } else if (isMstColumn(header)) {
                        cellHighlight = 'text-amber-300 bg-amber-500/10 font-mono';
                      }

                      return (
                        <td
                          key={header}
                          title={rowKey ? 'Nhấp đúp để sửa ô này' : 'Không có mã dòng để lưu thay đổi'}
                          onDoubleClick={() => { if (rowKey) setEditingCell(cellKey); }}
                          className={`py-2 px-3 border-r border-slate-800/40 last:border-r-0 truncate max-w-xs ${cellHighlight} ${draftValue !== undefined ? 'ring-1 ring-inset ring-amber-400/70' : ''} ${rowKey ? 'cursor-text' : ''}`}
                        >
                          <div className="flex items-center space-x-1.5 truncate">
                            {editingCell === cellKey ? (
                              <input
                                autoFocus
                                value={currentValue}
                                onChange={(event) => setPendingCellEdits((prev) => ({
                                  ...prev,
                                  [rowKey]: { ...prev[rowKey], [header]: event.target.value },
                                }))}
                                onBlur={() => setEditingCell(null)}
                                onKeyDown={(event) => {
                                  if (event.key === 'Enter') { event.preventDefault(); setEditingCell(null); }
                                  if (event.key === 'Escape') {
                                    event.preventDefault();
                                    setPendingCellEdits((prev) => {
                                      const next = { ...prev, [rowKey]: { ...prev[rowKey] } };
                                      delete next[rowKey][header];
                                      if (!Object.keys(next[rowKey]).length) delete next[rowKey];
                                      return next;
                                    });
                                    setEditingCell(null);
                                  }
                                }}
                                className="w-full min-w-24 rounded border border-sky-500 bg-slate-950 px-1.5 py-1 text-slate-100 outline-none focus:ring-2 focus:ring-sky-500/30"
                              />
                            ) : (
                              <span className="truncate">{currentValue}</span>
                            )}
                            {isPhoneColumn(header) && isValidMobile && (
                              <span title="SĐT hợp lệ" className="inline-flex shrink-0">
                                <CheckCircle2 className="w-3 h-3 text-emerald-400" />
                              </span>
                            )}
                          </div>
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {!showAllRows && filteredRows.length > DEFAULT_PREVIEW_ROWS && (
            <div className="flex items-center justify-center border-t border-slate-800/80 bg-slate-900/70 px-4 py-2.5">
              <button
                type="button"
                onClick={() => setShowAllRows(true)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/45 bg-sky-500/15 px-3 py-1.5 text-xs font-semibold text-sky-200 transition hover:bg-sky-500/25"
              >
                <Rows3 className="h-3.5 w-3.5" />
                <span>
                  Đang mặc định chiếu 50 dòng — Bấm để hiện tất cả {filteredRows.length} dòng
                </span>
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
