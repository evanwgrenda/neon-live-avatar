import { lazy, Suspense, useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import {
  Activity,
  AlertTriangle,
  Hand,
  MessageSquareText,
  Mic,
  MicOff,
  PhoneOff,
  Radio,
  Send,
  ShieldCheck,
  SlidersHorizontal,
} from 'lucide-react';
import type {
  AvatarEngine,
  GoogleAvatarMode,
  HealthResponse,
  PersonaResponse,
  ServerMessage,
  SessionState,
  ThinkingLevel,
  VoiceMode,
} from '../../shared/protocol';
import { ApiRequestError, fetchHealth, fetchPersona } from './api/client';
import { LiveSessionClient } from './api/liveSession';
import { SILENT_LIP_SYNC, type AudioLipSyncMetrics } from './audio/formantAnalyzer';
import { LiveAudioEngine, type MicTelemetry } from './audio/liveAudioEngine';
import { AnamAvatarEngine } from './avatar/engines/anamEngine';
import {
  formatAvatarEngineLabel,
  shouldMuteLocalSpeaker,
} from './avatar/engines/engineState';
import {
  GoogleLiveVideoEngine,
  type GoogleLiveVideoTelemetry,
} from './avatar/engines/googleLiveVideoEngine';
import type { AvatarEngineConnectionState } from './avatar/engines/types';
import {
  ANAM_VIDEO_ELEMENT_ID,
  AvatarStage,
  type AvatarRigTelemetry,
} from './components/AvatarStage';
import { CustomizeDrawer } from './components/CustomizeDrawer';
import { TranscriptDrawer, type TranscriptItem } from './components/TranscriptDrawer';
import {
  CONVERSATION_SUGGESTIONS,
  decideSuggestionClickAction,
  DEFAULT_USE_VOICE_SAMPLE,
  formatHeaderSubtitle,
  formatVoiceFooterLabel,
  getVisitorModeUiPolicy,
  isFatalSessionErrorCode,
  resolveEffectiveUseVoiceSample,
  resolveServerSessionState,
  sanitizePresetVoiceId,
  shouldAutoGreetOnStart,
  shouldFallbackAnamToLocalWebgl,
  shouldRenderVoiceRecordPage,
  shouldShowErrorBanner,
  shouldTrackServerInterrupt,
  takePendingPrompt,
  upsertTranscriptItem,
  type ConversationSuggestion,
  type ErrorBannerState,
} from './utils/sessionUiState';
import { trackNeonEvent } from './utils/telemetry';

const LazyVoiceRecordPage = lazy(() =>
  import('./components/VoiceRecordPage').then((m) => ({ default: m.VoiceRecordPage })),
);

function formatClock(): string {
  return new Date().toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function makeId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

const INITIAL_GOOGLE_VIDEO_TELEMETRY: GoogleLiveVideoTelemetry = {
  hasVideo: false,
  mode: 'standby',
  framesRendered: 0,
  lastMimeType: null,
  error: null,
};

export function App() {
  const [pathname, setPathname] = useState<string>(() => window.location.pathname);
  const [metadataLoaded, setMetadataLoaded] = useState<boolean>(false);
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [persona, setPersona] = useState<PersonaResponse | null>(null);
  const [avatarUrl, setAvatarUrl] = useState<string>('/api/avatar-image');

  const [selectedAvatarEngine, setSelectedAvatarEngine] = useState<AvatarEngine>('local-webgl');
  const [googleAvatarMode, setGoogleAvatarMode] = useState<GoogleAvatarMode>('prebuilt');
  const [googleAvatarName, setGoogleAvatarName] = useState<string>('Ben');
  const [anamAvatarIdOverride, setAnamAvatarIdOverride] = useState<string>('');

  const [anamConnectionState, setAnamConnectionState] =
    useState<AvatarEngineConnectionState>('idle');
  const [anamStatusDetail, setAnamStatusDetail] = useState<string | null>(null);
  const [googleVideoTelemetry, setGoogleVideoTelemetry] = useState<GoogleLiveVideoTelemetry>(
    INITIAL_GOOGLE_VIDEO_TELEMETRY,
  );
  const [googleErrorMessage, setGoogleErrorMessage] = useState<string | null>(null);

  const [selectedVoiceId, setSelectedVoiceId] = useState<string>('Charon');
  const [activeVoiceMode, setActiveVoiceMode] = useState<VoiceMode>('preset-voice');
  const [selectedThinkingLevel, setSelectedThinkingLevel] = useState<ThinkingLevel>('minimal');
  const [useVoiceSample, setUseVoiceSample] = useState<boolean>(DEFAULT_USE_VOICE_SAMPLE);

  const [sessionState, setSessionState] = useState<SessionState>('idle');
  const [sessionActive, setSessionActive] = useState<boolean>(false);
  const [interruptedFlash, setInterruptedFlash] = useState<boolean>(false);
  const [errorBanner, setErrorBanner] = useState<ErrorBannerState | null>(null);

  const [micMuted, setMicMuted] = useState<boolean>(false);
  const [echoGuard, setEchoGuard] = useState<boolean>(true);
  const [micTelemetry, setMicTelemetry] = useState<MicTelemetry>({
    rms: 0,
    speechDetected: false,
    echoAttenuated: false,
    echoThreshold: 0.015,
    aecEnabled: true,
  });

  const [lipSync, setLipSync] = useState<AudioLipSyncMetrics>(SILENT_LIP_SYNC);
  const [rigTelemetry, setRigTelemetry] = useState<AvatarRigTelemetry | null>(null);
  const [activeModel, setActiveModel] = useState<string | null>(null);
  const [ttfbMs, setTtfbMs] = useState<number | null>(null);
  const [lastFlushMs, setLastFlushMs] = useState<number | null>(null);

  const [showDiagnostics, setShowDiagnostics] = useState<boolean>(false);
  const [customizeOpen, setCustomizeOpen] = useState<boolean>(false);
  const [transcriptOpen, setTranscriptOpen] = useState<boolean>(false);
  const [transcript, setTranscript] = useState<TranscriptItem[]>([]);
  const [textDraft, setTextDraft] = useState<string>('');

  const interruptTimerRef = useRef<number | null>(null);
  const anamTailTimerRef = useRef<number | null>(null);
  const anamTailActiveRef = useRef<boolean>(false);
  const wsRef = useRef<LiveSessionClient | null>(null);
  const initializedDefaultsRef = useRef<boolean>(false);
  const activeSessionEngineRef = useRef<AvatarEngine>('local-webgl');
  const pendingPromptRef = useRef<string | null>(null);
  const pendingAnamPcmRef = useRef<ArrayBuffer[]>([]);
  const pendingAnamTurnCompleteRef = useRef<boolean>(false);
  const sessionStartEpochRef = useRef<number>(0);

  const clearAnamTailHold = useCallback(() => {
    anamTailActiveRef.current = false;
    if (anamTailTimerRef.current !== null) {
      window.clearTimeout(anamTailTimerRef.current);
      anamTailTimerRef.current = null;
    }
  }, []);

  const scheduleAnamTailHold = useCallback(
    (holdMs = 550) => {
      clearAnamTailHold();
      anamTailActiveRef.current = true;
      anamTailTimerRef.current = window.setTimeout(() => {
        anamTailActiveRef.current = false;
        anamTailTimerRef.current = null;
        if (!audioEngineRef.current?.getPlaybackTelemetry().playing) {
          setSessionState((prev) => (prev === 'speaking' ? 'listening' : prev));
        }
      }, holdMs);
    },
    [clearAnamTailHold],
  );

  const audioEngineRef = useRef<LiveAudioEngine | null>(null);
  if (!audioEngineRef.current) {
    audioEngineRef.current = new LiveAudioEngine({
      onMicPcmFrame: (pcm16k) => {
        wsRef.current?.sendAudioFrame(pcm16k);
      },
      onMicTelemetry: (metrics) => {
        setMicTelemetry(metrics);
      },
      onPlaybackDrained: () => {
        if (activeSessionEngineRef.current === 'anam' && anamEngineRef.current?.isStreaming()) {
          scheduleAnamTailHold(250);
          return;
        }
        if (!anamTailActiveRef.current) {
          setSessionState((prev) => (prev === 'speaking' ? 'listening' : prev));
        }
      },
    });
  }

  const anamEngineRef = useRef<AnamAvatarEngine | null>(null);
  if (!anamEngineRef.current) {
    anamEngineRef.current = new AnamAvatarEngine({
      onStateChange: (state, detail) => {
        setAnamConnectionState(state);
        setAnamStatusDetail(detail);
        audioEngineRef.current?.setSpeakerMuted(
          shouldMuteLocalSpeaker(
            activeSessionEngineRef.current,
            state === 'streaming' || state === 'connecting',
          ),
        );
      },
      onClosed: () => {
        audioEngineRef.current?.setSpeakerMuted(false);
      },
    });
  }

  const googleVideoEngineRef = useRef<GoogleLiveVideoEngine | null>(null);
  if (!googleVideoEngineRef.current) {
    googleVideoEngineRef.current = new GoogleLiveVideoEngine((telemetry) => {
      setGoogleVideoTelemetry(telemetry);
    });
  }

  const refreshMetadata = useCallback(async () => {
    try {
      const [h, p] = await Promise.all([fetchHealth(), fetchPersona()]);
      setHealth(h);
      setPersona(p);
      setActiveModel(h.model);
      setActiveVoiceMode(p.voiceMode);
      if (!initializedDefaultsRef.current) {
        initializedDefaultsRef.current = true;
        setAvatarUrl(p.avatarUrl);
        if (p.avatarEngine) setSelectedAvatarEngine(p.avatarEngine);
        if (p.engines?.['google-live-avatar']?.mode) {
          setGoogleAvatarMode(p.engines['google-live-avatar'].mode);
        }
        if (p.engines?.['google-live-avatar']?.defaultAvatarName) {
          setGoogleAvatarName(p.engines['google-live-avatar'].defaultAvatarName);
        }
        setSelectedVoiceId(sanitizePresetVoiceId(p.voiceId, p.availableVoices));
        setSelectedThinkingLevel(p.thinkingLevel);
        setUseVoiceSample(Boolean(p.voiceReplicationReady));
      } else if (p.publicVisitorMode) {
        setUseVoiceSample(Boolean(p.voiceReplicationReady));
      }
      setMetadataLoaded(true);
    } catch {
      setMetadataLoaded(true);
      const isLocal =
        window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
      setErrorBanner({
        code: 'BACKEND_UNREACHABLE',
        message: isLocal
          ? 'Cannot reach local voice server on port 3001. Run `npm run dev` from the repository root.'
          : 'Cannot reach the live voice service right now. Please refresh in a moment.',
      });
    }
  }, []);

  useEffect(() => {
    void refreshMetadata();
  }, [refreshMetadata]);

  const publicVisitorMode = Boolean(persona?.publicVisitorMode ?? health?.publicVisitorMode);
  const uiPolicy = getVisitorModeUiPolicy(publicVisitorMode);

  const navigateTo = useCallback((nextPath: string) => {
    if (window.location.pathname !== nextPath) {
      window.history.pushState({}, '', nextPath);
    }
    setPathname(nextPath);
  }, []);

  useEffect(() => {
    const onPopState = () => setPathname(window.location.pathname);
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  useEffect(() => {
    if (publicVisitorMode) {
      setCustomizeOpen(false);
      setShowDiagnostics(false);
      if (pathname.replace(/\/+$/, '') === '/record') {
        window.history.replaceState({}, '', '/');
        setPathname('/');
      }
    }
  }, [pathname, publicVisitorMode]);

  // Keep local speaker muting strictly synchronized with Anam WebRTC connecting/streaming
  useEffect(() => {
    audioEngineRef.current?.setSpeakerMuted(
      shouldMuteLocalSpeaker(
        selectedAvatarEngine,
        anamConnectionState === 'streaming' || anamConnectionState === 'connecting',
      ),
    );
  }, [selectedAvatarEngine, anamConnectionState]);

  // Preload @anam-ai/js-sdk as soon as Anam is selected so Start Conversation skips cold chunk fetch
  useEffect(() => {
    if (selectedAvatarEngine === 'anam') {
      anamEngineRef.current?.preloadSdk();
    }
  }, [selectedAvatarEngine]);

  // Cleanup audio, Anam WebRTC, Google video, & socket on unmount
  useEffect(() => {
    const engine = audioEngineRef.current;
    const anam = anamEngineRef.current;
    const googleVideo = googleVideoEngineRef.current;
    return () => {
      if (interruptTimerRef.current !== null) {
        window.clearTimeout(interruptTimerRef.current);
      }
      clearAnamTailHold();
      wsRef.current?.disconnect(true);
      void anam?.disconnect();
      googleVideo?.dispose();
      void engine?.dispose();
    };
  }, [clearAnamTailHold]);

  const triggerInterruptFlash = useCallback(() => {
    setInterruptedFlash(true);
    if (interruptTimerRef.current !== null) {
      window.clearTimeout(interruptTimerRef.current);
    }
    interruptTimerRef.current = window.setTimeout(() => {
      setInterruptedFlash(false);
    }, 1250);
  }, []);

  const appendOrUpdateTranscript = useCallback(
    (role: 'user' | 'assistant', text: string, finished: boolean) => {
      setTranscript((prev) =>
        upsertTranscriptItem(prev, role, text, finished, () => ({
          id: makeId(),
          timestamp: formatClock(),
        })),
      );
    },
    [],
  );

  const appendSystemTranscript = useCallback((text: string) => {
    setTranscript((prev) => [
      ...prev.slice(-59),
      {
        id: makeId(),
        role: 'system',
        text,
        timestamp: formatClock(),
        finished: true,
      },
    ]);
  }, []);

  const handleServerMessage = useCallback(
    (msg: ServerMessage) => {
      const engine = audioEngineRef.current;
      switch (msg.type) {
        case 'session.ready': {
          setActiveModel(msg.model);
          setActiveVoiceMode(msg.voiceMode);
          if (msg.googleAvatarMode) setGoogleAvatarMode(msg.googleAvatarMode);
          if (msg.googleAvatarName) setGoogleAvatarName(msg.googleAvatarName);
          engine?.setOutputSampleRate(msg.outputSampleRate);
          setSessionState('listening');
          setErrorBanner(null);
          setGoogleErrorMessage(null);
          const queuedPrompt = takePendingPrompt(pendingPromptRef);
          if (queuedPrompt) {
            wsRef.current?.sendTextTurn(queuedPrompt);
          }
          break;
        }

        case 'state':
          setSessionState((prev) =>
            resolveServerSessionState(prev, msg.state, {
              localPlaybackActive: Boolean(engine?.getPlaybackTelemetry().playing),
              anamTailActive: anamTailActiveRef.current,
            }),
          );
          break;

        case 'transcript.input':
          appendOrUpdateTranscript('user', msg.text, msg.finished);
          break;

        case 'transcript.output':
          appendOrUpdateTranscript('assistant', msg.text, msg.finished);
          break;

        case 'video.chunk':
          googleVideoEngineRef.current?.pushVideoChunk(msg.mimeType, msg.data);
          break;

        case 'interrupted': {
          clearAnamTailHold();
          pendingAnamPcmRef.current = [];
          pendingAnamTurnCompleteRef.current = false;
          const flushMs = engine?.flushPlayback() ?? 0;
          anamEngineRef.current?.interrupt();
          if (activeSessionEngineRef.current === 'google-live-avatar') {
            googleVideoEngineRef.current?.jumpToLiveEdge();
          }
          setLastFlushMs(flushMs);
          setSessionState('listening');
          triggerInterruptFlash();
          if (shouldTrackServerInterrupt(msg.reason)) {
            trackNeonEvent('interrupt', msg.reason);
          }
          appendSystemTranscript(
            msg.reason === 'barge-in'
              ? '— Interrupted by voice barge-in —'
              : '— Interrupted manually —',
          );
          break;
        }

        case 'turn.complete':
          if (activeSessionEngineRef.current === 'anam' && !anamEngineRef.current?.isStreaming()) {
            if (pendingAnamPcmRef.current.length > 0) {
              pendingAnamTurnCompleteRef.current = true;
            }
          } else {
            anamEngineRef.current?.endAudioSequence();
            if (activeSessionEngineRef.current === 'anam') {
              scheduleAnamTailHold(250);
            }
          }
          setTranscript((prev) =>
            prev.map((item, idx) =>
              idx === prev.length - 1 && !item.finished ? { ...item, finished: true } : item,
            ),
          );
          break;

        case 'metrics':
          if (typeof msg.ttfbMs === 'number') {
            setTtfbMs(Math.round(msg.ttfbMs));
          }
          if (msg.model) {
            setActiveModel(msg.model);
          }
          break;

        case 'error':
          clearAnamTailHold();
          pendingAnamPcmRef.current = [];
          pendingAnamTurnCompleteRef.current = false;
          engine?.flushPlayback();
          anamEngineRef.current?.interrupt();
          setErrorBanner({ code: msg.code, message: msg.message });
          setSessionState('error');
          if (activeSessionEngineRef.current === 'google-live-avatar') {
            setGoogleErrorMessage(msg.message);
          }
          if (isFatalSessionErrorCode(msg.code)) {
            pendingPromptRef.current = null;
            setSessionActive(false);
            void anamEngineRef.current?.disconnect();
            setAnamConnectionState('idle');
            engine?.setSpeakerMuted(false);
            engine?.stopMicrophone();
            wsRef.current?.disconnect(false);
          }
          break;
      }
    },
    [
      appendOrUpdateTranscript,
      appendSystemTranscript,
      clearAnamTailHold,
      scheduleAnamTailHold,
      triggerInterruptFlash,
    ],
  );

  const stopConversation = useCallback(() => {
    trackNeonEvent('stop_conversation', activeModel ?? 'live');
    sessionStartEpochRef.current += 1;
    clearAnamTailHold();
    pendingPromptRef.current = null;
    pendingAnamPcmRef.current = [];
    pendingAnamTurnCompleteRef.current = false;
    wsRef.current?.disconnect(true);
    wsRef.current = null;
    void anamEngineRef.current?.disconnect();
    setAnamConnectionState('idle');
    setAnamStatusDetail(null);
    googleVideoEngineRef.current?.reset();
    audioEngineRef.current?.setSpeakerMuted(false);
    audioEngineRef.current?.stopMicrophone();
    audioEngineRef.current?.flushPlayback();
    setSessionActive(false);
    setSessionState('idle');
    setInterruptedFlash(false);
    setMicMuted(false);
  }, [activeModel, clearAnamTailHold]);

  const handleSelectAvatarEngine = useCallback(
    (nextEngine: AvatarEngine) => {
      if (nextEngine !== selectedAvatarEngine) {
        void anamEngineRef.current?.disconnect();
        setAnamConnectionState('idle');
        setAnamStatusDetail(null);
        googleVideoEngineRef.current?.reset();
        setGoogleErrorMessage(null);
        setErrorBanner(null);
        audioEngineRef.current?.setSpeakerMuted(false);
        setSelectedAvatarEngine(nextEngine);
        if (nextEngine !== 'local-webgl') {
          setShowDiagnostics(false);
        }
      }
    },
    [selectedAvatarEngine],
  );

  const startConversation = useCallback(async () => {
    const engine = audioEngineRef.current;
    if (!engine) return;

    const chosenEngine = selectedAvatarEngine;
    activeSessionEngineRef.current = chosenEngine;

    trackNeonEvent(
      'start_conversation',
      `${chosenEngine}:${selectedVoiceId}:${selectedThinkingLevel}`,
    );
    setErrorBanner(null);
    setGoogleErrorMessage(null);
    setSessionState('connecting');
    setSessionActive(true);
    setTtfbMs(null);

    // Pre-mute local speaker immediately for Anam so parallel WebSocket audio never plays double
    // and extend the mic acoustic echo-tail window to match Anam WebRTC's buffered video/audio tail.
    const startEpoch = ++sessionStartEpochRef.current;
    pendingAnamPcmRef.current = [];
    pendingAnamTurnCompleteRef.current = false;
    engine.setEchoTailMs(chosenEngine === 'anam' ? 350 : 220);
    if (chosenEngine === 'anam') {
      engine.setSpeakerMuted(true);
    } else {
      engine.setSpeakerMuted(false);
      googleVideoEngineRef.current?.reset();
      if (chosenEngine === 'google-live-avatar') {
        googleVideoEngineRef.current?.prepareForPlayback();
      }
    }

    // Parallelize AudioGraph init, Anam WebRTC connect, and microphone capture simultaneously
    // while immediately establishing the Gemini Live WebSocket handshake.
    let audioReady = true;
    let anamFailed = false;
    const audioGraphPromise = engine.ensureAudioGraph().catch((err: unknown) => {
      audioReady = false;
      pendingPromptRef.current = null;
      pendingAnamPcmRef.current = [];
      pendingAnamTurnCompleteRef.current = false;
      if (startEpoch !== sessionStartEpochRef.current) return;
      setErrorBanner({
        code: 'AUDIO_INIT_ERROR',
        message: err instanceof Error ? err.message : 'Unable to initialize Web Audio playback.',
      });
      setSessionActive(false);
      setSessionState('error');
    });

    const anamConnectPromise =
      chosenEngine === 'anam'
        ? anamEngineRef.current
            ?.connect(ANAM_VIDEO_ELEMENT_ID, {
              ...(anamAvatarIdOverride.trim() ? { avatarId: anamAvatarIdOverride.trim() } : {}),
            })
            .then(() => {
              if (startEpoch !== sessionStartEpochRef.current) {
                void anamEngineRef.current?.disconnect();
                return false;
              }
              // Flush any early Gemini Live PCM chunks buffered while WebRTC finished negotiating
              const queued = pendingAnamPcmRef.current;
              const hadTurnComplete = pendingAnamTurnCompleteRef.current;
              pendingAnamPcmRef.current = [];
              pendingAnamTurnCompleteRef.current = false;
              if (activeSessionEngineRef.current === 'anam' && anamEngineRef.current?.isStreaming()) {
                for (const chunk of queued) {
                  anamEngineRef.current.pushAudioChunk(chunk);
                }
                if (hadTurnComplete) {
                  anamEngineRef.current.endAudioSequence();
                }
              }
              return true;
            })
            .catch((err: unknown) => {
              pendingAnamPcmRef.current = [];
              pendingAnamTurnCompleteRef.current = false;
              if (startEpoch !== sessionStartEpochRef.current) return false;
              const code = err instanceof ApiRequestError ? err.code : 'ANAM_CONNECT_ERROR';
              const message =
                err instanceof Error ? err.message : 'Unable to connect Anam.ai WebRTC avatar.';

              // Graceful fallback to Local WebGL2 + cloned voice when Anam hits its daily/plan cap
              if (shouldFallbackAnamToLocalWebgl(code, message)) {
                activeSessionEngineRef.current = 'local-webgl';
                setSelectedAvatarEngine('local-webgl');
                setAnamConnectionState('idle');
                setAnamStatusDetail(null);
                engine.setSpeakerMuted(false);
                engine.setEchoTailMs(220);
                trackNeonEvent('anam_fallback_local_webgl', code);
                return true;
              }

              anamFailed = true;
              pendingPromptRef.current = null;
              wsRef.current?.disconnect(true);
              wsRef.current = null;
              engine.setSpeakerMuted(false);
              engine.stopMicrophone();
              setErrorBanner({ code, message });
              setSessionActive(false);
              setSessionState('idle');
              return false;
            })
        : Promise.resolve(true);

    const micPromise = audioGraphPromise.then(async () => {
      if (!audioReady || anamFailed || startEpoch !== sessionStartEpochRef.current) return;
      try {
        await engine.startMicrophone();
        if (anamFailed || startEpoch !== sessionStartEpochRef.current) {
          engine.stopMicrophone();
          return;
        }
        engine.setEchoGuard(echoGuard);
        engine.setMuted(false);
        setMicMuted(false);
      } catch (err) {
        if (anamFailed || startEpoch !== sessionStartEpochRef.current) return;
        setErrorBanner({
          code: 'MIC_UNAVAILABLE',
          message:
            err instanceof Error
              ? `Microphone unavailable (${err.message}). Connected in listen + text-turn mode.`
              : 'Microphone unavailable. Connected in listen + text-turn mode.',
        });
      }
    });

    await audioGraphPromise;
    if (!audioReady || anamFailed || startEpoch !== sessionStartEpochRef.current) return;

    const client = new LiveSessionClient({
      onServerMessage: handleServerMessage,
      onAudioChunk: (pcm24k, receivedAtMs) => {
        clearAnamTailHold();
        if (activeSessionEngineRef.current === 'anam') {
          if (anamEngineRef.current?.isStreaming()) {
            anamEngineRef.current.pushAudioChunk(pcm24k);
          } else if (pendingAnamPcmRef.current.length < 64) {
            pendingAnamPcmRef.current.push(pcm24k.slice(0));
          }
        }
        // Always feed AnalyserNode (speaker muted automatically during Anam WebRTC) for halo & RMS
        engine.enqueuePcm24k(pcm24k.slice(0), receivedAtMs);
      },
      onSocketError: (message) => {
        setErrorBanner({ code: 'WS_ERROR', message });
      },
      onClose: () => {
        clearAnamTailHold();
        pendingPromptRef.current = null;
        pendingAnamPcmRef.current = [];
        pendingAnamTurnCompleteRef.current = false;
        void anamEngineRef.current?.disconnect();
        setAnamConnectionState('idle');
        googleVideoEngineRef.current?.reset();
        engine.setSpeakerMuted(false);
        engine.stopMicrophone();
        engine.flushPlayback();
        setSessionActive(false);
        setSessionState((prev) => (prev === 'error' ? 'error' : 'idle'));
      },
    });

    const safePresetVoiceId = sanitizePresetVoiceId(selectedVoiceId, persona?.availableVoices);

    wsRef.current = client;
    client.connect({
      avatarEngine: chosenEngine,
      ...(chosenEngine === 'google-live-avatar'
        ? {
            googleAvatarMode,
            googleAvatarName,
          }
        : {}),
      voiceId: safePresetVoiceId,
      thinkingLevel: selectedThinkingLevel,
      useVoiceSample: resolveEffectiveUseVoiceSample(
        useVoiceSample,
        publicVisitorMode,
        persona?.voiceReplicationReady,
      ),
      autoGreet: shouldAutoGreetOnStart(pendingPromptRef.current),
    });

    await Promise.all([anamConnectPromise, micPromise]);
  }, [
    anamAvatarIdOverride,
    clearAnamTailHold,
    echoGuard,
    googleAvatarMode,
    googleAvatarName,
    handleServerMessage,
    persona?.availableVoices,
    persona?.voiceReplicationReady,
    publicVisitorMode,
    selectedAvatarEngine,
    selectedThinkingLevel,
    selectedVoiceId,
    useVoiceSample,
  ]);

  const handleManualInterrupt = useCallback(() => {
    if (!sessionActive) return;
    clearAnamTailHold();
    pendingAnamPcmRef.current = [];
    pendingAnamTurnCompleteRef.current = false;
    const flushMs = audioEngineRef.current?.flushPlayback() ?? 0;
    anamEngineRef.current?.interrupt();
    if (activeSessionEngineRef.current === 'google-live-avatar') {
      googleVideoEngineRef.current?.jumpToLiveEdge();
    }
    setLastFlushMs(flushMs);
    wsRef.current?.sendInterrupt();
    setSessionState('listening');
    triggerInterruptFlash();
    trackNeonEvent('interrupt', 'manual');
  }, [clearAnamTailHold, sessionActive, triggerInterruptFlash]);

  const handleToggleMute = useCallback(() => {
    setMicMuted((prev) => {
      const next = !prev;
      audioEngineRef.current?.setMuted(next);
      return next;
    });
  }, []);

  const handleToggleEchoGuard = useCallback(() => {
    setEchoGuard((prev) => {
      const next = !prev;
      audioEngineRef.current?.setEchoGuard(next);
      return next;
    });
  }, []);

  const handleSendTextTurn = useCallback(
    (rawText: string) => {
      const trimmed = rawText.trim();
      if (!trimmed || !sessionActive) return;
      const sent = wsRef.current?.sendTextTurn(trimmed);
      if (sent) {
        setTextDraft('');
      }
    },
    [sessionActive],
  );

  const handleSuggestionClick = useCallback(
    (suggestion: ConversationSuggestion) => {
      const decision = decideSuggestionClickAction(
        suggestion.prompt,
        sessionActive,
        sessionState,
      );
      if (decision.action === 'ignore') return;

      trackNeonEvent('suggestion_click', suggestion.label);
      if (decision.action === 'send-now') {
        handleSendTextTurn(decision.prompt);
        return;
      }

      pendingPromptRef.current = decision.prompt;
      void startConversation();
    },
    [handleSendTextTurn, sessionActive, sessionState, startConversation],
  );

  const handleTextFormSubmit = (e: FormEvent) => {
    e.preventDefault();
    handleSendTextTurn(textDraft);
  };

  // Spacebar shortcut for instant manual barge-in interruption while live
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code !== 'Space' || !sessionActive) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'BUTTON') {
        return;
      }
      if (sessionState === 'speaking' || sessionState === 'thinking' || lipSync.isAudioActive) {
        e.preventDefault();
        handleManualInterrupt();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleManualInterrupt, lipSync.isAudioActive, sessionActive, sessionState]);

  const canInterrupt =
    sessionActive &&
    (sessionState === 'speaking' || sessionState === 'thinking' || lipSync.isAudioActive);

  const missingGeminiKey = health !== null && !health.geminiConfigured;
  const activeEngines = persona?.engines ?? health?.engines ?? null;
  const voiceFooter = formatVoiceFooterLabel({
    publicVisitorMode,
    useVoiceSample,
    voiceReplicationReady: Boolean(persona?.voiceReplicationReady ?? health?.voiceReplicationReady),
    replicatedVoiceId: persona?.replicatedVoiceId ?? health?.replicatedVoiceId,
    activeVoiceMode,
    selectedVoiceId,
    personaName: persona?.name ?? health?.personaName,
  });

  const renderRigFooterValue = () => {
    if (selectedAvatarEngine === 'anam') {
      if (anamConnectionState === 'streaming') {
        return `Anam WebRTC · ${activeEngines?.anam.avatarModel ?? 'cara-4'}`;
      }
      return anamConnectionState === 'connecting' ? 'Anam connecting…' : 'Anam standby';
    }
    if (selectedAvatarEngine === 'google-live-avatar') {
      if (googleVideoTelemetry.hasVideo) {
        return `Native Video · ${googleVideoTelemetry.framesRendered} frames`;
      }
      return googleAvatarMode === 'prebuilt'
        ? `Vertex Prebuilt (${googleAvatarName})`
        : 'Vertex 9:16 Custom Photo';
    }
    return rigTelemetry
      ? `${rigTelemetry.source === 'mediapipe-478' ? 'MediaPipe 478' : 'Calibrated Rig'} · ${rigTelemetry.renderMode.toUpperCase()} (${rigTelemetry.triangleCount} tris)`
      : 'initializing';
  };

  if (metadataLoaded && shouldRenderVoiceRecordPage(pathname, publicVisitorMode)) {
    return (
      <Suspense fallback={null}>
        <LazyVoiceRecordPage
          persona={persona}
          onPersonaRefresh={refreshMetadata}
          onVoiceReadyChange={setUseVoiceSample}
          onNavigateHome={() => {
            if (sessionActive) stopConversation();
            navigateTo('/');
          }}
        />
      </Suspense>
    );
  }

  return (
    <div className="app-shell">
      {/* Minimal Top Hardware Bar */}
      <header className="top-bar">
        <div className="brand-lockup">
          <span className={`brand-spark${sessionActive ? '' : ' unlit'}`} aria-hidden="true">
            {sessionActive ? '✦' : '✧'}
          </span>
          <div>
            <h1 className="brand-title">{persona?.name ?? 'Evan Grenda'}</h1>
            <p className="brand-subtitle" data-testid="header-subtitle">
              {formatHeaderSubtitle(selectedAvatarEngine, publicVisitorMode)}
            </p>
          </div>
        </div>

        <nav className="top-actions" aria-label="Workspace controls">
          {uiPolicy.showMeshToggle && (
            <button
              type="button"
              className={`wire-btn${showDiagnostics ? ' active' : ''}`}
              onClick={() => setShowDiagnostics((v) => !v)}
              disabled={selectedAvatarEngine !== 'local-webgl'}
              title={
                selectedAvatarEngine === 'local-webgl'
                  ? 'Toggle facial landmark mesh & lip-sync inspection overlay'
                  : 'Facial landmark overlay applies to Local WebGL engine'
              }
              data-testid="toggle-mesh-btn"
            >
              <Activity size={14} />
              <span className="btn-text">Mesh</span>
            </button>
          )}

          <button
            type="button"
            className={`wire-btn${transcriptOpen ? ' active' : ''}`}
            onClick={() => setTranscriptOpen(true)}
            data-testid="open-transcript-btn"
          >
            <MessageSquareText size={14} />
            <span className="btn-text">Transcript</span>
            {transcript.length > 0 && <span className="badge-dot" aria-hidden="true" />}
          </button>

          {uiPolicy.showCustomizeControls && (
            <button
              type="button"
              className={`wire-btn${customizeOpen ? ' active' : ''}`}
              onClick={() => setCustomizeOpen(true)}
              data-testid="open-customize-btn"
            >
              <SlidersHorizontal size={14} />
              <span className="btn-text">Customize</span>
            </button>
          )}
        </nav>
      </header>

      {/* Center Illuminated Portrait Stage */}
      <main className="stage-main">
        <AvatarStage
          avatarUrl={avatarUrl}
          avatarEngine={selectedAvatarEngine}
          publicVisitorMode={publicVisitorMode}
          engines={activeEngines}
          googleAvatarMode={googleAvatarMode}
          googleAvatarName={googleAvatarName}
          anamAvatarIdOverride={anamAvatarIdOverride}
          anamConnectionState={anamConnectionState}
          anamStatusDetail={anamStatusDetail}
          googleVideoEngine={googleVideoEngineRef.current}
          googleVideoTelemetry={googleVideoTelemetry}
          googleErrorMessage={googleErrorMessage}
          sessionState={sessionState}
          interruptedFlash={interruptedFlash}
          audioEngine={audioEngineRef.current}
          userSpeaking={micTelemetry.speechDetected}
          showDiagnostics={showDiagnostics}
          onLipSyncUpdate={setLipSync}
          onRigTelemetry={setRigTelemetry}
          onSwitchEngine={(engine) => {
            trackNeonEvent('switch_avatar_engine', engine);
            handleSelectAvatarEngine(engine);
          }}
          onUseGooglePrebuilt={() => {
            setGoogleAvatarMode('prebuilt');
            setGoogleErrorMessage(null);
            setErrorBanner(null);
          }}
        />

        <div className="persona-caption">
          <h2 className="persona-name neon-text">{persona?.name ?? 'Evan Grenda'}</h2>
          <p className="persona-role">
            {persona ? `${persona.role} · ${persona.location}` : 'Interactive Voice Portrait'}
          </p>
        </div>

        {/* Calm Setup Notice if GEMINI_API_KEY is not configured */}
        {missingGeminiKey && !publicVisitorMode && (
          <div className="notice-banner" role="note" data-testid="setup-banner">
            <AlertTriangle size={18} className="notice-icon" />
            <div>
              <strong style={{ color: 'var(--neon-core)', fontWeight: 500 }}>
                Gemini Live API key required for voice sessions.
              </strong>{' '}
              Add <span className="notice-code">GEMINI_API_KEY=your_key</span> to{' '}
              <span className="notice-code">.env</span> and restart{' '}
              <span className="notice-code">npm run dev</span>. Portrait rendering, MediaPipe
              landmark mapping, and avatar/voice studio are active now.
            </div>
          </div>
        )}

        {/* Runtime Error Notice */}
        {errorBanner && shouldShowErrorBanner(errorBanner, missingGeminiKey) && (
          <div className="notice-banner" role="alert" data-testid="error-banner">
            <AlertTriangle size={18} className="notice-icon" />
            <div>
              <strong style={{ color: 'var(--neon-core)', fontWeight: 500 }}>
                {errorBanner.code}
              </strong>{' '}
              — {errorBanner.message}
            </div>
          </div>
        )}

        {/* Primary Conversation Controls */}
        <div className="controls-cluster">
          <div className="controls-row">
            {!sessionActive ? (
              <button
                type="button"
                className="primary-cta"
                onClick={() => void startConversation()}
                disabled={sessionState === 'connecting'}
                data-testid="start-conversation-btn"
              >
                <Radio size={17} />
                <span>Start Conversation</span>
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className="primary-cta active-session"
                  onClick={stopConversation}
                  data-testid="end-conversation-btn"
                >
                  <PhoneOff size={16} />
                  <span>End Conversation</span>
                </button>

                <button
                  type="button"
                  className={`wire-btn${micMuted ? ' active' : ''}`}
                  onClick={handleToggleMute}
                  title={micMuted ? 'Unmute microphone' : 'Mute microphone'}
                  data-testid="toggle-mute-btn"
                >
                  {micMuted ? <MicOff size={15} /> : <Mic size={15} />}
                  <span>{micMuted ? 'Muted' : 'Mic Live'}</span>
                </button>

                <button
                  type="button"
                  className="interrupt-btn"
                  onClick={handleManualInterrupt}
                  disabled={!canInterrupt}
                  title="Stop avatar immediately and speak (Spacebar)"
                  data-testid="interrupt-btn"
                >
                  <Hand size={15} />
                  <span>Interrupt</span>
                  <span className="kbd-hint">Space</span>
                </button>
              </>
            )}
          </div>

          {/* Subtle Text Turn Input while Live */}
          {sessionActive && (
            <form
              className="text-turn-form"
              onSubmit={handleTextFormSubmit}
              data-testid="text-turn-form"
            >
              <input
                type="text"
                className="text-turn-input"
                placeholder={`Speak naturally or type a question for ${persona?.name ?? 'Evan'}…`}
                value={textDraft}
                onChange={(e) => setTextDraft(e.target.value)}
                aria-label="Send a text turn to the live Gemini session"
                data-testid="text-turn-input"
              />
              <button
                type="submit"
                className="text-turn-send"
                disabled={!textDraft.trim()}
                aria-label="Send message"
                data-testid="text-turn-send"
              >
                <Send size={14} />
              </button>
            </form>
          )}

          {/* Subtle Warm-Amber Suggestion Pills (active or standby auto-start) */}
          <div
            className="suggestion-chips-row"
            role="group"
            aria-label="Suggested conversation topics"
            data-testid="suggestion-chips"
          >
            {CONVERSATION_SUGGESTIONS.map((item) => (
              <button
                key={item.id}
                type="button"
                className="suggestion-chip"
                disabled={sessionState === 'connecting'}
                onClick={() => handleSuggestionClick(item)}
                title={
                  sessionActive
                    ? `Ask: "${item.prompt}"`
                    : `Start conversation and ask: "${item.prompt}"`
                }
                data-testid={`suggestion-chip-${item.id}`}
              >
                <span className="suggestion-spark" aria-hidden="true">
                  {sessionActive ? '✦' : '✧'}
                </span>
                <span>{item.label}</span>
              </button>
            ))}
          </div>

          {/* Real-Time Audio-Sync & AEC Metering Readout */}
          <div className="meters-row" data-testid="audio-sync-telemetry">
            <div className="meter-item" title="Live Web Audio AnalyserNode output RMS">
              <span>OUT RMS</span>
              <div className="meter-track">
                <div
                  className="meter-fill"
                  style={{ width: `${Math.min(100, Math.round(lipSync.rms * 420))}%` }}
                />
              </div>
              <span className="telemetry-val">{lipSync.rms.toFixed(3)}</span>
            </div>

            <div className="meter-item" title="Audio-driven jaw openness (0% when silent)">
              <span>JAW</span>
              <div className="meter-track">
                <div
                  className="meter-fill"
                  style={{ width: `${Math.round(lipSync.jawOpen * 100)}%` }}
                />
              </div>
              <span className="telemetry-val">{Math.round(lipSync.jawOpen * 100)}%</span>
            </div>

            <div className="meter-item" title="Audio-to-frame lip-sync latency">
              <span>SYNC</span>
              <span className={`telemetry-val${lipSync.isAudioActive ? ' lit' : ''}`}>
                {lipSync.isAudioActive ? `${lipSync.syncLatencyMs}ms` : 'idle'}
              </span>
            </div>

            {sessionActive && (
              <button
                type="button"
                className="wire-btn"
                style={{ padding: '4px 10px', fontSize: '10.5px', fontFamily: 'var(--font-mono)' }}
                onClick={handleToggleEchoGuard}
                title="Browser AEC + adaptive echo-bleed guard during playback"
                data-testid="echo-guard-toggle"
              >
                <ShieldCheck size={12} color={echoGuard ? '#FF7A1A' : '#8C7365'} />
                <span>
                  {micTelemetry.aecEnabled ? 'AEC' : 'MIC'} ·{' '}
                  {echoGuard ? (micTelemetry.echoAttenuated ? 'GUARDING' : 'ECHO GUARD') : 'RAW'}
                </span>
              </button>
            )}
          </div>
        </div>
      </main>

      {/* Quiet Monospace Telemetry Footer */}
      <footer className="telemetry-bar">
        <div className="telemetry-group">
          <span className="telemetry-kv" data-testid="footer-engine-badge">
            <span>ENGINE</span>
            <span className="telemetry-val lit">
              {formatAvatarEngineLabel(selectedAvatarEngine)}
            </span>
          </span>

          {!publicVisitorMode && (
            <span className="telemetry-kv">
              <span>RIG</span>
              <span className="telemetry-val">{renderRigFooterValue()}</span>
            </span>
          )}

          <span className="telemetry-kv" data-testid="footer-voice-badge">
            <span>VOICE</span>
            <span className={`telemetry-val${voiceFooter.lit ? ' lit' : ''}`}>
              {voiceFooter.label}
            </span>
          </span>

          {!publicVisitorMode && (
            <span className="telemetry-kv">
              <span>THINKING</span>
              <span className="telemetry-val">{selectedThinkingLevel}</span>
            </span>
          )}
        </div>

        <div className="telemetry-group">
          {ttfbMs !== null && (
            <span className="telemetry-kv">
              <span>TTFB</span>
              <span className="telemetry-val lit">{ttfbMs}ms</span>
            </span>
          )}
          {lastFlushMs !== null && (
            <span className="telemetry-kv">
              <span>FLUSH</span>
              <span className="telemetry-val lit">{lastFlushMs}ms</span>
            </span>
          )}
          <span className="telemetry-kv">
            <span>MODEL</span>
            <span className="telemetry-val">{activeModel ?? health?.model ?? '—'}</span>
          </span>
        </div>
      </footer>

      {/* Slide-Over Customization Drawer (local dev only — omitted in Public Visitor Mode) */}
      {uiPolicy.showCustomizeControls && (
        <CustomizeDrawer
          open={customizeOpen}
          onClose={() => setCustomizeOpen(false)}
          persona={persona}
          engines={activeEngines}
          selectedAvatarEngine={selectedAvatarEngine}
          activeModel={activeModel}
          googleAvatarMode={googleAvatarMode}
          googleAvatarName={googleAvatarName}
          anamAvatarIdOverride={anamAvatarIdOverride}
          selectedVoiceId={selectedVoiceId}
          selectedThinkingLevel={selectedThinkingLevel}
          useVoiceSample={useVoiceSample}
          sessionActive={sessionActive}
          onAvatarEngineChange={handleSelectAvatarEngine}
          onGoogleAvatarModeChange={setGoogleAvatarMode}
          onGoogleAvatarNameChange={setGoogleAvatarName}
          onAnamAvatarIdOverrideChange={setAnamAvatarIdOverride}
          onVoiceChange={(voiceId) =>
            setSelectedVoiceId(sanitizePresetVoiceId(voiceId, persona?.availableVoices))
          }
          onThinkingLevelChange={setSelectedThinkingLevel}
          onUseVoiceSampleChange={setUseVoiceSample}
          onAvatarUpdated={(url) => setAvatarUrl(url)}
          onPersonaRefresh={refreshMetadata}
          onReconnectSession={() => {
            stopConversation();
            window.setTimeout(() => {
              void startConversation();
            }, 120);
          }}
          onOpenRecordStudio={() => {
            if (sessionActive) stopConversation();
            navigateTo('/record');
          }}
        />
      )}

      {/* Compact Live Transcript Drawer */}
      <TranscriptDrawer
        open={transcriptOpen}
        onClose={() => setTranscriptOpen(false)}
        items={transcript}
        personaName={persona?.name ?? 'Evan'}
        sessionActive={sessionActive}
        connecting={sessionState === 'connecting'}
        onSendSuggestedPrompt={(suggestion) => {
          handleSuggestionClick(suggestion);
        }}
      />
    </div>
  );
}
