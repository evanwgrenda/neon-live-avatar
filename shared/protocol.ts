/**
 * Shared REST & WebSocket protocol contract between `server/` and `client/`
 * for Neon Live Avatar (Gemini 4 Live API + Pluggable Avatar Engines).
 *
 * Intentionally dependency-free so both NodeNext ESM (`server/`) and Vite (`client/`)
 * can import it cleanly.
 */

export const DEFAULT_SERVER_PORT = 3001;
export const DEFAULT_CLIENT_PORT = 5173;

export const INPUT_SAMPLE_RATE = 16000;
export const OUTPUT_SAMPLE_RATE = 24000;

export const VOICE_CLONE_SAMPLE_RATE = 24000;
export const VOICE_CLONE_CHANNELS = 1;
export const VOICE_CLONE_BITS_PER_SAMPLE = 16;

/**
 * Official verbatim English verbal consent statement required by Google's
 * Gemini API Voices (`POST /v1beta/voices`) replication verification pipeline.
 */
export const GOOGLE_VOICE_CONSENT_PHRASE =
  'I am the owner of this voice and I consent to Google using this voice to create a synthetic voice model.';

export type ThinkingLevel = 'minimal' | 'low' | 'medium' | 'high';

export const AVAILABLE_THINKING_LEVELS: readonly ThinkingLevel[] = [
  'minimal',
  'low',
  'medium',
  'high',
] as const;

export type VoiceMode = 'voice-sample' | 'preset-voice';

export type AvatarEngine = 'local-webgl' | 'google-live-avatar' | 'anam';

export const AVAILABLE_AVATAR_ENGINES: readonly AvatarEngine[] = [
  'local-webgl',
  'google-live-avatar',
  'anam',
] as const;

export type GoogleAvatarMode = 'custom-photo' | 'prebuilt';

export type SessionState =
  | 'idle'
  | 'connecting'
  | 'listening'
  | 'thinking'
  | 'speaking'
  | 'error';

export interface VoiceOption {
  id: string;
  label: string;
  description: string;
}

export interface PersonaFocusArea {
  title: string;
  description: string;
  tags: string[];
}

export interface PersonaMetric {
  value: string;
  label: string;
}

export interface WavFormatInfo {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  audioFormat: number;
  durationSec: number;
  isGeminiVoiceCloneCompatible: boolean;
}

export interface LocalWebglEngineStatus {
  configured: true;
  note: string;
}

export interface GoogleLiveAvatarEngineStatus {
  configured: boolean;
  useVertexAi: boolean;
  mode: GoogleAvatarMode;
  model: string;
  projectId?: string;
  location?: string;
  defaultAvatarName: string;
  availablePrebuiltAvatars: string[];
  note: string;
}

export interface AnamEngineStatus {
  configured: boolean;
  hasApiKey: boolean;
  hasAvatarId: boolean;
  avatarId?: string;
  avatarModel: string;
  note: string;
}

export interface EngineCapabilitiesMap {
  'local-webgl': LocalWebglEngineStatus;
  'google-live-avatar': GoogleLiveAvatarEngineStatus;
  anam: AnamEngineStatus;
}

/* -------------------------------------------------------------------------- */
/* REST API Contracts (/api/*)                                                */
/* -------------------------------------------------------------------------- */

export interface SpendGuardSnapshot {
  dateUtc: string;
  killSwitchEnabled: boolean;
  totalSessionsToday: number;
  dailySessionCap: number;
  anamTokensToday: number;
  dailyAnamSessionCap: number;
  dailyPerIpSessionCap: number;
  maxSessionDurationSec: number;
  sessionIdleTimeoutSec: number;
  firestoreBacked: boolean;
}

export interface HealthResponse {
  ok: boolean;
  publicVisitorMode: boolean;
  geminiConfigured: boolean;
  spendGuard?: SpendGuardSnapshot;
  model: string;
  avatarEngine: AvatarEngine;
  engines: EngineCapabilitiesMap;
  voiceId: string;
  voiceMode: VoiceMode;
  voiceModeNote?: string;
  hasVoiceSample: boolean;
  voiceSampleFilename?: string | null;
  hasConsentClip: boolean;
  consentClipFilename?: string | null;
  voiceReplicationReady: boolean;
  replicatedVoiceId?: string | null;
  voiceEnrollmentError?: string | null;
  consentPhrase: string;
  thinkingLevel: ThinkingLevel;
  knowledgeSource: string;
  personaName: string;
}

export interface PersonaResponse {
  publicVisitorMode: boolean;
  name: string;
  role: string;
  location: string;
  tagline: string;
  bioSummary: string;
  focusAreas: PersonaFocusArea[];
  metrics: PersonaMetric[];
  knowledgeSource: string;
  factCount: number;
  avatarUrl: string;
  isCustomAvatar?: boolean;
  avatarEngine: AvatarEngine;
  engines: EngineCapabilitiesMap;
  voiceId: string;
  voiceMode: VoiceMode;
  voiceModeNote?: string;
  hasVoiceSample: boolean;
  voiceSampleFilename?: string | null;
  voiceSampleWav?: WavFormatInfo | null;
  hasConsentClip: boolean;
  consentClipFilename?: string | null;
  consentClipWav?: WavFormatInfo | null;
  voiceReplicationReady: boolean;
  replicatedVoiceId?: string | null;
  voiceEnrollmentError?: string | null;
  consentPhrase: string;
  availableVoices: VoiceOption[];
  thinkingLevel: ThinkingLevel;
}

export interface AvatarUploadResponse {
  ok: true;
  avatarUrl: string;
  isCustomAvatar?: boolean;
}

export interface AvatarResetResponse {
  ok: true;
  avatarUrl: string;
  isCustomAvatar: false;
}

export interface VoiceUploadResponse {
  ok: true;
  hasVoiceSample: true;
  filename: string;
  wavInfo?: WavFormatInfo | null;
  hasConsentClip: boolean;
  voiceReplicationReady: boolean;
  replicatedVoiceId?: string | null;
  voiceEnrollmentError?: string | null;
  voiceMode: VoiceMode;
  voiceModeNote?: string;
}

export interface VoiceResetResponse {
  ok: true;
  hasVoiceSample: false;
  hasConsentClip: boolean;
  voiceReplicationReady: boolean;
  replicatedVoiceId?: string | null;
  voiceEnrollmentError?: string | null;
  voiceId: string;
  voiceMode: VoiceMode;
  voiceModeNote?: string;
}

export interface ConsentUploadResponse {
  ok: true;
  hasConsentClip: true;
  filename: string;
  wavInfo: WavFormatInfo;
  voiceReplicationReady: boolean;
  replicatedVoiceId?: string | null;
  voiceEnrollmentError?: string | null;
  voiceMode: VoiceMode;
  voiceModeNote?: string;
}

export interface ConsentResetResponse {
  ok: true;
  hasConsentClip: false;
  voiceReplicationReady: boolean;
  replicatedVoiceId?: string | null;
  voiceEnrollmentError?: string | null;
  voiceId: string;
  voiceMode: VoiceMode;
  voiceModeNote?: string;
}

export interface VoiceEnrollResponse {
  ok: boolean;
  voiceReplicationReady: boolean;
  replicatedVoiceId: string | null;
  voiceEnrollmentError: string | null;
  voiceId: string;
  voiceMode: VoiceMode;
  voiceModeNote?: string;
}

export interface VoiceResetAllResponse {
  ok: true;
  hasVoiceSample: false;
  hasConsentClip: false;
  voiceReplicationReady: false;
  replicatedVoiceId: null;
  voiceEnrollmentError: null;
  voiceId: string;
  voiceMode: VoiceMode;
  voiceModeNote?: string;
}

export interface VoiceTestSampleResponse {
  ok: boolean;
  model: string;
  voiceId: string;
  voiceMode: VoiceMode;
  sampleF0Hz: number | null;
  outputF0Hz: number | null;
  pitchMatch: boolean;
  audioBase64Wav: string;
  durationSec: number;
  transcript: string;
  warning?: string | null;
}

export interface AnamSessionTokenRequest {
  avatarId?: string;
  avatarModel?: string;
}

export interface AnamSessionTokenResponse {
  ok: true;
  sessionToken: string;
  avatarId: string;
  avatarModel: string;
  audioSampleRate: typeof OUTPUT_SAMPLE_RATE;
}

export interface ApiErrorResponse {
  ok: false;
  code: string;
  message: string;
}

/* -------------------------------------------------------------------------- */
/* WebSocket Contracts (ws://localhost:3001/ws/live)                          */
/* -------------------------------------------------------------------------- */

export interface SessionStartConfig {
  voiceId?: string;
  thinkingLevel?: ThinkingLevel;
  useVoiceSample?: boolean;
  avatarEngine?: AvatarEngine;
  googleAvatarMode?: GoogleAvatarMode;
  googleAvatarName?: string;
  autoGreet?: boolean;
}

/**
 * Client -> Server JSON control frames.
 * Binary frames on `/ws/live` carry raw 16-bit signed LE PCM mono @ 16000 Hz
 * (`audio/pcm;rate=16000`).
 */
export type ClientMessage =
  | { type: 'session.start'; config?: SessionStartConfig }
  | { type: 'session.stop' }
  | { type: 'client.interrupt' }
  | { type: 'text.turn'; text: string };

/**
 * Server -> Client JSON event frames.
 * Binary frames on `/ws/live` carry raw 16-bit signed LE PCM mono @ 24000 Hz
 * directly from the Gemini Live API audio output stream.
 */
export type ServerMessage =
  | {
      type: 'session.ready';
      model: string;
      avatarEngine: AvatarEngine;
      googleAvatarMode?: GoogleAvatarMode;
      googleAvatarName?: string;
      voiceId: string;
      voiceMode: VoiceMode;
      voiceModeNote?: string;
      voiceConsentVerified?: boolean;
      thinkingLevel: ThinkingLevel;
      outputSampleRate: typeof OUTPUT_SAMPLE_RATE;
    }
  | {
      type: 'state';
      state: SessionState;
    }
  | {
      type: 'transcript.input';
      text: string;
      finished: boolean;
    }
  | {
      type: 'transcript.output';
      text: string;
      finished: boolean;
    }
  | {
      type: 'video.chunk';
      mimeType: string;
      data: string;
      timestampMs?: number;
    }
  | {
      type: 'interrupted';
      reason: 'barge-in' | 'client';
    }
  | {
      type: 'turn.complete';
    }
  | {
      type: 'metrics';
      ttfbMs?: number;
      model: string;
    }
  | {
      type: 'error';
      code: string;
      message: string;
    };
