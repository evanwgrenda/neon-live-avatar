import { useEffect, useRef, useState, type DragEvent } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Mic,
  Play,
  RotateCcw,
  Sparkles,
  Square,
  Upload,
} from 'lucide-react';
import {
  GOOGLE_VOICE_CONSENT_PHRASE,
  type PersonaResponse,
  type VoiceTestSampleResponse,
  type WavFormatInfo,
} from '../../../shared/protocol';
import {
  enrollReplicatedVoice,
  resetAllVoiceClips,
  resetConsentClip,
  resetVoiceSample,
  testVoiceSample,
  uploadConsentFile,
  uploadVoiceFile,
} from '../api/client';
import {
  BrowserWavRecorder,
  transcodeAudioFileToWav24k,
} from '../audio/wavRecorder';
import { decodeBase64ToBytes } from '../avatar/engines/engineState';
import { trackNeonEvent } from '../utils/telemetry';

interface VoiceRecordPageProps {
  persona: PersonaResponse | null;
  onPersonaRefresh: () => Promise<void>;
  onVoiceReadyChange?: (ready: boolean) => void;
  onNavigateHome: () => void;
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

export function VoiceRecordPage({
  persona,
  onPersonaRefresh,
  onVoiceReadyChange,
  onNavigateHome,
}: VoiceRecordPageProps) {
  const sampleInputRef = useRef<HTMLInputElement | null>(null);
  const consentInputRef = useRef<HTMLInputElement | null>(null);
  const recorderRef = useRef<BrowserWavRecorder | null>(null);
  const testAudioRef = useRef<HTMLAudioElement | null>(null);

  const [sampleDragging, setSampleDragging] = useState(false);
  const [consentDragging, setConsentDragging] = useState(false);
  const [sampleBusy, setSampleBusy] = useState(false);
  const [consentBusy, setConsentBusy] = useState(false);
  const [resettingAll, setResettingAll] = useState(false);
  const [enrollingVoice, setEnrollingVoice] = useState(false);
  const [testingVoice, setTestingVoice] = useState(false);

  const [recordingTarget, setRecordingTarget] = useState<'voice' | 'consent' | null>(null);
  const [recordElapsedSec, setRecordElapsedSec] = useState(0);
  const [recordLevel, setRecordLevel] = useState(0);

  const [samplePreviewUrl, setSamplePreviewUrl] = useState<string | null>(null);
  const [consentPreviewUrl, setConsentPreviewUrl] = useState<string | null>(null);
  const [testAudioUrl, setTestAudioUrl] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<VoiceTestSampleResponse | null>(null);

  const [latestEnrollmentError, setLatestEnrollmentError] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ text: string; isError?: boolean } | null>(null);

  useEffect(() => {
    return () => {
      void recorderRef.current?.cancel();
    };
  }, []);

  useEffect(() => {
    return () => {
      if (samplePreviewUrl) URL.revokeObjectURL(samplePreviewUrl);
    };
  }, [samplePreviewUrl]);

  useEffect(() => {
    return () => {
      if (consentPreviewUrl) URL.revokeObjectURL(consentPreviewUrl);
    };
  }, [consentPreviewUrl]);

  useEffect(() => {
    return () => {
      if (testAudioUrl) URL.revokeObjectURL(testAudioUrl);
    };
  }, [testAudioUrl]);

  const setPreviewBlob = (target: 'voice' | 'consent' | 'test', blob: Blob | null) => {
    const nextUrl = blob ? URL.createObjectURL(blob) : null;
    if (target === 'voice') {
      setSamplePreviewUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return nextUrl;
      });
    } else if (target === 'consent') {
      setConsentPreviewUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return nextUrl;
      });
    } else {
      setTestAudioUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return nextUrl;
      });
    }
  };

  const consentPhrase = persona?.consentPhrase ?? GOOGLE_VOICE_CONSENT_PHRASE;
  const replicatedVoiceId = persona?.replicatedVoiceId ?? null;
  const activeEnrollmentError = replicatedVoiceId
    ? null
    : (latestEnrollmentError ?? persona?.voiceEnrollmentError ?? null);

  const uploadPreparedClip = async (
    target: 'voice' | 'consent',
    clipFile: File,
    clipBlob: Blob,
    durationSec: number,
    viaRecorder: boolean,
  ) => {
    const willAutoEnroll =
      target === 'voice' ? Boolean(persona?.hasConsentClip) : Boolean(persona?.hasVoiceSample);

    if (target === 'voice') setSampleBusy(true);
    else setConsentBusy(true);
    if (willAutoEnroll) setEnrollingVoice(true);
    setLatestEnrollmentError(null);
    setTestResult(null);
    setPreviewBlob('test', null);
    setBanner(
      willAutoEnroll
        ? { text: 'Verifying consent & minting cloned voice ID via Gemini Voices API…' }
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
        if (res.voiceEnrollmentError) {
          setLatestEnrollmentError(res.voiceEnrollmentError);
        }
        await onPersonaRefresh();
        if (res.replicatedVoiceId) {
          onVoiceReadyChange?.(true);
          setBanner({
            text: `✦ Verified Cloned Voice minted (${res.replicatedVoiceId}). Test it in Step 3 below!`,
          });
        } else if (res.voiceEnrollmentError) {
          setBanner({
            text: `Voice sample saved (${durationSec.toFixed(1)}s · 24kHz WAV), but consent verification needs attention: ${res.voiceEnrollmentError}`,
            isError: true,
          });
        } else {
          setBanner({
            text: `Voice sample saved (${durationSec.toFixed(1)}s · 24kHz WAV). Now record or drop Step 2 consent clip.`,
          });
        }
      } else {
        const res = await uploadConsentFile(clipFile);
        setPreviewBlob('consent', clipBlob);
        if (viaRecorder) {
          trackNeonEvent('record_consent_clip', `${durationSec.toFixed(1)}s`);
        }
        if (res.voiceEnrollmentError) {
          setLatestEnrollmentError(res.voiceEnrollmentError);
        }
        await onPersonaRefresh();
        if (res.replicatedVoiceId) {
          onVoiceReadyChange?.(true);
          setBanner({
            text: `✦ Verified Cloned Voice minted (${res.replicatedVoiceId}). Click Test & Hear My Voice below!`,
          });
        } else if (res.voiceEnrollmentError) {
          setBanner({
            text: `Consent clip saved (${durationSec.toFixed(1)}s · 24kHz WAV), but verification failed: ${res.voiceEnrollmentError}`,
            isError: true,
          });
        } else {
          setBanner({
            text: `Consent clip saved (${durationSec.toFixed(1)}s · 24kHz WAV). Now record or drop Step 1 voice sample.`,
          });
        }
      }
    } catch (err) {
      setBanner({
        text:
          err instanceof Error
            ? err.message
            : `Failed to upload ${target === 'voice' ? 'voice sample' : 'consent clip'}.`,
        isError: true,
      });
    } finally {
      if (target === 'voice') setSampleBusy(false);
      else setConsentBusy(false);
      setEnrollingVoice(false);
    }
  };

  const handleAudioFileUpload = async (target: 'voice' | 'consent', file: File) => {
    if (target === 'voice') setSampleBusy(true);
    else setConsentBusy(true);
    setBanner({
      text: `Converting ${file.name} in-browser to exact 24kHz 16-bit LE mono WAV…`,
    });

    try {
      const encoded = await transcodeAudioFileToWav24k(
        file,
        target === 'voice' ? 'voice-sample.wav' : 'consent-clip.wav',
      );
      await uploadPreparedClip(target, encoded.file, encoded.blob, encoded.durationSec, false);
    } catch (err) {
      if (target === 'voice') setSampleBusy(false);
      else setConsentBusy(false);
      setBanner({
        text:
          err instanceof Error
            ? `Unable to decode audio file (${err.message}). Try WAV, MP3, WebM, or M4A.`
            : 'Unable to convert uploaded audio file to 24kHz WAV.',
        isError: true,
      });
    }
  };

  const handleToggleRecord = async (target: 'voice' | 'consent') => {
    setBanner(null);

    if (recordingTarget === target && recorderRef.current?.isRecording()) {
      const clip = await recorderRef.current.stop();
      setRecordingTarget(null);
      setRecordElapsedSec(0);
      setRecordLevel(0);
      if (!clip || clip.durationSec < 0.8) {
        setBanner({
          text: 'Recording was too short. Please record clearly for a few seconds and click Stop & Save.',
          isError: true,
        });
        return;
      }
      await uploadPreparedClip(target, clip.file, clip.blob, clip.durationSec, true);
      return;
    }

    if (recorderRef.current?.isRecording()) {
      await recorderRef.current.cancel();
    }

    const filename = target === 'voice' ? 'voice-sample.wav' : 'consent-clip.wav';
    const recorder = new BrowserWavRecorder({
      maxDurationSec: target === 'voice' ? 25 : 20,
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
      setBanner({
        text:
          err instanceof Error
            ? `Microphone recording failed: ${err.message}`
            : 'Unable to access microphone for recording.',
        isError: true,
      });
    }
  };

  const handleResetAll = async () => {
    if (recorderRef.current?.isRecording()) {
      await recorderRef.current.cancel();
      setRecordingTarget(null);
      setRecordElapsedSec(0);
      setRecordLevel(0);
    }
    setResettingAll(true);
    setBanner(null);
    setLatestEnrollmentError(null);
    setTestResult(null);
    setPreviewBlob('voice', null);
    setPreviewBlob('consent', null);
    setPreviewBlob('test', null);

    try {
      await resetAllVoiceClips();
      onVoiceReadyChange?.(false);
      await onPersonaRefresh();
      setBanner({
        text: 'Cleared both clips and verified voice ID. Ready for a fresh recording!',
      });
    } catch (err) {
      setBanner({
        text: err instanceof Error ? err.message : 'Unable to clear saved voice clips.',
        isError: true,
      });
    } finally {
      setResettingAll(false);
    }
  };

  const handleClearSingle = async (target: 'voice' | 'consent') => {
    if (target === 'voice') setSampleBusy(true);
    else setConsentBusy(true);
    setLatestEnrollmentError(null);
    setTestResult(null);
    setPreviewBlob('test', null);
    try {
      if (target === 'voice') {
        await resetVoiceSample();
        setPreviewBlob('voice', null);
      } else {
        await resetConsentClip();
        setPreviewBlob('consent', null);
      }
      await onPersonaRefresh();
      setBanner({
        text: target === 'voice' ? 'Voice sample cleared.' : 'Consent clip cleared.',
      });
    } catch (err) {
      setBanner({
        text: err instanceof Error ? err.message : 'Unable to clear clip.',
        isError: true,
      });
    } finally {
      if (target === 'voice') setSampleBusy(false);
      else setConsentBusy(false);
    }
  };

  const handleRetryEnrollment = async () => {
    setEnrollingVoice(true);
    setLatestEnrollmentError(null);
    setBanner({ text: 'Verifying consent & minting cloned voice ID…' });
    try {
      const res = await enrollReplicatedVoice();
      await onPersonaRefresh();
      if (res.voiceReplicationReady && res.replicatedVoiceId) {
        onVoiceReadyChange?.(true);
        setBanner({
          text: `✦ Verified Cloned Voice minted (${res.replicatedVoiceId}). Click Test & Hear My Voice below!`,
        });
      } else {
        const msg =
          res.voiceEnrollmentError ?? 'Consent verification did not return a cloned voice ID.';
        setLatestEnrollmentError(msg);
        setBanner({ text: msg, isError: true });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to verify consent clip.';
      setLatestEnrollmentError(msg);
      setBanner({ text: msg, isError: true });
    } finally {
      setEnrollingVoice(false);
    }
  };

  const handleTestVoiceSample = async () => {
    setTestingVoice(true);
    setBanner({ text: 'Generating live Gemini 4 audio & measuring vocal pitch (F0 Hz)…' });
    try {
      const res = await testVoiceSample();
      setTestResult(res);
      if (res.audioBase64Wav) {
        const bytes = decodeBase64ToBytes(res.audioBase64Wav);
        const safeCopy = new Uint8Array(bytes.byteLength);
        safeCopy.set(bytes);
        const wavBlob = new Blob([safeCopy], { type: 'audio/wav' });
        setPreviewBlob('test', wavBlob);
        window.setTimeout(() => {
          void testAudioRef.current?.play().catch(() => undefined);
        }, 60);
      }
      setBanner(
        res.warning
          ? { text: res.warning, isError: true }
          : {
              text:
                res.voiceMode === 'voice-sample' && res.pitchMatch
                  ? `✦ Verified live on ${res.model} (${res.outputF0Hz ? `~${Math.round(res.outputF0Hz)} Hz` : 'matched'})!`
                  : `Live test clip ready from ${res.model} (${res.voiceId}).`,
            },
      );
    } catch (err) {
      setBanner({
        text:
          err instanceof Error
            ? `Live voice test failed: ${err.message}`
            : 'Unable to generate live voice test sample.',
        isError: true,
      });
    } finally {
      setTestingVoice(false);
    }
  };

  const onDropFile = (e: DragEvent<HTMLDivElement>, target: 'voice' | 'consent') => {
    e.preventDefault();
    if (target === 'voice') setSampleDragging(false);
    else setConsentDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (file) void handleAudioFileUpload(target, file);
  };

  const busyAny = sampleBusy || consentBusy || resettingAll || enrollingVoice;

  return (
    <div className="record-page-shell" data-testid="voice-record-page">
      <header className="top-bar">
        <div className="brand-lockup">
          <a
            href="/"
            className="wire-btn"
            style={{ textDecoration: 'none' }}
            onClick={(e) => {
              e.preventDefault();
              void onPersonaRefresh().finally(onNavigateHome);
            }}
            data-testid="record-back-btn"
          >
            <ArrowLeft size={14} />
            <span>Back to Avatar</span>
          </a>
          <div>
            <h1 className="brand-title">{persona?.name ?? 'Evan Grenda'}</h1>
            <p className="brand-subtitle">GEMINI 4 LIVE · VOICE CLONING STUDIO</p>
          </div>
        </div>

        <nav className="top-actions" aria-label="Voice studio actions">
          <button
            type="button"
            className="wire-btn"
            onClick={() => void handleResetAll()}
            disabled={busyAny || testingVoice}
            data-testid="record-reset-all-btn"
          >
            <RotateCcw size={14} />
            <span>{resettingAll ? 'Clearing…' : 'Reset / Start Over'}</span>
          </button>
        </nav>
      </header>

      <main className="record-page-main">
        <div className="record-hero">
          <h2 className="record-hero-title neon-text">Clone &amp; Verify Your Voice</h2>
          <p className="record-hero-sub">
            Record cleanly in your browser or drop audio files below — automatically encoded to{' '}
            <span className="notice-code">24kHz 16-bit LE mono WAV</span>, verified via Gemini
            Voices API, and tested live on <span className="notice-code">gemini-4-live</span>.
          </p>
        </div>

        {banner && (
          <div
            className={`inline-feedback${banner.isError ? ' error' : ''}`}
            role={banner.isError ? 'alert' : 'status'}
            data-testid="studio-status-banner"
          >
            {banner.text}
          </div>
        )}

        {/* Step 1 — Voice Sample (15-20s) */}
        <section
          className={`record-step-panel${persona?.hasVoiceSample ? ' verified' : ''}`}
          data-testid="studio-step-1"
        >
          <div className="record-step-header">
            <div>
              <div className="voice-step-label">Step 1 · 15–20 Seconds</div>
              <h3 className="record-step-title">Your Voice Sample</h3>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <span
                className={`voice-status-badge${persona?.hasVoiceSample ? ' armed' : ''}`}
              >
                {persona?.hasVoiceSample ? '✦ Sample Saved' : '✧ Waiting for Sample'}
              </span>
              {persona?.hasVoiceSample && (
                <button
                  type="button"
                  className="wire-btn"
                  style={{ padding: '4px 10px', fontSize: '11px' }}
                  onClick={() => void handleClearSingle('voice')}
                  disabled={busyAny || recordingTarget === 'voice'}
                >
                  <RotateCcw size={11} />
                  <span>Clear</span>
                </button>
              )}
            </div>
          </div>

          <p className="inline-note">
            Speak naturally for 15–20 seconds at normal volume in a quiet room (e.g., introduce Neon
            Christmas and your work at Google Cloud), or drag &amp; drop a voice memo.
          </p>

          <input
            ref={sampleInputRef}
            type="file"
            accept="audio/wav,audio/mpeg,audio/mp3,audio/webm,audio/mp4,audio/x-m4a,.wav,.mp3,.webm,.m4a"
            hidden
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) void handleAudioFileUpload('voice', file);
              e.target.value = '';
            }}
          />

          <div className="record-controls-grid">
            <button
              type="button"
              className={`record-cta-big${recordingTarget === 'voice' ? ' recording' : ''}`}
              onClick={() => void handleToggleRecord('voice')}
              disabled={sampleBusy || resettingAll || recordingTarget === 'consent'}
              data-testid="studio-record-sample-btn"
            >
              {recordingTarget === 'voice' ? <Square size={16} /> : <Mic size={16} />}
              <span>
                {recordingTarget === 'voice'
                  ? 'Stop & Save Sample'
                  : persona?.hasVoiceSample
                    ? 'Re-record My Voice'
                    : 'Record My Voice'}
              </span>
            </button>

            <div
              className={`dropzone${sampleDragging ? ' dragging' : ''}`}
              role="button"
              tabIndex={0}
              onClick={() => sampleInputRef.current?.click()}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  sampleInputRef.current?.click();
                }
              }}
              onDragOver={(e) => {
                e.preventDefault();
                setSampleDragging(true);
              }}
              onDragLeave={() => setSampleDragging(false)}
              onDrop={(e) => onDropFile(e, 'voice')}
              data-testid="studio-sample-dropzone"
            >
              <Upload size={18} color="#FF7A1A" />
              <div className="dropzone-title">
                {sampleBusy ? 'Encoding & uploading 24kHz WAV…' : 'Drop an Audio File Here'}
              </div>
              <div className="dropzone-sub">WAV, MP3, M4A, or WebM · auto-converted to 24kHz mono WAV</div>
            </div>
          </div>

          {recordingTarget === 'voice' && (
            <div className="record-live-strip" data-testid="studio-sample-meter">
              <span>● {formatTimer(recordElapsedSec)} / 00:25</span>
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
                ✦ Active sample: {persona.voiceSampleFilename ?? 'voice.wav'}
              </span>
              <span>{formatWavSummary(persona.voiceSampleWav) ?? '24kHz WAV saved'}</span>
            </div>
          )}

          {samplePreviewUrl && (
            <audio
              className="audio-preview"
              controls
              src={samplePreviewUrl}
              data-testid="studio-sample-preview"
            />
          )}
        </section>

        {/* Step 2 — Verbal Consent Clip (5 seconds) */}
        <section
          className={`record-step-panel${replicatedVoiceId ? ' verified' : ''}`}
          data-testid="studio-step-2"
        >
          <div className="record-step-header">
            <div>
              <div className="voice-step-label">Step 2 · 5 Seconds · Read Verbatim</div>
              <h3 className="record-step-title">1-Sentence Google Consent Clip</h3>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <span
                className={`voice-status-badge${replicatedVoiceId ? ' armed' : ''}`}
                data-testid="studio-enrollment-badge"
              >
                {enrollingVoice
                  ? '✦ Verifying…'
                  : replicatedVoiceId
                    ? '✦ Verified Cloned Voice'
                    : persona?.hasConsentClip
                      ? '✧ Needs Verification'
                      : '✧ Waiting for Consent'}
              </span>
              {persona?.hasConsentClip && (
                <button
                  type="button"
                  className="wire-btn"
                  style={{ padding: '4px 10px', fontSize: '11px' }}
                  onClick={() => void handleClearSingle('consent')}
                  disabled={busyAny || recordingTarget === 'consent'}
                >
                  <RotateCcw size={11} />
                  <span>Clear</span>
                </button>
              )}
            </div>
          </div>

          <blockquote className="record-consent-hero" data-testid="studio-consent-phrase">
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

          <div className="record-controls-grid">
            <button
              type="button"
              className={`record-cta-big${recordingTarget === 'consent' ? ' recording' : ''}`}
              onClick={() => void handleToggleRecord('consent')}
              disabled={consentBusy || resettingAll || recordingTarget === 'voice'}
              data-testid="studio-record-consent-btn"
            >
              {recordingTarget === 'consent' ? <Square size={16} /> : <Mic size={16} />}
              <span>
                {recordingTarget === 'consent'
                  ? 'Stop & Verify Consent'
                  : persona?.hasConsentClip
                    ? 'Re-record Consent'
                    : 'Record Consent'}
              </span>
            </button>

            <div
              className={`dropzone${consentDragging ? ' dragging' : ''}`}
              role="button"
              tabIndex={0}
              onClick={() => consentInputRef.current?.click()}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  consentInputRef.current?.click();
                }
              }}
              onDragOver={(e) => {
                e.preventDefault();
                setConsentDragging(true);
              }}
              onDragLeave={() => setConsentDragging(false)}
              onDrop={(e) => onDropFile(e, 'consent')}
              data-testid="studio-consent-dropzone"
            >
              <Upload size={18} color="#FF7A1A" />
              <div className="dropzone-title">
                {consentBusy ? 'Encoding & verifying consent…' : 'Drop Consent File Here'}
              </div>
              <div className="dropzone-sub">Auto-converted to 24kHz mono WAV &amp; verified immediately</div>
            </div>
          </div>

          {recordingTarget === 'consent' && (
            <div className="record-live-strip" data-testid="studio-consent-meter">
              <span>● {formatTimer(recordElapsedSec)} / 00:20</span>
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
                ✦ Active consent: {persona.consentClipFilename ?? 'consent.wav'}
              </span>
              <span>{formatWavSummary(persona.consentClipWav) ?? '24kHz WAV saved'}</span>
            </div>
          )}

          {consentPreviewUrl && (
            <audio
              className="audio-preview"
              controls
              src={consentPreviewUrl}
              data-testid="studio-consent-preview"
            />
          )}

          {enrollingVoice && (
            <div className="inline-feedback" data-testid="studio-enrolling-status">
              ✦ Verifying consent &amp; minting cloned voice ID…
            </div>
          )}

          {replicatedVoiceId && !enrollingVoice && (
            <div className="inline-feedback" data-testid="studio-replicated-voice-id">
              ✦ Verified Cloned Voice · <span className="notice-code">{replicatedVoiceId}</span>
            </div>
          )}

          {activeEnrollmentError && !enrollingVoice && (
            <div
              className="inline-feedback error"
              style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}
              data-testid="studio-enrollment-error"
            >
              <span>{activeEnrollmentError}</span>
              {persona?.hasVoiceSample && persona?.hasConsentClip && (
                <div>
                  <button
                    type="button"
                    className="wire-btn active"
                    style={{ padding: '6px 12px', fontSize: '12px' }}
                    onClick={() => void handleRetryEnrollment()}
                    disabled={busyAny}
                    data-testid="studio-retry-enroll-btn"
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
                  style={{ padding: '7px 14px', fontSize: '12.5px' }}
                  onClick={() => void handleRetryEnrollment()}
                  disabled={busyAny}
                  data-testid="studio-retry-enroll-btn"
                >
                  <Sparkles size={13} />
                  <span>Verify Consent &amp; Mint Voice ID</span>
                </button>
              </div>
            )}
        </section>

        {/* Step 3 — Verify & Hear Cloned Voice Live on Gemini 4 */}
        <section className="record-step-panel" data-testid="studio-step-3">
          <div className="record-step-header">
            <div>
              <div className="voice-step-label">Step 3 · Acoustic Pitch Proof</div>
              <h3 className="record-step-title">Verify &amp; Hear Your Cloned Voice</h3>
            </div>

            <span
              className={`voice-status-badge${testResult?.pitchMatch && !testResult.warning ? ' armed' : ''}`}
            >
              {testResult
                ? testResult.pitchMatch && !testResult.warning
                  ? '✦ Voice Matched'
                  : '✧ Pitch Warning'
                : 'Ready to Test'}
            </span>
          </div>

          <p className="inline-note">
            Generates a real live greeting on <span className="notice-code">gemini-4-live</span>{' '}
            using the exact active voice config, plays it back immediately, and compares fundamental
            vocal pitch (<span className="notice-code">F0 Hz</span>) against your recording.
          </p>

          <div className="record-footer-cta-row">
            <button
              type="button"
              className="primary-cta"
              onClick={() => void handleTestVoiceSample()}
              disabled={testingVoice || busyAny || recordingTarget !== null}
              data-testid="studio-test-voice-btn"
            >
              <Play size={16} />
              <span>
                {testingVoice
                  ? 'Generating Live Test Clip…'
                  : 'Test & Hear My Voice on Gemini 4 Live'}
              </span>
            </button>

            <button
              type="button"
              className="wire-btn active"
              style={{ padding: '12px 18px', fontSize: '13.5px' }}
              onClick={() => void onPersonaRefresh().finally(onNavigateHome)}
              data-testid="studio-open-avatar-btn"
            >
              <span>Open Live Avatar</span>
              <ArrowRight size={15} />
            </button>
          </div>

          {testResult && (
            <div className="pitch-proof-card" data-testid="studio-pitch-proof">
              <div className="pitch-metrics-row">
                <div className="pitch-metric-box">
                  <span className="pitch-metric-label">Your Voice Sample</span>
                  <span className="pitch-metric-val">
                    {testResult.sampleF0Hz !== null
                      ? `~${Math.round(testResult.sampleF0Hz)} Hz`
                      : '—'}
                  </span>
                </div>

                <div className="pitch-metric-box">
                  <span className="pitch-metric-label">Gemini 4 Live Output</span>
                  <span className="pitch-metric-val">
                    {testResult.outputF0Hz !== null
                      ? `~${Math.round(testResult.outputF0Hz)} Hz`
                      : '—'}
                  </span>
                </div>

                <div className="pitch-metric-box">
                  <span className="pitch-metric-label">Verification</span>
                  <span
                    className="pitch-metric-val"
                    style={{
                      color:
                        testResult.pitchMatch && !testResult.warning
                          ? 'var(--neon-core)'
                          : 'var(--neon-amber)',
                    }}
                  >
                    {testResult.pitchMatch && !testResult.warning
                      ? '✦ Voice Matched'
                      : '✧ Pitch Drift'}
                  </span>
                </div>
              </div>

              {(testResult.warning || !testResult.pitchMatch) && (
                <div
                  className="notice-banner"
                  style={{ maxWidth: '100%' }}
                  role="alert"
                  data-testid="studio-pitch-warning"
                >
                  <AlertTriangle size={18} className="notice-icon" />
                  <div>
                    <strong style={{ color: 'var(--neon-core)', fontWeight: 500 }}>
                      Voice Verification Warning
                    </strong>{' '}
                    —{' '}
                    {testResult.warning ??
                      `Output pitch (${testResult.outputF0Hz ? `~${Math.round(testResult.outputF0Hz)} Hz` : 'unknown'}) drifted from your sample. Re-record the 5-second consent clip and retry.`}
                  </div>
                </div>
              )}

              {testAudioUrl && (
                <audio
                  ref={testAudioRef}
                  className="audio-preview"
                  controls
                  src={testAudioUrl}
                  data-testid="studio-test-audio"
                />
              )}

              <div className="clip-meta-line">
                <span>
                  Model: <strong style={{ color: 'var(--neon-core)' }}>{testResult.model}</strong> ·
                  Voice: <span className="notice-code">{testResult.voiceId}</span>
                </span>
                <span>{testResult.durationSec.toFixed(1)}s</span>
              </div>

              {testResult.transcript && (
                <p className="inline-note" style={{ color: 'var(--text-body)' }}>
                  “{testResult.transcript}”
                </p>
              )}
            </div>
          )}
        </section>
      </main>
    </div>
  );
}
