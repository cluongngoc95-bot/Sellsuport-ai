import {
  Bluetooth,
  Cable,
  ChevronDown,
  Clock,
  HelpCircle,
  Loader2,
  Mic,
  Phone,
  PhoneOff,
  Power,
  Radio,
  RefreshCw,
  Search,
  Settings2,
  ShieldCheck,
  VolumeX,
  Wifi,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTelesaleStore } from '../../store/useTelesaleStore';
import { useUnifiedWorkspaceStore } from '../../store/useUnifiedWorkspaceStore';
import type { CallState } from '../../types/contract';
import {
  authorizeBluetoothConnection,
  buildPhoneWsUrl,
  connectBluetoothDevice,
  connectWifiAdb,
  dialPhoneNumber,
  disconnectBluetoothDevice,
  fetchPhoneStatus,
  formatCallTimestamp,
  formatDuration,
  hangupPhoneCall,
  recordLeadDialAttempt,
  scanBluetoothDevices,
  setPhoneTransportMode,
  toggleBluetoothPower,
  togglePhoneMockMode,
  updateBluetoothIdleConfig,
  type PhoneStatusResponse,
  type PhoneWsMessage,
  type TransportMode,
} from './phoneApi';

const DEFAULT_PHONE_STATUS: PhoneStatusResponse = {
  adb_installed: false,
  connected: false,
  device_id: null,
  device_model: null,
  connection_type: null,
  mock_mode: false,
};

function isValidCallState(value: unknown): value is CallState {
  return value === 'IDLE' || value === 'RINGING' || value === 'OFFHOOK';
}

interface PhoneControlPanelProps {
  speechListening?: boolean;
  onCallStarted?: () => void;
  autoOpenLive?: boolean;
}

export function PhoneControlPanel({ speechListening = false, onCallStarted, autoOpenLive = false }: PhoneControlPanelProps = {}) {
  const selectedLead = useTelesaleStore((s) => s.selectedLead);
  const callState = useTelesaleStore((s) => s.callState);
  const setCallState = useTelesaleStore((s) => s.setCallState);
  const updateLeadInStore = useTelesaleStore((s) => s.updateLeadInStore);
  const clearTranscript = useTelesaleStore((s) => s.clearTranscript);
  const mockPhoneSetting = useTelesaleStore((s) => s.settings.mockPhone);
  const updateSettings = useTelesaleStore((s) => s.updateSettings);
  const silentCallAutoRead = useUnifiedWorkspaceStore((s) => s.silentCallAutoRead);
  const setSilentCallAutoRead = useUnifiedWorkspaceStore((s) => s.setSilentCallAutoRead);
  const triggerBtSilentSession = useUnifiedWorkspaceStore((s) => s.triggerBtSilentSession);

  const [phoneStatus, setPhoneStatus] = useState<PhoneStatusResponse>(DEFAULT_PHONE_STATUS);
  const [wsConnected, setWsConnected] = useState<boolean>(false);

  const [isPopoverOpen, setIsPopoverOpen] = useState<boolean>(false);
  const [popoverTab, setPopoverTab] = useState<'bluetooth' | 'usb' | 'wifi'>('bluetooth');
  const [showUsbGuide, setShowUsbGuide] = useState<boolean>(false);
  const [wifiIpPort, setWifiIpPort] = useState<string>('');
  const [manualPhone, setManualPhone] = useState<string>('');

  const [isRefreshing, setIsRefreshing] = useState<boolean>(false);
  const [isScanningBt, setIsScanningBt] = useState<boolean>(false);
  const [isTogglingBtPower, setIsTogglingBtPower] = useState<boolean>(false);
  const [isAuthorizingBt, setIsAuthorizingBt] = useState<boolean>(false);
  const [isUpdatingIdle, setIsUpdatingIdle] = useState<boolean>(false);
  const [micPermState, setMicPermState] = useState<'unknown' | 'granted' | 'denied'>('unknown');
  const [idleTickNow, setIdleTickNow] = useState<number>(() => Date.now());
  const [statusFetchedAt, setStatusFetchedAt] = useState<number>(() => Date.now());
  const applyPhoneStatus = useCallback((next: PhoneStatusResponse) => {
    setPhoneStatus(next);
    setStatusFetchedAt(Date.now());
    setIdleTickNow(Date.now());
  }, []);
  const [btActionMac, setBtActionMac] = useState<string | null>(null);
  const [isConnectingWifi, setIsConnectingWifi] = useState<boolean>(false);
  const [isTogglingMock, setIsTogglingMock] = useState<boolean>(false);
  const [isDialing, setIsDialing] = useState<boolean>(false);
  const [isHangingUp, setIsHangingUp] = useState<boolean>(false);

  const [feedback, setFeedback] = useState<{
    type: 'info' | 'success' | 'error';
    text: string;
  } | null>(null);

  // Auto-dismiss non-error feedback banners after 4s
  useEffect(() => {
    if (!feedback || feedback.type === 'error') return;
    const timer = window.setTimeout(() => setFeedback(null), 4000);
    return () => window.clearTimeout(timer);
  }, [feedback]);

  const popoverContainerRef = useRef<HTMLDivElement>(null);
  const wsConnectedRef = useRef<boolean>(false);
  const lastSyncedMockRef = useRef<boolean | null>(null);
  const initialSyncDoneRef = useRef<boolean>(false);
  const prevBtConnectedRef = useRef<boolean>(false);
  const syncStatusRef = useRef<() => Promise<void>>(async () => {});

  // Keep syncStatusRef updated without recreating WebSocket connection
  const syncStatusFromBackend = useCallback(async () => {
    const status = await fetchPhoneStatus();
    applyPhoneStatus(status);

    if (!initialSyncDoneRef.current) {
      initialSyncDoneRef.current = true;
      const hasRealAdb = Boolean(status.connected && !status.mock_mode);
      if (hasRealAdb) {
        lastSyncedMockRef.current = false;
        if (mockPhoneSetting) {
          updateSettings({ mockPhone: false });
        }
      } else if (status.mock_mode !== mockPhoneSetting) {
        await togglePhoneMockMode(mockPhoneSetting);
        const updated = await fetchPhoneStatus();
        applyPhoneStatus(updated);
        lastSyncedMockRef.current = updated.mock_mode;
      } else {
        lastSyncedMockRef.current = status.mock_mode;
      }
    } else if (
      lastSyncedMockRef.current !== null &&
      status.mock_mode !== lastSyncedMockRef.current
    ) {
      lastSyncedMockRef.current = status.mock_mode;
      updateSettings({ mockPhone: status.mock_mode });
    }
  }, [applyPhoneStatus, mockPhoneSetting, updateSettings]);

  useEffect(() => {
    syncStatusRef.current = syncStatusFromBackend;
  }, [syncStatusFromBackend]);

  // Probe browser microphone permission status once (no prompt until user clicks Cấp quyền)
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
      .catch(() => {
        // Ignore browsers without permissions.query('microphone')
      });
    return () => {
      active = false;
    };
  }, []);

  // Auto-trigger silent call reading session when Bluetooth newly connects
  useEffect(() => {
    const nowBtConnected = Boolean(phoneStatus.bluetooth?.connected);
    if (nowBtConnected && !prevBtConnectedRef.current && silentCallAutoRead) {
      triggerBtSilentSession();
    }
    prevBtConnectedRef.current = nowBtConnected;
  }, [phoneStatus.bluetooth?.connected, silentCallAutoRead, triggerBtSilentSession]);

  // Smoothly advance 1s clock while Bluetooth is idle & connected (derived countdown below)
  useEffect(() => {
    if (!phoneStatus.bluetooth?.connected || callState !== 'IDLE') return;
    const timer = window.setInterval(() => {
      setIdleTickNow(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [phoneStatus.bluetooth?.connected, callState]);

  const handleManualRefresh = async () => {
    setIsRefreshing(true);
    try {
      await syncStatusFromBackend();
    } catch {
      setFeedback({
        type: 'error',
        text: 'Không kết nối được Backend API (port 8000).',
      });
    } finally {
      setIsRefreshing(false);
    }
  };

  // Sync changes made from SettingsModal -> Backend /api/phone/mock
  useEffect(() => {
    if (!initialSyncDoneRef.current) return;
    if (lastSyncedMockRef.current === mockPhoneSetting) return;

    let cancelled = false;
    lastSyncedMockRef.current = mockPhoneSetting;

    void (async () => {
      try {
        await togglePhoneMockMode(mockPhoneSetting);
        if (!cancelled) {
          const updated = await fetchPhoneStatus();
          if (!cancelled) applyPhoneStatus(updated);
        }
      } catch {
        // Ignore transient sync error; next status poll will reconcile
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [applyPhoneStatus, mockPhoneSetting]);

  // Initial fetch & periodic status poll
  useEffect(() => {
    const run = () => {
      void syncStatusFromBackend().catch(() => {
        // Silent background poll ignore
      });
    };
    const kickoffId = window.setTimeout(run, 0);
    const intervalId = window.setInterval(run, 6000);
    return () => {
      window.clearTimeout(kickoffId);
      window.clearInterval(intervalId);
    };
  }, [syncStatusFromBackend]);

  // Real-time WebSocket /ws/phone-state with auto-reconnect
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
          if (ws?.readyState === WebSocket.OPEN) {
            ws.send('ping');
          }
        }, 20000);
      };

      ws.onmessage = (event) => {
        if (unmounted || event.data === 'pong') return;
        try {
          const payload = JSON.parse(String(event.data)) as PhoneWsMessage;
          if (payload.type === 'bluetooth_auto_disconnected') {
            setFeedback({
              type: 'info',
              text: `Đã tự ngắt Bluetooth (${payload.device_name || 'Điện thoại'}) sau ${
                payload.timeout_minutes ?? 10
              } phút không sử dụng${payload.powered_off ? ' và tắt Bluetooth laptop' : ''}.`,
            });
            void syncStatusRef.current().catch(() => {
              // Ignore sync errors after auto-disconnect notification
            });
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

  // Close popover on outside click or Escape
  useEffect(() => {
    if (!isPopoverOpen) return;

    const onMouseDown = (event: MouseEvent) => {
      if (
        popoverContainerRef.current &&
        !popoverContainerRef.current.contains(event.target as Node)
      ) {
        setIsPopoverOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setIsPopoverOpen(false);
      }
    };

    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [isPopoverOpen]);

  const handleToggleMock = async (nextEnabled: boolean) => {
    setIsTogglingMock(true);
    setFeedback(null);
    try {
      lastSyncedMockRef.current = nextEnabled;
      updateSettings({ mockPhone: nextEnabled });
      const res = await togglePhoneMockMode(nextEnabled);
      const updated = await fetchPhoneStatus();
      applyPhoneStatus(updated);
      setFeedback({
        type: 'info',
        text: res.message || (nextEnabled ? 'Đã bật Mock Mode.' : 'Đã tắt Mock Mode.'),
      });
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Không đổi được chế độ Mock.',
      });
    } finally {
      setIsTogglingMock(false);
    }
  };

  const handleSelectTransport = async (mode: TransportMode) => {
    setFeedback(null);
    try {
      const nextMock = mode === 'mock';
      lastSyncedMockRef.current = nextMock;
      updateSettings({ mockPhone: nextMock });
      const res = await setPhoneTransportMode(mode);
      const updated = await fetchPhoneStatus();
      applyPhoneStatus(updated);
      if (mode === 'bluetooth') setPopoverTab('bluetooth');
      else if (mode === 'usb') setPopoverTab('usb');
      else if (mode === 'wifi') setPopoverTab('wifi');
      setFeedback({
        type: res.ok ? 'info' : 'error',
        text: res.message || `Đã chuyển sang ${mode}`,
      });
    } catch {
      setFeedback({ type: 'error', text: 'Không đổi được chế độ kết nối điện thoại.' });
    }
  };

  const handleScanBluetooth = async () => {
    setIsScanningBt(true);
    setFeedback(null);
    try {
      const res = await scanBluetoothDevices(5);
      const updated = await fetchPhoneStatus();
      applyPhoneStatus(updated);
      setFeedback({
        type: res.ok ? 'info' : 'error',
        text: res.message || 'Đã quét Bluetooth xong.',
      });
    } catch {
      setFeedback({ type: 'error', text: 'Không quét được thiết bị Bluetooth.' });
    } finally {
      setIsScanningBt(false);
    }
  };

  const handleConnectBluetooth = async (mac: string) => {
    setBtActionMac(mac);
    setFeedback(null);
    try {
      const res = await connectBluetoothDevice(mac);
      const updated = await fetchPhoneStatus();
      if (updated.mock_mode !== lastSyncedMockRef.current) {
        lastSyncedMockRef.current = updated.mock_mode;
        updateSettings({ mockPhone: updated.mock_mode });
      }
      if (res.ok && silentCallAutoRead) {
        triggerBtSilentSession();
      }
      applyPhoneStatus(updated);
      setFeedback({
        type: res.ok ? 'success' : 'error',
        text: res.message || (res.ok ? 'Đã kết nối Bluetooth.' : 'Kết nối Bluetooth thất bại.'),
      });
    } catch {
      setFeedback({ type: 'error', text: 'Lỗi khi kết nối Bluetooth tới điện thoại.' });
    } finally {
      setBtActionMac(null);
    }
  };

  const handleToggleBluetoothPower = async (targetEnabled?: boolean) => {
    const nextEnabled = targetEnabled ?? !phoneStatus.bluetooth?.powered;
    setIsTogglingBtPower(true);
    setFeedback(null);
    try {
      const res = await toggleBluetoothPower(nextEnabled);
      const updated = await fetchPhoneStatus();
      if (updated.mock_mode !== lastSyncedMockRef.current) {
        lastSyncedMockRef.current = updated.mock_mode;
        updateSettings({ mockPhone: updated.mock_mode });
      }
      if (res.ok && updated.bluetooth?.connected && silentCallAutoRead) {
        triggerBtSilentSession();
      }
      applyPhoneStatus(updated);
      setFeedback({
        type: res.ok ? 'success' : 'error',
        text:
          res.message ||
          (nextEnabled ? 'Đã bật Bluetooth máy tính.' : 'Đã tắt Bluetooth máy tính.'),
      });
    } catch {
      setFeedback({
        type: 'error',
        text: 'Không đổi được trạng thái nguồn Bluetooth máy tính.',
      });
    } finally {
      setIsTogglingBtPower(false);
    }
  };

  const handleAuthorizePermissions = async () => {
    setIsAuthorizingBt(true);
    setFeedback(null);
    let micOk = micPermState === 'granted';
    let micMessage = '';

    // Step 1: Request browser microphone permission cleanly
    if (navigator.mediaDevices?.getUserMedia) {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        stream.getTracks().forEach((track) => track.stop());
        micOk = true;
        setMicPermState('granted');
        micMessage = 'Mic WebApp: Đã cấp quyền.';
      } catch {
        micOk = false;
        setMicPermState('denied');
        micMessage = 'Mic WebApp chưa được cấp (vẫn có thể đọc thẳng qua PipeWire Bluetooth).';
      }
    }

    // Step 2: Grant Linux BlueZ HFP / Trust / Discoverable permissions on backend
    try {
      const res = await authorizeBluetoothConnection(
        phoneStatus.bluetooth?.device_mac ?? undefined,
        180
      );
      const updated = await fetchPhoneStatus();
      if (updated.mock_mode !== lastSyncedMockRef.current) {
        lastSyncedMockRef.current = updated.mock_mode;
        updateSettings({ mockPhone: updated.mock_mode });
      }
      applyPhoneStatus(updated);
      if (res.ok && silentCallAutoRead) {
        triggerBtSilentSession();
      }
      setFeedback({
        type: res.ok ? (micOk ? 'success' : 'info') : 'error',
        text: `${res.message}${micMessage ? ` • ${micMessage}` : ''}`,
      });
    } catch {
      setFeedback({
        type: 'error',
        text: `Không gọi được API cấp quyền Bluetooth.${micMessage ? ` (${micMessage})` : ''}`,
      });
    } finally {
      setIsAuthorizingBt(false);
    }
  };

  const handleChangeIdleTimeout = async (minutes: number) => {
    setIsUpdatingIdle(true);
    setFeedback(null);
    try {
      const res = await updateBluetoothIdleConfig(
        minutes,
        Boolean(phoneStatus.bluetooth?.power_off_on_idle)
      );
      const updated = await fetchPhoneStatus();
      setPhoneStatus(updated);
      setFeedback({
        type: res.ok ? 'info' : 'error',
        text: res.message || 'Đã cập nhật thời gian tự ngắt Bluetooth.',
      });
    } catch {
      setFeedback({ type: 'error', text: 'Không cập nhật được cấu hình tự ngắt Bluetooth.' });
    } finally {
      setIsUpdatingIdle(false);
    }
  };

  const handleTogglePowerOffOnIdle = async () => {
    setIsUpdatingIdle(true);
    try {
      const nextPowerOff = !phoneStatus.bluetooth?.power_off_on_idle;
      const currentMinutes = phoneStatus.bluetooth?.idle_timeout_minutes ?? 10;
      const res = await updateBluetoothIdleConfig(currentMinutes, nextPowerOff);
      const updated = await fetchPhoneStatus();
      applyPhoneStatus(updated);
      setFeedback({
        type: res.ok ? 'info' : 'error',
        text: res.message || 'Đã cập nhật tùy chọn tắt Bluetooth khi tự ngắt.',
      });
    } catch {
      setFeedback({ type: 'error', text: 'Không cập nhật được tùy chọn tự tắt Bluetooth.' });
    } finally {
      setIsUpdatingIdle(false);
    }
  };

  const handleDisconnectBluetooth = async (mac?: string) => {
    setBtActionMac(mac ?? 'disconnect');
    setFeedback(null);
    try {
      const res = await disconnectBluetoothDevice(mac);
      const updated = await fetchPhoneStatus();
      applyPhoneStatus(updated);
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

  const handleConnectWifi = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!wifiIpPort.trim()) {
      setFeedback({ type: 'error', text: 'Vui lòng nhập IP:Port (vd: 192.168.1.25:5555).' });
      return;
    }
    setIsConnectingWifi(true);
    setFeedback(null);
    try {
      const res = await connectWifiAdb(wifiIpPort);
      if (res.ok) {
        if (phoneStatus.mock_mode) {
          lastSyncedMockRef.current = false;
          updateSettings({ mockPhone: false });
          await togglePhoneMockMode(false);
        }
        const updated = await fetchPhoneStatus();
        applyPhoneStatus(updated);
        setFeedback({ type: 'success', text: res.message || 'Kết nối Wi-Fi ADB thành công.' });
        setIsPopoverOpen(false);
      } else {
        setFeedback({ type: 'error', text: res.message || 'Kết nối Wi-Fi ADB thất bại.' });
      }
    } catch {
      setFeedback({ type: 'error', text: 'Lỗi mạng khi gọi /api/phone/connect-wifi.' });
    } finally {
      setIsConnectingWifi(false);
    }
  };

  const handleDial = useCallback(
    async (overrideNumber?: string) => {
      if (isDialing) return;
      const manualTrimmed = (overrideNumber ?? manualPhone).trim();
      const leadPhoneTrimmed = String(selectedLead?.SDT || '').trim();
      const rawPhone = manualTrimmed || leadPhoneTrimmed;

      if (!rawPhone) {
        setFeedback({
          type: 'error',
          text: 'Hãy nhập số điện thoại gọi thủ công hoặc chọn khách hàng có SĐT.',
        });
        return;
      }

      const normDigits = (s: string) => s.replace(/[^\d]/g, '');
      const isCallingSelectedLead =
        Boolean(selectedLead) &&
        (!manualTrimmed ||
          (Boolean(leadPhoneTrimmed) &&
            normDigits(manualTrimmed) === normDigits(leadPhoneTrimmed)));

      setIsDialing(true);
      setFeedback(null);

      try {
        const res = await dialPhoneNumber(
          rawPhone,
          isCallingSelectedLead ? selectedLead?.ID : undefined
        );
        if (!res.ok) {
          setFeedback({
            type: 'error',
            text: res.message || 'Không thể thực hiện cuộc gọi.',
          });
          if (!phoneStatus.connected && !phoneStatus.mock_mode) {
            setIsPopoverOpen(true);
          }
          return;
        }

        if (autoOpenLive) onCallStarted?.();

        clearTranscript();
        if (!wsConnectedRef.current && res.call_state && isValidCallState(res.call_state)) {
          setCallState(res.call_state);
        }

        if (isCallingSelectedLead && selectedLead) {
          const nowStr = formatCallTimestamp();
          const optimisticCount = Number(selectedLead.So_Lan_Goi || 0) + 1;
          updateLeadInStore(selectedLead.ID, {
            So_Lan_Goi: optimisticCount,
            Lan_Goi_Cuoi: nowStr,
          });

          void recordLeadDialAttempt(selectedLead, nowStr).then((syncedLead) => {
            if (syncedLead) {
              updateLeadInStore(selectedLead.ID, syncedLead);
            }
          });
        }

        setFeedback({
          type: 'success',
          text: res.message || `Đang gọi ${rawPhone}`,
        });
        void syncStatusFromBackend().catch(() => {
          // Non-critical status refresh after dial
        });
      } catch {
        setFeedback({ type: 'error', text: 'Không gửi được lệnh gọi tới Backend.' });
      } finally {
        setIsDialing(false);
      }
    },
    [
      clearTranscript,
      isDialing,
      manualPhone,
      phoneStatus.connected,
      phoneStatus.mock_mode,
      selectedLead,
      setCallState,
      syncStatusFromBackend,
      updateLeadInStore,
      autoOpenLive,
      onCallStarted,
    ]
  );

  const handleHangup = useCallback(async () => {
    if (isHangingUp) return;
    setIsHangingUp(true);
    setFeedback(null);
    try {
      const res = await hangupPhoneCall();
      if (!res.ok) {
        setFeedback({ type: 'error', text: res.message || 'Ngắt cuộc gọi thất bại.' });
        return;
      }
      if (!wsConnectedRef.current) {
        setCallState('IDLE');
      }
      setFeedback({ type: 'info', text: res.message || 'Đã ngắt cuộc gọi.' });
    } catch {
      setFeedback({ type: 'error', text: 'Không gửi được lệnh ngắt máy.' });
    } finally {
      setIsHangingUp(false);
    }
  }, [isHangingUp, setCallState]);

  // Global keyboard shortcuts: Alt + C (Dial) & Alt + X (Hangup) — active only in Copilot workspace
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
        return;
      }
      if (useUnifiedWorkspaceStore.getState().activeWorkspaceTab !== 'copilot') {
        return;
      }
      if (useTelesaleStore.getState().isSettingsOpen) {
        return;
      }
      const code = event.code;
      const key = event.key.toLowerCase();
      if (code === 'KeyC' || key === 'c') {
        event.preventDefault();
        if (callState === 'IDLE') {
          void handleDial();
        }
      } else if (code === 'KeyX' || key === 'x') {
        event.preventDefault();
        void handleHangup();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [callState, handleDial, handleHangup]);

  const isRealConnected = phoneStatus.connected && !phoneStatus.mock_mode;
  const isMockActive = phoneStatus.mock_mode;
  const btStatus = phoneStatus.bluetooth;
  const isBtConnected = Boolean(btStatus?.connected);
  const rawIdleRemaining = btStatus?.idle_remaining_seconds;
  const idleElapsedSeconds = Math.max(0, Math.floor((idleTickNow - statusFetchedAt) / 1000));
  const idleCountdown =
    typeof rawIdleRemaining === 'number'
      ? Math.max(0, rawIdleRemaining - (callState === 'IDLE' ? idleElapsedSeconds : 0))
      : null;
  const usbDevices = phoneStatus.usb_devices ?? [];
  const usbCableOnly = !isRealConnected && Boolean(phoneStatus.usb_cable_detected);
  const currentTransport: TransportMode =
    phoneStatus.transport_mode ?? (isMockActive ? 'mock' : 'auto');
  const isCallActive = callState === 'OFFHOOK' || callState === 'RINGING';
  const canDial =
    (Boolean(manualPhone.trim()) ||
      Boolean(selectedLead && String(selectedLead.SDT || '').trim())) &&
    !isDialing &&
    callState === 'IDLE';

  const connectionLabel = isRealConnected
    ? phoneStatus.connection_type === 'bluetooth'
      ? `Bluetooth • ${phoneStatus.device_model || phoneStatus.device_id || 'Điện thoại'}`
      : `${phoneStatus.device_model || phoneStatus.device_id || 'Android'} • ${
          phoneStatus.connection_type === 'wifi' ? 'Wi-Fi' : 'Cáp Type-C'
        }`
    : isMockActive
      ? 'Mock Android • Giả lập'
      : btStatus?.powered
        ? 'BT đã bật • Chọn ĐT hoặc bấm Gọi'
        : usbCableOnly
          ? `Cáp Type-C (${usbDevices[0]?.manufacturer || 'USB'}) • Chưa bật Debug`
          : 'Kết nối Bluetooth / Type-C';

  return (
    <section className={`panel-surface relative h-14 min-h-14 rounded-xl border px-2.5 transition-shadow ${callState === 'OFFHOOK' ? 'call-live-glow border-emerald-500/50' : callState === 'RINGING' ? 'border-amber-500/45' : 'border-slate-800/90'}`}>
      <div ref={popoverContainerRef} className="relative flex h-full min-w-0 items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span aria-label={`${wsConnected ? 'WebSocket đang kết nối' : 'WebSocket đang kết nối lại'} · ${connectionLabel}`} title={`${wsConnected ? 'WebSocket đang kết nối' : 'WebSocket đang kết nối lại'} · ${connectionLabel}`} className={`h-2 w-2 shrink-0 rounded-full ${wsConnected ? 'bg-emerald-500' : 'animate-pulse bg-amber-400'}`} />
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <button type="button" onClick={() => void handleDial()} disabled={!canDial} title="Gọi khách đang chọn (Alt+C)" aria-label="Gọi (Alt+C)" className="call-bar-action inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1.5 text-[11px] font-semibold text-white disabled:opacity-45"><Phone className="h-3.5 w-3.5"/><span className="call-action-label">Gọi (Alt+C)</span></button>
          <button type="button" onClick={() => void handleHangup()} disabled={isHangingUp || (!isCallActive && !isDialing)} title="Ngắt cuộc gọi (Alt+X)" aria-label="Ngắt (Alt+X)" className="call-bar-action inline-flex items-center gap-1 rounded-lg bg-rose-600 px-2.5 py-1.5 text-[11px] font-semibold text-white disabled:opacity-45"><PhoneOff className="h-3.5 w-3.5"/><span className="call-action-label">Ngắt (Alt+X)</span></button>
          <button type="button" onClick={() => { window.dispatchEvent(new Event('telesale:toggle-listening')); if (!speechListening && autoOpenLive) onCallStarted?.(); }} title={speechListening ? 'Dừng nghe' : 'Bắt đầu nghe'} aria-label={speechListening ? 'Dừng nghe' : 'Bắt đầu nghe'} className={`call-bar-action inline-flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-[11px] font-semibold ${speechListening ? 'border-rose-500/60 bg-rose-500/15 text-rose-200' : 'border-emerald-500/40 bg-emerald-500/10 text-emerald-200'}`}>
            <Mic className="h-3.5 w-3.5" /><span className="call-action-label">{speechListening ? 'Dừng nghe' : 'Bắt đầu nghe'}</span>
          </button>
          <button type="button" onClick={() => setIsPopoverOpen((prev) => !prev)} aria-label="Cài đặt nguồn gọi" title="Chọn Bluetooth, Type-C, Wi-Fi ADB hoặc nhập số thủ công" className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-slate-700 bg-slate-900 text-slate-300 hover:border-sky-500/50 hover:text-sky-200">
            <Settings2 className="h-4 w-4" />
          </button>
        </div>

        {/* Connection & Transport Hub Popover */}
        {isPopoverOpen && (
          <div className="absolute left-0 top-full z-40 mt-2 max-h-[min(75vh,560px)] w-[335px] max-w-[92vw] overflow-y-auto overscroll-contain rounded-xl border border-slate-700 bg-slate-900 p-3 shadow-2xl">
            <div className="mb-2.5 flex items-center justify-between border-b border-slate-800 pb-2">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-100">
                <Radio className="h-3.5 w-3.5 text-sky-400" />
                <span>Kết nối Điện thoại với Laptop</span>
              </div>
              <button
                type="button"
                onClick={() => void handleManualRefresh()}
                disabled={isRefreshing}
                className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-800 px-2 py-0.5 text-[11px] text-slate-300 hover:bg-slate-700 disabled:opacity-50"
              >
                <RefreshCw className={`h-3 w-3 ${isRefreshing ? 'animate-spin' : ''}`} />
                <span>Làm mới</span>
              </button>
            </div>

            {/* Transport Mode Selector */}
            <div className="mb-2.5">
              <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                Kênh kích hoạt cuộc gọi
              </div>
              <div className="grid grid-cols-5 gap-1 rounded-lg border border-slate-800 bg-slate-950 p-1 text-[10px]">
                {(
                  [
                    { id: 'auto', label: 'Auto' },
                    { id: 'bluetooth', label: 'BT' },
                    { id: 'usb', label: 'Type-C' },
                    { id: 'wifi', label: 'Wi-Fi' },
                    { id: 'mock', label: 'Mock' },
                  ] as Array<{ id: TransportMode; label: string }>
                ).map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => void handleSelectTransport(m.id)}
                    className={`rounded-md py-1 font-semibold transition ${
                      currentTransport === m.id
                        ? 'bg-sky-500/25 text-sky-200 ring-1 ring-sky-500/40'
                        : 'text-slate-400 hover:bg-slate-800/70 hover:text-slate-200'
                    }`}
                  >
                    {m.label}
                  </button>
                ))}
              </div>
            </div>

            <form onSubmit={(event) => { event.preventDefault(); if (manualPhone.trim()) void handleDial(manualPhone); }} className="mb-2.5 flex gap-1.5">
              <input type="tel" inputMode="tel" aria-label="Nhập số gọi thủ công" value={manualPhone} onChange={(event) => setManualPhone(event.target.value)} placeholder="Nhập số gọi thủ công" className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 font-mono text-xs text-slate-100 placeholder:font-sans placeholder:text-slate-500 focus:border-sky-500 focus:outline-none" />
              <button type="submit" disabled={!manualPhone.trim() || isDialing || callState !== 'IDLE'} className="shrink-0 rounded-lg bg-sky-600 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-45">Gọi số</button>
            </form>

            {/* Connection Type Sub-Tabs */}
            <div className="mb-2.5 grid grid-cols-3 gap-1 rounded-lg border border-slate-800 bg-slate-950/70 p-0.5 text-[11px]">
              <button
                type="button"
                onClick={() => setPopoverTab('bluetooth')}
                className={`inline-flex items-center justify-center gap-1 rounded-md py-1 font-semibold transition ${
                  popoverTab === 'bluetooth'
                    ? 'bg-sky-500/20 text-sky-200'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <Bluetooth className="h-3 w-3" />
                <span>Bluetooth</span>
              </button>
              <button
                type="button"
                onClick={() => setPopoverTab('usb')}
                className={`inline-flex items-center justify-center gap-1 rounded-md py-1 font-semibold transition ${
                  popoverTab === 'usb'
                    ? 'bg-emerald-500/20 text-emerald-200'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <Cable className="h-3 w-3" />
                <span>Cáp Type-C</span>
              </button>
              <button
                type="button"
                onClick={() => setPopoverTab('wifi')}
                className={`inline-flex items-center justify-center gap-1 rounded-md py-1 font-semibold transition ${
                  popoverTab === 'wifi'
                    ? 'bg-indigo-500/20 text-indigo-200'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <Wifi className="h-3 w-3" />
                <span>Wi-Fi ADB</span>
              </button>
            </div>

            {/* Tab 1: Bluetooth */}
            {popoverTab === 'bluetooth' && (
              <div className="mb-2.5 space-y-2.5 rounded-lg border border-slate-800 bg-slate-950/60 p-2.5">
                {/* Hàng 1: Nguồn Bluetooth máy tính + Quét thiết bị */}
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <div className="min-w-0 text-[11px] font-medium text-slate-200">
                    {btStatus?.hard_blocked
                      ? 'Bluetooth bị khóa phần cứng'
                      : btStatus?.soft_blocked || !btStatus?.powered
                        ? 'Bluetooth laptop đang tắt'
                        : isBtConnected
                          ? `Đang nối: ${btStatus?.device_name || btStatus?.device_mac}`
                          : 'Bluetooth laptop đang bật'}
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      onClick={() => void handleToggleBluetoothPower()}
                      disabled={isTogglingBtPower || btStatus?.hard_blocked}
                      className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[10px] font-semibold transition disabled:opacity-45 ${
                        btStatus?.powered
                          ? 'border-emerald-500/45 bg-emerald-500/15 text-emerald-200 hover:bg-emerald-500/25'
                          : 'border-amber-500/50 bg-amber-500/20 text-amber-200 hover:bg-amber-500/30'
                      }`}
                    >
                      {isTogglingBtPower ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Power className="h-3 w-3" />
                      )}
                      <span>{btStatus?.powered ? 'Tắt BT' : 'Bật Bluetooth'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleScanBluetooth()}
                      disabled={isScanningBt || !btStatus?.powered}
                      className="inline-flex items-center gap-1 rounded-md border border-sky-500/40 bg-sky-500/15 px-2 py-1 text-[10px] font-semibold text-sky-200 hover:bg-sky-500/25 disabled:opacity-45"
                    >
                      {isScanningBt ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Search className="h-3 w-3" />
                      )}
                      <span>{isScanningBt ? 'Đang quét...' : 'Quét ĐT'}</span>
                    </button>
                  </div>
                </div>

                {/* Hàng 2: Cấp quyền kết nối (Mic WebApp + BlueZ HFP/Trust) */}
                <div className="rounded-md border border-slate-800/90 bg-slate-900/65 p-2">
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="text-[10px] font-semibold text-slate-200">
                        Quyền kết nối & Nghe thoại
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-1 text-[9px]">
                        <span
                          className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-medium ${
                            micPermState === 'granted'
                              ? 'bg-emerald-500/15 text-emerald-300'
                              : micPermState === 'denied'
                                ? 'bg-rose-500/15 text-rose-300'
                                : 'bg-slate-800 text-slate-400'
                          }`}
                        >
                          <Mic className="h-2.5 w-2.5" />
                          <span>
                            {micPermState === 'granted'
                              ? 'Mic WebApp: Đã cấp'
                              : micPermState === 'denied'
                                ? 'Mic WebApp: Bị chặn'
                                : 'Mic WebApp: Chờ cấp'}
                          </span>
                        </span>
                        <span
                          className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-medium ${
                            btStatus?.authorized_ready
                              ? 'bg-emerald-500/15 text-emerald-300'
                              : 'bg-slate-800 text-slate-400'
                          }`}
                        >
                          <ShieldCheck className="h-2.5 w-2.5" />
                          <span>
                            {btStatus?.authorized_ready
                              ? 'BlueZ HFP: Đã cấp'
                              : 'BlueZ HFP: Chưa mở'}
                          </span>
                        </span>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleAuthorizePermissions()}
                      disabled={isAuthorizingBt || btStatus?.hard_blocked}
                      className="inline-flex shrink-0 items-center gap-1 rounded-md border border-emerald-500/45 bg-emerald-500/20 px-2 py-1 text-[10px] font-semibold text-emerald-200 hover:bg-emerald-500/30 disabled:opacity-45"
                    >
                      {isAuthorizingBt ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <ShieldCheck className="h-3 w-3" />
                      )}
                      <span>Cấp quyền kết nối</span>
                    </button>
                  </div>
                </div>

                {/* Hàng 3: Đọc cuộc gọi không cần bật loa */}
                <div className="flex items-center justify-between gap-2 rounded-md border border-slate-800/90 bg-slate-900/65 px-2 py-1.5">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1 text-[10px] font-semibold text-slate-200">
                      <VolumeX className="h-3 w-3 shrink-0 text-sky-400" />
                      <span>Đọc cuộc gọi không cần loa</span>
                    </div>
                    <p className="text-[9px] text-slate-400">
                      Tự động đọc luồng Bluetooth HFP sang text kể cả khi tắt loa ngoài
                    </p>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={silentCallAutoRead}
                    onClick={() => {
                      const next = !silentCallAutoRead;
                      setSilentCallAutoRead(next);
                      if (next && isBtConnected) triggerBtSilentSession();
                    }}
                    className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-semibold transition ${
                      silentCallAutoRead
                        ? 'border-sky-500/50 bg-sky-500/20 text-sky-200'
                        : 'border-slate-700 bg-slate-800 text-slate-400'
                    }`}
                  >
                    {silentCallAutoRead ? 'Đang bật' : 'Đang tắt'}
                  </button>
                </div>

                {/* Hàng 4: Tự ngắt khi không sử dụng */}
                <div className="space-y-1.5 rounded-md border border-slate-800/90 bg-slate-900/65 p-2">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1 text-[10px] font-semibold text-slate-200">
                      <Clock className="h-3 w-3 text-amber-400" />
                      <span>Tự ngắt khi không dùng</span>
                    </div>
                    <select
                      aria-label="Thời gian tự ngắt Bluetooth khi không sử dụng"
                      value={btStatus?.idle_timeout_minutes ?? 10}
                      disabled={isUpdatingIdle}
                      onChange={(e) => void handleChangeIdleTimeout(Number(e.target.value))}
                      className="rounded border border-slate-700 bg-slate-950 px-1.5 py-0.5 text-[10px] text-slate-200 outline-none focus:border-sky-500"
                    >
                      <option value={0}>Tắt tự ngắt</option>
                      <option value={5}>5 phút</option>
                      <option value={10}>10 phút</option>
                      <option value={15}>15 phút</option>
                      <option value={30}>30 phút</option>
                    </select>
                  </div>
                  <div className="flex items-center justify-between gap-2 text-[9px] text-slate-400">
                    <label className="inline-flex cursor-pointer items-center gap-1.5">
                      <input
                        type="checkbox"
                        checked={Boolean(btStatus?.power_off_on_idle)}
                        disabled={isUpdatingIdle || (btStatus?.idle_timeout_minutes ?? 10) === 0}
                        onChange={() => void handleTogglePowerOffOnIdle()}
                        className="h-3 w-3 rounded border-slate-600 bg-slate-900 text-sky-500"
                      />
                      <span>Tắt luôn nguồn BT khi tự ngắt</span>
                    </label>
                    {isBtConnected && (btStatus?.idle_timeout_minutes ?? 10) > 0 && (
                      <span className="font-mono text-amber-300">
                        {callState !== 'IDLE'
                          ? 'Đang gọi (tạm dừng)'
                          : idleCountdown !== null
                            ? `Còn ${formatDuration(idleCountdown)}`
                            : ''}
                      </span>
                    )}
                  </div>
                </div>

                {/* Danh sách thiết bị / cảnh báo trạng thái */}
                {btStatus?.hard_blocked ? (
                  <p className="text-[11px] leading-relaxed text-rose-200/90">
                    Công tắc phần cứng / phím Fn đang khóa Bluetooth trên laptop. Hãy mở khóa rồi bấm{' '}
                    <strong>Bật Bluetooth</strong>.
                  </p>
                ) : !btStatus?.powered ? (
                  <p className="text-[11px] leading-relaxed text-amber-200/90">
                    {btStatus?.soft_blocked
                      ? 'Bluetooth laptop đang bị rfkill tắt mềm. Bấm '
                      : 'Bluetooth laptop chưa bật. Bấm '}
                    <strong>Bật Bluetooth</strong> ở trên để mở kết nối với điện thoại.
                  </p>
                ) : (btStatus.devices?.length ?? 0) === 0 ? (
                  <p className="py-1.5 text-center text-[11px] text-slate-400">
                    Bật Bluetooth trên điện thoại rồi bấm <strong>Quét ĐT</strong>.
                  </p>
                ) : (
                  <div className="max-h-36 space-y-1.5 overflow-y-auto pr-0.5">
                    {btStatus?.devices.map((dev) => {
                      const busy = btActionMac === dev.mac;
                      return (
                        <div
                          key={dev.mac}
                          className={`flex items-center justify-between gap-2 rounded-lg border px-2 py-1.5 text-[11px] ${
                            dev.connected
                              ? 'border-sky-500/50 bg-sky-500/10'
                              : 'border-slate-800 bg-slate-900/80'
                          }`}
                        >
                          <div className="min-w-0">
                            <div className="truncate font-semibold text-slate-100">{dev.name}</div>
                            <div className="flex flex-wrap items-center gap-1 text-[10px] text-slate-400">
                              <span className="font-mono">{dev.mac}</span>
                              {dev.has_hfp && (
                                <span className="rounded bg-emerald-500/15 px-1 text-emerald-300">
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
                              onClick={() => void handleDisconnectBluetooth(dev.mac)}
                              disabled={busy}
                              className="shrink-0 rounded border border-rose-500/40 bg-rose-500/15 px-2 py-0.5 text-[10px] font-semibold text-rose-200 hover:bg-rose-500/25 disabled:opacity-50"
                            >
                              {busy ? '...' : 'Ngắt'}
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => void handleConnectBluetooth(dev.mac)}
                              disabled={busy}
                              className="shrink-0 rounded bg-sky-600 px-2 py-0.5 text-[10px] font-semibold text-white hover:bg-sky-500 disabled:opacity-50"
                            >
                              {busy ? '...' : 'Kết nối'}
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {/* Tab 2: USB Type-C */}
            {popoverTab === 'usb' && (
              <div className="mb-2.5 space-y-2 rounded-lg border border-slate-800 bg-slate-950/60 p-2.5">
                {usbDevices.length > 0 ? (
                  <div className="space-y-1">
                    <div className="text-[10px] font-semibold uppercase tracking-wider text-emerald-300">
                      Phát hiện thiết bị cắm cáp Type-C:
                    </div>
                    {usbDevices.map((u) => (
                      <div
                        key={`${u.id_vendor}:${u.id_product}`}
                        className="flex items-center justify-between rounded border border-emerald-500/30 bg-emerald-500/10 px-2 py-1 text-[11px] text-emerald-100"
                      >
                        <span className="truncate font-semibold">
                          {u.manufacturer} {u.product}
                        </span>
                        <span className="font-mono text-[10px] text-emerald-300">
                          {u.id_vendor}:{u.id_product}
                        </span>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="text-[11px] text-slate-400">
                    Chưa phát hiện điện thoại cắm vào cổng USB / Type-C của laptop.
                  </div>
                )}

                {!phoneStatus.adb_installed && (
                  <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-200">
                    Máy chưa cài <code className="font-mono">adb</code> (<code className="font-mono">sudo apt install adb</code>) để tự kích hoạt cuộc gọi qua cáp Type-C.
                  </div>
                )}

                <button
                  type="button"
                  onClick={() => setShowUsbGuide((prev) => !prev)}
                  className="flex w-full items-center justify-between rounded-lg border border-slate-800 bg-slate-900/70 px-2.5 py-1.5 text-left text-[11px] font-medium text-sky-300 hover:bg-slate-800/60"
                >
                  <span className="inline-flex items-center gap-1.5">
                    <HelpCircle className="h-3.5 w-3.5" />
                    <span>Hướng dẫn nhanh bật USB Debugging</span>
                  </span>
                  <ChevronDown
                    className={`h-3.5 w-3.5 transition ${showUsbGuide ? 'rotate-180' : ''}`}
                  />
                </button>

                {showUsbGuide && (
                  <ol className="list-decimal space-y-1 rounded-lg border border-slate-800 bg-slate-950/80 py-2 pl-6 pr-2.5 text-[11px] leading-relaxed text-slate-300">
                    <li>
                      Vào <strong>Cài đặt → Giới thiệu điện thoại</strong>, chạm 7 lần vào{' '}
                      <strong>Số bản dựng</strong> để mở Tùy chọn nhà phát triển.
                    </li>
                    <li>
                      Bật <strong>Gỡ lỗi USB (USB debugging)</strong>. Trên Xiaomi/POCO bật thêm{' '}
                      <em>Gỡ lỗi USB (Cài đặt bảo mật)</em> để cho phép tự quay số.
                    </li>
                    <li>
                      Cắm cáp Type-C vào laptop, tích <strong>Luôn cho phép</strong> trên điện thoại.
                    </li>
                  </ol>
                )}
              </div>
            )}

            {/* Tab 3: Wi-Fi ADB */}
            {popoverTab === 'wifi' && (
              <form onSubmit={(e) => void handleConnectWifi(e)} className="mb-2.5 space-y-1.5 rounded-lg border border-slate-800 bg-slate-950/60 p-2.5">
                <label className="block text-[11px] font-medium text-slate-300">
                  Kết nối ADB không dây (Wi-Fi nội bộ)
                </label>
                <div className="flex gap-1.5">
                  <input
                    type="text"
                    value={wifiIpPort}
                    onChange={(e) => setWifiIpPort(e.target.value)}
                    placeholder="192.168.1.25:5555"
                    className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 font-mono text-xs text-slate-100 placeholder-slate-500 focus:border-sky-500 focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={isConnectingWifi}
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-sky-600 px-2.5 py-1.5 text-xs font-semibold text-white transition hover:bg-sky-500 disabled:opacity-50"
                  >
                    {isConnectingWifi ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Wifi className="h-3.5 w-3.5" />
                    )}
                    <span>Kết nối</span>
                  </button>
                </div>
                <p className="text-[10px] text-slate-400">
                  Chạy <code className="text-sky-300">adb tcpip 5555</code> một lần qua cáp Type-C rồi rút cáp nhập IP:5555.
                </p>
              </form>
            )}

            {/* Mock Mode Switch */}
            <div className="flex items-center justify-between rounded-lg border border-slate-800 bg-slate-950/70 px-2.5 py-2">
              <div>
                <div className="text-xs font-medium text-slate-200">Chế độ Mock Mode</div>
                <div className="text-[11px] text-slate-400">
                  Giả lập gọi IDLE → OFFHOOK → IDLE
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={isMockActive}
                disabled={isTogglingMock}
                onClick={() => void handleToggleMock(!isMockActive)}
                className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full transition ${
                  isMockActive ? 'bg-emerald-500' : 'bg-slate-700'
                } disabled:opacity-50`}
              >
                <span
                  className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white transition ${
                    isMockActive ? 'translate-x-4.5' : 'translate-x-1'
                  }`}
                />
              </button>
            </div>
          </div>
        )}
      </div>
      {feedback && (
        <div className={`absolute left-0 top-full z-30 mt-1 flex max-w-full items-center gap-2 rounded-lg border px-2.5 py-1.5 text-[11px] shadow-lg ${feedback.type === 'error' ? 'border-rose-500/40 bg-rose-950 text-rose-200' : feedback.type === 'success' ? 'border-emerald-500/40 bg-emerald-950 text-emerald-200' : 'border-slate-700 bg-slate-900 text-slate-200'}`}>
          <span className="truncate">{feedback.text}</span><button type="button" onClick={() => setFeedback(null)} aria-label="Đóng thông báo"><X className="h-3 w-3"/></button>
        </div>
      )}
    </section>
  );
}
