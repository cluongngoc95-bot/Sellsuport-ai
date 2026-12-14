import {
  AlertCircle,
  ArrowUpDown,
  Brain,
  Filter,
  FileSpreadsheet,
  FolderDown,
  PanelLeftClose,
  PhoneCall,
  RefreshCw,
  Search,
  Users,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTelesaleStore } from '../../store/useTelesaleStore';
import { useUnifiedWorkspaceStore } from '../../store/useUnifiedWorkspaceStore';
import { exportHubXlsxWithPicker } from '../data-hub/dataHubApi';
import {
  type FieldPresenceMode,
  type FieldPresenceScope,
  fetchLeadsApi,
  formatSyncClock,
  getStatusBadgeClass,
  LEAD_FILTER_TABS,
  type LeadMlScore,
  loadLeadsByPathApi,
  matchesFieldPresenceFilter,
  matchesStatusFilter,
  scoreLeadsMlApi,
  subscribeLeadsSyncMeta,
  type LeadFilterTab,
  type LeadsApiResponse,
} from './leadsUtils';

interface LeadListPanelProps {
  onToggleCollapse?: () => void;
}

export function LeadListPanel({ onToggleCollapse }: LeadListPanelProps = {}) {
  const leads = useTelesaleStore((s) => s.leads);
  const selectedLead = useTelesaleStore((s) => s.selectedLead);
  const setLeads = useTelesaleStore((s) => s.setLeads);
  const setSelectedLead = useTelesaleStore((s) => s.setSelectedLead);
  const activeHubFile = useUnifiedWorkspaceStore((s) => s.activeHubFile);
  const setActiveWorkspaceTab = useUnifiedWorkspaceStore((s) => s.setActiveWorkspaceTab);

  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<LeadFilterTab>('Tất cả');
  const [presenceMode, setPresenceMode] = useState<FieldPresenceMode>('all');
  const [presenceScope, setPresenceScope] = useState<FieldPresenceScope>('any');
  const [isExporting, setIsExporting] = useState(false);
  const [activeFile, setActiveFile] = useState<string>('mock_customers.xlsx');
  const [lastSynced, setLastSynced] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [showPathInput, setShowPathInput] = useState<boolean>(false);
  const [localPath, setLocalPath] = useState<string>('');
  const [mlScoresMap, setMlScoresMap] = useState<Record<string, LeadMlScore>>({});
  const [sortByMl, setSortByMl] = useState<boolean>(false);

  useEffect(() => {
    if (leads.length === 0) return;
    let active = true;
    scoreLeadsMlApi(leads)
      .then((res) => {
        if (!active) return;
        const map: Record<string, LeadMlScore> = {};
        for (const item of res.scores) {
          map[item.ID] = item;
        }
        setMlScoresMap(map);
      })
      .catch(() => {
        // Ignore transient ML scoring errors
      });
    return () => {
      active = false;
    };
  }, [leads]);

  const applyLeadsPayload = useCallback(
    (data: LeadsApiResponse) => {
      setLeads(data.leads, data.headers);
      if (data.file) setActiveFile(data.file);
      if (data.last_synced) setLastSynced(data.last_synced);
      if (data.file_path) setLocalPath(data.file_path);
      setErrorMsg(null);
    },
    [setLeads]
  );

  const handleFetchLeads = useCallback(async () => {
    setIsLoading(true);
    setErrorMsg(null);
    try {
      const data = await fetchLeadsApi();
      applyLeadsPayload(data);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Không thể tải danh sách khách hàng.');
    } finally {
      setIsLoading(false);
    }
  }, [applyLeadsPayload]);

  useEffect(() => {
    let active = true;
    fetchLeadsApi()
      .then((data) => {
        if (active) applyLeadsPayload(data);
      })
      .catch((err) => {
        if (active) {
          setErrorMsg(
            err instanceof Error ? err.message : 'Không thể tải danh sách khách hàng.'
          );
        }
      });
    return () => {
      active = false;
    };
  }, [applyLeadsPayload]);

  useEffect(() => {
    return subscribeLeadsSyncMeta((meta) => {
      if (meta.file) setActiveFile(meta.file);
      if (meta.lastSynced) setLastSynced(meta.lastSynced);
    });
  }, []);

  const handleLoadLocalPath = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!localPath.trim()) return;
    setIsLoading(true);
    setErrorMsg(null);
    try {
      const data = await loadLeadsByPathApi(localPath.trim());
      applyLeadsPayload(data);
      setShowPathInput(false);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Không thể mở đường dẫn file .xlsx.');
    } finally {
      setIsLoading(false);
    }
  };

  const filteredLeads = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const matched = leads.filter((lead) => {
      const statusVal = String(lead.Trang_Thai_Goi ?? '');
      if (!matchesStatusFilter(statusVal, statusFilter)) return false;
      if (
        !matchesFieldPresenceFilter(
          lead as unknown as Record<string, unknown>,
          presenceMode,
          presenceScope
        )
      ) {
        return false;
      }
      if (!q) return true;
      const haystack = [
        lead.Ten_Khach,
        lead.SDT,
        lead.Cong_Ty,
        lead.ID,
        lead.Danh_Xung,
        lead.Diem_Cham_Hook,
        lead.Ghi_Chu_Chi_Tiet,
      ]
        .map((v) => String(v ?? '').toLowerCase())
        .join(' ');
      return haystack.includes(q);
    });
    if (!sortByMl) return matched;
    return [...matched].sort((a, b) => {
      const sa = mlScoresMap[a.ID]?.score ?? 0;
      const sb = mlScoresMap[b.ID]?.score ?? 0;
      return sb - sa;
    });
  }, [leads, searchQuery, statusFilter, presenceMode, presenceScope, sortByMl, mlScoresMap]);

  const filterCounts = useMemo(() => {
    const counts: Record<LeadFilterTab, number> = {
      'Tất cả': leads.length,
      'Chưa gọi': 0,
      'Hẹn gọi lại': 0,
      'Quan tâm': 0,
      'Không nhu cầu': 0,
    };
    for (const lead of leads) {
      const status = String(lead.Trang_Thai_Goi ?? '');
      for (const tab of LEAD_FILTER_TABS) {
        if (tab !== 'Tất cả' && matchesStatusFilter(status, tab)) {
          counts[tab] += 1;
        }
      }
    }
    return counts;
  }, [leads]);

  const displayedFile = activeFile || activeHubFile || 'mock_customers.xlsx';

  const calledProgress = useMemo(() => {
    if (leads.length === 0) return { done: 0, pct: 0 };
    const done = leads.filter(
      (l) =>
        Number(l.So_Lan_Goi ?? 0) > 0 ||
        (l.Trang_Thai_Goi && String(l.Trang_Thai_Goi).trim() !== 'Chưa gọi')
    ).length;
    return { done, pct: Math.round((done / leads.length) * 100) };
  }, [leads]);

  const handleListKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      if (filteredLeads.length === 0) return;
      e.preventDefault();
      const idx = filteredLeads.findIndex(
        (l) =>
          selectedLead !== null &&
          (l.ID === selectedLead.ID ||
            (l.row_index !== undefined && l.row_index === selectedLead.row_index))
      );
      const nextIdx =
        e.key === 'ArrowDown'
          ? idx < filteredLeads.length - 1
            ? idx + 1
            : 0
          : idx > 0
            ? idx - 1
            : filteredLeads.length - 1;
      setSelectedLead(filteredLeads[nextIdx]);
    },
    [filteredLeads, selectedLead, setSelectedLead]
  );

  return (
    <section
      onKeyDown={handleListKeyDown}
      className="panel-surface flex h-full min-h-0 flex-col rounded-xl border border-slate-800/90 p-3"
    >
      {/* Header & Excel Actions */}
      <div className="mb-2 flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex shrink-0 items-center gap-1.5 text-sm font-semibold text-slate-100">
          <Users className="h-4 w-4 shrink-0 text-sky-400" />
          <span className="whitespace-nowrap">Danh sách Lead</span>
          <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[11px] font-medium text-slate-300">
            {filteredLeads.length}/{leads.length}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {onToggleCollapse && (
            <button
              type="button"
              onClick={onToggleCollapse}
              aria-label="Thu gọn danh sách khách hàng"
              title="Thu gọn danh sách khách hàng"
              className="inline-flex items-center justify-center rounded-md border border-slate-300 bg-white p-1 text-slate-600 hover:bg-slate-100"
            >
              <PanelLeftClose className="h-3.5 w-3.5" />
            </button>
          )}
          <button type="button" onClick={() => setActiveWorkspaceTab('hub')} className="whitespace-nowrap text-[10px] font-medium text-blue-700 hover:underline dark:text-sky-300">Đổi file</button>
          <button
            type="button"
            disabled={isExporting || leads.length === 0}
            onClick={() => {
              void (async () => {
                setIsExporting(true);
                setErrorMsg(null);
                try {
                  const hasCustomFilter =
                    statusFilter !== 'Tất cả' ||
                    presenceMode !== 'all' ||
                    searchQuery.trim().length > 0;
                  const rowIndices = hasCustomFilter
                    ? filteredLeads
                        .map((l) => Number(l.row_index))
                        .filter((n) => Number.isInteger(n) && n >= 2)
                    : null;
                  const base = displayedFile.replace(/\.xlsx$/i, '');
                  await exportHubXlsxWithPicker({
                    rowIndices,
                    suggestedName: hasCustomFilter
                      ? `${base}_da_loc.xlsx`
                      : `${base}_ket_qua.xlsx`,
                  });
                } catch (err) {
                  setErrorMsg(
                    err instanceof Error ? err.message : 'Không thể lưu file .xlsx.'
                  );
                } finally {
                  setIsExporting(false);
                }
              })();
            }}
            title="Lưu kết quả ra file .xlsx (hỏi vị trí lưu; tự lưu dòng đang lọc nếu có lọc)"
            className="inline-flex items-center rounded-md border border-slate-700 bg-slate-800 p-1 text-emerald-300 transition hover:border-emerald-500/50 hover:bg-slate-700 hover:text-emerald-200 disabled:opacity-45"
          >
            <FolderDown className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={() => void handleFetchLeads()}
            disabled={isLoading}
            title="Đồng bộ lại từ file .xlsx"
            className="inline-flex items-center rounded-md border border-slate-700 bg-slate-800 p-1 text-slate-300 transition hover:border-slate-600 hover:bg-slate-700 hover:text-white disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${isLoading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* Sync Info Bar + Call Progress */}
      <div className="mb-2 rounded-lg border border-slate-800/90 bg-slate-950/60 px-2.5 py-1.5 text-[11px] text-slate-400">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <FileSpreadsheet className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
            <span className="truncate font-medium text-slate-200" title={displayedFile}>
              {displayedFile}
            </span>
          </div>
          <span className="shrink-0 text-[10px] text-slate-400">
            Sync: <strong className="text-slate-300">{formatSyncClock(lastSynced)}</strong>
          </span>
        </div>
        {leads.length > 0 && (
          <div className="mt-1.5">
            <div className="mb-0.5 flex items-center justify-between text-[10px]">
              <span className="text-slate-400">
                Tiến độ: <strong className="text-slate-200">{calledProgress.done}/{leads.length}</strong>
              </span>
              <span className="font-mono font-semibold text-sky-300">{calledProgress.pct}%</span>
            </div>
            <div className="h-1 w-full overflow-hidden rounded-full bg-slate-800">
              <div
                className="h-full rounded-full bg-gradient-to-r from-sky-500 to-emerald-400 transition-all duration-300"
                style={{ width: `${calledProgress.pct}%` }}
              />
            </div>
          </div>
        )}
      </div>

      {/* Local Path Loader */}
      {showPathInput && (
        <form onSubmit={handleLoadLocalPath} className="mb-2 flex gap-1.5">
          <input
            type="text"
            value={localPath}
            onChange={(e) => setLocalPath(e.target.value)}
            placeholder="/đường/dẫn/tới/file_leads.xlsx"
            className="min-w-0 flex-1 rounded-md border border-slate-700 bg-slate-950 px-2.5 py-1 text-xs text-slate-100 placeholder-slate-500 focus:border-sky-500 focus:outline-none"
          />
          <button
            type="submit"
            disabled={isLoading || !localPath.trim()}
            className="shrink-0 rounded-md bg-sky-600 px-2.5 py-1 text-xs font-medium text-white transition hover:bg-sky-500 disabled:opacity-50"
          >
            Nạp
          </button>
        </form>
      )}

      {/* Error Banner */}
      {errorMsg && (
        <div className="mb-2 flex items-start gap-1.5 rounded-lg border border-rose-500/40 bg-rose-500/10 px-2.5 py-1.5 text-[11px] text-rose-200">
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" />
          <span className="leading-snug">{errorMsg}</span>
        </div>
      )}

      {/* Search Box + ML Priority Sort */}
      <div className="mb-2 flex items-center gap-1.5">
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Tìm tên, SĐT, công ty..."
            className="w-full rounded-lg border border-slate-800 bg-slate-950/80 py-1.5 pl-8 pr-7 text-xs text-slate-100 placeholder-slate-500 focus:border-sky-500 focus:outline-none"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              aria-label="Xóa từ khóa tìm kiếm"
              className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-400 hover:bg-slate-800 hover:text-white"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>
        <button
          type="button"
          onClick={() => setSortByMl((prev) => !prev)}
          title="Xếp hạng ưu tiên Lead bằng mô hình Machine Learning (RandomForest)"
          className={`inline-flex shrink-0 items-center gap-1 rounded-lg border px-2 py-1.5 text-[11px] font-semibold transition ${
            sortByMl
              ? 'border-violet-500/60 bg-violet-500/20 text-violet-200'
              : 'border-slate-800 bg-slate-950/80 text-slate-400 hover:border-slate-700 hover:text-slate-200'
          }`}
        >
          <Brain className="h-3.5 w-3.5 text-violet-400" />
          <ArrowUpDown className="h-3 w-3" />
          <span>ML</span>
        </button>
      </div>

      {/* Status Filter Pills */}
      <div className="mb-2 flex flex-wrap gap-1">
        {(['Chưa gọi', 'Hẹn gọi lại', 'Tất cả'] as LeadFilterTab[]).map((tab) => {
          const isActive = statusFilter === tab;
          return (
            <button
              key={tab}
              type="button"
              onClick={() => setStatusFilter(tab)}
              className={`rounded-md px-2 py-0.5 text-[11px] font-medium transition ${
                isActive
                  ? 'bg-sky-500/20 text-sky-300 ring-1 ring-sky-500/50'
                  : 'bg-slate-800/80 text-slate-400 hover:bg-slate-800 hover:text-slate-200'
              }`}
            >
              {tab} ({filterCounts[tab]})
            </button>
          );
        })}
      </div>

      {/* Filter by Key Selling Point / Ghi chú / Tình trạng */}
      <div className="mb-2 flex items-center gap-1 text-[10px]">
        <Filter className="h-3 w-3 shrink-0 text-slate-500" />
        <select
          aria-label="Chọn trường lọc KSP, Ghi chú hoặc Tình trạng"
          value={`${presenceMode}:${presenceScope}`}
          onChange={(e) => { const [mode, scope] = e.target.value.split(':'); setPresenceMode(mode as FieldPresenceMode); setPresenceScope(scope as FieldPresenceScope); }}
          className="min-w-0 flex-1 truncate rounded-md border border-slate-800 bg-slate-950 px-1.5 py-1 text-[10px] text-slate-200 focus:border-sky-500 focus:outline-none disabled:opacity-50"
        >
          <option value="all:any">Không lọc bổ sung</option>
          <option value="has:any">Đã có thông tin</option><option value="missing:any">Thiếu thông tin</option>
          <option value="has:all3">Đủ cả 3 trường</option><option value="missing:all3">Thiếu ít nhất 1 trường</option>
          <option value="has:ksp">Có điểm chạm</option><option value="missing:ksp">Thiếu điểm chạm</option>
          <option value="has:note">Có ghi chú</option><option value="missing:note">Thiếu ghi chú</option>
          <option value="has:status">Có trạng thái</option><option value="missing:status">Thiếu trạng thái</option>
        </select>
      </div>

      {/* Lead Cards List */}
      <div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto pr-1">
        {filteredLeads.length === 0 ? (
          <div className="flex h-28 items-center justify-center rounded-lg border border-dashed border-slate-800 bg-slate-950/40 px-3 text-center text-xs text-slate-500">
            {leads.length === 0
              ? 'Chưa có dữ liệu khách hàng. Hãy upload hoặc nạp file .xlsx.'
              : 'Không tìm thấy khách hàng phù hợp bộ lọc.'}
          </div>
        ) : (
          filteredLeads.map((lead) => {
            const isSelected =
              selectedLead !== null &&
              (selectedLead.ID === lead.ID ||
                (lead.row_index !== undefined &&
                  selectedLead.row_index === lead.row_index));
            const statusText = String(lead.Trang_Thai_Goi || 'Chưa gọi');
            const callCount = Number(lead.So_Lan_Goi ?? 0);
            const mlScore = mlScoresMap[lead.ID];

            return (
              <button
                key={`${lead.ID}_${String(lead.row_index ?? '')}`}
                type="button"
                onClick={() => setSelectedLead(lead)}
                title={
                  mlScore
                    ? `ML Score ${mlScore.score}/100 (${mlScore.tier}): ${mlScore.reasons.join(' • ')}`
                    : undefined
                }
                className={`w-full rounded-lg border p-2.5 text-left transition ${
                  isSelected
                    ? 'border-sky-500/70 border-l-2 border-l-sky-400 bg-sky-500/12 shadow-sm shadow-sky-950/50'
                    : 'border-slate-800/90 bg-slate-950/50 hover:border-slate-700 hover:bg-slate-800/55'
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="truncate text-xs font-semibold text-slate-100">
                      {lead.Danh_Xung ? `${lead.Danh_Xung} ` : ''}
                      {lead.Ten_Khach || '(Chưa có tên)'}
                    </div>
                    <div className="truncate text-[11px] text-slate-400">
                      {lead.Cong_Ty || '—'}
                    </div>
                  </div>
                  <div className="flex shrink-0 flex-col items-end gap-1">
                    <span
                      className={`rounded border px-1.5 py-0.5 text-[10px] font-medium ${getStatusBadgeClass(
                        statusText
                      )}`}
                    >
                      {statusText}
                    </span>
                    {mlScore && (
                      <span
                        className={`inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[9px] font-bold ${
                          mlScore.tier === 'HOT'
                            ? 'bg-emerald-500/20 text-emerald-300'
                            : mlScore.tier === 'WARM'
                              ? 'bg-amber-500/20 text-amber-300'
                              : 'bg-slate-800 text-slate-400'
                        }`}
                      >
                        <Brain className="h-2.5 w-2.5" />
                        <span>
                          {mlScore.tier} {mlScore.score}%
                        </span>
                      </span>
                    )}
                  </div>
                </div>

                <div className="mt-1.5 flex items-center justify-between text-[11px]">
                  <span className="font-mono text-slate-300">{lead.SDT || '—'}</span>
                  <span className="inline-flex items-center gap-1 text-slate-400">
                    <PhoneCall className="h-3 w-3 text-slate-500" />
                    <span>{callCount} lần</span>
                  </span>
                </div>
                {isSelected && mlScore && mlScore.reasons.length > 0 && (
                  <div className="mt-1.5 truncate border-t border-slate-800/80 pt-1 text-[10px] text-violet-300">
                    ML: {mlScore.reasons.join(' • ')}
                  </div>
                )}
              </button>
            );
          })
        )}
      </div>
    </section>
  );
}
