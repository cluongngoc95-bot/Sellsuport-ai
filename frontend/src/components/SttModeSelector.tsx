import { Cpu, FlaskConical, Globe, Play, Sparkles, Square, Volume2 } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTelesaleStore } from '../store/useTelesaleStore';
import { useUnifiedWorkspaceStore } from '../store/useUnifiedWorkspaceStore';
import type { HybridSttMode, HybridSttResponse } from '../types/unifiedContract';

const REAL_MODE_OPTIONS: Array<{
  id: HybridSttMode;
  label: string;
  badge: string;
  tooltip: string;
  icon: typeof Globe;
}> = [
  {
    id: 'browser_webspeech',
    label: 'Mic trình duyệt',
    badge: 'Web Speech',
    tooltip:
      'Nhận dạng giọng nói tiếng Việt trực tiếp từ micro trình duyệt Chrome/Edge và đưa qua bộ RAG.',
    icon: Globe,
  },
  {
    id: 'local_lightweight',
    label: 'STT Offline',
    badge: 'Local AI',
    tooltip:
      'Chạy mô hình nhận dạng giọng nói cục bộ (Silero VAD + Faster-Whisper), không gửi âm thanh ra ngoài.',
    icon: Cpu,
  },
];

const DEMO_SCENARIOS: Array<{ id: string; label: string; sampleText: string }> = [
  {
    id: 'gia_cao',
    label: 'Phản đối: Giá cao (15 sale)',
    sampleText:
      'Đội bên anh có 15 bạn sale nhưng nói thật chị thấy chi phí gói này hơi cao so với ngân sách quý này bên anh.',
  },
  {
    id: 'dang_dung_ben_khac',
    label: 'Đang dùng bên khác',
    sampleText:
      'Hiện tại bên chị đang dùng phần mềm CRM của đơn vị khác ổn định rồi em, chưa muốn thay tổng đài mới.',
  },
  {
    id: 'bao_mat_du_lieu',
    label: 'Lo ngại bảo mật PII',
    sampleText:
      'Bên anh làm tài chính nên rất lo ngại bảo mật và sợ lộ dữ liệu khách hàng khi kết nối ra ngoài.',
  },
  {
    id: 'hoi_y_kien_sep',
    label: 'Cần hỏi ý kiến sếp',
    sampleText:
      'Ý tưởng ổn đấy nhưng anh không tự quyết được, phải trình sếp và ban giám đốc duyệt ngân sách đã em ạ.',
  },
  {
    id: 'ngai_thao_tac',
    label: 'Sợ nhân viên ngại dùng',
    sampleText:
      'Mấy bạn nhân viên bên chị ngại dùng phần mềm mới vì sợ rườm rà và lười nhập tay báo cáo lắm.',
  },
  {
    id: 'do_chinh_xac_giong_noi',
    label: 'Hỏi giọng vùng miền / Ồn',
    sampleText:
      'Đội anh có giọng miền trung, miền nam và gọi ngoài đường ồn thì Bluetooth nghe có bị nhầm chữ hay trễ không?',
  },
  {
    id: 'thoi_gian_trien_khai',
    label: 'Hỏi triển khai & Đào tạo',
    sampleText:
      'Triển khai hệ thống mới cho 20 nhân sự mất bao lâu, đội ngũ có phải đào tạo lại phức tạp không?',
  },
  {
    id: 'dung_thu_poc',
    label: 'Muốn test thử (PoC)',
    sampleText:
      'Nghe cũng thiết thực, bên em có cho team anh 8 bạn sale test thử PoC một tuần trên dữ liệu thật trước không?',
  },
  {
    id: 'tich_hop_he_thong',
    label: 'Nối tổng đài & Đồng bộ Excel',
    sampleText:
      'Bên anh có tổng đài sẵn và danh sách trên file Excel, kết nối xong có đồng bộ dữ liệu sang CRM được không?',
  },
  {
    id: 'quy_mo_nho_dac_thu',
    label: 'Team nhỏ / Ngành đặc thù',
    sampleText:
      'Team bên chị quy mô nhỏ chỉ 5 bạn làm bất động sản đặc thù thì gói nhỏ có phù hợp không em?',
  },
  {
    id: 'gui_tai_lieu',
    label: 'Đề nghị gửi tài liệu',
    sampleText:
      'Em cứ gửi bảng giá và tài liệu qua email để anh xem trước rồi có gì tuần sau trao đổi nhé.',
  },
  {
    id: 'dang_ban',
    label: 'Đang bận / Hẹn gọi lại',
    sampleText:
      'Anh đang bận họp với đối tác một chút, sáng mai 9h30 em gọi lại trao đổi sau nhé.',
  },
  {
    id: 'hoan_sang_thang_sau',
    label: 'Hẹn sang tháng sau',
    sampleText:
      'Cuối tháng này bên anh mới hết hợp đồng cũ nên để sang tháng sau rồi anh cân nhắc triển khai tiếp nhé.',
  },
  {
    id: 'chot_lich_demo',
    label: 'Tín hiệu tốt: Hẹn Demo',
    sampleText:
      'Nghe hợp lý đấy, thứ năm lúc 9h30 em gửi link qua email đặt lịch Demo 15 phút cho anh và trưởng phòng xem chi tiết nhé.',
  },
  {
    id: 'khong_nhu_cau',
    label: 'Chưa có nhu cầu',
    sampleText:
      'Cảm ơn em nhé nhưng giai đoạn này công ty anh chưa có nhu cầu triển khai thêm công cụ mới đâu.',
  },
  {
    id: 'tu_choi_thang',
    label: 'Từ chối thẳng',
    sampleText:
      'Thôi bên anh không mua đâu em ơi, xóa số đừng gọi lại làm phiền anh nhé.',
  },
];

export interface DemoSpeakingInterimDetail {
  text: string;
  done: boolean;
}

export function SttModeSelector() {
  const mode = useUnifiedWorkspaceStore((s) => s.hybridSttMode);
  const setMode = useUnifiedWorkspaceStore((s) => s.setHybridSttMode);
  const isDemoMode = useTelesaleStore((s) => s.settings.mockPhone);
  const appendTranscript = useTelesaleStore((s) => s.appendTranscript);

  const [scenario, setScenario] = useState<string>('gia_cao');
  const [isSpeakingDemo, setIsSpeakingDemo] = useState(false);
  const [lastResult, setLastResult] = useState<HybridSttResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  const speakingTimerRef = useRef<number | null>(null);
  const cancelStreamRef = useRef<boolean>(false);

  const stopDemoStream = useCallback(() => {
    cancelStreamRef.current = true;
    if (speakingTimerRef.current !== null) {
      window.clearTimeout(speakingTimerRef.current);
      speakingTimerRef.current = null;
    }
    setIsSpeakingDemo(false);
    window.dispatchEvent(
      new CustomEvent<DemoSpeakingInterimDetail>('telesale:demo-speaking-interim', {
        detail: { text: '', done: true },
      })
    );
  }, []);

  useEffect(() => {
    return () => {
      if (speakingTimerRef.current !== null) {
        window.clearTimeout(speakingTimerRef.current);
      }
    };
  }, []);

  // Nếu tắt chế độ Giả lập Demo thì dừng luồng phát thử đang chạy và trả mode về Web Speech
  useEffect(() => {
    if (!isDemoMode) {
      stopDemoStream();
      if (mode === 'mock_transcript') {
        setMode('browser_webspeech');
      }
    } else if (mode !== 'mock_transcript') {
      setMode('mock_transcript');
    }
  }, [isDemoMode, mode, setMode, stopDemoStream]);

  useEffect(() => {
    const onSelectScenario = (event: Event) => {
      const nextScenario = (event as CustomEvent<string>).detail;
      if (typeof nextScenario === 'string' && DEMO_SCENARIOS.some((s) => s.id === nextScenario)) {
        setScenario(nextScenario);
      }
    };
    const onResetWorkspace = () => {
      stopDemoStream();
      setLastResult(null);
      setError(null);
    };
    window.addEventListener('telesale:select-demo-scenario', onSelectScenario);
    window.addEventListener('telesale:reset-workspace', onResetWorkspace);
    return () => {
      window.removeEventListener('telesale:select-demo-scenario', onSelectScenario);
      window.removeEventListener('telesale:reset-workspace', onResetWorkspace);
    };
  }, [stopDemoStream]);

  const handleToggleDemoMode = () => {
    const nextDemo = !isDemoMode;
    window.dispatchEvent(new CustomEvent<boolean>('telesale:set-demo-mode', { detail: nextDemo }));
  };

  const runDemoScript = async () => {
    if (isSpeakingDemo) {
      stopDemoStream();
      return;
    }

    cancelStreamRef.current = false;
    setIsSpeakingDemo(true);
    setError(null);

    try {
      const selectedSample =
        DEMO_SCENARIOS.find((s) => s.id === scenario)?.sampleText ??
        DEMO_SCENARIOS[0].sampleText;

      let data: HybridSttResponse;
      try {
        const res = await fetch('/api/stt/transcribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            mode: 'mock_transcript',
            scenario,
            transcript_text: selectedSample,
          }),
        });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        data = (await res.json()) as HybridSttResponse;
      } catch {
        data = {
          transcript: selectedSample,
          source: 'mock',
          latency_ms: 4.5,
          battlecard_triggered: null,
        };
      }
      const fullText = (data.transcript || selectedSample).trim();
      const words = fullText.split(/\s+/).filter(Boolean);

      if (words.length === 0) {
        setIsSpeakingDemo(false);
        return;
      }

      // Phát từng từ một kèm "..." như khách hàng đang nói thật vào điện thoại
      await new Promise<void>((resolve) => {
        let idx = 0;
        const step = () => {
          if (cancelStreamRef.current) {
            resolve();
            return;
          }
          idx += 1;
          const partial = words.slice(0, idx).join(' ');
          window.dispatchEvent(
            new CustomEvent<DemoSpeakingInterimDetail>('telesale:demo-speaking-interim', {
              detail: { text: partial, done: false },
            })
          );

          if (idx >= words.length) {
            speakingTimerRef.current = window.setTimeout(() => {
              resolve();
            }, 260);
            return;
          }

          const currentWord = words[idx - 1] ?? '';
          const hasPausePunct = /[,.;!?]/.test(currentWord);
          const delayMs = hasPausePunct ? 250 : 115;
          speakingTimerRef.current = window.setTimeout(step, delayMs);
        };
        step();
      });

      if (cancelStreamRef.current) {
        return;
      }

      // Chốt câu hoàn chỉnh vào Live Transcript và đóng dòng "..."
      window.dispatchEvent(
        new CustomEvent<DemoSpeakingInterimDetail>('telesale:demo-speaking-interim', {
          detail: { text: '', done: true },
        })
      );
      setLastResult(data);
      appendTranscript(fullText, 'customer');
      window.dispatchEvent(
        new CustomEvent<HybridSttResponse>('telesale:stt-demo-result', {
          detail: { ...data, transcript: fullText },
        })
      );
    } catch (err) {
      window.dispatchEvent(
        new CustomEvent<DemoSpeakingInterimDetail>('telesale:demo-speaking-interim', {
          detail: { text: '', done: true },
        })
      );
      setError(err instanceof Error ? err.message : 'Không gọi được /api/stt/transcribe');
    } finally {
      speakingTimerRef.current = null;
      setIsSpeakingDemo(false);
    }
  };

  return (
    <div className="flex flex-col gap-1.5">
      {/* Thanh trên: Chọn nguồn thu thật + Nút ngoài cùng "Giả lập Demo" */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-950/90 px-2.5 py-1.5 text-xs">
        <div className="flex flex-wrap items-center gap-1">
          <span
            title="Chọn chế độ chuyển giọng nói thành văn bản (Speech-to-Text) cho cuộc gọi"
            className="mr-1 text-[10px] font-semibold uppercase tracking-wider text-slate-400"
          >
            Nguồn lời thoại:
          </span>
          {REAL_MODE_OPTIONS.map((opt) => {
            const Icon = opt.icon;
            const active = !isDemoMode && mode === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                title={opt.tooltip}
                onClick={() => {
                  if (isDemoMode) {
                    window.dispatchEvent(
                      new CustomEvent<boolean>('telesale:set-demo-mode', { detail: false })
                    );
                  }
                  setMode(opt.id);
                  window.dispatchEvent(
                    new CustomEvent('telesale:set-audio-mode', {
                      detail: opt.id === 'browser_webspeech' ? 'browser' : 'direct',
                    })
                  );
                }}
                className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition ${
                  active
                    ? 'border-sky-500/60 bg-sky-500/20 text-sky-200'
                    : 'border-slate-700/80 bg-slate-900 text-slate-400 hover:text-slate-200'
                }`}
              >
                <Icon className="h-3 w-3" />
                <span>{opt.label}</span>
                <span className="rounded bg-slate-800 px-1 text-[9px] text-slate-300">
                  {opt.badge}
                </span>
              </button>
            );
          })}
        </div>

        {/* Nút ngoài cùng bên phải: Bật/Tắt chế độ Giả lập Demo */}
        <button
          type="button"
          aria-pressed={isDemoMode}
          onClick={handleToggleDemoMode}
          title={
            isDemoMode
              ? 'Đang bật chế độ Giả lập Demo — bấm để ẩn thanh kịch bản mẫu và quay về chế độ gọi thật'
              : 'Bật chế độ Giả lập Demo để mở thanh phát kịch bản khách hàng nói thử mà không cần gọi điện thật'
          }
          className={`demo-mode-outer-btn inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] font-bold transition ${
            isDemoMode
              ? 'border-amber-400 bg-amber-500 text-slate-950 shadow-md shadow-amber-500/25'
              : 'border-amber-500/45 bg-amber-500/10 text-amber-300 hover:bg-amber-500/20'
          }`}
        >
          <FlaskConical className="h-3.5 w-3.5 shrink-0" />
          <span>{isDemoMode ? 'Giả lập Demo: BẬT' : 'Giả lập Demo'}</span>
        </button>
      </div>

      {/* Thanh Phát kịch bản nói — ẨN mặc định, CHỈ HIỆN & HIGHLIGHT nổi bật khi bật chế độ Giả lập Demo */}
      {isDemoMode && (
        <div className="demo-player-highlight-bar flex flex-wrap items-center justify-between gap-2 rounded-xl border-2 border-amber-400/80 bg-amber-500/15 px-3 py-2 text-xs shadow-md shadow-amber-500/15">
          <div className="flex items-center gap-1.5">
            <span className="inline-flex items-center gap-1 rounded-full bg-amber-500 px-2 py-0.5 text-[10px] font-extrabold uppercase tracking-wide text-slate-950">
              <Sparkles className="h-3 w-3" />
              <span>Chế độ Demo</span>
            </span>
            <span className="hidden text-[11px] font-medium text-amber-200 sm:inline">
              Chọn tình huống &amp; phát giọng khách nói trực tiếp:
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <select
              aria-label="Chọn kịch bản khách hàng phản đối"
              title="Chọn kịch bản tình huống khách hàng phản đối để phát thử từng chữ vào Live Transcript"
              value={scenario}
              disabled={isSpeakingDemo}
              onChange={(e) => setScenario(e.target.value)}
              className="rounded-lg border border-amber-500/50 bg-slate-900 px-2.5 py-1.5 text-[11px] font-semibold text-slate-100 focus:border-amber-400 focus:outline-none disabled:opacity-60"
            >
              {DEMO_SCENARIOS.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.label}
                </option>
              ))}
            </select>

            <button
              type="button"
              onClick={() => void runDemoScript()}
              title={
                isSpeakingDemo
                  ? 'Dừng phát kịch bản khách đang nói'
                  : 'Mô phỏng khách hàng đang nói trực tiếp từng chữ một (kèm "...") để kiểm thử bắt từ khóa và bật thẻ RAG thời gian thực'
              }
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[11px] font-bold text-white shadow-sm transition ${
                isSpeakingDemo
                  ? 'bg-rose-600 hover:bg-rose-500'
                  : 'bg-emerald-600 hover:bg-emerald-500'
              }`}
            >
              {isSpeakingDemo ? (
                <>
                  <Volume2 className="h-3.5 w-3.5 animate-pulse" />
                  <span>Khách đang nói...</span>
                  <Square className="h-2.5 w-2.5 fill-current" />
                </>
              ) : (
                <>
                  <Play className="h-3.5 w-3.5 fill-current" />
                  <span>Phát kịch bản nói</span>
                </>
              )}
            </button>

            {lastResult && !isSpeakingDemo && (
              <span
                title="Độ trễ xử lý STT & trạng thái khớp kho tri thức Hybrid RAG"
                className="rounded-md border border-emerald-500/40 bg-emerald-500/15 px-2 py-1 font-mono text-[10px] font-semibold text-emerald-300"
              >
                {lastResult.source} · {lastResult.latency_ms}ms
                {lastResult.battlecard_triggered ? ' · KB Hit' : ''}
              </span>
            )}
            {error && <span className="text-[10px] font-semibold text-rose-400">{error}</span>}
          </div>
        </div>
      )}
    </div>
  );
}
