/**
 * Shared REST & WebSocket protocol contract between `server/` and `client/`
 * for Neon Live Avatar (Gemini 4 Live API).
 *
 * Intentionally dependency-free so both NodeNext ESM (`server/`) and Vite (`client/`)
 * can import it cleanly.
 */

export const DEFAULT_SERVER_PORT = 3001;
export const DEFAULT_CLIENT_PORT = 5173;

export const INPUT_SAMPLE_RATE = 16000;
export const OUTPUT_SAMPLE_RATE = 24000;

export type ThinkingLevel = 'minimal' | 'low' | 'medium' | 'high';

export const AVAILABLE_THINKING_LEVELS: readonly ThinkingLevel[] = [
  'minimal',
  'low',
  'medium',
  'high',
] as const;

export type VoiceMode = 'voice-sample' | 'preset-voice';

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

/* -------------------------------------------------------------------------- */
/* REST API Contracts (/api/*)                                                */
/* -------------------------------------------------------------------------- */

export interface HealthResponse {
  ok: boolean;
  geminiConfigured: boolean;
  model: string;
  voiceId: string;
  voiceMode: VoiceMode;
  voiceModeNote?: string;
  hasVoiceSample: boolean;
  voiceSampleFilename?: string | null;
  thinkingLevel: ThinkingLevel;
  knowledgeSource: string;
  personaName: string;
}

export interface PersonaResponse {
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
  voiceId: string;
  voiceMode: VoiceMode;
  voiceModeNote?: string;
  hasVoiceSample: boolean;
  voiceSampleFilename?: string | null;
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
  voiceMode: VoiceMode;
  voiceModeNote?: string;
}

export interface VoiceResetResponse {
  ok: true;
  hasVoiceSample: false;
  voiceId: string;
  voiceMode: VoiceMode;
  voiceModeNote?: string;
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
      voiceId: string;
      voiceMode: VoiceMode;
      voiceModeNote?: string;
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
