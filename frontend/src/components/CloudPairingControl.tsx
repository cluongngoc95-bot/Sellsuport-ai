import { Check, Cloud, Copy, Link2, Link2Off, RefreshCw, Terminal, X } from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState } from 'react';

interface CloudStatusResponse {
  mode: string;
  session_id: string;
  agent_connected: boolean;
  agent_info?: {
    hostname?: string;
    platform?: string;
    connected_at?: string;
  } | null;
  active_code?: string | null;
  expires_at?: number | null;
}

interface PairCreateResponse {
  ok: boolean;
  code: string;
  session_id: string;
  expires_at: number;
  command_hint: string;
}

export function CloudPairingControl() {
  const [isCloudflareEnv, setIsCloudflareEnv] = useState(false);
  const [agentConnected, setAgentConnected] = useState(false);
  const [agentHost, setAgentHost] = useState<string | null>(null);
  const [pairCode, setPairCode] = useState<string | null>(null);
  const [commandHint, setCommandHint] = useState<string>('');
  const [loadingCode, setLoadingCode] = useState(false);
  const [copied, setCopied] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const titleId = useId();

  const refreshCloudStatus = useCallback(async () => {
    try {
      const res = await fetch('/api/cloud/status');
      if (!res.ok) return;
      const data = (await res.json()) as CloudStatusResponse;
      setAgentConnected(Boolean(data.agent_connected));
      setAgentHost(data.agent_info?.hostname ?? null);
      if (data.active_code) {
        setPairCode(data.active_code);
        setCommandHint(
          `cd backend && python -m app.cloud_agent --url ${window.location.origin} --code ${data.active_code}`
        );
      }
    } catch {
      // Ignore offline check errors
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    void fetch('/api/health')
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { env?: string; runtime?: string; agent_connected?: boolean } | null) => {
        if (cancelled || !data) return;
        if (data.env === 'cloudflare' || data.runtime === 'cloudflare-workers') {
          setIsCloudflareEnv(true);
          setAgentConnected(Boolean(data.agent_connected));
          void refreshCloudStatus();
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [refreshCloudStatus]);

  useEffect(() => {
    if (!isCloudflareEnv) return;
    const onAgentState = (ev: Event) => {
      const connected = (ev as CustomEvent<boolean>).detail;
      if (typeof connected === 'boolean') {
        setAgentConnected(connected);
        if (connected) {
          void refreshCloudStatus();
        }
      }
    };
    window.addEventListener('telesale:cloud-agent-state', onAgentState);
    return () => window.removeEventListener('telesale:cloud-agent-state', onAgentState);
  }, [isCloudflareEnv, refreshCloudStatus]);

  // Progressive enhancement fallback for browsers lacking native `<dialog closedby="any">`
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || 'closedBy' in HTMLDialogElement.prototype) return;

    let pressedOutside = false;
    const isOutside = (e: PointerEvent) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    const onPointerDown = (e: PointerEvent) => {
      pressedOutside = e.target === dialog && isOutside(e);
    };
    const onPointerUp = (e: PointerEvent) => {
      if (pressedOutside && e.target === dialog && isOutside(e)) {
        dialog.close();
      }
      pressedOutside = false;
    };

    dialog.addEventListener('pointerdown', onPointerDown);
    dialog.addEventListener('pointerup', onPointerUp);
    return () => {
      dialog.removeEventListener('pointerdown', onPointerDown);
      dialog.removeEventListener('pointerup', onPointerUp);
    };
  }, [isCloudflareEnv]);

  const generatePairingCode = useCallback(async () => {
    setLoadingCode(true);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/cloud/pair/create', { method: 'POST' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as PairCreateResponse;
      setPairCode(data.code);
      setCommandHint(
        `cd backend && python -m app.cloud_agent --url ${window.location.origin} --code ${data.code}`
      );
    } catch {
      setErrorMsg('Không tạo được mã ghép nối. Vui lòng thử lại.');
    } finally {
      setLoadingCode(false);
    }
  }, []);

  const handleOpenModal = async () => {
    dialogRef.current?.showModal();
    await refreshCloudStatus();
    if (!pairCode && !agentConnected) {
      await generatePairingCode();
    }
  };

  const handleDisconnectAgent = async () => {
    try {
      await fetch('/api/cloud/pair/disconnect', { method: 'POST' });
      setAgentConnected(false);
      setAgentHost(null);
      setPairCode(null);
    } catch {
      setErrorMsg('Không thể ngắt kết nối Local Agent.');
    }
  };

  const handleCopyCommand = async () => {
    if (!commandHint) return;
    try {
      await navigator.clipboard.writeText(commandHint);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard blocked
    }
  };

  if (!isCloudflareEnv) {
    return null;
  }

  const formattedCode = pairCode ? `${pairCode.slice(0, 3)} ${pairCode.slice(3)}` : '--- ---';

  return (
    <>
      <button
        type="button"
        onClick={() => void handleOpenModal()}
        title="Ghép nối Local Agent trên máy tính của bạn để gọi qua Bluetooth HFP / Android ADB thật"
        className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-bold shadow-sm transition ${
          agentConnected
            ? 'border-emerald-500/60 bg-emerald-500/15 text-emerald-200 hover:bg-emerald-500/25'
            : 'border-sky-500/50 bg-sky-500/15 text-sky-200 hover:bg-sky-500/25'
        }`}
      >
        <Cloud className="h-3.5 w-3.5 shrink-0" />
        <span className="hidden sm:inline">
          {agentConnected ? `Agent: ${agentHost || 'Đã nối'}` : 'Ghép nối Agent'}
        </span>
      </button>

      <dialog
        ref={dialogRef}
        {...({ closedby: 'any' } as Record<string, unknown>)}
        aria-labelledby={titleId}
        className="m-auto w-[min(92vw,480px)] rounded-2xl border border-slate-700 bg-slate-900 p-0 text-slate-100 shadow-2xl"
      >
        <div className="flex items-center justify-between border-b border-slate-800 px-4 py-3">
          <div className="flex items-center gap-2">
            <Link2 className="h-4 w-4 text-sky-400" />
            <h1 id={titleId} className="text-sm font-bold text-white">
              Ghép nối Local Agent (Bluetooth HFP / ADB)
            </h1>
          </div>
          <form method="dialog">
            <button
              type="submit"
              aria-label="Đóng hộp thoại ghép nối"
              className="rounded-lg p-1 text-slate-400 transition hover:bg-slate-800 hover:text-white"
            >
              <X className="h-4 w-4" />
            </button>
          </form>
        </div>

        <div className="space-y-3.5 p-4 text-xs">
          <p className="leading-relaxed text-slate-300">
            Bản Cloud chạy sẵn chế độ <strong>Giả lập Demo</strong> và{' '}
            <strong>Mic trình duyệt (Web Speech)</strong> không cần cài đặt. Khi cần gọi điện thoại
            thật qua Bluetooth HFP / ADB, hãy chạy Local Agent trên máy tính của bạn (kết nối đi ra,
            không cần mở cổng mạng).
          </p>

          {agentConnected ? (
            <div className="flex items-center justify-between rounded-xl border border-emerald-500/40 bg-emerald-500/10 p-3">
              <div>
                <div className="font-bold text-emerald-300">
                  Local Agent đang trực tuyến ({agentHost || 'local-machine'})
                </div>
                <div className="mt-0.5 text-[11px] text-emerald-200/80">
                  Sẵn sàng điều khiển Bluetooth HFP / Android ADB từ trình duyệt.
                </div>
              </div>
              <button
                type="button"
                onClick={() => void handleDisconnectAgent()}
                className="inline-flex items-center gap-1 rounded-lg border border-rose-500/50 bg-rose-500/15 px-2.5 py-1.5 text-[11px] font-bold text-rose-200 hover:bg-rose-500/25"
              >
                <Link2Off className="h-3.5 w-3.5" />
                <span>Ngắt nối</span>
              </button>
            </div>
          ) : (
            <>
              <div className="flex items-center justify-between rounded-xl border border-slate-700 bg-slate-950 px-3.5 py-3">
                <div>
                  <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                    Mã ghép nối 1 lần (hiệu lực 10 phút)
                  </div>
                  <div className="mt-1 font-mono text-2xl font-extrabold tracking-widest text-sky-300">
                    {loadingCode ? '...' : formattedCode}
                  </div>
                </div>
                <button
                  type="button"
                  disabled={loadingCode}
                  onClick={() => void generatePairingCode()}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-[11px] font-semibold text-slate-200 hover:bg-slate-700 disabled:opacity-50"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${loadingCode ? 'animate-spin' : ''}`} />
                  <span>Đổi mã</span>
                </button>
              </div>

              {commandHint && (
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-[11px] font-semibold text-slate-300">
                    <span className="inline-flex items-center gap-1">
                      <Terminal className="h-3.5 w-3.5 text-sky-400" />
                      <span>Chạy lệnh này trên máy tính của bạn:</span>
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleCopyCommand()}
                      className="inline-flex items-center gap-1 rounded-md border border-sky-500/40 bg-sky-500/15 px-2 py-0.5 text-[10px] font-bold text-sky-200 hover:bg-sky-500/25"
                    >
                      {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                      <span>{copied ? 'Đã chép' : 'Sao chép'}</span>
                    </button>
                  </div>
                  <pre className="overflow-x-auto rounded-xl border border-slate-800 bg-slate-950 p-2.5 font-mono text-[11px] text-emerald-300">
                    {commandHint}
                  </pre>
                </div>
              )}
            </>
          )}

          {errorMsg && <p className="text-[11px] font-semibold text-rose-400">{errorMsg}</p>}
        </div>

        <div className="flex justify-end border-t border-slate-800 px-4 py-2.5">
          <form method="dialog">
            <button
              type="submit"
              autoFocus
              className="rounded-lg bg-slate-800 px-3 py-1.5 text-xs font-bold text-slate-100 hover:bg-slate-700"
            >
              Đóng
            </button>
          </form>
        </div>
      </dialog>
    </>
  );
}
