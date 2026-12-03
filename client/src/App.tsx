import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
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
  HealthResponse,
  PersonaResponse,
  ServerMessage,
  SessionState,
  ThinkingLevel,
} from '../../shared/protocol';
import { fetchHealth, fetchPersona } from './api/client';
import { LiveSessionClient } from './api/liveSession';
import { SILENT_LIP_SYNC, type AudioLipSyncMetrics } from './audio/formantAnalyzer';
import { LiveAudioEngine, type MicTelemetry } from './audio/liveAudioEngine';
import { AvatarStage, type AvatarRigTelemetry } from './components/AvatarStage';
import { CustomizeDrawer } from './components/CustomizeDrawer';
import { TranscriptDrawer, type TranscriptItem } from './components/TranscriptDrawer';
import { trackNeonEvent } from './utils/telemetry';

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

export function App() {
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [persona, setPersona] = useState<PersonaResponse | null>(null);
  const [avatarUrl, setAvatarUrl] = useState<string>('/api/avatar-image');

  const [selectedVoiceId, setSelectedVoiceId] = useState<string>('Charon');
  const [selectedThinkingLevel, setSelectedThinkingLevel] = useState<ThinkingLevel>('minimal');
  const [useVoiceSample, setUseVoiceSample] = useState<boolean>(false);

  const [sessionState, setSessionState] = useState<SessionState>('idle');
  const [sessionActive, setSessionActive] = useState<boolean>(false);
  const [interruptedFlash, setInterruptedFlash] = useState<boolean>(false);
  const [errorBanner, setErrorBanner] = useState<{ code: string; message: string } | null>(null);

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
  const wsRef = useRef<LiveSessionClient | null>(null);
  const initializedDefaultsRef = useRef<boolean>(false);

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
        setSessionState((prev) => (prev === 'speaking' ? 'listening' : prev));
      },
    });
  }

  const refreshMetadata = useCallback(async () => {
    try {
      const [h, p] = await Promise.all([fetchHealth(), fetchPersona()]);
      setHealth(h);
      setPersona(p);
      setActiveModel(h.model);
      if (!initializedDefaultsRef.current) {
        initializedDefaultsRef.current = true;
        setAvatarUrl(p.avatarUrl);
        if (p.voiceId) setSelectedVoiceId(p.voiceId);
        setSelectedThinkingLevel(p.thinkingLevel);
        setUseVoiceSample(p.hasVoiceSample);
      }
    } catch {
      setErrorBanner({
        code: 'BACKEND_UNREACHABLE',
        message: 'Cannot reach local voice server on port 3001. Run `npm run dev` from the repository root.',
      });
    }
  }, []);

  useEffect(() => {
    void refreshMetadata();
  }, [refreshMetadata]);

  // Cleanup audio & socket on unmount
  useEffect(() => {
    const engine = audioEngineRef.current;
    return () => {
      if (interruptTimerRef.current !== null) {
        window.clearTimeout(interruptTimerRef.current);
      }
      wsRef.current?.disconnect(true);
      void engine?.dispose();
    };
  }, []);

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
      const clean = text.trim();
      if (!clean && !finished) return;

      setTranscript((prev) => {
        const next = [...prev];
        const last = next[next.length - 1];
        if (last && last.role === role && !last.finished) {
          const combined = clean
            ? clean.startsWith(last.text)
              ? clean
              : `${last.text}${last.text && !last.text.endsWith(' ') && !clean.startsWith(' ') ? ' ' : ''}${clean}`
            : last.text;
          next[next.length - 1] = {
            ...last,
            text: combined,
            finished,
          };
          return next;
        }
        if (!clean) return prev;
        next.push({
          id: makeId(),
          role,
          text: clean,
          timestamp: formatClock(),
          finished,
        });
        return next.slice(-60);
      });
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
        case 'session.ready':
          setActiveModel(msg.model);
          engine?.setOutputSampleRate(msg.outputSampleRate);
          setSessionState('listening');
          setErrorBanner(null);
          break;

        case 'state':
          setSessionState(msg.state);
          break;

        case 'transcript.input':
          appendOrUpdateTranscript('user', msg.text, msg.finished);
          break;

        case 'transcript.output':
          appendOrUpdateTranscript('assistant', msg.text, msg.finished);
          break;

        case 'interrupted': {
          const flushMs = engine?.flushPlayback() ?? 0;
          setLastFlushMs(flushMs);
          setSessionState('listening');
          triggerInterruptFlash();
          trackNeonEvent('interrupt', msg.reason);
          appendSystemTranscript(
            msg.reason === 'barge-in'
              ? '— Interrupted by voice barge-in —'
              : '— Interrupted manually —',
          );
          break;
        }

        case 'turn.complete':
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
          engine?.flushPlayback();
          setErrorBanner({ code: msg.code, message: msg.message });
          setSessionState('error');
          if (msg.code === 'MISSING_API_KEY') {
            setSessionActive(false);
            engine?.stopMicrophone();
            wsRef.current?.disconnect(false);
          }
          break;
      }
    },
    [appendOrUpdateTranscript, appendSystemTranscript, triggerInterruptFlash],
  );

  const stopConversation = useCallback(() => {
    trackNeonEvent('stop_conversation', activeModel ?? 'live');
    wsRef.current?.disconnect(true);
    wsRef.current = null;
    audioEngineRef.current?.stopMicrophone();
    audioEngineRef.current?.flushPlayback();
    setSessionActive(false);
    setSessionState('idle');
    setInterruptedFlash(false);
    setMicMuted(false);
  }, [activeModel]);

  const startConversation = useCallback(async () => {
    const engine = audioEngineRef.current;
    if (!engine) return;

    trackNeonEvent('start_conversation', `${selectedVoiceId}:${selectedThinkingLevel}`);
    setErrorBanner(null);
    setSessionState('connecting');
    setSessionActive(true);
    setTtfbMs(null);

    try {
      await engine.ensureAudioGraph();
    } catch (err) {
      setErrorBanner({
        code: 'AUDIO_INIT_ERROR',
        message: err instanceof Error ? err.message : 'Unable to initialize Web Audio playback.',
      });
      setSessionActive(false);
      setSessionState('error');
      return;
    }

    // Attempt microphone capture with AEC/NS/AGC (still allow live text turns if mic permission is denied)
    try {
      await engine.startMicrophone();
      engine.setEchoGuard(echoGuard);
      engine.setMuted(false);
      setMicMuted(false);
    } catch (err) {
      setErrorBanner({
        code: 'MIC_UNAVAILABLE',
        message:
          err instanceof Error
            ? `Microphone unavailable (${err.message}). Connected in listen + text-turn mode.`
            : 'Microphone unavailable. Connected in listen + text-turn mode.',
      });
    }

    const client = new LiveSessionClient({
      onServerMessage: handleServerMessage,
      onAudioChunk: (pcm24k, receivedAtMs) => {
        engine.enqueuePcm24k(pcm24k, receivedAtMs);
      },
      onSocketError: (message) => {
        setErrorBanner({ code: 'WS_ERROR', message });
      },
      onClose: () => {
        engine.stopMicrophone();
        engine.flushPlayback();
        setSessionActive(false);
        setSessionState((prev) => (prev === 'error' ? 'error' : 'idle'));
      },
    });

    wsRef.current = client;
    client.connect({
      voiceId: selectedVoiceId,
      thinkingLevel: selectedThinkingLevel,
      useVoiceSample,
    });
  }, [
    echoGuard,
    handleServerMessage,
    selectedThinkingLevel,
    selectedVoiceId,
    useVoiceSample,
  ]);

  const handleManualInterrupt = useCallback(() => {
    if (!sessionActive) return;
    const flushMs = audioEngineRef.current?.flushPlayback() ?? 0;
    setLastFlushMs(flushMs);
    wsRef.current?.sendInterrupt();
    setSessionState('listening');
    triggerInterruptFlash();
    trackNeonEvent('interrupt', 'manual');
  }, [sessionActive, triggerInterruptFlash]);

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
        appendOrUpdateTranscript('user', trimmed, true);
        setTextDraft('');
      }
    },
    [appendOrUpdateTranscript, sessionActive],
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
            <p className="brand-subtitle">GEMINI 4 LIVE · TALKING-HEAD AVATAR</p>
          </div>
        </div>

        <nav className="top-actions" aria-label="Workspace controls">
          <button
            type="button"
            className={`wire-btn${showDiagnostics ? ' active' : ''}`}
            onClick={() => setShowDiagnostics((v) => !v)}
            title="Toggle facial landmark mesh & lip-sync inspection overlay"
            data-testid="toggle-mesh-btn"
          >
            <Activity size={14} />
            <span className="btn-text">Mesh</span>
          </button>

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

          <button
            type="button"
            className={`wire-btn${customizeOpen ? ' active' : ''}`}
            onClick={() => setCustomizeOpen(true)}
            data-testid="open-customize-btn"
          >
            <SlidersHorizontal size={14} />
            <span className="btn-text">Customize</span>
          </button>
        </nav>
      </header>

      {/* Center Illuminated Portrait Stage */}
      <main className="stage-main">
        <AvatarStage
          avatarUrl={avatarUrl}
          sessionState={sessionState}
          interruptedFlash={interruptedFlash}
          audioEngine={audioEngineRef.current}
          userSpeaking={micTelemetry.speechDetected}
          showDiagnostics={showDiagnostics}
          onLipSyncUpdate={setLipSync}
          onRigTelemetry={setRigTelemetry}
        />

        <div className="persona-caption">
          <h2 className="persona-name neon-text">{persona?.name ?? 'Evan Grenda'}</h2>
          <p className="persona-role">
            {persona ? `${persona.role} · ${persona.location}` : 'Interactive Voice Portrait'}
          </p>
        </div>

        {/* Calm Setup Notice if GEMINI_API_KEY is not configured */}
        {missingGeminiKey && (
          <div className="notice-banner" role="note" data-testid="setup-banner">
            <AlertTriangle size={18} className="notice-icon" />
            <div>
              <strong style={{ color: 'var(--neon-core)', fontWeight: 500 }}>
                Gemini Live API key required for voice sessions.
              </strong>{' '}
              Add <span className="notice-code">GEMINI_API_KEY=your_key</span> to{' '}
              <span className="notice-code">.env</span> and restart{' '}
              <span className="notice-code">npm run dev</span>. Portrait rendering, MediaPipe
              landmark mapping, and avatar/voice uploads are active now.
            </div>
          </div>
        )}

        {/* Runtime Error Notice */}
        {errorBanner && !missingGeminiKey && (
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
          <span className="telemetry-kv">
            <span>RIG</span>
            <span className="telemetry-val">
              {rigTelemetry
                ? `${rigTelemetry.source === 'mediapipe-478' ? 'MediaPipe 478' : 'Calibrated Rig'} · ${rigTelemetry.renderMode.toUpperCase()} (${rigTelemetry.triangleCount} tris)`
                : 'initializing'}
            </span>
          </span>

          <span className="telemetry-kv">
            <span>VOICE</span>
            <span className="telemetry-val">{selectedVoiceId}</span>
          </span>

          <span className="telemetry-kv">
            <span>THINKING</span>
            <span className="telemetry-val">{selectedThinkingLevel}</span>
          </span>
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

      {/* Slide-Over Customization Drawer */}
      <CustomizeDrawer
        open={customizeOpen}
        onClose={() => setCustomizeOpen(false)}
        persona={persona}
        selectedVoiceId={selectedVoiceId}
        selectedThinkingLevel={selectedThinkingLevel}
        useVoiceSample={useVoiceSample}
        sessionActive={sessionActive}
        onVoiceChange={setSelectedVoiceId}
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
      />

      {/* Compact Live Transcript Drawer */}
      <TranscriptDrawer
        open={transcriptOpen}
        onClose={() => setTranscriptOpen(false)}
        items={transcript}
        personaName={persona?.name ?? 'Evan'}
        sessionActive={sessionActive}
        onSendSuggestedPrompt={(prompt) => {
          handleSendTextTurn(prompt);
        }}
      />
    </div>
  );
}
