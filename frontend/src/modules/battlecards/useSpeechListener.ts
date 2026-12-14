import { useCallback, useEffect, useRef, useState } from 'react';
import { useTelesaleStore } from '../../store/useTelesaleStore';
import { useUnifiedWorkspaceStore } from '../../store/useUnifiedWorkspaceStore';
import type { DirectAudioSourceInfo } from '../phone/phoneApi';

export type SttMode = 'browser' | 'deepgram' | 'direct' | 'speakerphone';
export type DirectSttEngine = 'auto' | 'pho-whisper' | 'groq' | 'deepgram';

const DIRECT_STT_ENGINE_KEY = 'telesale_copilot_direct_stt_engine';
const AUTO_CAPTURE_KEY = 'telesale_copilot_auto_capture_on_call';
const DIRECT_STT_ENGINE_EVENT = 'telesale:direct-stt-engine-changed';
const AUTO_CAPTURE_EVENT = 'telesale:auto-capture-changed';

export function loadDirectSttEngine(): DirectSttEngine {
  try {
    const saved = window.localStorage.getItem(DIRECT_STT_ENGINE_KEY);
    if (saved === 'pho-whisper' || saved === 'groq' || saved === 'deepgram') return saved;
  } catch {
    // Keep automatic Vietnamese recognition as the default.
  }
  return 'auto';
}

export function saveDirectSttEngine(engine: DirectSttEngine): void {
  try {
    window.localStorage.setItem(DIRECT_STT_ENGINE_KEY, engine);
  } catch {
    // Continue with the current-tab setting if storage is unavailable.
  }
  window.dispatchEvent(new CustomEvent<DirectSttEngine>(DIRECT_STT_ENGINE_EVENT, { detail: engine }));
}

export function loadAutoCaptureOnCall(): boolean {
  try {
    return window.localStorage.getItem(AUTO_CAPTURE_KEY) !== 'false';
  } catch {
    return true;
  }
}

export function saveAutoCaptureOnCall(enabled: boolean): void {
  try {
    window.localStorage.setItem(AUTO_CAPTURE_KEY, String(enabled));
  } catch {
    // Continue with the current-tab setting if storage is unavailable.
  }
  window.dispatchEvent(new CustomEvent<boolean>(AUTO_CAPTURE_EVENT, { detail: enabled }));
}

export type VoiceActivityStatus =
  | 'idle'
  | 'silence'
  | 'speech'
  | 'transcribing'
  | 'muted';

const EMPTY_AUDIO_BARS: number[] = Array.from({ length: 16 }, () => 0);

interface AudioDeviceOption {
  deviceId: string;
  label: string;
}

export interface SpeechChunk {
  text: string;
  isFinal: boolean;
  source: SttMode;
  timestamp: number;
  speaker?: 'agent' | 'customer' | 'unknown/mixed';
}

interface UseSpeechListenerOptions {
  onTranscriptChunk?: (chunk: SpeechChunk) => void;
}

export interface SpeechListenerState {
  isListening: boolean;
  mode: SttMode;
  setMode: (mode: SttMode) => void;
  devices: AudioDeviceOption[];
  selectedDeviceId: string;
  setSelectedDeviceId: (id: string) => void;
  refreshDevices: () => Promise<void>;
  // Direct Bluetooth / Type-C backend audio capture state
  directSources: DirectAudioSourceInfo[];
  selectedDirectSource: string;
  setSelectedDirectSource: (id: string) => void;
  selectedSpeakerphoneSource: string;
  setSelectedSpeakerphoneSource: (id: string) => void;
  selectedCallerMicSource: string;
  setSelectedCallerMicSource: (id: string) => void;
  directEngine: DirectSttEngine;
  setDirectEngine: (engine: DirectSttEngine) => void;
  activeDirectEngine: string | null;
  activeDirectSourceLabel: string | null;
  activeDirectSourceType: string | null;
  signalLevel: number;
  peakLevel: number;
  audioBars: number[];
  isVadSpeaking: boolean;
  voiceStatus: VoiceActivityStatus;
  activeSpeaker: 'customer' | 'agent' | 'unknown/mixed' | null;
  isMonitoringAudio: boolean;
  selectedSourceMuted: boolean;
  monitorToHeadset: boolean;
  virtualMicActive: boolean;
  autoCaptureOnCall: boolean;
  setAutoCaptureOnCall: (enabled: boolean) => void;
  refreshDirectSources: () => Promise<void>;
  toggleHeadsetMonitor: (enabled: boolean, sourceOverride?: string) => Promise<void>;
  toggleVirtualMic: (enabled: boolean, sourceOverride?: string) => Promise<void>;
  toggleAudioMonitor: () => void;
  unmuteSelectedSource: (sourceOverride?: string) => Promise<void>;
  selectJack35Direct: () => Promise<void>;
  jack35Plugged: boolean;
  interimText: string;
  error: string | null;
  clearError: () => void;
  startListening: () => Promise<void>;
  stopListening: () => void;
  toggleListening: () => void;
  browserSupported: boolean;
}

// Type declarations cho Web Speech API (Chrome / Edge)
interface WebSpeechAlternative {
  transcript: string;
  confidence: number;
}

interface WebSpeechResult {
  readonly isFinal: boolean;
  readonly length: number;
  [index: number]: WebSpeechAlternative;
}

interface WebSpeechResultList {
  readonly length: number;
  [index: number]: WebSpeechResult;
}

interface WebSpeechEvent extends Event {
  readonly resultIndex: number;
  readonly results: WebSpeechResultList;
}

interface WebSpeechErrorEvent extends Event {
  readonly error: string;
  readonly message?: string;
}

interface WebSpeechRecognition extends EventTarget {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onresult: ((ev: WebSpeechEvent) => void) | null;
  onerror: ((ev: WebSpeechErrorEvent) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

type WebSpeechConstructor = new () => WebSpeechRecognition;

interface AudioDevicesApiResponse {
  pipewire_available: boolean;
  pw_record_available: boolean;
  backend_stt_ready?: boolean;
  sources: DirectAudioSourceInfo[];
  recommended_source: DirectAudioSourceInfo | null;
  jack35_plugged?: boolean;
  monitor_active: boolean;
  virtual_mic_active: boolean;
}

function getSpeechRecognitionConstructor(): WebSpeechConstructor | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    SpeechRecognition?: WebSpeechConstructor;
    webkitSpeechRecognition?: WebSpeechConstructor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

function pickRecorderMimeType(): string | undefined {
  if (typeof MediaRecorder === 'undefined') return undefined;
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/ogg;codecs=opus',
  ];
  return candidates.find((m) => MediaRecorder.isTypeSupported(m));
}

function buildWsUrl(): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const base = `${proto}//${window.location.host}/ws/stt-stream`;
  const params = new URLSearchParams();
  const qs = params.toString();
  return qs ? `${base}?${qs}` : base;
}

function buildAudioLevelWsUrl(sourceId: string): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const base = `${proto}//${window.location.host}/ws/audio-level`;
  if (sourceId && sourceId !== 'auto') {
    return `${base}?source_id=${encodeURIComponent(sourceId)}`;
  }
  return base;
}

function downsampleToPcm16(float32: Float32Array, inputRate: number, targetRate = 16000): Int16Array {
  // Remove per-buffer DC offset before quantizing; some Bluetooth and USB
  // inputs otherwise arrive with a non-zero baseline that biases VAD.
  let mean = 0;
  for (let i = 0; i < float32.length; i++) mean += float32[i];
  mean /= float32.length || 1;

  if (inputRate <= targetRate) {
    const out = new Int16Array(float32.length);
    for (let i = 0; i < float32.length; i++) {
      const clamped = Math.max(-1, Math.min(1, float32[i] - mean));
      out[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
    }
    return out;
  }
  const ratio = inputRate / targetRate;
  const outLength = Math.floor(float32.length / ratio);
  const out = new Int16Array(outLength);
  let offsetBuffer = 0;
  for (let i = 0; i < outLength; i++) {
    const nextOffset = Math.round((i + 1) * ratio);
    let accum = 0;
    let count = 0;
    for (let j = offsetBuffer; j < nextOffset && j < float32.length; j++) {
      accum += float32[j] - mean;
      count++;
    }
    const sample = count > 0 ? accum / count : 0;
    const clamped = Math.max(-1, Math.min(1, sample));
    out[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
    offsetBuffer = nextOffset;
  }
  return out;
}

function buildDirectWsUrl(
  sourceId: string,
  engine: DirectSttEngine,
  captureMode?: 'speakerphone',
  secondarySourceId?: string
): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const params = new URLSearchParams();
  if (sourceId && sourceId !== 'auto') {
    params.set('source_id', sourceId);
  }
  if (captureMode) params.set('capture_mode', captureMode);
  if (secondarySourceId) params.set('secondary_source_id', secondarySourceId);
  params.set('engine', engine);
  return `${proto}//${window.location.host}/ws/stt-direct?${params.toString()}`;
}

export function useSpeechListener(
  options: UseSpeechListenerOptions = {}
): SpeechListenerState {
  const appendTranscript = useTelesaleStore((s) => s.appendTranscript);

  const [mode, setModeState] = useState<SttMode>('browser');
  const [isListening, setIsListening] = useState(false);
  const [devices, setDevices] = useState<AudioDeviceOption[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>('default');

  const [directSources, setDirectSources] = useState<DirectAudioSourceInfo[]>([]);
  const [selectedDirectSource, setSelectedDirectSource] = useState<string>('auto');
  const [selectedSpeakerphoneSource, setSelectedSpeakerphoneSource] = useState<string>('');
  const [selectedCallerMicSource, setSelectedCallerMicSource] = useState<string>('');
  const [directEngine, setDirectEngineState] = useState<DirectSttEngine>(loadDirectSttEngine);
  const [activeDirectEngine, setActiveDirectEngine] = useState<string | null>(null);
  const [activeDirectSourceLabel, setActiveDirectSourceLabel] = useState<string | null>(null);
  const [activeDirectSourceType, setActiveDirectSourceType] = useState<string | null>(null);
  const [signalLevel, setSignalLevel] = useState<number>(0);
  const [peakLevel, setPeakLevel] = useState<number>(0);
  const [audioBars, setAudioBars] = useState<number[]>(EMPTY_AUDIO_BARS);
  const [isVadSpeaking, setIsVadSpeaking] = useState<boolean>(false);
  const [voiceStatus, setVoiceStatus] = useState<VoiceActivityStatus>('idle');
  const [activeSpeaker, setActiveSpeaker] = useState<'customer' | 'agent' | 'unknown/mixed' | null>(null);
  const [isMonitoringAudio, setIsMonitoringAudio] = useState<boolean>(false);
  const [runtimeSourceMuted, setRuntimeSourceMuted] = useState<boolean>(false);
  const [monitorToHeadset, setMonitorToHeadset] = useState<boolean>(false);
  const [virtualMicActive, setVirtualMicActive] = useState<boolean>(false);
  const [jack35Plugged, setJack35Plugged] = useState<boolean>(false);
  const [autoCaptureOnCall, setAutoCaptureOnCallState] = useState<boolean>(loadAutoCaptureOnCall);

  const setDirectEngine = useCallback((engine: DirectSttEngine) => {
    setDirectEngineState(engine);
    saveDirectSttEngine(engine);
  }, []);
  const setAutoCaptureOnCall = useCallback((enabled: boolean) => {
    setAutoCaptureOnCallState(enabled);
    saveAutoCaptureOnCall(enabled);
  }, []);

  useEffect(() => {
    const onEngineChange = (event: Event) => {
      const engine = (event as CustomEvent<DirectSttEngine>).detail;
      if (engine) setDirectEngineState(engine);
    };
    const onCaptureChange = (event: Event) => {
      const enabled = (event as CustomEvent<boolean>).detail;
      if (typeof enabled === 'boolean') setAutoCaptureOnCallState(enabled);
    };
    window.addEventListener(DIRECT_STT_ENGINE_EVENT, onEngineChange);
    window.addEventListener(AUTO_CAPTURE_EVENT, onCaptureChange);
    return () => {
      window.removeEventListener(DIRECT_STT_ENGINE_EVENT, onEngineChange);
      window.removeEventListener(AUTO_CAPTURE_EVENT, onCaptureChange);
    };
  }, []);

  const [interimText, setInterimText] = useState('');
  const [error, setError] = useState<string | null>(null);

  const browserSupported = getSpeechRecognitionConstructor() !== null;

  // Refs giữ trạng thái mới nhất cho callbacks bất đồng bộ
  const wantListeningRef = useRef(false);
  const modeRef = useRef<SttMode>(mode);
  const deviceIdRef = useRef<string>(selectedDeviceId);
  const directSourceRef = useRef<string>(selectedDirectSource);
  const speakerphoneSourceRef = useRef<string>(selectedSpeakerphoneSource);
  const callerMicSourceRef = useRef<string>(selectedCallerMicSource);
  const directEngineRef = useRef<DirectSttEngine>(directEngine);
  const onChunkRef = useRef(options.onTranscriptChunk);

  useEffect(() => {
    modeRef.current = mode;
  }, [mode]);
  useEffect(() => {
    deviceIdRef.current = selectedDeviceId;
  }, [selectedDeviceId]);
  useEffect(() => {
    directSourceRef.current = selectedDirectSource;
  }, [selectedDirectSource]);
  useEffect(() => {
    speakerphoneSourceRef.current = selectedSpeakerphoneSource;
  }, [selectedSpeakerphoneSource]);
  useEffect(() => {
    callerMicSourceRef.current = selectedCallerMicSource;
  }, [selectedCallerMicSource]);
  useEffect(() => {
    directEngineRef.current = directEngine;
  }, [directEngine]);
  useEffect(() => {
    onChunkRef.current = options.onTranscriptChunk;
  }, [options.onTranscriptChunk]);

  const recognitionRef = useRef<WebSpeechRecognition | null>(null);
  const restartTimerRef = useRef<number | null>(null);
  const meterDelayTimerRef = useRef<number | null>(null);
  const webSpeechFallbackTimerRef = useRef<number | null>(null);
  const webSpeechGotResultRef = useRef(false);
  const webSpeechHeardFramesRef = useRef(0);
  const backendSttReadyRef = useRef(false);
  const fatalSpeechErrorRef = useRef(false);

  const wsRef = useRef<WebSocket | null>(null);
  const directWsRef = useRef<WebSocket | null>(null);
  const monitorWsRef = useRef<WebSocket | null>(null);
  const startDirectStreamRef = useRef<() => Promise<void>>(async () => {});
  const startDeepgramStreamRef = useRef<() => Promise<void>>(async () => {});
  const directSourcesRef = useRef<DirectAudioSourceInfo[]>([]);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const browserMeterStreamRef = useRef<MediaStream | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const processorNodeRef = useRef<ScriptProcessorNode | null>(null);
  const meterTimerRef = useRef<number | null>(null);
  const transcribingUntilRef = useRef<number>(0);
  const directRetryCountRef = useRef<number>(0);
  const directReconnectTimerRef = useRef<number | null>(null);
  const lastDirectLevelRef = useRef<{ speaker?: string; ts: number; level: number }>({
    ts: 0,
    level: 0,
  });
  const deviceChangeTimerRef = useRef<number | null>(null);

  useEffect(() => {
    directSourcesRef.current = directSources;
  }, [directSources]);

  const refreshDirectSources = useCallback(async () => {
    try {
      const res = await fetch('/api/audio/devices');
      if (!res.ok) return;
      const data = (await res.json()) as AudioDevicesApiResponse;
      if (Array.isArray(data.sources)) {
        setDirectSources(data.sources);
      }
      backendSttReadyRef.current = Boolean(data.backend_stt_ready);
      setMonitorToHeadset(Boolean(data.monitor_active));
      setVirtualMicActive(Boolean(data.virtual_mic_active));
      setJack35Plugged(Boolean(data.jack35_plugged));
    } catch {
      // Ignore if backend is starting up
    }
  }, []);

  const refreshDevices = useCallback(async () => {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    try {
      const all = await navigator.mediaDevices.enumerateDevices();
      const audioInputs = all
        .filter((d) => d.kind === 'audioinput')
        .map((d, idx) => ({
          deviceId: d.deviceId || `mic-${idx}`,
          label:
            d.label?.trim() ||
            (d.deviceId === 'default'
              ? 'Micro mặc định hệ thống'
              : `Microphone ${idx + 1} (cấp quyền để hiện tên)`),
        }));
      setDevices(audioInputs);
      if (
        audioInputs.length > 0 &&
        !audioInputs.some((d) => d.deviceId === deviceIdRef.current)
      ) {
        setSelectedDeviceId(audioInputs[0].deviceId);
      }
    } catch {
      // Trình duyệt không cho liệt kê thiết bị khi chưa cấp quyền
    }
  }, []);

  useEffect(() => {
    const kickoff = window.setTimeout(() => {
      void refreshDirectSources();
    }, 0);
    const pollId = window.setInterval(() => {
      void refreshDirectSources();
    }, 8000);
    return () => {
      window.clearTimeout(kickoff);
      window.clearInterval(pollId);
    };
  }, [refreshDirectSources]);

  useEffect(() => {
    const md = navigator.mediaDevices;
    if (!md?.enumerateDevices) return;
    let active = true;
    md.enumerateDevices()
      .then((all) => {
        if (!active) return;
        const audioInputs = all
          .filter((d) => d.kind === 'audioinput')
          .map((d, idx) => ({
            deviceId: d.deviceId || `mic-${idx}`,
            label:
              d.label?.trim() ||
              (d.deviceId === 'default'
                ? 'Micro mặc định hệ thống'
                : `Microphone ${idx + 1} (cấp quyền để hiện tên)`),
          }));
        setDevices(audioInputs);
        if (
          audioInputs.length > 0 &&
          !audioInputs.some((d) => d.deviceId === deviceIdRef.current)
        ) {
          setSelectedDeviceId(audioInputs[0].deviceId);
        }
      })
      .catch(() => {
        // ignore
      });
    if (!md.addEventListener) {
      return () => {
        active = false;
      };
    }
    const handler = () => {
      void refreshDevices();
      if (deviceChangeTimerRef.current !== null) {
        window.clearTimeout(deviceChangeTimerRef.current);
      }
      // Khi người dùng vừa cắm hoặc tháo tai nghe lúc đang nối Bluetooth/gọi thật:
      // tự động định tuyến lại loa/tai nghe & mic laptop 2 chiều + nối lại luồng thu STT.
      deviceChangeTimerRef.current = window.setTimeout(() => {
        deviceChangeTimerRef.current = null;
        const hasBtOrDirect =
          modeRef.current === 'direct' ||
          directSourcesRef.current.some((s) => s.source_type === 'bluetooth');
        if (!hasBtOrDirect) return;
        void fetch('/api/audio/route', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            source_target: directSourceRef.current !== 'auto' ? directSourceRef.current : undefined,
            monitor_to_headset: true,
            switch_hfp: false,
          }),
        })
          .catch(() => {})
          .finally(() => {
            void refreshDirectSources();
            if (wantListeningRef.current && modeRef.current === 'direct') {
              void startDirectStreamRef.current();
            }
          });
      }, 500);
    };
    md.addEventListener('devicechange', handler);
    return () => {
      active = false;
      if (deviceChangeTimerRef.current !== null) {
        window.clearTimeout(deviceChangeTimerRef.current);
        deviceChangeTimerRef.current = null;
      }
      md.removeEventListener('devicechange', handler);
    };
  }, [refreshDevices, refreshDirectSources]);

  const emitChunk = useCallback(
    (text: string, isFinal: boolean, source: SttMode, speaker?: 'agent' | 'customer' | 'unknown/mixed') => {
      const cleaned = text.trim();
      if (!cleaned) return;
      if (isFinal) {
        setInterimText('');
        appendTranscript(cleaned, speaker);
      } else {
        setInterimText(cleaned);
      }
      onChunkRef.current?.({
        text: cleaned,
        isFinal,
        source,
        timestamp: performance.now(),
        speaker,
      });
    },
    [appendTranscript]
  );

  const stopBrowserMeter = useCallback(() => {
    if (meterTimerRef.current !== null) {
      window.clearInterval(meterTimerRef.current);
      meterTimerRef.current = null;
    }
    const proc = processorNodeRef.current;
    processorNodeRef.current = null;
    if (proc) {
      proc.onaudioprocess = null;
      try {
        proc.disconnect();
      } catch {
        // ignore
      }
    }
    const ctx = audioContextRef.current;
    audioContextRef.current = null;
    if (ctx && ctx.state !== 'closed') {
      void ctx.close().catch(() => {});
    }
    const mStream = browserMeterStreamRef.current;
    browserMeterStreamRef.current = null;
    if (mStream) {
      for (const track of mStream.getTracks()) track.stop();
    }
  }, []);

  const startBrowserMeter = useCallback(
    (stream: MediaStream, pcmTargetWs?: WebSocket | null, updateVoiceStatus = false) => {
      stopBrowserMeter();
      if (typeof window === 'undefined') return;
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return;

      try {
        const ctx = new AudioCtx();
        audioContextRef.current = ctx;
        if (ctx.state === 'suspended') {
          void ctx.resume().catch(() => {});
        }
        const source = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        analyser.minDecibels = -88;
        analyser.maxDecibels = -22;
        analyser.smoothingTimeConstant = 0.45;
        source.connect(analyser);

        if (pcmTargetWs) {
          const proc = ctx.createScriptProcessor(4096, 1, 1);
          processorNodeRef.current = proc;
          proc.onaudioprocess = (event: AudioProcessingEvent) => {
            if (pcmTargetWs.readyState !== WebSocket.OPEN) return;
            const input = event.inputBuffer.getChannelData(0);
            const pcm16 = downsampleToPcm16(input, ctx.sampleRate, 16000);
            if (pcm16.length > 0) {
              const pcmBuffer = new ArrayBuffer(pcm16.byteLength);
              new Int16Array(pcmBuffer).set(pcm16);
              pcmTargetWs.send(pcmBuffer);
            }
          };
          // Nối qua Gain=0 để ScriptProcessorNode hoạt động mà không dội tiếng ra loa
          const silentGain = ctx.createGain();
          silentGain.gain.value = 0;
          source.connect(proc);
          proc.connect(silentGain);
          silentGain.connect(ctx.destination);
        }

        const freqBins = new Uint8Array(analyser.frequencyBinCount);
        const timeBins = new Uint8Array(analyser.fftSize);

        meterTimerRef.current = window.setInterval(() => {
          if (ctx.state === 'suspended') {
            void ctx.resume().catch(() => {});
          }
          analyser.getByteFrequencyData(freqBins);
          analyser.getByteTimeDomainData(timeBins);

          // AC-RMS chuẩn (trừ DC offset của phần cứng)
          let mean = 0;
          for (let i = 0; i < timeBins.length; i++) {
            mean += (timeBins[i] - 128) / 128;
          }
          mean /= timeBins.length || 1;
          let sumSq = 0;
          let peak = 0;
          for (let i = 0; i < timeBins.length; i++) {
            const centered = (timeBins[i] - 128) / 128 - mean;
            const absVal = Math.abs(centered);
            if (absVal > peak) peak = absVal;
            sumSq += centered * centered;
          }
          const rms = Math.sqrt(sumSq / (timeBins.length || 1));
          const level = Math.max(0, Math.min(100, Math.round(rms * 780)));
          const normalizedPeak = Math.max(0, Math.min(100, Math.round(peak * 260)));
          const speakingNow = level >= 8;

          const voiceEnvelope = [0.55, 0.75, 0.95, 1.0, 0.9, 1.0, 0.85, 0.95, 0.8, 0.65, 0.9, 0.75, 0.85, 0.7, 0.6, 0.5];
          const bars: number[] = [];
          // Tập trung vào dải tần giọng nói con người (bins 2..36 ~ 150Hz - 5kHz)
          const usableBins = Math.min(freqBins.length, 38);
          for (let b = 0; b < 16; b++) {
            const idxA = Math.min(usableBins - 1, Math.floor((b * (usableBins - 2)) / 16) + 2);
            const idxB = Math.min(usableBins - 1, Math.floor(((b + 1) * (usableBins - 2)) / 16) + 2);
            let sum = 0;
            let cnt = 0;
            for (let k = idxA; k <= idxB; k++) {
              sum += freqBins[k] ?? 0;
              cnt++;
            }
            const avg = cnt > 0 ? sum / (cnt * 255) : 0;
            const fftPct = Math.round(avg * 155);
            const rmsPct = Math.round(level * (voiceEnvelope[b] ?? 0.8));
            bars.push(Math.max(0, Math.min(100, Math.max(fftPct, rmsPct))));
          }

          setSignalLevel(level);
          setPeakLevel(normalizedPeak);
          setAudioBars(bars);
          setIsVadSpeaking(speakingNow);
          if (updateVoiceStatus && performance.now() > transcribingUntilRef.current) {
            setVoiceStatus(speakingNow ? 'speech' : 'silence');
          }
          // Trên Chromium Linux, webkitSpeechRecognition đôi khi mở không báo lỗi nhưng không trả onresult:
          // nếu đo thấy giọng nói rõ (>= 1s) mà sau 2.4s Web Speech vẫn im lặng và backend STT sẵn sàng -> tự chuyển mượt sang luồng Micro AI (Groq Whisper).
          if (
            !pcmTargetWs &&
            wantListeningRef.current &&
            modeRef.current === 'browser' &&
            backendSttReadyRef.current &&
            !webSpeechGotResultRef.current
          ) {
            if (speakingNow && level >= 12) {
              webSpeechHeardFramesRef.current += 1;
              if (webSpeechHeardFramesRef.current >= 16 && webSpeechFallbackTimerRef.current === null) {
                webSpeechFallbackTimerRef.current = window.setTimeout(() => {
                  webSpeechFallbackTimerRef.current = null;
                  if (
                    wantListeningRef.current &&
                    modeRef.current === 'browser' &&
                    !webSpeechGotResultRef.current &&
                    backendSttReadyRef.current
                  ) {
                    fatalSpeechErrorRef.current = true;
                    if (restartTimerRef.current !== null) {
                      window.clearTimeout(restartTimerRef.current);
                      restartTimerRef.current = null;
                    }
                    const recNow = recognitionRef.current;
                    recognitionRef.current = null;
                    if (recNow) {
                      recNow.onresult = null;
                      recNow.onerror = null;
                      recNow.onend = null;
                      try {
                        recNow.stop();
                      } catch {
                        // ignore
                      }
                    }
                    stopBrowserMeter();
                    modeRef.current = 'deepgram';
                    setModeState('deepgram');
                    void startDeepgramStreamRef.current();
                  }
                }, 2400);
              }
            }
          }
        }, 55);
      } catch {
        // Ignore if AudioContext cannot start
      }
    },
    [stopBrowserMeter]
  );

  const cleanupMonitor = useCallback(() => {
    const ws = monitorWsRef.current;
    monitorWsRef.current = null;
    if (ws) {
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close(1000, 'monitor stop');
      }
    }
    setIsMonitoringAudio(false);
    if (!wantListeningRef.current) {
      setSignalLevel(0);
      setPeakLevel(0);
      setAudioBars(EMPTY_AUDIO_BARS);
      setIsVadSpeaking(false);
      setVoiceStatus('idle');
    }
  }, []);

  const cleanupBrowser = useCallback(() => {
    if (restartTimerRef.current !== null) {
      window.clearTimeout(restartTimerRef.current);
      restartTimerRef.current = null;
    }
    if (meterDelayTimerRef.current !== null) {
      window.clearTimeout(meterDelayTimerRef.current);
      meterDelayTimerRef.current = null;
    }
    if (webSpeechFallbackTimerRef.current !== null) {
      window.clearTimeout(webSpeechFallbackTimerRef.current);
      webSpeechFallbackTimerRef.current = null;
    }
    stopBrowserMeter();
    const rec = recognitionRef.current;
    recognitionRef.current = null;
    if (rec) {
      rec.onresult = null;
      rec.onerror = null;
      rec.onend = null;
      try {
        rec.stop();
      } catch {
        // ignore
      }
    }
  }, [stopBrowserMeter]);

  const cleanupDeepgram = useCallback(() => {
    stopBrowserMeter();
    const rec = mediaRecorderRef.current;
    mediaRecorderRef.current = null;
    if (rec && rec.state !== 'inactive') {
      try {
        rec.stop();
      } catch {
        // ignore
      }
    }
    const stream = mediaStreamRef.current;
    mediaStreamRef.current = null;
    if (stream) {
      for (const track of stream.getTracks()) track.stop();
    }
    const ws = wsRef.current;
    wsRef.current = null;
    if (ws) {
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify({ type: 'stop' }));
        } catch {
          // ignore
        }
        ws.close(1000, 'client stop');
      } else if (ws.readyState === WebSocket.CONNECTING) {
        ws.close();
      }
    }
    setSignalLevel(0);
    setPeakLevel(0);
    setAudioBars(EMPTY_AUDIO_BARS);
    setIsVadSpeaking(false);
    setVoiceStatus('idle');
    setActiveDirectEngine(null);
  }, [stopBrowserMeter]);

  const cleanupDirect = useCallback(() => {
    if (directReconnectTimerRef.current !== null) {
      window.clearTimeout(directReconnectTimerRef.current);
      directReconnectTimerRef.current = null;
    }
    const ws = directWsRef.current;
    directWsRef.current = null;
    if (ws) {
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify({ type: 'stop' }));
        } catch {
          // ignore
        }
        ws.close(1000, 'client stop');
      } else if (ws.readyState === WebSocket.CONNECTING) {
        ws.close();
      }
    }
    setSignalLevel(0);
    setPeakLevel(0);
    setAudioBars(EMPTY_AUDIO_BARS);
    setIsVadSpeaking(false);
    setVoiceStatus('idle');
    setActiveSpeaker(null);
    setRuntimeSourceMuted(false);
    setActiveDirectEngine(null);
    setActiveDirectSourceLabel(null);
    setActiveDirectSourceType(null);
  }, []);

  const stopListening = useCallback(() => {
    wantListeningRef.current = false;
    fatalSpeechErrorRef.current = false;
    directRetryCountRef.current = 0;
    cleanupMonitor();
    cleanupBrowser();
    cleanupDeepgram();
    cleanupDirect();
    setInterimText('');
    setIsListening(false);
  }, [cleanupBrowser, cleanupDeepgram, cleanupDirect, cleanupMonitor]);

  const startBrowserSpeech = useCallback(() => {
    const Ctor = getSpeechRecognitionConstructor();
    if (!Ctor) {
      setError(
        'Trình duyệt không hỗ trợ Web Speech API (hãy dùng Chrome/Edge hoặc chuyển sang Trực tiếp BT/Type-C).'
      );
      wantListeningRef.current = false;
      setIsListening(false);
      return;
    }

    cleanupMonitor();
    cleanupBrowser();
    fatalSpeechErrorRef.current = false;
    webSpeechGotResultRef.current = false;
    webSpeechHeardFramesRef.current = 0;

    // Đảm bảo micro vật lý của laptop được mở tiếng và đặt làm nguồn mặc định PipeWire (không bị kẹt ở bluez_input / virtual mic)
    void fetch('/api/audio/unmute', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    }).catch(() => {});

    const scheduleAuxiliaryMeter = () => {
      if (!navigator.mediaDevices?.getUserMedia || browserMeterStreamRef.current) return;
      if (meterDelayTimerRef.current !== null) window.clearTimeout(meterDelayTimerRef.current);
      // Trì hoãn 350ms sau khi SpeechRecognition.start() đã giữ mic thành công để tránh tranh chấp thiết bị khi đang gọi Bluetooth HFP thật
      meterDelayTimerRef.current = window.setTimeout(() => {
        meterDelayTimerRef.current = null;
        if (!wantListeningRef.current || modeRef.current !== 'browser' || browserMeterStreamRef.current) {
          return;
        }
        void navigator.mediaDevices
          .getUserMedia({ audio: true })
          .then((stream) => {
            if (!wantListeningRef.current || modeRef.current !== 'browser') {
              for (const track of stream.getTracks()) track.stop();
              return;
            }
            browserMeterStreamRef.current = stream;
            startBrowserMeter(stream, null, true);
          })
          .catch(() => {
            // Bỏ qua nếu không mở được stream đo phụ; SpeechRecognition vẫn chạy và tạo nhịp sóng dự phòng khi nhận giọng
          });
      }, 350);
    };

    const createAndStart = () => {
      if (!wantListeningRef.current || fatalSpeechErrorRef.current) return;
      const rec = new Ctor();
      rec.lang = 'vi-VN';
      rec.continuous = true;
      rec.interimResults = true;
      rec.maxAlternatives = 1;

      rec.onresult = (ev: WebSpeechEvent) => {
        webSpeechGotResultRef.current = true;
        if (webSpeechFallbackTimerRef.current !== null) {
          window.clearTimeout(webSpeechFallbackTimerRef.current);
          webSpeechFallbackTimerRef.current = null;
        }
        let interimBuf = '';
        for (let i = ev.resultIndex; i < ev.results.length; i++) {
          const res = ev.results[i];
          const t = res[0]?.transcript ?? '';
          if (res.isFinal) {
            emitChunk(t, true, 'browser');
          } else {
            interimBuf += t;
          }
        }
        if (interimBuf.trim()) {
          emitChunk(interimBuf, false, 'browser');
          // Dự phòng khi trình duyệt chặn mở song song stream đo âm lượng phụ: vẫn tạo nhịp sóng âm tự nhiên khi Web Speech đang nhận tiếng nói
          if (!browserMeterStreamRef.current) {
            const seed = performance.now() / 90;
            const syntheticBars = Array.from({ length: 16 }, (_, idx) =>
              Math.round(40 + 48 * Math.abs(Math.sin(seed + idx * 0.65)))
            );
            setAudioBars(syntheticBars);
            setSignalLevel(62);
            setIsVadSpeaking(true);
          }
        }
      };

      rec.onerror = (ev: WebSpeechErrorEvent) => {
        // 'no-speech' & 'aborted' xảy ra bình thường khi im lặng trên Chrome -> để onend tự restart
        if (ev.error === 'no-speech' || ev.error === 'aborted') return;
        if (
          ev.error === 'network' ||
          ev.error === 'service-not-allowed' ||
          ev.error === 'audio-capture'
        ) {
          fatalSpeechErrorRef.current = true;
          cleanupBrowser();
          const hasPhoneDirect =
            ev.error !== 'audio-capture' &&
            directSourcesRef.current.some((s) => s.is_phone_signal);
          setError(null);
          if (hasPhoneDirect) {
            modeRef.current = 'direct';
            setModeState('direct');
            if (wantListeningRef.current) {
              void startDirectStreamRef.current();
            }
          } else {
            // Fallback sang thu mic trình duyệt qua Groq/Deepgram backend khi Web Speech API bị kẹt thiết bị lúc gọi thật hoặc offline
            modeRef.current = 'deepgram';
            setModeState('deepgram');
            if (wantListeningRef.current) {
              void startDeepgramStreamRef.current();
            }
          }
          return;
        }
        if (ev.error === 'not-allowed') {
          fatalSpeechErrorRef.current = true;
          cleanupBrowser();
          wantListeningRef.current = false;
          setIsListening(false);
          setError('Chưa cấp quyền Microphone cho trình duyệt.');
          return;
        }
        setError(`Lỗi Web Speech: ${ev.error}`);
      };

      // Chrome tự dừng sau ~10-60s im lặng -> tự khởi động lại nếu công tắc vẫn đang bật
      rec.onend = () => {
        if (!wantListeningRef.current || fatalSpeechErrorRef.current) {
          setIsListening(false);
          return;
        }
        restartTimerRef.current = window.setTimeout(() => {
          createAndStart();
        }, 180);
      };

      recognitionRef.current = rec;
      try {
        rec.start();
        setIsListening(true);
        scheduleAuxiliaryMeter();
      } catch (err) {
        // Nếu SpeechRecognition không mở được lúc đang gọi thật -> tự chuyển sang luồng Micro AI (Groq/Deepgram WS)
        fatalSpeechErrorRef.current = true;
        cleanupBrowser();
        if (wantListeningRef.current) {
          modeRef.current = 'deepgram';
          setModeState('deepgram');
          void startDeepgramStreamRef.current();
          return;
        }
        setError(
          `Không bật được Web Speech: ${err instanceof Error ? err.message : String(err)}`
        );
        wantListeningRef.current = false;
        setIsListening(false);
      }
    };

    createAndStart();
  }, [cleanupBrowser, cleanupMonitor, emitChunk, startBrowserMeter]);

  const startDeepgramStream = useCallback(async () => {
    cleanupMonitor();
    cleanupDeepgram();

    if (!navigator.mediaDevices?.getUserMedia) {
      setError('Trình duyệt không hỗ trợ thu âm getUserMedia.');
      wantListeningRef.current = false;
      setIsListening(false);
      return;
    }

    const chosenId = deviceIdRef.current;
    const audioConstraint: MediaTrackConstraints | boolean =
      chosenId && chosenId !== 'default'
        ? {
            deviceId: { exact: chosenId },
            echoCancellation: true,
            noiseSuppression: true,
          }
        : { echoCancellation: true, noiseSuppression: true };

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: audioConstraint,
      });
    } catch {
      // Fallback sang mic mặc định nếu thiết bị Bluetooth HFP vừa ngắt
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      } catch (err) {
        setError(
          `Không truy cập được Microphone: ${err instanceof Error ? err.message : String(err)}`
        );
        wantListeningRef.current = false;
        setIsListening(false);
        return;
      }
    }

    if (!wantListeningRef.current) {
      for (const track of stream.getTracks()) track.stop();
      return;
    }

    mediaStreamRef.current = stream;
    // Sau khi cấp quyền mic, cập nhật lại tên thiết bị thật (Bluetooth HFP, USB Mic...)
    void refreshDevices();

    const ws = new WebSocket(buildWsUrl());
    ws.binaryType = 'arraybuffer';
    wsRef.current = ws;

    const startRecorder = () => {
      if (!wantListeningRef.current || mediaRecorderRef.current) return;
      startBrowserMeter(stream, null, true);
      const mimeType = pickRecorderMimeType();
      const recorder = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream);
      mediaRecorderRef.current = recorder;

      recorder.ondataavailable = (ev: BlobEvent) => {
        if (ev.data.size > 0 && ws.readyState === WebSocket.OPEN) {
          ws.send(ev.data);
        }
      };

      // Gửi chunk mỗi 250ms qua WS /ws/stt-stream
      recorder.start(250);
      setVoiceStatus('silence');
      setIsListening(true);
    };

    const startGroqPcmStreamer = (engine = 'groq') => {
      if (!wantListeningRef.current) return;
      startBrowserMeter(stream, ws, false);
      setActiveDirectEngine(engine);
      setVoiceStatus('silence');
      setIsListening(true);
    };

    ws.onmessage = (ev: MessageEvent) => {
      if (typeof ev.data !== 'string') return;
      try {
        const msg = JSON.parse(ev.data) as {
          type?: string;
          mode?: string;
          engine?: string;
          status?: string;
          level?: number;
          peak?: number;
          speaking?: boolean;
          bands?: number[];
          message?: string;
          text?: string;
          is_final?: boolean;
        };
        if (msg.type === 'ready') {
          if (msg.mode === 'groq' || msg.mode === 'pho-whisper') {
            startGroqPcmStreamer(msg.engine ?? msg.mode);
          } else {
            setActiveDirectEngine(msg.engine ?? 'deepgram');
            startRecorder();
          }
          return;
        }
        if (msg.type === 'level') {
          if (typeof msg.level === 'number') setSignalLevel(msg.level);
          if (typeof msg.peak === 'number') setPeakLevel(msg.peak);
          if (Array.isArray(msg.bands)) setAudioBars(msg.bands);
          if (typeof msg.speaking === 'boolean') {
            setIsVadSpeaking(msg.speaking);
            if (msg.speaking || performance.now() > transcribingUntilRef.current) {
              setVoiceStatus(msg.speaking ? 'speech' : 'silence');
            }
          }
          return;
        }
        if (msg.type === 'vad' && msg.status === 'transcribing') {
          transcribingUntilRef.current = performance.now() + 900;
          setVoiceStatus('transcribing');
          return;
        }
        if (msg.type === 'error') {
          setError(msg.message ?? 'Lỗi STT Microphone');
          stopListening();
          return;
        }
        if (typeof msg.text === 'string' && msg.text.trim()) {
          transcribingUntilRef.current = 0;
          setVoiceStatus('silence');
          emitChunk(msg.text, Boolean(msg.is_final), 'deepgram');
        }
      } catch {
        // ignore malformed frames
      }
    };

    ws.onerror = () => {
      setError('Không kết nối được WebSocket /ws/stt-stream.');
    };

    ws.onclose = () => {
      if (wsRef.current !== ws) return;
      if (wantListeningRef.current) {
        wantListeningRef.current = false;
        cleanupDeepgram();
        setInterimText('');
        setIsListening(false);
      }
    };
  }, [cleanupDeepgram, cleanupMonitor, emitChunk, refreshDevices, startBrowserMeter, stopListening]);

  const startDirectStream = useCallback(async () => {
    cleanupMonitor();
    cleanupDirect();
    setIsListening(true);
    setVoiceStatus('silence');
    await refreshDirectSources();
    if (!wantListeningRef.current) {
      setIsListening(false);
      return;
    }
    if (modeRef.current === 'speakerphone' && (
      !speakerphoneSourceRef.current ||
      !callerMicSourceRef.current ||
      speakerphoneSourceRef.current === callerMicSourceRef.current
    )) {
      wantListeningRef.current = false;
      setIsListening(false);
      setError('Chọn hai micro khác nhau: một gần loa điện thoại và một cho giọng nói của bạn.');
      return;
    }

    const wsUrl = buildDirectWsUrl(
      modeRef.current === 'speakerphone' ? speakerphoneSourceRef.current : directSourceRef.current,
      directEngineRef.current,
      modeRef.current === 'speakerphone' ? 'speakerphone' : undefined,
      modeRef.current === 'speakerphone' ? callerMicSourceRef.current : undefined
    );
    const ws = new WebSocket(wsUrl);
    directWsRef.current = ws;

    ws.onmessage = (ev: MessageEvent) => {
      if (typeof ev.data !== 'string') return;
      try {
        const msg = JSON.parse(ev.data) as {
          type?: string;
          status?: string;
          message?: string;
          text?: string;
          is_final?: boolean;
          engine?: string;
          source_label?: string;
          source_type?: string;
          fallback?: string;
          level?: number;
          peak?: number;
          bands?: number[];
          speaking?: boolean;
          muted?: boolean;
          speaker?: 'agent' | 'customer' | 'unknown/mixed';
        };
        if (msg.type === 'ping') {
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'pong' }));
          return;
        }
        if (msg.type === 'ready') {
          directRetryCountRef.current = 0;
          setIsListening(true);
          setActiveDirectEngine(msg.engine ?? null);
          setActiveDirectSourceLabel(msg.source_label ?? null);
          setActiveDirectSourceType(msg.source_type ?? null);
          setRuntimeSourceMuted(Boolean(msg.muted));
          setVoiceStatus(msg.muted ? 'muted' : 'silence');
          return;
        }
        if (msg.type === 'level') {
          const now = performance.now();
          const msgLevel = typeof msg.level === 'number' ? msg.level : 0;
          const isLouderOrFresh =
            Boolean(msg.speaking) ||
            msgLevel > 0 ||
            now - lastDirectLevelRef.current.ts >= 260 ||
            lastDirectLevelRef.current.speaker === msg.speaker;
          if (isLouderOrFresh) {
            if (Boolean(msg.speaking) || msgLevel > 0 || now - lastDirectLevelRef.current.ts >= 260) {
              lastDirectLevelRef.current = {
                speaker: msg.speaker,
                ts: now,
                level: msgLevel,
              };
            }
            if (typeof msg.level === 'number') setSignalLevel(msg.level);
            if (typeof msg.peak === 'number') setPeakLevel(msg.peak);
            if (Array.isArray(msg.bands)) setAudioBars(msg.bands);
            if (typeof msg.muted === 'boolean') setRuntimeSourceMuted(msg.muted);
            if (typeof msg.speaking === 'boolean') setIsVadSpeaking(msg.speaking);
            if (msg.muted) {
              setVoiceStatus('muted');
            } else if (msg.speaking) {
              setVoiceStatus('speech');
              if (msg.speaker) setActiveSpeaker(msg.speaker);
            } else if (now > transcribingUntilRef.current) {
              setVoiceStatus('silence');
              if (lastDirectLevelRef.current.level <= 2) setActiveSpeaker(null);
            }
          }
          if (msg.source_label) setActiveDirectSourceLabel(msg.source_label);
          if (msg.source_type) setActiveDirectSourceType(msg.source_type);
          return;
        }
        if (msg.type === 'vad' && msg.status === 'speaking') {
          if (msg.speaker) setActiveSpeaker(msg.speaker);
          setIsVadSpeaking(true);
          setVoiceStatus('speech');
          return;
        }
        if (msg.type === 'vad' && msg.status === 'transcribing') {
          transcribingUntilRef.current = performance.now() + 1000;
          if (msg.speaker) setActiveSpeaker(msg.speaker);
          setVoiceStatus('transcribing');
          return;
        }
        if (msg.type === 'error') {
          if (msg.fallback === 'browser-mic') {
            cleanupDirect();
            modeRef.current = 'browser';
            setModeState('browser');
            setError(null);
            setVoiceStatus('idle');
            setActiveSpeaker(null);
            startBrowserSpeech();
            return;
          }
          setError(msg.message ?? 'Lỗi thu tín hiệu trực tiếp Bluetooth / Type-C.');
          stopListening();
          return;
        }
        if (typeof msg.text === 'string' && msg.text.trim()) {
          transcribingUntilRef.current = 0;
          setVoiceStatus('silence');
          setActiveSpeaker(null);
          emitChunk(msg.text, Boolean(msg.is_final), 'direct', msg.speaker);
        }
      } catch {
        // ignore malformed frames
      }
    };

    ws.onerror = () => {
      setError('Không kết nối được WebSocket /ws/stt-direct.');
    };

    ws.onclose = () => {
      if (directWsRef.current !== ws) return;
      if (wantListeningRef.current) {
        const callActive = useTelesaleStore.getState().callState === 'OFFHOOK';
        if (callActive && directRetryCountRef.current < 3) {
          directRetryCountRef.current += 1;
          cleanupDirect();
          directReconnectTimerRef.current = window.setTimeout(() => {
            directReconnectTimerRef.current = null;
            if (wantListeningRef.current && modeRef.current === 'direct') {
              void startDirectStreamRef.current();
            }
          }, 800);
          return;
        }
        wantListeningRef.current = false;
        cleanupDirect();
        setInterimText('');
        setIsListening(false);
      }
    };
  }, [cleanupDirect, cleanupMonitor, emitChunk, refreshDirectSources, startBrowserSpeech, stopListening]);

  const toggleHeadsetMonitor = useCallback(
    async (enabled: boolean, sourceOverride?: string) => {
      setError(null);
      const target = sourceOverride ?? directSourceRef.current;
      try {
        const res = await fetch('/api/audio/route', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            source_target: target !== 'auto' ? target : undefined,
            monitor_to_headset: enabled,
            switch_hfp: target !== 'jack35',
          }),
        });
        if (!res.ok) {
          const errBody = (await res.json().catch(() => ({}))) as { detail?: string };
          setError(errBody.detail ?? 'Không bật được nghe qua tai nghe laptop.');
          return;
        }
        const data = (await res.json()) as { audio?: AudioDevicesApiResponse };
        if (data.audio) {
          setDirectSources(data.audio.sources ?? []);
          setMonitorToHeadset(Boolean(data.audio.monitor_active));
          setVirtualMicActive(Boolean(data.audio.virtual_mic_active));
          setJack35Plugged(Boolean(data.audio.jack35_plugged));
        } else {
          setMonitorToHeadset(enabled);
        }
      } catch {
        setError('Lỗi kết nối Backend khi định tuyến âm thanh tai nghe.');
      }
    },
    []
  );

  const toggleVirtualMic = useCallback(
    async (enabled: boolean, sourceOverride?: string) => {
      setError(null);
      const target = sourceOverride ?? directSourceRef.current;
      try {
        const res = await fetch('/api/audio/route', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            source_target: target !== 'auto' ? target : undefined,
            enable_virtual_mic: enabled,
            switch_hfp: target !== 'jack35',
          }),
        });
        if (!res.ok) {
          const errBody = (await res.json().catch(() => ({}))) as { detail?: string };
          setError(errBody.detail ?? 'Không tạo được Virtual Mic Bluetooth/Type-C/3.5mm.');
          return;
        }
        const data = (await res.json()) as { audio?: AudioDevicesApiResponse };
        if (data.audio) {
          setDirectSources(data.audio.sources ?? []);
          setVirtualMicActive(Boolean(data.audio.virtual_mic_active));
          setJack35Plugged(Boolean(data.audio.jack35_plugged));
        } else {
          setVirtualMicActive(enabled);
        }
      } catch {
        setError('Lỗi kết nối Backend khi tạo Virtual Mic.');
      }
    },
    []
  );

  const selectJack35Direct = useCallback(async () => {
    setError(null);
    directSourceRef.current = 'jack35';
    setSelectedDirectSource('jack35');
    try {
      const res = await fetch('/api/audio/route', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source_target: 'jack35',
          switch_hfp: false,
        }),
      });
      if (res.ok) {
        const data = (await res.json()) as {
          chosen_source?: DirectAudioSourceInfo | null;
          audio?: AudioDevicesApiResponse;
        };
        if (data.chosen_source) {
          setActiveDirectSourceLabel(data.chosen_source.description);
          setActiveDirectSourceType('jack35');
        }
        if (data.audio) {
          setDirectSources(data.audio.sources ?? []);
          setJack35Plugged(Boolean(data.audio.jack35_plugged));
        }
      }
    } catch {
      // Ignore transient network errors
    }
  }, []);

  const toggleAudioMonitor = useCallback(() => {
    if (monitorWsRef.current) {
      cleanupMonitor();
      return;
    }
    if (wantListeningRef.current) return;
    setError(null);
    const ws = new WebSocket(buildAudioLevelWsUrl(directSourceRef.current));
    monitorWsRef.current = ws;
    setIsMonitoringAudio(true);

    ws.onmessage = (ev: MessageEvent) => {
      if (typeof ev.data !== 'string') return;
      try {
        const msg = JSON.parse(ev.data) as {
          type?: string;
          message?: string;
          level?: number;
          peak?: number;
          bands?: number[];
          speaking?: boolean;
          muted?: boolean;
          source_label?: string;
          source_type?: string;
        };
        if (msg.type === 'ready') {
          setActiveDirectSourceLabel(msg.source_label ?? null);
          setActiveDirectSourceType(msg.source_type ?? null);
          setRuntimeSourceMuted(Boolean(msg.muted));
          setVoiceStatus(msg.muted ? 'muted' : 'silence');
          return;
        }
        if (msg.type === 'level') {
          if (typeof msg.level === 'number') setSignalLevel(msg.level);
          if (typeof msg.peak === 'number') setPeakLevel(msg.peak);
          if (Array.isArray(msg.bands)) setAudioBars(msg.bands);
          if (typeof msg.muted === 'boolean') setRuntimeSourceMuted(msg.muted);
          if (typeof msg.speaking === 'boolean') setIsVadSpeaking(msg.speaking);
          setVoiceStatus(msg.muted ? 'muted' : msg.speaking ? 'speech' : 'silence');
          return;
        }
        if (msg.type === 'error') {
          setError(msg.message ?? 'Không mở được bộ đo âm lượng trực tiếp.');
          cleanupMonitor();
        }
      } catch {
        // ignore
      }
    };
    ws.onerror = () => {
      setError('Không kết nối được /ws/audio-level.');
      cleanupMonitor();
    };
    ws.onclose = () => {
      monitorWsRef.current = null;
      setIsMonitoringAudio(false);
      if (!wantListeningRef.current) {
        setVoiceStatus('idle');
        setAudioBars(EMPTY_AUDIO_BARS);
        setSignalLevel(0);
        setPeakLevel(0);
      }
    };
  }, [cleanupMonitor]);

  const unmuteSelectedSource = useCallback(
    async (sourceOverride?: string) => {
      setError(null);
      const target = sourceOverride ?? directSourceRef.current;
      try {
        const res = await fetch('/api/audio/unmute', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            source_id: target !== 'auto' ? target : undefined,
          }),
        });
        if (!res.ok) {
          const errBody = (await res.json().catch(() => ({}))) as { detail?: string };
          setError(errBody.detail ?? 'Không bật tiếng được nguồn thu.');
          return;
        }
        setRuntimeSourceMuted(false);
        await refreshDirectSources();
      } catch {
        setError('Lỗi kết nối Backend khi bật tiếng nguồn thu.');
      }
    },
    [refreshDirectSources]
  );

  useEffect(() => {
    startDirectStreamRef.current = startDirectStream;
    startDeepgramStreamRef.current = startDeepgramStream;
  }, [startDeepgramStream, startDirectStream]);

  const startListening = useCallback(async () => {
    setError(null);
    wantListeningRef.current = true;
    if (modeRef.current === 'browser') {
      startBrowserSpeech();
    } else if (modeRef.current === 'deepgram') {
      await startDeepgramStream();
    } else {
      await startDirectStream();
    }
  }, [startBrowserSpeech, startDeepgramStream, startDirectStream]);

  const toggleListening = useCallback(() => {
    if (isListening) {
      stopListening();
      return;
    }
    // Trạng thái treo khi đang gọi thật: auto-capture lúc OFFHOOK đã đặt cờ muốn nghe
    // nhưng mic chưa/không chạy -> dọn sạch rồi bật lại, thay vì bấm nút lại thành Dừng.
    if (wantListeningRef.current) {
      stopListening();
    }
    void startListening();
  }, [isListening, startListening, stopListening]);

  const setMode = useCallback(
    (nextMode: SttMode) => {
      if (nextMode === modeRef.current) return;
      const wasListening = wantListeningRef.current;
      if (wasListening) stopListening();
      modeRef.current = nextMode;
      setModeState(nextMode);
      setError(null);
      if (wasListening) {
        wantListeningRef.current = true;
        if (nextMode === 'browser') {
          startBrowserSpeech();
        } else if (nextMode === 'deepgram') {
          void startDeepgramStream();
        } else {
          void startDirectStream();
        }
      }
    },
    [startBrowserSpeech, startDeepgramStream, startDirectStream, stopListening]
  );

  // Tự động chuyển sang chế độ Đọc Trực Tiếp (Bluetooth/PipeWire) khi kết nối Bluetooth với chế độ im lặng
  const btSilentSessionTrigger = useUnifiedWorkspaceStore((s) => s.btSilentSessionTrigger);
  const lastBtTriggerRef = useRef(btSilentSessionTrigger);
  useEffect(() => {
    if (btSilentSessionTrigger <= 0 || btSilentSessionTrigger === lastBtTriggerRef.current) {
      lastBtTriggerRef.current = btSilentSessionTrigger;
      return;
    }
    lastBtTriggerRef.current = btSilentSessionTrigger;
    setAutoCaptureOnCall(true);
    setMode('direct');
    void refreshDirectSources();
    if (useTelesaleStore.getState().callState === 'OFFHOOK' && !wantListeningRef.current) {
      void startListening();
    }
  }, [
    btSilentSessionTrigger,
    refreshDirectSources,
    setAutoCaptureOnCall,
    setMode,
    startListening,
  ]);

  // Tự động bật/tắt trình ghi văn bản trực tiếp theo trạng thái cuộc gọi (nếu người dùng bật tùy chọn)
  const prevCallStateRef = useRef(useTelesaleStore.getState().callState);
  useEffect(() => {
    if (!autoCaptureOnCall) return;
    const unsub = useTelesaleStore.subscribe((state) => {
      const prev = prevCallStateRef.current;
      prevCallStateRef.current = state.callState;
      if (prev !== 'OFFHOOK' && state.callState === 'OFFHOOK') {
        if (!wantListeningRef.current && modeRef.current === 'direct') {
          void startListening();
        }
      } else if (prev === 'OFFHOOK' && state.callState === 'IDLE') {
        if (wantListeningRef.current && modeRef.current === 'direct') {
          stopListening();
        }
      }
    });
    return unsub;
  }, [autoCaptureOnCall, startListening, stopListening]);

  // Dọn dẹp tuyệt đối khi unmount để không rò rỉ mic hay socket
  useEffect(() => {
    return () => {
      wantListeningRef.current = false;
      cleanupMonitor();
      cleanupBrowser();
      cleanupDeepgram();
      cleanupDirect();
    };
  }, [cleanupBrowser, cleanupDeepgram, cleanupDirect, cleanupMonitor]);

  const selectedSourceObj = directSources.find(
    (s) => s.id === selectedDirectSource || s.source_type === selectedDirectSource
  );
  const selectedSourceMuted = Boolean(runtimeSourceMuted || selectedSourceObj?.muted);

  return {
    isListening,
    mode,
    setMode,
    devices,
    selectedDeviceId,
    setSelectedDeviceId,
    refreshDevices,
    directSources,
    selectedDirectSource,
    setSelectedDirectSource,
    selectedSpeakerphoneSource,
    setSelectedSpeakerphoneSource,
    selectedCallerMicSource,
    setSelectedCallerMicSource,
    directEngine,
    setDirectEngine,
    activeDirectEngine,
    activeDirectSourceLabel,
    activeDirectSourceType,
    signalLevel,
    peakLevel,
    audioBars,
    isVadSpeaking,
    voiceStatus,
    activeSpeaker,
    isMonitoringAudio,
    selectedSourceMuted,
    monitorToHeadset,
    virtualMicActive,
    autoCaptureOnCall,
    setAutoCaptureOnCall,
    refreshDirectSources,
    toggleHeadsetMonitor,
    toggleVirtualMic,
    toggleAudioMonitor,
    unmuteSelectedSource,
    selectJack35Direct,
    jack35Plugged,
    interimText,
    error,
    clearError: () => setError(null),
    startListening,
    stopListening,
    toggleListening,
    browserSupported,
  };
}
