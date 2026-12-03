import { useEffect, useRef, useState, type DragEvent } from 'react';
import {
  ArrowRight,
  Image as ImageIcon,
  Mic,
  RotateCcw,
  Sparkles,
  Square,
  Upload,
  X,
} from 'lucide-react';
import {
  AVAILABLE_THINKING_LEVELS,
  GOOGLE_VOICE_CONSENT_PHRASE,
  type AvatarEngine,
  type EngineCapabilitiesMap,
  type GoogleAvatarMode,
  type PersonaResponse,
  type ThinkingLevel,
  type WavFormatInfo,
} from '../../../shared/protocol';
import {
  enrollReplicatedVoice,
  resetAvatar,
  resetConsentClip,
  resetVoiceSample,
  uploadAvatarFile,
  uploadConsentFile,
  uploadVoiceFile,
} from '../api/client';
import {
  BrowserWavRecorder,
  transcodeAudioFileToWav24k,
} from '../audio/wavRecorder';
import {
  formatAvatarEngineLabel,
  getEngineReadiness,
} from '../avatar/engines/engineState';
import { trackNeonEvent } from '../utils/telemetry';

const ENGINE_SWITCHER_ORDER: readonly AvatarEngine[] = [
  'anam',
  'google-live-avatar',
  'local-webgl',
] as const;

interface CustomizeDrawerProps {
  open: boolean;
  onClose: () => void;
  persona: PersonaResponse | null;
  engines: EngineCapabilitiesMap | null;
  selectedAvatarEngine: AvatarEngine;
  activeModel?: string | null;
  googleAvatarMode: GoogleAvatarMode;
  googleAvatarName: string;
  anamAvatarIdOverride: string;
  selectedVoiceId: string;
  selectedThinkingLevel: ThinkingLevel;
  useVoiceSample: boolean;
  sessionActive: boolean;
  onAvatarEngineChange: (engine: AvatarEngine) => void;
  onGoogleAvatarModeChange: (mode: GoogleAvatarMode) => void;
  onGoogleAvatarNameChange: (name: string) => void;
  onAnamAvatarIdOverrideChange: (avatarId: string) => void;
  onVoiceChange: (voiceId: string) => void;
  onThinkingLevelChange: (level: ThinkingLevel) => void;
  onUseVoiceSampleChange: (enabled: boolean) => void;
  onAvatarUpdated: (avatarUrl: string, isCustom: boolean) => void;
  onPersonaRefresh: () => Promise<void>;
  onReconnectSession: () => void;
  onOpenRecordStudio?: () => void;
}

function formatTimer(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(whole / 60);
  const secs = whole % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function formatWavSummary(wav?: WavFormatInfo | null): string | null {
  if (!wav) return null;
  const khz = Math.round(wav.sampleRate / 1000);
  const ch = wav.channels === 1 ? 'mono' : `${wav.channels}ch`;
  return `${khz}kHz · ${wav.bitsPerSample}-bit ${ch} · ${wav.durationSec.toFixed(1)}s`;
}

export function CustomizeDrawer({
  open,
  onClose,
  persona,
  engines,
  selectedAvatarEngine,
  activeModel,
  googleAvatarMode,
  googleAvatarName,
  anamAvatarIdOverride,
  selectedVoiceId,
  selectedThinkingLevel,
  useVoiceSample,
  sessionActive,
  onAvatarEngineChange,
  onGoogleAvatarModeChange,
  onGoogleAvatarNameChange,
  onAnamAvatarIdOverrideChange,
  onVoiceChange,
  onThinkingLevelChange,
  onUseVoiceSampleChange,
  onAvatarUpdated,
  onPersonaRefresh,
  onReconnectSession,
  onOpenRecordStudio,
}: CustomizeDrawerProps) {
  const avatarInputRef = useRef<HTMLInputElement | null>(null);
  const voiceInputRef = useRef<HTMLInputElement | null>(null);
  const consentInputRef = useRef<HTMLInputElement | null>(null);
  const recorderRef = useRef<BrowserWavRecorder | null>(null);

  const [avatarDragging, setAvatarDragging] = useState(false);
  const [avatarBusy, setAvatarBusy] = useState(false);
  const [voiceBusy, setVoiceBusy] = useState(false);
  const [consentBusy, setConsentBusy] = useState(false);
  const [enrollingVoice, setEnrollingVoice] = useState(false);
  const [latestEnrollmentError, setLatestEnrollmentError] = useState<string | null>(null);
  const [recordingTarget, setRecordingTarget] = useState<'voice' | 'consent' | null>(null);
  const [recordElapsedSec, setRecordElapsedSec] = useState(0);
  const [recordLevel, setRecordLevel] = useState(0);
  const [voicePreviewUrl, setVoicePreviewUrl] = useState<string | null>(null);
  const [consentPreviewUrl, setConsentPreviewUrl] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ text: string; isError?: boolean } | null>(null);

  // Stop any active recording when drawer closes or unmounts
  useEffect(() => {
    if (!open && recorderRef.current?.isRecording()) {
      void recorderRef.current.cancel();
      setRecordingTarget(null);
      setRecordElapsedSec(0);
      setRecordLevel(0);
    }
  }, [open]);

  useEffect(() => {
    return () => {
      void recorderRef.current?.cancel();
    };
  }, []);

  useEffect(() => {
    return () => {
      if (voicePreviewUrl) URL.revokeObjectURL(voicePreviewUrl);
    };
  }, [voicePreviewUrl]);

  useEffect(() => {
    return () => {
      if (consentPreviewUrl) URL.revokeObjectURL(consentPreviewUrl);
    };
  }, [consentPreviewUrl]);

  if (!open) return null;

  const activeEngines = engines ?? persona?.engines ?? null;
  const selectedEngineReadiness = getEngineReadiness(
    selectedAvatarEngine,
    activeEngines,
    anamAvatarIdOverride,
  );
  const googleCapabilities = activeEngines?.['google-live-avatar'];
  const anamCapabilities = activeEngines?.anam;
  const prebuiltAvatars = googleCapabilities?.availablePrebuiltAvatars ?? [googleAvatarName || 'Ben'];
  const consentPhrase = persona?.consentPhrase ?? GOOGLE_VOICE_CONSENT_PHRASE;

  const setPreviewBlob = (target: 'voice' | 'consent', blob: Blob | null) => {
    const nextUrl = blob ? URL.createObjectURL(blob) : null;
    if (target === 'voice') {
      setVoicePreviewUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return nextUrl;
      });
    } else {
      setConsentPreviewUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return nextUrl;
      });
    }
  };

  const handleAvatarUpload = async (file: File) => {
    setAvatarBusy(true);
    setFeedback(null);
    try {
      const res = await uploadAvatarFile(file);
      trackNeonEvent('upload_avatar', file.name);
      onAvatarUpdated(res.avatarUrl, true);
      await onPersonaRefresh();
      setFeedback({ text: `Portrait updated (${file.name}). Re-mapping live.` });
    } catch (err) {
      setFeedback({
        text: err instanceof Error ? err.message : 'Failed to upload avatar photo.',
        isError: true,
      });
    } finally {
      setAvatarBusy(false);
    }
  };

  const handleAvatarReset = async () => {
    setAvatarBusy(true);
    setFeedback(null);
    try {
      const res = await resetAvatar();
      onAvatarUpdated(res.avatarUrl, false);
      await onPersonaRefresh();
      setFeedback({ text: 'Reverted to default portrait.' });
    } catch (err) {
      setFeedback({
        text: err instanceof Error ? err.message : 'Failed to reset avatar photo.',
        isError: true,
      });
    } finally {
      setAvatarBusy(false);
    }
  };

  const uploadPreparedClip = async (
    target: 'voice' | 'consent',
    clipFile: File,
    clipBlob: Blob,
    durationSec: number,
    viaRecorder: boolean,
  ) => {
    const willAutoEnroll =
      target === 'voice' ? Boolean(persona?.hasConsentClip) : Boolean(persona?.hasVoiceSample);

    if (target === 'voice') setVoiceBusy(true);
    else setConsentBusy(true);
    if (willAutoEnroll) setEnrollingVoice(true);
    setLatestEnrollmentError(null);
    setFeedback(
      willAutoEnroll
        ? { text: 'Verifying consent & minting cloned voice ID…' }
        : null,
    );

    try {
      if (target === 'voice') {
        const res = await uploadVoiceFile(clipFile);
        setPreviewBlob('voice', clipBlob);
        if (viaRecorder) {
          trackNeonEvent('record_voice_sample', `${durationSec.toFixed(1)}s`);
        } else {
          trackNeonEvent('upload_voice', clipFile.name);
        }
        if (res.voiceReplicationReady) {
          onUseVoiceSampleChange(true);
          setLatestEnrollmentError(null);
        } else if (res.voiceEnrollmentError) {
          setLatestEnrollmentError(res.voiceEnrollmentError);
        }
        await onPersonaRefresh();
        if (res.replicatedVoiceId) {
          setFeedback({
            text: `✦ Verified Cloned Voice minted (${res.replicatedVoiceId}). Ready for Gemini 4 Live!`,
          });
        } else if (res.voiceEnrollmentError) {
          setFeedback({
            text: `Voice sample saved (${durationSec.toFixed(1)}s · 24kHz WAV), but voice verification needs attention: ${res.voiceEnrollmentError}`,
            isError: true,
          });
        } else {
          setFeedback({
            text: `Voice sample saved (${durationSec.toFixed(1)}s · 24kHz WAV). Now record or upload Step 2 consent clip.`,
          });
        }
      } else {
        const res = await uploadConsentFile(clipFile);
        setPreviewBlob('consent', clipBlob);
        if (viaRecorder) {
          trackNeonEvent('record_consent_clip', `${durationSec.toFixed(1)}s`);
        }
        if (res.voiceReplicationReady) {
          onUseVoiceSampleChange(true);
          setLatestEnrollmentError(null);
        } else if (res.voiceEnrollmentError) {
          setLatestEnrollmentError(res.voiceEnrollmentError);
        }
        await onPersonaRefresh();
        if (res.replicatedVoiceId) {
          setFeedback({
            text: `✦ Verified Cloned Voice minted (${res.replicatedVoiceId}). Ready for Gemini 4 Live!`,
          });
        } else if (res.voiceEnrollmentError) {
          setFeedback({
            text: `Consent clip saved (${durationSec.toFixed(1)}s · 24kHz WAV), but verification failed: ${res.voiceEnrollmentError}`,
            isError: true,
          });
        } else {
          setFeedback({
            text: `Consent clip saved (${durationSec.toFixed(1)}s · 24kHz WAV). Now record or upload Step 1 voice sample.`,
          });
        }
      }
    } catch (err) {
      setFeedback({
        text:
          err instanceof Error
            ? err.message
            : `Failed to upload ${target === 'voice' ? 'voice sample' : 'consent clip'}.`,
        isError: true,
      });
    } finally {
      if (target === 'voice') setVoiceBusy(false);
      else setConsentBusy(false);
      setEnrollingVoice(false);
    }
  };

  const handleRetryEnrollment = async () => {
    setEnrollingVoice(true);
    setLatestEnrollmentError(null);
    setFeedback({ text: 'Verifying consent & minting cloned voice ID…' });
    try {
      const res = await enrollReplicatedVoice();
      if (res.voiceReplicationReady && res.replicatedVoiceId) {
        onUseVoiceSampleChange(true);
        setLatestEnrollmentError(null);
        await onPersonaRefresh();
        setFeedback({
          text: `✦ Verified Cloned Voice minted (${res.replicatedVoiceId}). Ready for Gemini 4 Live!`,
        });
      } else {
        const errMsg =
          res.voiceEnrollmentError ?? 'Consent verification did not return a cloned voice ID.';
        setLatestEnrollmentError(errMsg);
        await onPersonaRefresh();
        setFeedback({ text: errMsg, isError: true });
      }
    } catch (err) {
      const errMsg =
        err instanceof Error ? err.message : 'Unable to verify consent and enroll cloned voice.';
      setLatestEnrollmentError(errMsg);
      setFeedback({ text: errMsg, isError: true });
    } finally {
      setEnrollingVoice(false);
    }
  };

  const handleAudioFileUpload = async (target: 'voice' | 'consent', file: File) => {
    if (target === 'voice') setVoiceBusy(true);
    else setConsentBusy(true);
    setFeedback({
      text: `Converting ${file.name} to exact 24kHz 16-bit mono WAV…`,
    });

    try {
      const encoded = await transcodeAudioFileToWav24k(
        file,
        target === 'voice' ? 'voice-sample.wav' : 'consent-clip.wav',
      );
      await uploadPreparedClip(target, encoded.file, encoded.blob, encoded.durationSec, false);
    } catch (err) {
      if (target === 'voice') setVoiceBusy(false);
      else setConsentBusy(false);
      setFeedback({
        text:
          err instanceof Error
            ? `Unable to decode audio file (${err.message}). Try WAV, MP3, WebM, or record directly.`
            : 'Unable to convert uploaded audio file to 24kHz WAV.',
        isError: true,
      });
    }
  };

  const handleToggleRecord = async (target: 'voice' | 'consent') => {
    setFeedback(null);

    // Stop active recording if clicking the active recorder
    if (recordingTarget === target && recorderRef.current?.isRecording()) {
      const clip = await recorderRef.current.stop();
      setRecordingTarget(null);
      setRecordElapsedSec(0);
      setRecordLevel(0);
      if (!clip || clip.durationSec < 0.6) {
        setFeedback({
          text: 'Recording was too short. Please record at least a few seconds of clear speech.',
          isError: true,
        });
        return;
      }
      await uploadPreparedClip(target, clip.file, clip.blob, clip.durationSec, true);
      return;
    }

    // Cancel any other active recording before starting
    if (recorderRef.current?.isRecording()) {
      await recorderRef.current.cancel();
    }

    const filename = target === 'voice' ? 'voice-sample.wav' : 'consent-clip.wav';
    const recorder = new BrowserWavRecorder({
      maxDurationSec: target === 'voice' ? 35 : 25,
      onLevel: (rms) => setRecordLevel(rms),
      onTick: (sec) => setRecordElapsedSec(sec),
      onAutoStop: (clip) => {
        setRecordingTarget(null);
        setRecordElapsedSec(0);
        setRecordLevel(0);
        void uploadPreparedClip(target, clip.file, clip.blob, clip.durationSec, true);
      },
    });
    recorderRef.current = recorder;

    try {
      await recorder.start(filename);
      setRecordingTarget(target);
      setRecordElapsedSec(0);
      setRecordLevel(0);
    } catch (err) {
      setRecordingTarget(null);
      setFeedback({
        text:
          err instanceof Error
            ? `Microphone recording failed: ${err.message}`
            : 'Unable to start microphone recording.',
        isError: true,
      });
    }
  };

  const handleVoiceReset = async () => {
    setVoiceBusy(true);
    setFeedback(null);
    try {
      await resetVoiceSample();
      setPreviewBlob('voice', null);
      setLatestEnrollmentError(null);
      onUseVoiceSampleChange(false);
      await onPersonaRefresh();
      setFeedback({ text: 'Voice sample cleared; using Gemini Live preset voice.' });
    } catch (err) {
      setFeedback({
        text: err instanceof Error ? err.message : 'Failed to clear voice sample.',
        isError: true,
      });
    } finally {
      setVoiceBusy(false);
    }
  };

  const handleConsentReset = async () => {
    setConsentBusy(true);
    setFeedback(null);
    try {
      await resetConsentClip();
      setPreviewBlob('consent', null);
      setLatestEnrollmentError(null);
      onUseVoiceSampleChange(false);
      await onPersonaRefresh();
      setFeedback({ text: 'Verbal consent clip cleared.' });
    } catch (err) {
      setFeedback({
        text: err instanceof Error ? err.message : 'Failed to clear consent clip.',
        isError: true,
      });
    } finally {
      setConsentBusy(false);
    }
  };

  const onDropAvatar = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setAvatarDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (file) void handleAvatarUpload(file);
  };

  const clipStepCount =
    (persona?.hasVoiceSample ? 1 : 0) + (persona?.hasConsentClip ? 1 : 0);
  const replicatedVoiceId = persona?.replicatedVoiceId ?? null;
  const activeEnrollmentError = replicatedVoiceId
    ? null
    : (latestEnrollmentError ?? persona?.voiceEnrollmentError ?? null);

  return (
    <>
      <div className="drawer-backdrop" onClick={onClose} aria-hidden="true" />
      <aside
        className="drawer-panel"
        role="dialog"
        aria-modal="true"
        aria-label="Customize Avatar and Voice"
        data-testid="customize-drawer"
      >
        <div className="drawer-header">
          <h2 className="drawer-title">✦ Customize Avatar &amp; Voice</h2>
          <button
            type="button"
            className="drawer-close"
            onClick={onClose}
            aria-label="Close customization drawer"
          >
            <X size={16} />
          </button>
        </div>

        <div className="drawer-body">
          {feedback && (
            <div className={`inline-feedback${feedback.isError ? ' error' : ''}`}>
              {feedback.text}
            </div>
          )}

          {/* Section 1: Pluggable 3-Engine Avatar Switcher */}
          <section className="drawer-section" data-testid="engine-switcher-section">
            <div className="section-label">
              <span>01 · Avatar Engine</span>
              <span>{selectedEngineReadiness.badge}</span>
            </div>

            <div className="engine-grid" role="radiogroup" aria-label="Avatar rendering engine">
              {ENGINE_SWITCHER_ORDER.map((engineId) => {
                const status = getEngineReadiness(engineId, activeEngines, anamAvatarIdOverride);
                const selected = selectedAvatarEngine === engineId;
                return (
                  <button
                    key={engineId}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    className={`engine-option-btn${selected ? ' selected' : ''}`}
                    onClick={() => {
                      if (engineId !== selectedAvatarEngine) {
                        trackNeonEvent('switch_avatar_engine', engineId);
                        onAvatarEngineChange(engineId);
                      }
                    }}
                    data-testid={`engine-option-${engineId}`}
                  >
                    <span className="engine-option-name">{formatAvatarEngineLabel(engineId)}</span>
                    <span className={`engine-option-status${status.ready ? ' ready' : ''}`}>
                      {status.badge}
                    </span>
                  </button>
                );
              })}
            </div>

            {selectedAvatarEngine === 'anam' && (
              <div className="voice-step-card">
                <div className="field-row">
                  <label className="field-label" htmlFor="anam-avatar-id-input">
                    Anam Avatar ID Override (optional)
                  </label>
                  <input
                    id="anam-avatar-id-input"
                    type="text"
                    className="wire-input"
                    value={anamAvatarIdOverride}
                    onChange={(e) => onAnamAvatarIdOverrideChange(e.target.value)}
                    placeholder={anamCapabilities?.avatarId || 'Paste Anam Lab Avatar ID…'}
                    data-testid="anam-avatar-id-input"
                  />
                </div>
                <p className="inline-note">{selectedEngineReadiness.note}</p>
                {!selectedEngineReadiness.ready && (
                  <p className="inline-note">
                    Set <span className="notice-code">ANAM_API_KEY</span> and{' '}
                    <span className="notice-code">ANAM_AVATAR_ID</span> in{' '}
                    <span className="notice-code">.env</span> (or enter an Avatar ID above once{' '}
                    <span className="notice-code">ANAM_API_KEY</span> is configured).
                  </p>
                )}
              </div>
            )}

            {selectedAvatarEngine === 'google-live-avatar' && (
              <div className="voice-step-card">
                <div className="field-row">
                  <span className="field-label">Google Live Avatar Source</span>
                  <div
                    className="segmented-grid-2"
                    role="radiogroup"
                    aria-label="Google Live Avatar mode"
                  >
                    <button
                      type="button"
                      role="radio"
                      aria-checked={googleAvatarMode === 'custom-photo'}
                      className={`segment-btn${googleAvatarMode === 'custom-photo' ? ' selected' : ''}`}
                      onClick={() => onGoogleAvatarModeChange('custom-photo')}
                      data-testid="google-mode-custom-photo"
                    >
                      Custom Headshot
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={googleAvatarMode === 'prebuilt'}
                      className={`segment-btn${googleAvatarMode === 'prebuilt' ? ' selected' : ''}`}
                      onClick={() => onGoogleAvatarModeChange('prebuilt')}
                      data-testid="google-mode-prebuilt"
                    >
                      Prebuilt Avatar
                    </button>
                  </div>
                </div>

                {googleAvatarMode === 'prebuilt' && (
                  <div className="field-row">
                    <label className="field-label" htmlFor="google-prebuilt-select">
                      Prebuilt Google Avatar
                    </label>
                    <select
                      id="google-prebuilt-select"
                      className="wire-select"
                      value={googleAvatarName}
                      onChange={(e) => onGoogleAvatarNameChange(e.target.value)}
                      data-testid="google-prebuilt-select"
                    >
                      {prebuiltAvatars.map((name) => (
                        <option key={name} value={name}>
                          {name}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                <p className="inline-note">
                  Model:{' '}
                  <span className="notice-code">
                    {(sessionActive && activeModel) || googleCapabilities?.model || 'gemini-4-live'}
                  </span>{' '}
                  · {selectedEngineReadiness.note}
                </p>
              </div>
            )}

            {selectedAvatarEngine === 'local-webgl' && (
              <p className="inline-note">{selectedEngineReadiness.note}</p>
            )}
          </section>

          {/* Section 2: Portrait Headshot Upload */}
          <section className="drawer-section">
            <div className="section-label">
              <span>02 · Portrait Likeness</span>
              {persona?.isCustomAvatar && (
                <button
                  type="button"
                  className="wire-btn"
                  style={{ padding: '4px 10px', fontSize: '11px' }}
                  onClick={() => void handleAvatarReset()}
                  disabled={avatarBusy}
                >
                  <RotateCcw size={12} />
                  <span>Reset Default</span>
                </button>
              )}
            </div>

            <input
              ref={avatarInputRef}
              type="file"
              accept="image/jpeg,image/png,image/webp"
              hidden
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void handleAvatarUpload(file);
                e.target.value = '';
              }}
            />

            <div
              className={`dropzone${avatarDragging ? ' dragging' : ''}`}
              role="button"
              tabIndex={0}
              onClick={() => avatarInputRef.current?.click()}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  avatarInputRef.current?.click();
                }
              }}
              onDragOver={(e) => {
                e.preventDefault();
                setAvatarDragging(true);
              }}
              onDragLeave={() => setAvatarDragging(false)}
              onDrop={onDropAvatar}
              data-testid="avatar-upload-dropzone"
            >
              <ImageIcon size={20} color="#FF7A1A" />
              <div className="dropzone-title">
                {avatarBusy ? 'Uploading & mapping face…' : 'Drop a new headshot or click to pick'}
              </div>
              <div className="dropzone-sub">
                JPG, PNG, or WebP · used by Local WebGL &amp; Google Live Custom Photo
              </div>
            </div>
          </section>

          {/* Section 3: Native Gemini Voice Cloning Studio & Live Settings */}
          <section className="drawer-section">
            <div className="section-label">
              <span>03 · Voice &amp; Gemini 4 Live</span>
              <span>{persona?.voiceReplicationReady ? '✦ Cloned Ready' : 'Preset Voice'}</span>
            </div>

            <div className="field-row">
              <label className="field-label" htmlFor="voice-preset-select">
                Gemini Live Preset Voice (Fallback)
              </label>
              <select
                id="voice-preset-select"
                className="wire-select"
                value={selectedVoiceId}
                onChange={(e) => onVoiceChange(e.target.value)}
                data-testid="voice-preset-select"
              >
                {(persona?.availableVoices ?? [
                  {
                    id: selectedVoiceId,
                    label: selectedVoiceId,
                    description: 'Default native voice',
                  },
                ]).map((voice) => (
                  <option key={voice.id} value={voice.id}>
                    {voice.label} — {voice.description}
                  </option>
                ))}
              </select>
            </div>

            <div className="field-row">
              <span className="field-label">Thinking Level (Latency vs Depth)</span>
              <div className="segmented-grid" role="radiogroup" aria-label="Thinking level">
                {AVAILABLE_THINKING_LEVELS.map((level) => (
                  <button
                    key={level}
                    type="button"
                    role="radio"
                    aria-checked={selectedThinkingLevel === level}
                    className={`segment-btn${selectedThinkingLevel === level ? ' selected' : ''}`}
                    onClick={() => onThinkingLevelChange(level)}
                    data-testid={`thinking-${level}`}
                  >
                    {level}
                  </button>
                ))}
              </div>
            </div>

            {/* In-Browser Native Gemini 4 Live Voice Cloning Studio */}
            <div className="voice-studio-card" data-testid="voice-cloning-studio">
              <div className="voice-studio-header">
                <span className="voice-studio-title">Native Gemini Voice Cloning Studio</span>
                <span
                  className={`voice-status-badge${replicatedVoiceId || persona?.voiceReplicationReady ? ' armed' : ''}`}
                  data-testid="voice-replication-badge"
                >
                  {enrollingVoice
                    ? '✦ Verifying Consent…'
                    : replicatedVoiceId || persona?.voiceReplicationReady
                      ? '✦ Verified Cloned Voice'
                      : `✧ ${clipStepCount}/2 Clips Saved`}
                </span>
              </div>

              <p className="inline-note">
                Record directly in your browser or upload any audio clip — auto-encoded to exact{' '}
                <span className="notice-code">24kHz 16-bit mono WAV</span> and verified via Gemini
                Voices API.
              </p>

              {onOpenRecordStudio && (
                <div>
                  <a
                    href="/record"
                    className="wire-btn active"
                    style={{ textDecoration: 'none', padding: '6px 12px', fontSize: '11.5px' }}
                    onClick={(e) => {
                      e.preventDefault();
                      onClose();
                      onOpenRecordStudio();
                    }}
                    data-testid="open-full-voice-studio-link"
                  >
                    <span>Open Full-Page Voice Studio</span>
                    <ArrowRight size={12} />
                  </a>
                </div>
              )}

              {enrollingVoice && (
                <div className="inline-feedback" data-testid="voice-enrolling-status">
                  ✦ Verifying consent &amp; minting cloned voice ID…
                </div>
              )}

              {replicatedVoiceId && !enrollingVoice && (
                <div className="inline-feedback" data-testid="replicated-voice-id">
                  ✦ Verified Cloned Voice · <span className="notice-code">{replicatedVoiceId}</span>
                </div>
              )}

              {activeEnrollmentError && !enrollingVoice && (
                <div
                  className="inline-feedback error"
                  style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}
                  data-testid="voice-enrollment-error"
                >
                  <span>{activeEnrollmentError}</span>
                  {persona?.hasVoiceSample && persona?.hasConsentClip && (
                    <div>
                      <button
                        type="button"
                        className="wire-btn active"
                        style={{ padding: '5px 11px', fontSize: '11.5px' }}
                        onClick={() => void handleRetryEnrollment()}
                        disabled={enrollingVoice || voiceBusy || consentBusy}
                        data-testid="retry-voice-enroll-btn"
                      >
                        <RotateCcw size={12} />
                        <span>Retry Verification</span>
                      </button>
                    </div>
                  )}
                </div>
              )}

              {!replicatedVoiceId &&
                !activeEnrollmentError &&
                !enrollingVoice &&
                persona?.hasVoiceSample &&
                persona?.hasConsentClip && (
                  <div>
                    <button
                      type="button"
                      className="wire-btn active"
                      style={{ padding: '6px 12px', fontSize: '12px' }}
                      onClick={() => void handleRetryEnrollment()}
                      disabled={voiceBusy || consentBusy}
                      data-testid="retry-voice-enroll-btn"
                    >
                      <Sparkles size={12} />
                      <span>Verify Consent &amp; Mint Voice ID</span>
                    </button>
                  </div>
                )}

              {/* Step 1: Voice Sample (10-30s) */}
              <div className="voice-step-card" data-testid="voice-step-sample">
                <div className="voice-step-top">
                  <span className="voice-step-label">Step 1 · Voice Sample (10–30s)</span>
                  {persona?.hasVoiceSample && (
                    <button
                      type="button"
                      className="wire-btn"
                      style={{ padding: '3px 9px', fontSize: '10.5px' }}
                      onClick={() => void handleVoiceReset()}
                      disabled={voiceBusy || recordingTarget === 'voice'}
                      data-testid="clear-voice-sample-btn"
                    >
                      <RotateCcw size={11} />
                      <span>Clear</span>
                    </button>
                  )}
                </div>

                <input
                  ref={voiceInputRef}
                  type="file"
                  accept="audio/wav,audio/mpeg,audio/mp3,audio/webm,audio/mp4,audio/x-m4a,.wav,.mp3,.webm,.m4a"
                  hidden
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) void handleAudioFileUpload('voice', file);
                    e.target.value = '';
                  }}
                />

                <div className="voice-step-actions">
                  <button
                    type="button"
                    className={`record-btn${recordingTarget === 'voice' ? ' recording' : ''}`}
                    onClick={() => void handleToggleRecord('voice')}
                    disabled={voiceBusy || recordingTarget === 'consent'}
                    data-testid="record-voice-sample-btn"
                  >
                    {recordingTarget === 'voice' ? <Square size={12} /> : <Mic size={13} />}
                    <span>
                      {recordingTarget === 'voice'
                        ? 'Stop & Save'
                        : persona?.hasVoiceSample
                          ? 'Re-record Sample'
                          : 'Record Sample'}
                    </span>
                  </button>

                  <button
                    type="button"
                    className="wire-btn"
                    style={{ padding: '7px 11px', fontSize: '12px' }}
                    onClick={() => voiceInputRef.current?.click()}
                    disabled={voiceBusy || recordingTarget !== null}
                    data-testid="upload-voice-sample-btn"
                  >
                    <Upload size={12} />
                    <span>{voiceBusy ? 'Encoding…' : 'Upload Audio'}</span>
                  </button>
                </div>

                {recordingTarget === 'voice' && (
                  <div className="record-live-strip" data-testid="voice-recording-meter">
                    <span>● {formatTimer(recordElapsedSec)}</span>
                    <div className="record-meter-track">
                      <div
                        className="record-meter-fill"
                        style={{ width: `${Math.min(100, Math.round(recordLevel * 480))}%` }}
                      />
                    </div>
                  </div>
                )}

                {persona?.hasVoiceSample && (
                  <div className="clip-meta-line">
                    <span style={{ color: 'var(--neon-core)' }}>
                      ✦ {persona.voiceSampleFilename ?? 'voice.wav'}
                    </span>
                    <span>{formatWavSummary(persona.voiceSampleWav) ?? 'Saved'}</span>
                  </div>
                )}

                {voicePreviewUrl && (
                  <audio className="audio-preview" controls src={voicePreviewUrl} />
                )}
              </div>

              {/* Step 2: Verbal Consent Clip */}
              <div className="voice-step-card" data-testid="voice-step-consent">
                <div className="voice-step-top">
                  <span className="voice-step-label">Step 2 · Verbal Consent Clip</span>
                  {persona?.hasConsentClip && (
                    <button
                      type="button"
                      className="wire-btn"
                      style={{ padding: '3px 9px', fontSize: '10.5px' }}
                      onClick={() => void handleConsentReset()}
                      disabled={consentBusy || recordingTarget === 'consent'}
                      data-testid="clear-consent-clip-btn"
                    >
                      <RotateCcw size={11} />
                      <span>Clear</span>
                    </button>
                  )}
                </div>

                <blockquote className="consent-quote" data-testid="consent-phrase-text">
                  “{consentPhrase}”
                </blockquote>

                <input
                  ref={consentInputRef}
                  type="file"
                  accept="audio/wav,audio/mpeg,audio/mp3,audio/webm,audio/mp4,audio/x-m4a,.wav,.mp3,.webm,.m4a"
                  hidden
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) void handleAudioFileUpload('consent', file);
                    e.target.value = '';
                  }}
                />

                <div className="voice-step-actions">
                  <button
                    type="button"
                    className={`record-btn${recordingTarget === 'consent' ? ' recording' : ''}`}
                    onClick={() => void handleToggleRecord('consent')}
                    disabled={consentBusy || recordingTarget === 'voice'}
                    data-testid="record-consent-clip-btn"
                  >
                    {recordingTarget === 'consent' ? <Square size={12} /> : <Mic size={13} />}
                    <span>
                      {recordingTarget === 'consent'
                        ? 'Stop & Save'
                        : persona?.hasConsentClip
                          ? 'Re-record Consent'
                          : 'Record Consent'}
                    </span>
                  </button>

                  <button
                    type="button"
                    className="wire-btn"
                    style={{ padding: '7px 11px', fontSize: '12px' }}
                    onClick={() => consentInputRef.current?.click()}
                    disabled={consentBusy || recordingTarget !== null}
                    data-testid="upload-consent-clip-btn"
                  >
                    <Upload size={12} />
                    <span>{consentBusy ? 'Encoding…' : 'Upload Consent'}</span>
                  </button>
                </div>

                {recordingTarget === 'consent' && (
                  <div className="record-live-strip" data-testid="consent-recording-meter">
                    <span>● {formatTimer(recordElapsedSec)}</span>
                    <div className="record-meter-track">
                      <div
                        className="record-meter-fill"
                        style={{ width: `${Math.min(100, Math.round(recordLevel * 480))}%` }}
                      />
                    </div>
                  </div>
                )}

                {persona?.hasConsentClip && (
                  <div className="clip-meta-line">
                    <span style={{ color: 'var(--neon-core)' }}>
                      ✦ {persona.consentClipFilename ?? 'consent.wav'}
                    </span>
                    <span>{formatWavSummary(persona.consentClipWav) ?? 'Saved'}</span>
                  </div>
                )}

                {consentPreviewUrl && (
                  <audio className="audio-preview" controls src={consentPreviewUrl} />
                )}
              </div>

              {(persona?.hasVoiceSample || persona?.voiceReplicationReady) && (
                <label
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '8px',
                    fontSize: '12px',
                    color: 'var(--text-body)',
                    cursor: 'pointer',
                  }}
                >
                  <input
                    type="checkbox"
                    checked={useVoiceSample}
                    onChange={(e) => onUseVoiceSampleChange(e.target.checked)}
                    data-testid="use-voice-sample-checkbox"
                  />
                  <span>Use native cloned voice on next live session</span>
                </label>
              )}

              {persona?.voiceModeNote && (
                <p className="inline-note">
                  <strong style={{ color: 'var(--neon-core)', fontWeight: 500 }}>Voice status:</strong>{' '}
                  {persona.voiceModeNote}
                </p>
              )}
            </div>

            {sessionActive && (
              <button
                type="button"
                className="wire-btn active"
                style={{ justifyContent: 'center' }}
                onClick={() => {
                  onReconnectSession();
                  onClose();
                }}
              >
                <Sparkles size={14} />
                <span>Apply &amp; Reconnect Live Session</span>
              </button>
            )}
          </section>

          {/* Section 4: Grounded Persona Summary */}
          <section className="drawer-section">
            <div className="section-label">
              <span>04 · Grounded Persona Knowledge</span>
              <span>{persona ? `${persona.factCount} facts` : '—'}</span>
            </div>

            {persona ? (
              <div className="persona-card">
                <div>
                  <div style={{ fontSize: '14px', color: 'var(--neon-core)', fontWeight: 500 }}>
                    {persona.name}
                  </div>
                  <div style={{ fontSize: '12px', color: 'var(--text-muted)', marginTop: '2px' }}>
                    {persona.role} · {persona.location}
                  </div>
                </div>

                <p className="inline-note" style={{ color: 'var(--text-body)' }}>
                  {persona.bioSummary}
                </p>

                {persona.metrics.length > 0 && (
                  <div className="persona-metrics-grid">
                    {persona.metrics.slice(0, 4).map((m) => (
                      <div key={m.label} className="metric-chip">
                        <div className="metric-chip-val">{m.value}</div>
                        <div className="metric-chip-label">{m.label}</div>
                      </div>
                    ))}
                  </div>
                )}

                <div>
                  <div className="field-label" style={{ marginBottom: '4px' }}>
                    Active Knowledge Base Source
                  </div>
                  <div className="source-path">{persona.knowledgeSource}</div>
                </div>
              </div>
            ) : (
              <p className="inline-note">Loading persona knowledge from server…</p>
            )}
          </section>
        </div>
      </aside>
    </>
  );
}
