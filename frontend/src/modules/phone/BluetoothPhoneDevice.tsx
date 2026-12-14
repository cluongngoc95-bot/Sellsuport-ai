import {
  BatteryCharging,
  Bluetooth,
  BluetoothConnected,
  Cable,
  ChevronDown,
  Delete,
  Loader2,
  Mic,
  MicOff,
  Phone,
  PhoneOff,
  Power,
  Radio,
  RefreshCw,
  Search,
  ShieldCheck,
  Signal,
  Smartphone,
  Sparkles,
  VolumeX,
  Wifi,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTelesaleStore } from '../../store/useTelesaleStore';
import { useUnifiedWorkspaceStore } from '../../store/useUnifiedWorkspaceStore';
import type { CallState, LeadRow } from '../../types/contract';
import {
  authorizeBluetoothConnection,
  buildPhoneWsUrl,
  connectBluetoothDevice,
  connectWifiAdb,
  dialPhoneNumber,
  disconnectBluetoothDevice,
  fetchPhoneStatus,
  formatDuration,
  hangupPhoneCall,
  scanBluetoothDevices,
  setPhoneTransportMode,
  toggleBluetoothPower,
  togglePhoneMockMode,
  type PhoneStatusResponse,
  type PhoneWsMessage,
} from './phoneApi';

const DEFAULT_PHONE_STATUS: PhoneStatusResponse = {
  adb_installed: false,
  connected: false,
  device_id: null,
  device_model: null,
  connection_type: null,
  mock_mode: false,
};

const KEYPAD_KEYS: Array<{ digit: string; letters: string }> = [
  { digit: '1', letters: '' },
  { digit: '2', letters: 'ABC' },
  { digit: '3', letters: 'DEF' },
  { digit: '4', letters: 'GHI' },
  { digit: '5', letters: 'JKL' },
  { digit: '6', letters: 'MNO' },
  { digit: '7', letters: 'PQRS' },
  { digit: '8', letters: 'TUV' },
  { digit: '9', letters: 'WXYZ' },
  { digit: '*', letters: '' },
  { digit: '0', letters: '+' },
  { digit: '#', letters: '' },
];

const DEMO_PHONE_NUMBER = '0912 345 678';

interface DemoCustomerPreset {
  id: string;
  shortLabel: string;
  tag: string;
  scenarioId: string;
  lead: LeadRow;
}

const DEMO_CUSTOMER_PRESETS: DemoCustomerPreset[] = [
  {
    id: 'demo-lan',
    shortLabel: 'Chị Lan',
    tag: 'Giá cao',
    scenarioId: 'gia_cao',
    lead: {
      ID: 'DEMO-01',
      Danh_Xung: 'Chị',
      Ten_Khach: 'Nguyễn Thị Lan',
      Chuc_Vu: 'Trưởng phòng Mua hàng',
      Cong_Ty: 'VinaLogi Logistics',
      SDT: '0912 345 678',
      Nganh_Nghe: 'Logistics B2B',
      Diem_Cham_Hook: 'Đang tối ưu chi phí đội 25 telesale, rất nhạy cảm về ngân sách.',
      Trang_Thai_Goi: 'Chưa gọi',
      So_Lan_Goi: 0,
      Lan_Goi_Cuoi: '',
      Ghi_Chu_Chi_Tiet: 'Khách quan tâm ROI và thời gian hoàn vốn trong quý.',
    },
  },
  {
    id: 'demo-minh',
    shortLabel: 'Anh Minh',
    tag: 'Bảo mật',
    scenarioId: 'bao_mat_du_lieu',
    lead: {
      ID: 'DEMO-02',
      Danh_Xung: 'Anh',
      Ten_Khach: 'Trần Quang Minh',
      Chuc_Vu: 'CTO',
      Cong_Ty: 'FinPay Fintech',
      SDT: '0909 112 233',
      Nganh_Nghe: 'Fintech / Thanh toán',
      Diem_Cham_Hook: 'Ưu tiên tuyệt đối bảo mật PII và khả năng chạy local/offline.',
      Trang_Thai_Goi: 'Chưa gọi',
      So_Lan_Goi: 0,
      Lan_Goi_Cuoi: '',
      Ghi_Chu_Chi_Tiet: 'Yêu cầu tuân thủ bảo mật dữ liệu khách hàng nghiêm ngặt.',
    },
  },
  {
    id: 'demo-tuan',
    shortLabel: 'Anh Tuấn',
    tag: 'Đối thủ',
    scenarioId: 'dang_dung_ben_khac',
    lead: {
      ID: 'DEMO-03',
      Danh_Xung: 'Anh',
      Ten_Khach: 'Lê Hoàng Tuấn',
      Chuc_Vu: 'Giám đốc Kinh doanh',
      Cong_Ty: 'TechViet SaaS',
      SDT: '0988 776 655',
      Nganh_Nghe: 'Phần mềm B2B',
      Diem_Cham_Hook: 'Đã có tổng đài cũ nhưng sales mới hay lúng túng khi bị từ chối.',
      Trang_Thai_Goi: 'Chưa gọi',
      So_Lan_Goi: 0,
      Lan_Goi_Cuoi: '',
      Ghi_Chu_Chi_Tiet: 'Cần giải pháp trợ lý AI thời gian thực cắm trực tiếp qua điện thoại.',
    },
  },
];

function isValidCallState(value: unknown): value is CallState {
  return value === 'IDLE' || value === 'RINGING' || value === 'OFFHOOK';
}

function getCurrentClock(): string {
  const now = new Date();
  return `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
}

interface BluetoothPhoneDeviceProps {
  speechListening: boolean;
  callElapsedSeconds: number;
}

export function BluetoothPhoneDevice({
  speechListening,
  callElapsedSeconds,
}: BluetoothPhoneDeviceProps) {
  const callState = useTelesaleStore((s) => s.callState);
  const setCallState = useTelesaleStore((s) => s.setCallState);
  const selectedLead = useTelesaleStore((s) => s.selectedLead);
  const setSelectedLead = useTelesaleStore((s) => s.setSelectedLead);
  const clearTranscript = useTelesaleStore((s) => s.clearTranscript);
  const updateSettings = useTelesaleStore((s) => s.updateSettings);

  const silentCallAutoRead = useUnifiedWorkspaceStore((s) => s.silentCallAutoRead);
  const setSilentCallAutoRead = useUnifiedWorkspaceStore((s) => s.setSilentCallAutoRead);
  const triggerBtSilentSession = useUnifiedWorkspaceStore((s) => s.triggerBtSilentSession);

  const [phoneStatus, setPhoneStatus] = useState<PhoneStatusResponse>(DEFAULT_PHONE_STATUS);
  const [wsConnected, setWsConnected] = useState(false);
  const [phoneTab, setPhoneTab] = useState<'dialer' | 'bluetooth'>('dialer');
  const [activePresetId, setActivePresetId] = useState<string>(DEMO_CUSTOMER_PRESETS[0].id);
  const [dialNumber, setDialNumber] = useState(DEMO_CUSTOMER_PRESETS[0].lead.SDT);
  const [clockText, setClockText] = useState(getCurrentClock);
  const [showAdbBackup, setShowAdbBackup] = useState(false);
  const [wifiIpPort, setWifiIpPort] = useState('');
  const [isConnectingWifi, setIsConnectingWifi] = useState(false);

  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isScanningBt, setIsScanningBt] = useState(false);
  const [isTogglingBtPower, setIsTogglingBtPower] = useState(false);
  const [isAuthorizingBt, setIsAuthorizingBt] = useState(false);
  const [btActionMac, setBtActionMac] = useState<string | null>(null);
  const [isTogglingMock, setIsTogglingMock] = useState(false);
  const [isDialing, setIsDialing] = useState(false);
  const [isHangingUp, setIsHangingUp] = useState(false);
  const [micPermState, setMicPermState] = useState<'unknown' | 'granted' | 'denied'>('unknown');
  const [feedback, setFeedback] = useState<{
    type: 'info' | 'success' | 'error';
    text: string;
  } | null>(null);

  const wsConnectedRef = useRef(false);
  const initialSyncDoneRef = useRef(false);
  const prevBtConnectedRef = useRef(false);
  const syncStatusRef = useRef<() => Promise<void>>(async () => {});

  const selectDemoPreset = useCallback(
    (preset: DemoCustomerPreset) => {
      setActivePresetId(preset.id);
      setDialNumber(preset.lead.SDT);
      setSelectedLead(preset.lead);
      window.dispatchEvent(
        new CustomEvent('telesale:select-demo-scenario', { detail: preset.scenarioId })
      );
    },
    [setSelectedLead]
  );

  // Initialize default B2B customer context for AI Smart Reply & Post-Call
  useEffect(() => {
    if (!selectedLead) {
      setSelectedLead(DEMO_CUSTOMER_PRESETS[0].lead);
    }
  }, [selectedLead, setSelectedLead]);

  useEffect(() => {
    const timer = window.setInterval(() => setClockText(getCurrentClock()), 30000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!feedback || feedback.type === 'error') return;
    const timer = window.setTimeout(() => setFeedback(null), 4500);
    return () => window.clearTimeout(timer);
  }, [feedback]);

  const syncStatusFromBackend = useCallback(async () => {
    const status = await fetchPhoneStatus();
    setPhoneStatus(status);

    if (!initialSyncDoneRef.current) {
      initialSyncDoneRef.current = true;
      const hasRealBtHardware = Boolean(
        status.bluetooth?.available || status.bluetooth?.tool_installed || status.bluetooth?.connected
      );
      const hasRealAdbHardware = Boolean(
        status.adb_connected || status.usb_cable_detected || status.adb_installed
      );

      if (status.bluetooth?.connected || status.adb_connected) {
        // Real phone is already connected -> make sure Mock Mode is OFF
        if (status.mock_mode) {
          await setPhoneTransportMode('auto');
          const updated = await fetchPhoneStatus();
          setPhoneStatus(updated);
          updateSettings({ mockPhone: false });
        } else {
          updateSettings({ mockPhone: false });
        }
      } else if (!hasRealBtHardware && !hasRealAdbHardware && !status.mock_mode) {
        // Only auto-enable Mock Mode when running in an environment with ZERO Bluetooth/ADB tools
        await togglePhoneMockMode(true);
        const updated = await fetchPhoneStatus();
        setPhoneStatus(updated);
        updateSettings({ mockPhone: true });
      } else {
        updateSettings({ mockPhone: Boolean(status.mock_mode) });
      }
    } else {
      updateSettings({ mockPhone: Boolean(status.mock_mode) });
    }
  }, [updateSettings]);

  useEffect(() => {
    syncStatusRef.current = syncStatusFromBackend;
  }, [syncStatusFromBackend]);

  useEffect(() => {
    let active = true;
    const perms = navigator.permissions;
    if (!perms?.query) return;
    perms
      .query({ name: 'microphone' as PermissionName })
      .then((res) => {
        if (!active) return;
        const mapState = (s: PermissionState) =>
          s === 'granted' ? 'granted' : s === 'denied' ? 'denied' : 'unknown';
        setMicPermState(mapState(res.state));
        res.onchange = () => {
          if (active) setMicPermState(mapState(res.state));
        };
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  // Smart hybrid routing when a real Bluetooth phone connects:
  // - If backend STT (Groq Whisper / Deepgram / PhoWhisper) is ready -> switch to 2-channel Bluetooth Direct STT
  // - Otherwise (zero-key recruiter setup) -> route Bluetooth HFP into PipeWire Virtual Mic & use Chrome Web Speech
  useEffect(() => {
    const nowBtConnected = Boolean(phoneStatus.bluetooth?.connected && !phoneStatus.mock_mode);
    if (nowBtConnected && !prevBtConnectedRef.current) {
      const canUseBackendDirectStt = Boolean(
        phoneStatus.audio_bridge?.pw_record_available &&
          phoneStatus.audio_bridge?.backend_stt_ready
      );
      if (canUseBackendDirectStt) {
        window.dispatchEvent(new CustomEvent('telesale:set-audio-mode', { detail: 'direct' }));
        if (silentCallAutoRead) triggerBtSilentSession();
      } else {
        window.dispatchEvent(new CustomEvent('telesale:set-audio-mode', { detail: 'browser' }));
        if (phoneStatus.audio_bridge?.pipewire_available) {
          void fetch('/api/audio/route', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              monitor_to_headset: true,
              enable_virtual_mic: true,
              switch_hfp: true,
            }),
          }).catch(() => {});
        }
      }
    }
    prevBtConnectedRef.current = nowBtConnected;
  }, [
    phoneStatus.audio_bridge?.backend_stt_ready,
    phoneStatus.audio_bridge?.pipewire_available,
    phoneStatus.audio_bridge?.pw_record_available,
    phoneStatus.bluetooth?.connected,
    phoneStatus.mock_mode,
    silentCallAutoRead,
    triggerBtSilentSession,
  ]);

  // Khi cuộc gọi Bluetooth thật chuyển sang OFFHOOK: đảm bảo luồng loa/tai nghe & mic laptop 2 chiều
  // được gắn lại (kể cả sau khi quay số hoặc tháo/cắm tai nghe) và tự bật thu transcript 2 bên.
  const prevCallForBridgeRef = useRef<CallState>('IDLE');
  useEffect(() => {
    const prev = prevCallForBridgeRef.current;
    prevCallForBridgeRef.current = callState;
    const isRealBtCall = Boolean(phoneStatus.bluetooth?.connected && !phoneStatus.mock_mode);
    if (prev !== 'OFFHOOK' && callState === 'OFFHOOK' && isRealBtCall) {
      const canUseBackendDirectStt = Boolean(
        phoneStatus.audio_bridge?.pw_record_available &&
          phoneStatus.audio_bridge?.backend_stt_ready
      );
      if (phoneStatus.audio_bridge?.pipewire_available) {
        void fetch('/api/audio/route', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            monitor_to_headset: true,
            enable_virtual_mic: !canUseBackendDirectStt,
            switch_hfp: true,
          }),
        }).catch(() => {});
      }
      if (canUseBackendDirectStt) {
        window.dispatchEvent(new CustomEvent('telesale:set-audio-mode', { detail: 'direct' }));
        if (silentCallAutoRead) triggerBtSilentSession();
      }
    }
  }, [
    callState,
    phoneStatus.audio_bridge?.backend_stt_ready,
    phoneStatus.audio_bridge?.pipewire_available,
    phoneStatus.audio_bridge?.pw_record_available,
    phoneStatus.bluetooth?.connected,
    phoneStatus.mock_mode,
    silentCallAutoRead,
    triggerBtSilentSession,
  ]);

  useEffect(() => {
    const run = () => {
      void syncStatusFromBackend().catch(() => {});
    };
    const kickoffId = window.setTimeout(run, 0);
    const intervalId = window.setInterval(run, 5000);
    return () => {
      window.clearTimeout(kickoffId);
      window.clearInterval(intervalId);
    };
  }, [syncStatusFromBackend]);

  // Real-time WebSocket /ws/phone-state
  useEffect(() => {
    let unmounted = false;
    let ws: WebSocket | null = null;
    let reconnectTimer: number | null = null;
    let pingTimer: number | null = null;
    let retryDelay = 1000;

    const cleanupTimers = () => {
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (pingTimer !== null) {
        window.clearInterval(pingTimer);
        pingTimer = null;
      }
    };

    const connect = () => {
      if (unmounted) return;
      try {
        ws = new WebSocket(buildPhoneWsUrl('/ws/phone-state'));
      } catch {
        reconnectTimer = window.setTimeout(connect, retryDelay);
        retryDelay = Math.min(retryDelay * 1.5, 5000);
        return;
      }

      ws.onopen = () => {
        if (unmounted) return;
        retryDelay = 1000;
        wsConnectedRef.current = true;
        setWsConnected(true);
        pingTimer = window.setInterval(() => {
          if (ws?.readyState === WebSocket.OPEN) ws.send('ping');
        }, 20000);
      };

      ws.onmessage = (event) => {
        if (unmounted || event.data === 'pong') return;
        try {
          const payload = JSON.parse(String(event.data)) as PhoneWsMessage;
          if (typeof payload.agent_connected === 'boolean') {
            window.dispatchEvent(
              new CustomEvent<boolean>('telesale:cloud-agent-state', {
                detail: payload.agent_connected,
              })
            );
          }
          if (payload.type === 'remote_transcript' && payload.text?.trim()) {
            useTelesaleStore
              .getState()
              .appendTranscript(payload.text.trim(), payload.speaker ?? 'customer');
            return;
          }
          if (payload.type === 'bluetooth_auto_disconnected') {
            setFeedback({
              type: 'info',
              text: `Tự ngắt Bluetooth (${payload.device_name || 'Điện thoại'}) do không hoạt động.`,
            });
            void syncStatusRef.current().catch(() => {});
            return;
          }
          const nextState = payload.state ?? payload.call_state;
          if (isValidCallState(nextState)) {
            useTelesaleStore.getState().setCallState(nextState);
          }
        } catch {
          // Ignore malformed WS frames
        }
      };

      ws.onclose = () => {
        wsConnectedRef.current = false;
        if (pingTimer !== null) {
          window.clearInterval(pingTimer);
          pingTimer = null;
        }
        if (unmounted) return;
        setWsConnected(false);
        reconnectTimer = window.setTimeout(connect, retryDelay);
        retryDelay = Math.min(retryDelay * 1.5, 5000);
      };

      ws.onerror = () => {
        ws?.close();
      };
    };

    connect();
    return () => {
      unmounted = true;
      wsConnectedRef.current = false;
      cleanupTimers();
      if (ws) {
        ws.onclose = null;
        ws.close();
      }
    };
  }, []);

  const ensureRealMode = async () => {
    if (phoneStatus.mock_mode) {
      updateSettings({ mockPhone: false });
      await setPhoneTransportMode('auto');
    }
  };

  const handleRefresh = async () => {
    setIsRefreshing(true);
    try {
      await syncStatusFromBackend();
    } catch {
      setFeedback({ type: 'error', text: 'Không kết nối được Backend API (port 8000).' });
    } finally {
      setIsRefreshing(false);
    }
  };

  const handleSetMode = useCallback(async (useMock: boolean) => {
    setIsTogglingMock(true);
    setFeedback(null);
    try {
      updateSettings({ mockPhone: useMock });
      const res = useMock
        ? await togglePhoneMockMode(true)
        : await setPhoneTransportMode('auto');
      const updated = await fetchPhoneStatus();
      setPhoneStatus(updated);
      if (useMock) {
        // Chế độ Giả lập Demo luôn thu trực tiếp từ micro trình duyệt/laptop để người dùng nói thử ngay
        window.dispatchEvent(new CustomEvent('telesale:set-audio-mode', { detail: 'browser' }));
      } else {
        if (!updated.connected && !updated.bluetooth?.connected) {
          setPhoneTab('bluetooth');
        }
        const canUseDirect = Boolean(
          updated.bluetooth?.connected &&
            updated.audio_bridge?.pw_record_available &&
            updated.audio_bridge?.backend_stt_ready
        );
        window.dispatchEvent(
          new CustomEvent('telesale:set-audio-mode', {
            detail: canUseDirect ? 'direct' : 'browser',
          })
        );
      }
      setFeedback({
        type: 'info',
        text:
          res.message ||
          (useMock
            ? 'Đã bật chế độ Giả lập Demo (không gọi SIM thật).'
            : 'Đã chuyển sang chế độ Điện thoại thật (Bluetooth HFP / ADB).'),
      });
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Không đổi được chế độ điện thoại.',
      });
    } finally {
      setIsTogglingMock(false);
    }
  }, [updateSettings]);

  // Đồng bộ 2 chiều với nút "Giả lập Demo" ngoài cùng trên thanh điều khiển giữa
  useEffect(() => {
    const onExternalDemoToggle = (event: Event) => {
      const targetDemo = (event as CustomEvent<boolean>).detail;
      if (typeof targetDemo === 'boolean') {
        void handleSetMode(targetDemo);
      }
    };
    window.addEventListener('telesale:set-demo-mode', onExternalDemoToggle);
    return () => window.removeEventListener('telesale:set-demo-mode', onExternalDemoToggle);
  }, [handleSetMode]);

  const handleToggleBluetoothPower = async () => {
    const nextEnabled = !phoneStatus.bluetooth?.powered;
    setIsTogglingBtPower(true);
    setFeedback(null);
    try {
      if (nextEnabled) await ensureRealMode();
      const res = await toggleBluetoothPower(nextEnabled);
      const updated = await fetchPhoneStatus();
      setPhoneStatus(updated);
      setFeedback({
        type: res.ok ? 'success' : 'error',
        text: res.message || (nextEnabled ? 'Đã bật Bluetooth máy tính.' : 'Đã tắt Bluetooth.'),
      });
    } catch {
      setFeedback({ type: 'error', text: 'Không đổi được nguồn Bluetooth máy tính.' });
    } finally {
      setIsTogglingBtPower(false);
    }
  };

  const handleScanBluetooth = async () => {
    setIsScanningBt(true);
    setFeedback(null);
    try {
      await ensureRealMode();
      const res = await scanBluetoothDevices(6);
      const updated = await fetchPhoneStatus();
      setPhoneStatus(updated);
      setFeedback({
        type: res.ok ? 'info' : 'error',
        text: res.message || 'Đã quét thiết bị Bluetooth xong.',
      });
    } catch {
      setFeedback({ type: 'error', text: 'Không quét được thiết bị Bluetooth.' });
    } finally {
      setIsScanningBt(false);
    }
  };

  const handleConnectBluetooth = async (mac: string) => {
    setBtActionMac(mac);
    setFeedback({
      type: 'info',
      text: 'Đang ghép nối... Nếu điện thoại hiện mã PIN, hãy bấm Ghép đôi / Cho phép.',
    });
    try {
      await ensureRealMode();
      const res = await connectBluetoothDevice(mac);
      const updated = await fetchPhoneStatus();
      setPhoneStatus(updated);
      if (res.ok) {
        updateSettings({ mockPhone: false });
        const canUseDirect = Boolean(
          updated.audio_bridge?.pw_record_available && updated.audio_bridge?.backend_stt_ready
        );
        if (canUseDirect) {
          window.dispatchEvent(new CustomEvent('telesale:set-audio-mode', { detail: 'direct' }));
          if (silentCallAutoRead) triggerBtSilentSession();
        } else {
          window.dispatchEvent(new CustomEvent('telesale:set-audio-mode', { detail: 'browser' }));
        }
      }
      setFeedback({
        type: res.ok ? 'success' : 'error',
        text: res.message || (res.ok ? 'Đã kết nối Bluetooth HFP thành công!' : 'Kết nối thất bại.'),
      });
    } catch {
      setFeedback({ type: 'error', text: 'Lỗi khi kết nối Bluetooth với điện thoại.' });
    } finally {
      setBtActionMac(null);
    }
  };

  const handleDisconnectBluetooth = async (mac?: string) => {
    setBtActionMac(mac ?? 'disconnect');
    setFeedback(null);
    try {
      const res = await disconnectBluetoothDevice(mac);
      const updated = await fetchPhoneStatus();
      setPhoneStatus(updated);
      setFeedback({
        type: res.ok ? 'info' : 'error',
        text: res.message || 'Đã ngắt kết nối Bluetooth.',
      });
    } catch {
      setFeedback({ type: 'error', text: 'Không ngắt được kết nối Bluetooth.' });
    } finally {
      setBtActionMac(null);
    }
  };

  const handleAuthorizePermissions = async () => {
    setIsAuthorizingBt(true);
    setFeedback(null);
    let micOk = micPermState === 'granted';
    if (navigator.mediaDevices?.getUserMedia) {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        stream.getTracks().forEach((track) => track.stop());
        micOk = true;
        setMicPermState('granted');
      } catch {
        micOk = false;
        setMicPermState('denied');
      }
    }
    try {
      await ensureRealMode();
      const res = await authorizeBluetoothConnection(phoneStatus.bluetooth?.device_mac ?? undefined, 180);
      const updated = await fetchPhoneStatus();
      setPhoneStatus(updated);
      setFeedback({
        type: res.ok ? (micOk ? 'success' : 'info') : 'error',
        text: res.message || 'Đã mở quyền ghép nối Bluetooth HFP (180 giây).',
      });
    } catch {
      setFeedback({ type: 'error', text: 'Không gọi được API cấp quyền Bluetooth.' });
    } finally {
      setIsAuthorizingBt(false);
    }
  };

  const handleConnectWifiAdb = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!wifiIpPort.trim()) return;
    setIsConnectingWifi(true);
    setFeedback(null);
    try {
      await ensureRealMode();
      const res = await connectWifiAdb(wifiIpPort);
      const updated = await fetchPhoneStatus();
      setPhoneStatus(updated);
      setFeedback({
        type: res.ok ? 'success' : 'error',
        text: res.message || (res.ok ? 'Đã nối Wi-Fi ADB thành công!' : 'Không nối được Wi-Fi ADB.'),
      });
    } catch {
      setFeedback({ type: 'error', text: 'Lỗi khi kết nối Wi-Fi ADB.' });
    } finally {
      setIsConnectingWifi(false);
    }
  };

  const handleDial = useCallback(async () => {
    if (isDialing || callState !== 'IDLE') return;
    const rawPhone = dialNumber.trim() || DEMO_PHONE_NUMBER;
    setIsDialing(true);
    setFeedback(null);
    try {
      const res = await dialPhoneNumber(
        rawPhone,
        selectedLead?.ID ?? null,
        phoneStatus.mock_mode ? 'mock' : 'auto'
      );
      if (!res.ok) {
        setFeedback({
          type: 'error',
          text:
            res.message ||
            'Chưa kết nối điện thoại thật. Hãy ghép nối Bluetooth ở bên dưới (hoặc chuyển sang Giả lập Demo).',
        });
        if (!phoneStatus.mock_mode) {
          setPhoneTab('bluetooth');
        }
        return;
      }
      clearTranscript();
      if (!wsConnectedRef.current && res.call_state && isValidCallState(res.call_state)) {
        setCallState(res.call_state);
      }
      setFeedback({ type: 'success', text: res.message || `Đang gọi ${rawPhone}` });
      void syncStatusFromBackend().catch(() => {});
    } catch {
      setFeedback({ type: 'error', text: 'Không gửi được lệnh gọi tới Backend.' });
    } finally {
      setIsDialing(false);
    }
  }, [
    callState,
    clearTranscript,
    dialNumber,
    isDialing,
    phoneStatus.mock_mode,
    selectedLead?.ID,
    setCallState,
    syncStatusFromBackend,
  ]);

  const handleHangup = useCallback(async () => {
    if (isHangingUp) return;
    setIsHangingUp(true);
    setFeedback(null);
    try {
      const res = await hangupPhoneCall(phoneStatus.mock_mode ? 'mock' : 'auto');
      if (!res.ok) {
        setFeedback({ type: 'error', text: res.message || 'Ngắt cuộc gọi thất bại.' });
        return;
      }
      if (!wsConnectedRef.current) {
        setCallState('IDLE');
      }
      setFeedback({ type: 'info', text: res.message || 'Đã kết thúc cuộc gọi.' });
    } catch {
      setFeedback({ type: 'error', text: 'Không gửi được lệnh ngắt máy.' });
    } finally {
      setIsHangingUp(false);
    }
  }, [isHangingUp, phoneStatus.mock_mode, setCallState]);

  // Global keyboard shortcuts: Alt+C (Dial) & Alt+X (Hangup)
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const key = event.key.toLowerCase();
      if (event.code === 'KeyC' || key === 'c') {
        event.preventDefault();
        if (callState === 'IDLE') void handleDial();
      } else if (event.code === 'KeyX' || key === 'x') {
        event.preventDefault();
        if (callState !== 'IDLE') void handleHangup();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [callState, handleDial, handleHangup]);

  const btStatus = phoneStatus.bluetooth;
  const isMockActive = Boolean(phoneStatus.mock_mode);
  const isBtConnected = Boolean(btStatus?.connected && !isMockActive);
  const isAdbConnected = Boolean(phoneStatus.adb_connected && !isMockActive);
  const isRealConnected = isBtConnected || isAdbConnected;
  const isCallActive = callState === 'OFFHOOK' || callState === 'RINGING';

  const deviceTitle = isMockActive
    ? 'Chế độ Giả lập Demo (Không gọi SIM)'
    : isBtConnected && isAdbConnected
      ? `${btStatus?.device_name || 'Android'} (BT HFP + ADB)`
      : isBtConnected
        ? `${btStatus?.device_name || 'Điện thoại'} (BT HFP Thật)`
        : isAdbConnected
          ? `${phoneStatus.device_model || 'Android'} (ADB Thật)`
          : 'Chưa nối ĐT thật — Bấm tab Bluetooth';

  return (
    <section
      aria-label="Điều khiển điện thoại Bluetooth HFP thật hoặc giả lập"
      className="panel-surface flex h-full min-h-0 flex-col items-center justify-between gap-2 overflow-y-auto rounded-xl border border-slate-800/90 p-2.5"
    >
      {/* Clear 2-Way Mode Switcher: Real Phone (BT HFP) vs Mock Demo */}
      <div className="flex w-full items-center justify-between gap-1.5 rounded-lg border border-slate-800 bg-slate-950/85 p-1 text-[10px]">
        <button
          type="button"
          disabled={isTogglingMock}
          onClick={() => void handleSetMode(false)}
          title="Kết nối Bluetooth HFP (hoặc ADB) với điện thoại thật của bạn để quay số SIM thật và thu âm cuộc gọi thật"
          className={`inline-flex flex-1 items-center justify-center gap-1 rounded-md py-1 font-bold transition ${
            !isMockActive
              ? 'bg-sky-600 text-white shadow-sm'
              : 'text-slate-400 hover:text-slate-200'
          }`}
        >
          <Smartphone className="h-3 w-3" />
          <span>ĐT Thật (BT)</span>
        </button>
        <button
          type="button"
          disabled={isTogglingMock}
          onClick={() => void handleSetMode(true)}
          title="Chế độ mô phỏng cuộc gọi không cần điện thoại thật (dành cho nhà tuyển dụng test nhanh)"
          className={`inline-flex flex-1 items-center justify-center gap-1 rounded-md py-1 font-bold transition ${
            isMockActive
              ? 'bg-amber-500 text-slate-950 shadow-sm'
              : 'text-slate-400 hover:text-slate-200'
          }`}
        >
          <Sparkles className="h-3 w-3" />
          <span>Giả lập Demo</span>
        </button>
      </div>

      {/* Realistic iPhone Hardware Chassis Wrapper (maintains true iPhone ~71:148 proportions) */}
      <div className="flex w-full flex-1 items-center justify-center px-1.5 py-0.5">
        <div
          data-phone-chassis="true"
          data-phone-status={
            callState === 'OFFHOOK'
              ? 'offhook'
              : isRealConnected
                ? 'connected'
                : 'idle'
          }
          className="iphone-chassis transition-shadow"
        >
          {/* Physical iPhone Side Buttons (Left: Action + Vol Up/Down, Right: Side Power) */}
          <span
            aria-hidden="true"
            className="iphone-side-btn iphone-side-btn--left top-[14%] h-[15px]"
          />
          <span
            aria-hidden="true"
            className="iphone-side-btn iphone-side-btn--left top-[21.5%] h-[28px]"
          />
          <span
            aria-hidden="true"
            className="iphone-side-btn iphone-side-btn--left top-[29.5%] h-[28px]"
          />
          <span
            aria-hidden="true"
            className="iphone-side-btn iphone-side-btn--right top-[24%] h-[42px]"
          />

          {/* Inner OLED iPhone Display */}
          <div className="iphone-screen text-slate-100" style={{ color: '#f1f5f9' }}>
            {/* iPhone Top Row: Time | Dynamic Island | Signal / Wi-Fi / Battery */}
            <div className="mb-1.5 flex shrink-0 items-center justify-between px-1.5 pt-0.5 text-[10px] font-semibold text-slate-100">
              <span className="w-[42px] pl-0.5 font-semibold tracking-tight tabular-nums text-white">
                {clockText}
              </span>

              {/* Dynamic Island */}
              <div className="flex h-[19px] w-[76px] items-center justify-between rounded-full border border-white/10 bg-black px-2 shadow-inner">
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    wsConnected ? 'bg-emerald-400' : 'animate-pulse bg-amber-400'
                  }`}
                  title={wsConnected ? 'WebSocket đồng bộ cuộc gọi sẵn sàng' : 'Đang kết nối lại WebSocket'}
                />
                <span className="h-[5px] w-[22px] rounded-full bg-zinc-900" />
                <div className="flex items-center gap-1">
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      speechListening ? 'animate-pulse bg-rose-400' : 'bg-zinc-800'
                    }`}
                  />
                  <span className="h-2 w-2 rounded-full bg-[#0b152a] ring-1 ring-slate-700/80" />
                </div>
              </div>

              <div className="flex w-[42px] items-center justify-end gap-1 pr-0.5">
                <Signal className="h-2.5 w-2.5 text-white" />
                <Wifi className="h-2.5 w-2.5 text-white" />
                <BatteryCharging className="h-3 w-3 text-emerald-400" />
              </div>
            </div>

            {/* Connected Device & HFP Status Pill */}
            <button
              type="button"
              onClick={() => {
                if (!isCallActive) setPhoneTab('bluetooth');
              }}
              title="Bấm để mở màn hình ghép nối Bluetooth HFP với điện thoại thật"
              className="mb-1.5 flex w-full shrink-0 items-center justify-between gap-1 rounded-xl border border-slate-800/90 bg-slate-900/90 px-2 py-1 text-left transition hover:border-sky-500/40"
            >
              <div className="flex min-w-0 items-center gap-1">
                <Radio
                  className={`h-3 w-3 shrink-0 ${
                    isRealConnected
                      ? 'text-emerald-400'
                      : isMockActive
                        ? 'text-amber-400'
                        : 'text-rose-400'
                  }`}
                />
                <span className="truncate text-[10px] font-medium text-slate-200">
                  {deviceTitle}
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <span
                  className={`inline-flex items-center gap-0.5 rounded-full px-1.5 py-0.5 text-[8px] font-bold ${
                    isRealConnected
                      ? 'bg-emerald-500/25 text-emerald-300'
                      : isMockActive
                        ? 'bg-amber-500/25 text-amber-300'
                        : 'bg-slate-800 text-slate-400'
                  }`}
                >
                  {isBtConnected ? (
                    <BluetoothConnected className="h-2.5 w-2.5" />
                  ) : (
                    <Bluetooth className="h-2.5 w-2.5" />
                  )}
                  <span>{isMockActive ? 'DEMO' : isRealConnected ? 'HFP' : 'CHƯA NỐI'}</span>
                </span>
                <span
                  className={`rounded px-1 py-0.5 font-mono text-[8px] font-bold ${
                    callState === 'OFFHOOK'
                      ? 'bg-emerald-500/25 text-emerald-300'
                      : callState === 'RINGING'
                        ? 'bg-amber-500/25 text-amber-300'
                        : 'bg-slate-800 text-slate-400'
                  }`}
                >
                  {callState}
                </span>
              </div>
            </button>

            {/* Main Smartphone Screen Area */}
            <div className="flex min-h-0 flex-1 flex-col justify-between overflow-y-auto px-0.5">
          {isCallActive ? (
            /* ================= ACTIVE CALL SCREEN ================= */
            <div className="flex flex-1 flex-col items-center justify-between py-2 text-center">
              <div className="flex flex-col items-center">
                <div className="relative mb-2 flex h-16 w-16 items-center justify-center rounded-full bg-gradient-to-br from-emerald-500/30 to-sky-500/30 ring-2 ring-emerald-400/50">
                  <span className="absolute inset-0 animate-ping rounded-full bg-emerald-400/20" />
                  <Phone className="h-6 w-6 text-emerald-300" />
                </div>
                <div className="text-sm font-bold text-white">
                  {selectedLead
                    ? `${selectedLead.Danh_Xung} ${selectedLead.Ten_Khach}`
                    : 'Đang gọi điện thoại'}
                </div>
                {selectedLead && (
                  <div className="mt-0.5 max-w-[230px] truncate text-[10px] text-slate-300">
                    {selectedLead.Chuc_Vu} · {selectedLead.Cong_Ty}
                  </div>
                )}
                <div className="mt-0.5 font-mono text-xs text-sky-300">
                  {dialNumber || DEMO_PHONE_NUMBER}
                </div>
                <div className="mt-1.5 inline-flex items-center gap-1.5 rounded-full bg-emerald-500/15 px-3 py-0.5 font-mono text-xs font-bold text-emerald-300">
                  <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400" />
                  <span>
                    {callState === 'RINGING'
                      ? 'Đang đổ chuông...'
                      : formatDuration(callElapsedSeconds)}
                  </span>
                </div>
              </div>

              {/* Audio Bridge Indicator */}
              <div className="my-2 w-full rounded-xl border border-slate-800 bg-slate-900/80 px-3 py-2">
                <div className="mb-1 flex items-center justify-between text-[10px] text-slate-400">
                  <span>{isMockActive ? 'Luồng âm thanh Demo' : 'Luồng thoại Bluetooth HFP'}</span>
                  <span className={speechListening ? 'font-semibold text-emerald-300' : 'text-slate-500'}>
                    {speechListening ? 'AI đang nghe' : 'Chờ bật mic AI'}
                  </span>
                </div>
                <div className="flex h-5 items-end justify-center gap-1">
                  {[35, 65, 90, 50, 80, 45, 95, 60, 40, 75, 55, 30].map((h, i) => (
                    <span
                      key={i}
                      className={`w-1.5 rounded-full transition-all ${
                        speechListening ? 'animate-pulse bg-emerald-400' : 'bg-sky-500/50'
                      }`}
                      style={{ height: `${speechListening ? h : Math.max(20, h * 0.45)}%` }}
                    />
                  ))}
                </div>
              </div>

              {/* In-Call Action Grid */}
              <div className="grid w-full grid-cols-3 gap-2">
                <button
                  type="button"
                  onClick={() => window.dispatchEvent(new Event('telesale:toggle-listening'))}
                  title="Bật hoặc tắt AI thu âm và nhận dạng giọng nói trực tiếp trong cuộc gọi"
                  className={`flex flex-col items-center gap-1 rounded-2xl border py-2 text-[10px] font-semibold transition ${
                    speechListening
                      ? 'border-emerald-500/60 bg-emerald-500/20 text-emerald-200'
                      : 'border-slate-800 bg-slate-900 text-slate-300 hover:border-slate-700'
                  }`}
                >
                  {speechListening ? <Mic className="h-4 w-4" /> : <MicOff className="h-4 w-4" />}
                  <span>{speechListening ? 'AI Nghe' : 'Bật AI'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setSilentCallAutoRead(!silentCallAutoRead)}
                  title="Đọc trực tiếp luồng âm thanh Bluetooth HFP sang chữ mà không cần mở loa ngoài điện thoại"
                  className={`flex flex-col items-center gap-1 rounded-2xl border py-2 text-[10px] font-semibold transition ${
                    silentCallAutoRead
                      ? 'border-sky-500/50 bg-sky-500/20 text-sky-200'
                      : 'border-slate-800 bg-slate-900 text-slate-400'
                  }`}
                >
                  <VolumeX className="h-4 w-4" />
                  <span>Đọc ngầm</span>
                </button>
                <button
                  type="button"
                  onClick={() => setPhoneTab('bluetooth')}
                  title="Kiểm tra thiết bị Bluetooth HFP đang kết nối"
                  className="flex flex-col items-center gap-1 rounded-2xl border border-slate-800 bg-slate-900 py-2 text-[10px] font-semibold text-slate-300 hover:border-slate-700"
                >
                  <Bluetooth className="h-4 w-4 text-sky-400" />
                  <span>BT HFP</span>
                </button>
              </div>

              {/* Hangup Button */}
              <button
                type="button"
                onClick={() => void handleHangup()}
                disabled={isHangingUp}
                aria-label="Ngắt cuộc gọi (Alt+X)"
                title="Kết thúc cuộc gọi hiện tại (Alt+X)"
                className="mt-2.5 flex h-13 w-13 items-center justify-center rounded-full bg-rose-600 text-white shadow-lg shadow-rose-600/40 transition hover:bg-rose-500 disabled:opacity-50"
              >
                {isHangingUp ? (
                  <Loader2 className="h-5 w-5 animate-spin" />
                ) : (
                  <PhoneOff className="h-6 w-6" />
                )}
              </button>
            </div>
          ) : phoneTab === 'dialer' ? (
            /* ================= DIALER SCREEN ================= */
            <div className="flex flex-1 flex-col justify-between py-1">
              {/* Demo B2B Customer Scenario Presets */}
              <div className="mb-1.5">
                <div className="mb-1 text-[9px] font-semibold uppercase tracking-wider text-slate-400">
                  Kịch bản khách hàng mẫu (hoặc nhập SĐT thật)
                </div>
                <div className="grid grid-cols-3 gap-1">
                  {DEMO_CUSTOMER_PRESETS.map((preset) => {
                    const isSelected = activePresetId === preset.id;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        onClick={() => selectDemoPreset(preset)}
                        title={`${preset.lead.Danh_Xung} ${preset.lead.Ten_Khach} (${preset.lead.Chuc_Vu} @ ${preset.lead.Cong_Ty}) — ${preset.lead.Diem_Cham_Hook}`}
                        className={`flex flex-col items-start rounded-lg border px-1.5 py-1 text-left transition ${
                          isSelected
                            ? 'border-sky-400 bg-sky-500/25 text-white ring-1 ring-sky-400/50'
                            : 'border-slate-800 bg-slate-900/80 text-slate-300 hover:border-slate-700'
                        }`}
                      >
                        <span className="w-full truncate text-[9px] font-bold">
                          {preset.shortLabel}
                        </span>
                        <span className="text-[8px] text-amber-300">{preset.tag}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Number Display */}
              <div className="mb-1 flex flex-col items-center">
                <div className="flex w-full items-center justify-between gap-1 rounded-xl border border-white/10 bg-white/[0.06] px-2.5 py-1">
                  <input
                    type="tel"
                    inputMode="tel"
                    aria-label="Số điện thoại gọi đi"
                    title="Nhập số điện thoại thật cần gọi (10-11 số VN) hoặc chọn khách hàng mẫu ở trên"
                    value={dialNumber}
                    onChange={(e) => setDialNumber(e.target.value)}
                    placeholder="Nhập SĐT thật..."
                    style={{ backgroundColor: 'transparent', color: '#f8fafc' }}
                    className="min-w-0 flex-1 bg-transparent text-center font-mono text-sm font-bold tracking-wider text-white placeholder:font-sans placeholder:text-xs placeholder:text-slate-400 focus:outline-none"
                  />
                  {dialNumber && (
                    <button
                      type="button"
                      onClick={() => setDialNumber((prev) => prev.slice(0, -1))}
                      aria-label="Xóa một ký tự"
                      title="Xóa chữ số cuối"
                      className="rounded-lg p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
                    >
                      <Delete className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
                {selectedLead && (
                  <p className="mt-0.5 line-clamp-1 w-full text-center text-[9px] text-slate-400">
                    {selectedLead.Chuc_Vu} @ {selectedLead.Cong_Ty}
                  </p>
                )}
              </div>

              {/* iPhone Circular Numeric Keypad */}
              <div className="iphone-keypad-grid my-0.5">
                {KEYPAD_KEYS.map((k) => (
                  <button
                    key={k.digit}
                    type="button"
                    onClick={() => setDialNumber((prev) => `${prev}${k.digit}`)}
                    className="iphone-dial-key active:scale-95"
                  >
                    <span className="text-[17px] leading-none font-normal">{k.digit}</span>
                    {k.letters && (
                      <span className="mt-[2px] text-[7px] font-semibold leading-none tracking-[0.14em] text-zinc-400">
                        {k.letters}
                      </span>
                    )}
                  </button>
                ))}
              </div>

              {/* Call & AI Listen Action Row */}
              <div className="mt-1.5 flex items-center justify-center gap-4">
                <button
                  type="button"
                  onClick={() => window.dispatchEvent(new Event('telesale:toggle-listening'))}
                  title={speechListening ? 'Dừng AI nghe cuộc gọi' : 'Bật AI nghe cuộc gọi trực tiếp'}
                  aria-label={speechListening ? 'Dừng nghe' : 'Bắt đầu nghe'}
                  className={`iphone-side-action-btn flex items-center justify-center rounded-full border transition ${
                    speechListening
                      ? 'border-rose-500/70 bg-rose-500/20 text-rose-300'
                      : 'border-white/10 bg-zinc-800/85 text-slate-200 hover:border-emerald-500/50 hover:text-emerald-300'
                  }`}
                >
                  {speechListening ? <MicOff className="h-4 w-4" /> : <Mic className="h-4 w-4" />}
                </button>

                <button
                  type="button"
                  onClick={() => void handleDial()}
                  disabled={isDialing}
                  aria-label="Gọi (Alt+C)"
                  title={
                    isMockActive
                      ? 'Bắt đầu cuộc gọi giả lập Demo (Alt+C)'
                      : isRealConnected
                        ? `Quay số thật ${dialNumber} trên điện thoại đã nối (Alt+C)`
                        : 'Bấm để tự nối lại điện thoại đã ghép đôi hoặc mở màn hình Bluetooth (Alt+C)'
                  }
                  className="iphone-call-action-btn flex items-center justify-center rounded-full transition disabled:opacity-50"
                >
                  {isDialing ? (
                    <Loader2 className="h-5 w-5 animate-spin" />
                  ) : (
                    <Phone className="h-5 w-5" />
                  )}
                </button>

                <button
                  type="button"
                  onClick={() => setPhoneTab('bluetooth')}
                  title="Mở cài đặt ghép nối Bluetooth HFP với điện thoại thật"
                  aria-label="Cài đặt Bluetooth"
                  className={`iphone-side-action-btn flex items-center justify-center rounded-full border transition ${
                    isRealConnected
                      ? 'border-emerald-500/60 bg-emerald-500/20 text-emerald-300'
                      : 'border-white/10 bg-zinc-800/85 text-slate-200 hover:border-sky-500/50 hover:text-sky-300'
                  }`}
                >
                  <Bluetooth className="h-4 w-4" />
                </button>
              </div>
            </div>
          ) : (
            /* ================= BLUETOOTH HFP PAIRING SCREEN ================= */
            <div className="flex flex-1 flex-col gap-1.5 py-1 text-[11px]">
              <div className="flex items-center justify-between">
                <span className="font-bold text-slate-100">
                  Kết nối ĐT Thật (BT HFP)
                </span>
                <button
                  type="button"
                  onClick={() => void handleRefresh()}
                  disabled={isRefreshing}
                  title="Làm mới trạng thái Bluetooth và danh sách điện thoại đang ghép nối"
                  className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-900 px-1.5 py-0.5 text-[10px] text-slate-300 hover:text-white"
                >
                  <RefreshCw className={`h-3 w-3 ${isRefreshing ? 'animate-spin' : ''}`} />
                  <span>Làm mới</span>
                </button>
              </div>

              {/* Power & Scan Controls */}
              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  onClick={() => void handleToggleBluetoothPower()}
                  disabled={isTogglingBtPower || btStatus?.hard_blocked}
                  title="Bật hoặc tắt bộ thu phát Bluetooth thật trên laptop của bạn"
                  className={`inline-flex items-center justify-center gap-1 rounded-lg border py-1.5 text-[10px] font-semibold transition disabled:opacity-45 ${
                    btStatus?.powered
                      ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-200'
                      : 'border-amber-500/50 bg-amber-500/15 text-amber-200'
                  }`}
                >
                  {isTogglingBtPower ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Power className="h-3 w-3" />
                  )}
                  <span>{btStatus?.powered ? 'BT Laptop: Bật' : 'Bật BT Laptop'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleScanBluetooth()}
                  disabled={isScanningBt}
                  title="Bật Bluetooth trên điện thoại của bạn rồi bấm nút này để laptop dò tìm trong 6 giây"
                  className="inline-flex items-center justify-center gap-1 rounded-lg border border-sky-500/40 bg-sky-500/15 py-1.5 text-[10px] font-semibold text-sky-200 hover:bg-sky-500/25 disabled:opacity-45"
                >
                  {isScanningBt ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Search className="h-3 w-3" />
                  )}
                  <span>{isScanningBt ? 'Đang quét...' : 'Quét tìm ĐT'}</span>
                </button>
              </div>

              {/* Authorize HFP & Mic */}
              <button
                type="button"
                onClick={() => void handleAuthorizePermissions()}
                disabled={isAuthorizingBt || btStatus?.hard_blocked}
                title="Mở chế độ cho phép ghép đôi (180s), cấp quyền BlueZ HFP để điều khiển cuộc gọi và quyền Micro trình duyệt"
                className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/15 py-1.5 text-[10px] font-semibold text-emerald-200 hover:bg-emerald-500/25 disabled:opacity-45"
              >
                {isAuthorizingBt ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <ShieldCheck className="h-3.5 w-3.5" />
                )}
                <span>
                  Mở ghép nối HFP &amp; Mic ({micPermState === 'granted' ? 'Đã cấp' : 'Bấm cấp'})
                </span>
              </button>

              {/* Device List */}
              <div className="min-h-[120px] flex-1 space-y-1.5 overflow-y-auto rounded-lg border border-slate-800 bg-slate-900/60 p-2">
                <div className="flex items-center justify-between text-[9px] font-semibold uppercase tracking-wider text-slate-400">
                  <span>Điện thoại Bluetooth</span>
                  {btStatus?.adapter_name && (
                    <span className="truncate font-mono text-sky-400">{btStatus.adapter_name}</span>
                  )}
                </div>
                {!btStatus?.tool_installed ? (
                  <p className="py-2 text-center text-[10px] leading-relaxed text-amber-200/90">
                    Container chưa thấy công cụ BlueZ. Hãy chạy lại{' '}
                    <code className="font-mono">docker compose up -d --build</code> để nạp bản hỗ trợ Bluetooth phần cứng.
                  </p>
                ) : (btStatus?.devices?.length ?? 0) === 0 ? (
                  <p className="py-2 text-center text-[10px] leading-relaxed text-slate-400">
                    1. Mở Cài đặt Bluetooth trên điện thoại.
                    <br />
                    2. Bấm <strong>Mở ghép nối HFP</strong> rồi bấm <strong>Quét tìm ĐT</strong>.
                  </p>
                ) : (
                  btStatus?.devices.map((dev) => {
                    const busy = btActionMac === dev.mac;
                    return (
                      <div
                        key={dev.mac}
                        className={`flex items-center justify-between gap-1.5 rounded-lg border px-2 py-1.5 ${
                          dev.connected
                            ? 'border-emerald-500/50 bg-emerald-500/15'
                            : 'border-slate-800 bg-slate-950/80'
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="truncate text-[10px] font-semibold text-white">
                            {dev.name}
                          </div>
                          <div className="flex items-center gap-1 font-mono text-[9px] text-slate-400">
                            <span className="truncate">{dev.mac}</span>
                            {dev.has_hfp && (
                              <span className="rounded bg-emerald-500/20 px-1 text-emerald-300">
                                HFP
                              </span>
                            )}
                            {dev.paired && (
                              <span className="rounded bg-slate-800 px-1 text-slate-300">
                                Đã ghép
                              </span>
                            )}
                          </div>
                        </div>
                        {dev.connected ? (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleDisconnectBluetooth(dev.mac)}
                            title="Ngắt kết nối Bluetooth với điện thoại này"
                            className="shrink-0 rounded bg-rose-500/25 px-2 py-0.5 text-[9px] font-bold text-rose-200 hover:bg-rose-500/35"
                          >
                            {busy ? '...' : 'Ngắt'}
                          </button>
                        ) : (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleConnectBluetooth(dev.mac)}
                            title="Ghép đôi và kết nối kênh thoại HFP với điện thoại này"
                            className="shrink-0 rounded bg-sky-600 px-2 py-0.5 text-[9px] font-bold text-white hover:bg-sky-500"
                          >
                            {busy ? '...' : 'Ghép & Nối'}
                          </button>
                        )}
                      </div>
                    );
                  })
                )}
              </div>

              {/* Optional Android Wi-Fi / USB ADB Call Trigger Backup */}
              <div className="rounded-lg border border-slate-800 bg-slate-900/70">
                <button
                  type="button"
                  onClick={() => setShowAdbBackup((v) => !v)}
                  title="Tùy chọn dự phòng cho Android: kích hoạt quay số qua cáp Type-C hoặc Wi-Fi ADB kết hợp âm thanh Bluetooth"
                  className="flex w-full items-center justify-between px-2 py-1 text-[10px] font-medium text-slate-300 hover:text-white"
                >
                  <span className="inline-flex items-center gap-1">
                    <Cable className="h-3 w-3 text-emerald-400" />
                    <span>
                      Dự phòng Android ADB {isAdbConnected ? '(Đã nối)' : '(Type-C / Wi-Fi)'}
                    </span>
                  </span>
                  <ChevronDown
                    className={`h-3 w-3 transition ${showAdbBackup ? 'rotate-180' : ''}`}
                  />
                </button>
                {showAdbBackup && (
                  <form
                    onSubmit={(e) => void handleConnectWifiAdb(e)}
                    className="flex gap-1 border-t border-slate-800 p-1.5"
                  >
                    <input
                      type="text"
                      value={wifiIpPort}
                      onChange={(e) => setWifiIpPort(e.target.value)}
                      placeholder="IP:5555 (VD 192.168.1.25:5555)"
                      style={{ backgroundColor: '#020617', color: '#f8fafc' }}
                      className="min-w-0 flex-1 rounded border border-slate-700 px-2 py-1 font-mono text-[10px] text-white placeholder:text-slate-500 focus:border-sky-500 focus:outline-none"
                    />
                    <button
                      type="submit"
                      disabled={isConnectingWifi || !wifiIpPort.trim()}
                      className="shrink-0 rounded bg-emerald-600 px-2 py-1 text-[10px] font-bold text-white disabled:opacity-45"
                    >
                      {isConnectingWifi ? '...' : 'Nối ADB'}
                    </button>
                  </form>
                )}
              </div>
            </div>
          )}
            </div>

            {/* Bottom Phone Navigation Bar */}
            {!isCallActive && (
              <div className="mt-1.5 grid shrink-0 grid-cols-2 gap-1 rounded-2xl border border-white/10 bg-white/[0.06] p-0.5 text-[10px] font-semibold">
                <button
                  type="button"
                  onClick={() => setPhoneTab('dialer')}
                  title="Mở bàn phím nhập số điện thoại thật hoặc chọn kịch bản khách hàng mẫu"
                  className={`inline-flex items-center justify-center gap-1 truncate rounded-[0.9rem] py-1 transition ${
                    phoneTab === 'dialer'
                      ? 'bg-emerald-500/25 text-emerald-300'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  <Phone className="h-3 w-3 shrink-0" />
                  <span>Bàn phím</span>
                </button>
                <button
                  type="button"
                  onClick={() => setPhoneTab('bluetooth')}
                  title="Quét, ghép đôi và kết nối Bluetooth HFP thật với điện thoại của bạn"
                  className={`inline-flex items-center justify-center gap-1 truncate rounded-[0.9rem] py-1 transition ${
                    phoneTab === 'bluetooth'
                      ? 'bg-sky-500/25 text-sky-300'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  <Bluetooth className="h-3 w-3 shrink-0" />
                  <span className="truncate">Bluetooth {isRealConnected ? '• Đã nối' : ''}</span>
                </button>
              </div>
            )}

            {/* iPhone Home Indicator Bar */}
            <div className="mx-auto mt-1.5 h-[4px] w-24 shrink-0 rounded-full bg-white/75" />
          </div>
        </div>
      </div>

      {/* Feedback Toast */}
      {feedback && (
        <div
          className={`flex w-full items-start justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-[10px] leading-snug ${
            feedback.type === 'error'
              ? 'border-rose-500/40 bg-rose-950/70 text-rose-200'
              : feedback.type === 'success'
                ? 'border-emerald-500/40 bg-emerald-950/70 text-emerald-200'
                : 'border-slate-700 bg-slate-900 text-slate-200'
          }`}
        >
          <span className="break-words">{feedback.text}</span>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            aria-label="Đóng thông báo"
            className="mt-0.5 shrink-0"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      )}
    </section>
  );
}
