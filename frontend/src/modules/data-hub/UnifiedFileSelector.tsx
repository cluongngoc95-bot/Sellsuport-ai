import React, { useEffect, useState, useRef } from 'react';
import { 
  Database, 
  Upload, 
  FileSpreadsheet, 
  CheckCircle2, 
  AlertCircle, 
  Loader2, 
  RefreshCw, 
  Headset, 
  Check 
} from 'lucide-react';
import { useUnifiedWorkspaceStore } from '../../store/useUnifiedWorkspaceStore';
import { 
  fetchHubFiles, 
  uploadHubFile, 
  selectHubFile, 
  fetchHubPreview 
} from './dataHubApi';

export function UnifiedFileSelector() {
  const {
    activeHubFile,
    activeHubPath,
    hubFiles,
    setHubFilesData,
    setHubActiveSelection,
    setHubPreviewData,
    setActiveWorkspaceTab,
  } = useUnifiedWorkspaceStore();

  const [loading, setLoading] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [activating, setActivating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [selectedPathOverride, setSelectedPath] = useState<string>('');
  const selectedPath =
    selectedPathOverride || activeHubPath || hubFiles[0]?.path || '';

  const fileInputRef = useRef<HTMLInputElement>(null);

  const loadHubData = async () => {
    try {
      setLoading(true);
      setError(null);
      const res = await fetchHubFiles();
      setHubFilesData(res);

      if (res.active_path) {
        try {
          const preview = await fetchHubPreview(0);
          setHubPreviewData({
            active_file: res.active_file,
            headers: preview.headers,
            column_mapping: preview.column_mapping,
            rows: preview.rows,
            total: preview.total,
          });
        } catch {
          // Ignore preview fetch errors if file isn't loaded yet
        }
      }
    } catch (err: unknown) {
      if (err instanceof Error) {
        setError(err.message);
      } else {
        setError('Không thể tải danh sách tệp dữ liệu');
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    let cancelled = false;
    void fetchHubFiles()
      .then(async (res) => {
        if (cancelled) return;
        setHubFilesData(res);
        setError(null);
        if (res.active_path) {
          try {
            const preview = await fetchHubPreview(0);
            if (!cancelled) {
              setHubPreviewData({
                active_file: res.active_file,
                headers: preview.headers,
                column_mapping: preview.column_mapping,
                rows: preview.rows,
                total: preview.total,
              });
            }
          } catch {
            // Ignore preview fetch errors if file isn't loaded yet
          }
        }
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(
          err instanceof Error
            ? err.message
            : 'Không thể tải danh sách tệp dữ liệu'
        );
      });
    return () => {
      cancelled = true;
    };
  }, [setHubFilesData, setHubPreviewData]);

  const handleFileUpload = async (file: File) => {
    if (!file) return;
    try {
      setUploading(true);
      setError(null);
      setSuccessMsg(null);
      const res = await uploadHubFile(file);
      if (res.ok) {
        setSuccessMsg(`Tải lên thành công: ${file.name} (${res.row_count} dòng)`);
        await loadHubData();
        const preview = await fetchHubPreview(0);
        setHubPreviewData({
          active_file: res.active_file,
          headers: res.headers,
          column_mapping: res.column_mapping,
          rows: preview.rows,
          total: preview.total,
        });
        setSelectedPath(res.active_path);
      }
    } catch (err: unknown) {
      if (err instanceof Error) {
        setError(err.message);
      } else {
        setError('Tải lên tệp thất bại');
      }
    } finally {
      setUploading(false);
    }
  };

  const handleFileSelectChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      handleFileUpload(file);
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    const file = e.dataTransfer.files?.[0];
    if (file) {
      handleFileUpload(file);
    }
  };

  const handleActivateFile = async (pathStr: string) => {
    if (!pathStr) return;
    try {
      setActivating(true);
      setError(null);
      setSuccessMsg(null);
      const res = await selectHubFile(pathStr);
      if (res.ok) {
        setHubActiveSelection({
          active_file: res.active_file,
          active_path: res.active_path,
          column_mapping: res.column_mapping,
        });
        const preview = await fetchHubPreview(0);
        setHubPreviewData({
          active_file: res.active_file,
          headers: res.headers,
          column_mapping: res.column_mapping,
          rows: preview.rows,
          total: preview.total,
        });
        await loadHubData();
        setSuccessMsg(`Đã kích hoạt tệp: ${res.active_file} và đồng bộ dữ liệu thành công!`);
      }
    } catch (err: unknown) {
      if (err instanceof Error) {
        setError(err.message);
      } else {
        setError('Kích hoạt tệp thất bại');
      }
    } finally {
      setActivating(false);
    }
  };

  return (
    <div className="space-y-6 p-6 bg-slate-900/90 border border-slate-800 rounded-2xl text-slate-100 shadow-xl">
      {/* Header */}
      <div className="flex flex-col gap-3 border-b border-slate-800 pb-4">
        <div>
          <h2 className="text-base font-bold flex items-center gap-2 text-slate-100">
            <Database className="w-5 h-5 shrink-0 text-sky-400" />
            <span>Trung Tâm Dữ Liệu (Data Hub &amp; Kho Tệp)</span>
          </h2>
          <p className="text-xs text-slate-400 mt-1">
            Quản lý, tải lên và chọn tệp Excel nguồn khách hàng cho Bàn Gọi &amp; Chiến dịch.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            onClick={() => loadHubData()}
            disabled={loading}
            className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-medium rounded-lg border border-slate-700 transition disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Làm mới</span>
          </button>
          <button
            onClick={() => setActiveWorkspaceTab('copilot')}
            className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap px-3.5 py-1.5 bg-sky-600 hover:bg-sky-500 text-white text-xs font-medium rounded-lg shadow transition"
          >
            <Headset className="w-3.5 h-3.5" />
            <span>Mở Bàn Gọi ngay</span>
          </button>
        </div>
      </div>

      {/* Notifications */}
      {error && (
        <div className="flex items-center gap-2.5 p-4 bg-rose-950/60 border border-rose-800/80 rounded-xl text-rose-300 text-sm">
          <AlertCircle className="w-5 h-5 flex-shrink-0 text-rose-400" />
          <span>{error}</span>
        </div>
      )}

      {successMsg && (
        <div className="flex items-center gap-2.5 p-4 bg-emerald-950/60 border border-emerald-800/80 rounded-xl text-emerald-300 text-sm">
          <CheckCircle2 className="w-5 h-5 flex-shrink-0 text-emerald-400" />
          <span>{successMsg}</span>
        </div>
      )}

      {/* Upload Box */}
      <div
        onDragOver={(e) => e.preventDefault()}
        onDrop={handleDrop}
        onClick={() => fileInputRef.current?.click()}
        className="border-2 border-dashed border-slate-700 hover:border-sky-500 bg-slate-950/50 hover:bg-slate-950/80 rounded-2xl p-8 text-center cursor-pointer transition flex flex-col items-center justify-center gap-3 group"
      >
        <input
          ref={fileInputRef}
          type="file"
          accept=".xlsx"
          className="hidden"
          onChange={handleFileSelectChange}
        />
        <div className="w-12 h-12 rounded-full bg-slate-900 border border-slate-800 flex items-center justify-center group-hover:scale-110 group-hover:border-sky-500 transition">
          {uploading ? (
            <Loader2 className="w-6 h-6 text-sky-400 animate-spin" />
          ) : (
            <Upload className="w-6 h-6 text-sky-400" />
          )}
        </div>
        <div>
          <p className="text-sm font-medium text-slate-200">
            {uploading ? 'Đang tải lên và xử lý tệp...' : 'Kéo thả tệp Excel (.xlsx) vào đây, hoặc bấm để chọn tệp'}
          </p>
          <p className="text-xs text-slate-500 mt-1">
            Hệ thống sẽ tự động quét và ánh xạ cột dữ liệu khách hàng.
          </p>
        </div>
      </div>

      {/* Files List */}
      <div className="space-y-3">
        <h3 className="text-sm font-semibold text-slate-300 uppercase tracking-wider">
          Danh sách tệp trong kho ({hubFiles.length})
        </h3>

        {loading && hubFiles.length === 0 ? (
          <div className="p-8 text-center text-slate-500 flex flex-col items-center justify-center gap-2 bg-slate-950/30 rounded-xl border border-slate-800">
            <Loader2 className="w-6 h-6 animate-spin text-sky-400" />
            <span className="text-sm">Đang tải danh sách tệp...</span>
          </div>
        ) : hubFiles.length === 0 ? (
          <div className="p-8 text-center text-slate-500 bg-slate-950/30 rounded-xl border border-slate-800 text-sm">
            Chưa có tệp nào trong kho. Vui lòng tải lên tệp Excel đầu tiên.
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3">
            {hubFiles.map((file) => {
              const isActive = file.path === activeHubPath || file.name === activeHubFile;
              const isSelected = selectedPath === file.path;

              return (
                <div
                  key={file.path || file.name}
                  onClick={() => setSelectedPath(file.path)}
                  className={`p-2.5 rounded-xl border transition flex flex-col sm:flex-row sm:items-center justify-between gap-2 cursor-pointer ${
                    isActive
                      ? 'bg-sky-950/30 border-sky-600/60 shadow-lg shadow-sky-950/40'
                      : isSelected
                      ? 'bg-slate-800/70 border-slate-600'
                      : 'bg-slate-950/70 border-slate-800 hover:border-slate-700'
                  }`}
                >
                  <div className="flex min-w-0 flex-1 items-start gap-2 sm:items-center">
                    <div className={`shrink-0 rounded-lg border p-1.5 ${isActive ? 'bg-sky-900/50 border-sky-500 text-sky-400' : 'bg-slate-900 border-slate-800 text-slate-400'}`}>
                      <FileSpreadsheet className="h-5 w-5" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 items-center gap-2">
                        <span title={file.name} className="min-w-0 flex-1 truncate font-semibold text-slate-100 text-sm">{file.name}</span>
                        {isActive && (
                          <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                            <Check className="w-3 h-3" /> Đang dùng
                          </span>
                        )}
                      </div>
                      <div className="flex min-w-0 items-center gap-1 whitespace-nowrap text-[11px] text-slate-400 mt-1.5">
                        <span className="shrink-0"><strong className="text-slate-200">{file.row_count}</strong> dòng</span><span className="shrink-0">•</span>
                        <span className="shrink-0"><strong className="text-slate-200">{file.size_kb}</strong> KB</span>
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-2 self-end sm:self-center">
                    {!isActive && (
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          handleActivateFile(file.path);
                        }}
                        disabled={activating}
                        className="shrink-0 whitespace-nowrap px-2 py-1.5 bg-slate-800 hover:bg-sky-600 text-slate-200 hover:text-white text-[11px] font-medium rounded-lg border border-slate-700 hover:border-sky-500 transition disabled:opacity-50"
                      >
                        {activating && selectedPath === file.path ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin inline mr-1" />
                        ) : null}
                        Kích hoạt
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Action Footer for Selected */}
      {selectedPath && (
        <div className="flex flex-col sm:flex-row items-center justify-between gap-4 p-4 bg-slate-950/80 border border-slate-800 rounded-xl">
          <div className="text-xs text-slate-400 truncate max-w-md">
            Đã chọn: <span className="font-mono text-slate-200">{selectedPath}</span>
          </div>
          <button
            onClick={() => handleActivateFile(selectedPath)}
            disabled={activating || selectedPath === activeHubPath}
            className="w-full sm:w-auto px-5 py-2.5 bg-emerald-600 hover:bg-emerald-500 disabled:bg-slate-800 disabled:text-slate-600 text-white text-sm font-semibold rounded-xl shadow transition flex items-center justify-center gap-2"
          >
            {activating ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <CheckCircle2 className="w-4 h-4" />
            )}
            Kích hoạt & Đồng bộ sang Bàn Gọi + Chiến dịch
          </button>
        </div>
      )}
    </div>
  );
}
