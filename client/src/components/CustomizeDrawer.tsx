import { useRef, useState, type DragEvent } from 'react';
import { AudioLines, Image as ImageIcon, RotateCcw, Sparkles, Upload, X } from 'lucide-react';
import {
  AVAILABLE_THINKING_LEVELS,
  type PersonaResponse,
  type ThinkingLevel,
} from '../../../shared/protocol';
import {
  resetAvatar,
  resetVoiceSample,
  uploadAvatarFile,
  uploadVoiceFile,
} from '../api/client';
import { trackNeonEvent } from '../utils/telemetry';

interface CustomizeDrawerProps {
  open: boolean;
  onClose: () => void;
  persona: PersonaResponse | null;
  selectedVoiceId: string;
  selectedThinkingLevel: ThinkingLevel;
  useVoiceSample: boolean;
  sessionActive: boolean;
  onVoiceChange: (voiceId: string) => void;
  onThinkingLevelChange: (level: ThinkingLevel) => void;
  onUseVoiceSampleChange: (enabled: boolean) => void;
  onAvatarUpdated: (avatarUrl: string, isCustom: boolean) => void;
  onPersonaRefresh: () => Promise<void>;
  onReconnectSession: () => void;
}

export function CustomizeDrawer({
  open,
  onClose,
  persona,
  selectedVoiceId,
  selectedThinkingLevel,
  useVoiceSample,
  sessionActive,
  onVoiceChange,
  onThinkingLevelChange,
  onUseVoiceSampleChange,
  onAvatarUpdated,
  onPersonaRefresh,
  onReconnectSession,
}: CustomizeDrawerProps) {
  const avatarInputRef = useRef<HTMLInputElement | null>(null);
  const voiceInputRef = useRef<HTMLInputElement | null>(null);

  const [avatarDragging, setAvatarDragging] = useState(false);
  const [voiceDragging, setVoiceDragging] = useState(false);
  const [avatarBusy, setAvatarBusy] = useState(false);
  const [voiceBusy, setVoiceBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; isError?: boolean } | null>(null);

  if (!open) return null;

  const handleAvatarUpload = async (file: File) => {
    setAvatarBusy(true);
    setFeedback(null);
    try {
      const res = await uploadAvatarFile(file);
      trackNeonEvent('upload_avatar', file.name);
      onAvatarUpdated(res.avatarUrl, true);
      await onPersonaRefresh();
      setFeedback({ text: `Portrait updated (${file.name}). Re-mapping facial landmarks live.` });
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

  const handleVoiceUpload = async (file: File) => {
    setVoiceBusy(true);
    setFeedback(null);
    try {
      const res = await uploadVoiceFile(file);
      trackNeonEvent('upload_voice', file.name);
      onUseVoiceSampleChange(true);
      await onPersonaRefresh();
      setFeedback({
        text: res.voiceModeNote
          ? `Voice sample saved (${res.filename}). ${res.voiceModeNote}`
          : `Voice sample saved (${res.filename}).`,
      });
    } catch (err) {
      setFeedback({
        text: err instanceof Error ? err.message : 'Failed to upload voice sample.',
        isError: true,
      });
    } finally {
      setVoiceBusy(false);
    }
  };

  const handleVoiceReset = async () => {
    setVoiceBusy(true);
    setFeedback(null);
    try {
      await resetVoiceSample();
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

  const onDropFile = (
    e: DragEvent<HTMLDivElement>,
    kind: 'avatar' | 'voice',
  ) => {
    e.preventDefault();
    if (kind === 'avatar') setAvatarDragging(false);
    else setVoiceDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (!file) return;
    if (kind === 'avatar') void handleAvatarUpload(file);
    else void handleVoiceUpload(file);
  };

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

          {/* Section 1: Portrait Headshot Upload */}
          <section className="drawer-section">
            <div className="section-label">
              <span>01 · Portrait Likeness</span>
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
              onDrop={(e) => onDropFile(e, 'avatar')}
              data-testid="avatar-upload-dropzone"
            >
              <ImageIcon size={20} color="#FF7A1A" />
              <div className="dropzone-title">
                {avatarBusy ? 'Uploading & mapping face…' : 'Drop a new headshot or click to pick'}
              </div>
              <div className="dropzone-sub">JPG, PNG, or WebP · up to 10 MB · updates live</div>
            </div>
          </section>

          {/* Section 2: Voice & Gemini 4 Live Settings */}
          <section className="drawer-section">
            <div className="section-label">
              <span>02 · Voice &amp; Gemini 4 Live</span>
              {persona?.hasVoiceSample && (
                <button
                  type="button"
                  className="wire-btn"
                  style={{ padding: '4px 10px', fontSize: '11px' }}
                  onClick={() => void handleVoiceReset()}
                  disabled={voiceBusy}
                >
                  <RotateCcw size={12} />
                  <span>Clear Clip</span>
                </button>
              )}
            </div>

            <div className="field-row">
              <label className="field-label" htmlFor="voice-preset-select">
                Gemini Live Native Voice
              </label>
              <select
                id="voice-preset-select"
                className="wire-select"
                value={selectedVoiceId}
                onChange={(e) => onVoiceChange(e.target.value)}
                data-testid="voice-preset-select"
              >
                {(persona?.availableVoices ?? [
                  { id: selectedVoiceId, label: selectedVoiceId, description: 'Default native voice' },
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

            <input
              ref={voiceInputRef}
              type="file"
              accept="audio/wav,audio/mpeg,audio/mp3,audio/webm,audio/mp4,audio/x-m4a,.wav,.mp3,.webm,.m4a"
              hidden
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void handleVoiceUpload(file);
                e.target.value = '';
              }}
            />

            <div
              className={`dropzone${voiceDragging ? ' dragging' : ''}`}
              role="button"
              tabIndex={0}
              onClick={() => voiceInputRef.current?.click()}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  voiceInputRef.current?.click();
                }
              }}
              onDragOver={(e) => {
                e.preventDefault();
                setVoiceDragging(true);
              }}
              onDragLeave={() => setVoiceDragging(false)}
              onDrop={(e) => onDropFile(e, 'voice')}
              data-testid="voice-upload-dropzone"
            >
              {persona?.hasVoiceSample ? (
                <AudioLines size={20} color="#FFF3D6" />
              ) : (
                <Upload size={18} color="#FF7A1A" />
              )}
              <div className="dropzone-title">
                {voiceBusy
                  ? 'Uploading voice reference…'
                  : persona?.hasVoiceSample
                    ? `Active clip: ${persona.voiceSampleFilename ?? 'custom voice'}`
                    : 'Upload optional voice reference clip'}
              </div>
              <div className="dropzone-sub">WAV, MP3, WebM, or M4A · up to 15 MB</div>
            </div>

            {persona?.hasVoiceSample && (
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
                />
                <span>Request uploaded voice clip on next session</span>
              </label>
            )}

            {persona?.voiceModeNote && (
              <p className="inline-note">
                <strong style={{ color: 'var(--neon-core)', fontWeight: 500 }}>Voice mode:</strong>{' '}
                {persona.voiceModeNote}
              </p>
            )}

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

          {/* Section 3: Grounded Persona Summary */}
          <section className="drawer-section">
            <div className="section-label">
              <span>03 · Grounded Persona Knowledge</span>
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
