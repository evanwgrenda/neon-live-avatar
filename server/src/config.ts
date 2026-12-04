import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import {
  AVAILABLE_AVATAR_ENGINES,
  AVAILABLE_THINKING_LEVELS,
  DEFAULT_SERVER_PORT,
  type AvatarEngine,
  type GoogleAvatarMode,
  type ThinkingLevel,
  type VoiceOption,
} from '../../shared/protocol.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// Works cleanly both under tsx (server/src) and compiled tsc (server/dist/server/src).
const SERVER_DIR = __dirname.includes(`${path.sep}dist${path.sep}`)
  ? path.resolve(__dirname, '..', '..', '..')
  : path.resolve(__dirname, '..');
export const REPO_ROOT = path.resolve(SERVER_DIR, '..');
export const UPLOADS_DIR = path.join(SERVER_DIR, 'uploads');

// Load .env from repo root first, then server/.env as fallback (never overriding real process env).
dotenv.config({ path: path.join(REPO_ROOT, '.env'), quiet: true });
dotenv.config({ path: path.join(SERVER_DIR, '.env'), quiet: true });

export const DEFAULT_GEMINI_LIVE_MODEL = 'gemini-4-live';
export const DEFAULT_GEMINI_CLONED_TTS_MODEL = 'gemini-3.8-flash-lite-tts';
export const DEFAULT_GOOGLE_LIVE_AVATAR_MODEL = 'gemini-4-live';
export const DEFAULT_GOOGLE_LIVE_AVATAR_FALLBACK_MODEL = 'gemini-3.8-live';
export const DEFAULT_GEMINI_VOICE_ID = 'Charon';
export const DEFAULT_THINKING_LEVEL: ThinkingLevel = 'low';
export const DEFAULT_GCP_PROJECT_ID = 'neon-christmas-2026';
export const DEFAULT_GCP_LOCATION = 'us-central1';
export const DEFAULT_GEMINI_API_KEY_SECRET = 'GEMINI_API_KEY';
export const DEFAULT_ANAM_API_KEY_SECRET = 'ANAM_API_KEY';
export const DEFAULT_ANAM_AVATAR_MODEL = 'cara-4';
export const DEFAULT_ANAM_API_BASE_URL = 'https://api.anam.ai';
export const DEFAULT_AVATAR_ENGINE: AvatarEngine = 'local-webgl';
export const DEFAULT_GOOGLE_AVATAR_MODE: GoogleAvatarMode = 'prebuilt';
export const DEFAULT_GOOGLE_AVATAR_NAME = 'Ben';

export const GOOGLE_PREBUILT_AVATARS = ['Ben', 'Clara', 'Marcus', 'Sofia'];

export const DEFAULT_KNOWLEDGE_BASE_PATH =
  '/Users/volpicel/AGY/drops/personal-website/src/data/worldData.ts';
export const FALLBACK_KNOWLEDGE_SNAPSHOT_PATH = path.join(
  REPO_ROOT,
  'knowledge',
  'evan-knowledge.json'
);
export const DEFAULT_PERSONA_DIRECTIVES_PATH = path.join(
  REPO_ROOT,
  'knowledge',
  'persona-directives.md'
);
export const DEFAULT_HEADSHOT_PATH =
  '/Users/volpicel/AGY/drops/personal-website/public/evan.jpg';
export const FALLBACK_HEADSHOT_PATH = path.join(
  REPO_ROOT,
  'knowledge',
  'default-avatar.jpg'
);
export const DEFAULT_MAX_CONCURRENT_SESSIONS = 10;
export const DEFAULT_ANAM_TOKEN_RATE_LIMIT_PER_MIN = 12;
export const DEFAULT_VISITOR_ANAM_TOKEN_RATE_LIMIT_PER_MIN = 3;
export const DEFAULT_VISITOR_DAILY_SESSION_CAP = 50;
export const DEFAULT_VISITOR_DAILY_ANAM_SESSION_CAP = 30;
export const DEFAULT_VISITOR_DAILY_PER_IP_SESSION_CAP = 5;
export const DEFAULT_VISITOR_MAX_SESSION_DURATION_SEC = 180;
export const DEFAULT_VISITOR_SESSION_IDLE_TIMEOUT_SEC = 45;

/**
 * Curated set of expressive native Gemini Live voices.
 * Users can also pass any valid Gemini 4 Live preset voice or Tier-3 replicated voice ID (`voice_...` / `voicekey_...`).
 */
export const AVAILABLE_VOICES: VoiceOption[] = [
  {
    id: 'Charon',
    label: 'Charon',
    description: 'Warm, grounded baritone — great fit for executive tech & builder briefings',
  },
  {
    id: 'Puck',
    label: 'Puck',
    description: 'Upbeat, conversational, high-energy delivery',
  },
  {
    id: 'Orus',
    label: 'Orus',
    description: 'Firm, articulate, measured presentation voice',
  },
  {
    id: 'Fenrir',
    label: 'Fenrir',
    description: 'Excitable, dynamic, expressive cadence',
  },
  {
    id: 'Kore',
    label: 'Kore',
    description: 'Clear, poised, warm mid-register voice',
  },
  {
    id: 'Aoede',
    label: 'Aoede',
    description: 'Breezy, natural, conversational tone',
  },
  {
    id: 'Zephyr',
    label: 'Zephyr',
    description: 'Bright, crisp, fast-paced voice',
  },
];

export interface ServerConfig {
  port: number;
  host: string;
  publicVisitorMode: boolean;
  maxConcurrentSessions: number;
  anamTokenRateLimitPerMin: number;
  dailySessionCap: number;
  dailyAnamSessionCap: number;
  dailyPerIpSessionCap: number;
  maxSessionDurationSec: number;
  sessionIdleTimeoutSec: number;
  killSwitchEnabled: boolean;
  spendGuardFirestoreEnabled: boolean;
  geminiApiKey: string;
  gcpProjectId: string;
  gcpLocation: string;
  geminiApiKeySecret: string;
  gcpSecretManagerEnabled: boolean;
  geminiLiveModel: string;
  geminiClonedTtsModel: string;
  geminiApiVersion: string;
  geminiVoiceId: string;
  geminiReplicatedVoiceId: string;
  thinkingLevel: ThinkingLevel;
  defaultAvatarEngine: AvatarEngine;
  googleLiveAvatarUseVertex: boolean;
  googleLiveAvatarModel: string;
  googleLiveAvatarFallbackModel: string;
  googleLiveAvatarMode: GoogleAvatarMode;
  googleLiveAvatarName: string;
  anamApiKey: string;
  anamApiKeySecret: string;
  anamAvatarId: string;
  anamAvatarModel: string;
  anamApiBaseUrl: string;
  knowledgeBasePath: string;
  personaDirectivesPath: string;
  headshotPath: string;
  voiceSamplePath: string;
  voiceConsentPath: string;
  voiceSampleGcsUri: string;
  voiceConsentGcsUri: string;
  avatarImageGcsUri: string;
  uploadsDir: string;
  corsOrigin: string;
  vadSilenceDurationMs: number;
  vadPrefixPaddingMs: number;
  vadStartSensitivity: 'START_SENSITIVITY_LOW' | 'START_SENSITIVITY_HIGH';
  vadEndSensitivity: 'END_SENSITIVITY_LOW' | 'END_SENSITIVITY_HIGH';
}

export function normalizeThinkingLevel(value: string | undefined): ThinkingLevel {
  const normalized = (value ?? '').trim().toLowerCase();
  if ((AVAILABLE_THINKING_LEVELS as readonly string[]).includes(normalized)) {
    return normalized as ThinkingLevel;
  }
  return DEFAULT_THINKING_LEVEL;
}

export function normalizeAvatarEngine(value: string | undefined): AvatarEngine {
  const normalized = (value ?? '').trim().toLowerCase();
  if ((AVAILABLE_AVATAR_ENGINES as readonly string[]).includes(normalized)) {
    return normalized as AvatarEngine;
  }
  return DEFAULT_AVATAR_ENGINE;
}

export function normalizeGoogleAvatarMode(value: string | undefined): GoogleAvatarMode {
  const normalized = (value ?? '').trim().toLowerCase();
  if (normalized === 'custom-photo') return 'custom-photo';
  if (normalized === 'prebuilt') return 'prebuilt';
  return DEFAULT_GOOGLE_AVATAR_MODE;
}

export function isReplicatedVoiceIdentifier(voiceId: string): boolean {
  const trimmed = voiceId.trim();
  return trimmed.startsWith('voice_') || trimmed.startsWith('voicekey_');
}

function resolveOptionalPath(raw: string | undefined, fallback = ''): string {
  const value = (raw ?? '').trim();
  if (!value) return fallback;
  return path.isAbsolute(value) ? value : path.resolve(REPO_ROOT, value);
}

function parseBooleanFlag(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === '') return fallback;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'false' || normalized === '0' || normalized === 'off' || normalized === 'no') {
    return false;
  }
  if (normalized === 'true' || normalized === '1' || normalized === 'on' || normalized === 'yes') {
    return true;
  }
  return fallback;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const parsedPort = Number.parseInt(env.PORT ?? '', 10);
  const port = Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : DEFAULT_SERVER_PORT;

  const parsedSilence = Number.parseInt(env.VAD_SILENCE_DURATION_MS ?? '', 10);
  const vadSilenceDurationMs =
    Number.isFinite(parsedSilence) && parsedSilence >= 100 ? parsedSilence : 550;

  const parsedPrefix = Number.parseInt(env.VAD_PREFIX_PADDING_MS ?? '', 10);
  const vadPrefixPaddingMs =
    Number.isFinite(parsedPrefix) && parsedPrefix >= 0 ? parsedPrefix : 120;

  const uploadsDir = resolveOptionalPath(env.UPLOADS_DIR, UPLOADS_DIR);
  fs.mkdirSync(uploadsDir, { recursive: true });

  const startSensitivity =
    env.VAD_START_SENSITIVITY === 'START_SENSITIVITY_LOW'
      ? 'START_SENSITIVITY_LOW'
      : 'START_SENSITIVITY_HIGH';
  const endSensitivity =
    env.VAD_END_SENSITIVITY === 'END_SENSITIVITY_LOW'
      ? 'END_SENSITIVITY_LOW'
      : 'END_SENSITIVITY_HIGH';

  const gcpSecretManagerEnabled = parseBooleanFlag(env.GCP_SECRET_MANAGER_ENABLED, true);
  const googleLiveAvatarUseVertex = parseBooleanFlag(env.GOOGLE_LIVE_AVATAR_USE_VERTEX, true);
  const publicVisitorMode = parseBooleanFlag(env.PUBLIC_VISITOR_MODE, false);

  const parseNonNegativeInt = (raw: string | undefined, fallback: number): number => {
    if (raw === undefined || raw.trim() === '') return fallback;
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
  };

  const parsedMaxSessions = Number.parseInt(
    env.MAX_CONCURRENT_SESSIONS ?? env.MAX_ACTIVE_SESSIONS ?? '',
    10
  );
  const maxConcurrentSessions =
    Number.isFinite(parsedMaxSessions) && parsedMaxSessions > 0
      ? parsedMaxSessions
      : DEFAULT_MAX_CONCURRENT_SESSIONS;

  const parsedRateLimit = Number.parseInt(env.ANAM_TOKEN_RATE_LIMIT_PER_MIN ?? '', 10);
  const anamTokenRateLimitPerMin =
    Number.isFinite(parsedRateLimit) && parsedRateLimit > 0
      ? parsedRateLimit
      : publicVisitorMode
        ? DEFAULT_VISITOR_ANAM_TOKEN_RATE_LIMIT_PER_MIN
        : DEFAULT_ANAM_TOKEN_RATE_LIMIT_PER_MIN;

  const dailySessionCap = parseNonNegativeInt(
    env.DAILY_SESSION_CAP,
    publicVisitorMode ? DEFAULT_VISITOR_DAILY_SESSION_CAP : 0
  );
  const dailyAnamSessionCap = parseNonNegativeInt(
    env.DAILY_ANAM_SESSION_CAP,
    publicVisitorMode ? DEFAULT_VISITOR_DAILY_ANAM_SESSION_CAP : 0
  );
  const dailyPerIpSessionCap = parseNonNegativeInt(
    env.DAILY_PER_IP_SESSION_CAP,
    publicVisitorMode ? DEFAULT_VISITOR_DAILY_PER_IP_SESSION_CAP : 0
  );
  const maxSessionDurationSec = parseNonNegativeInt(
    env.MAX_SESSION_DURATION_SEC,
    publicVisitorMode ? DEFAULT_VISITOR_MAX_SESSION_DURATION_SEC : 0
  );
  const sessionIdleTimeoutSec = parseNonNegativeInt(
    env.SESSION_IDLE_TIMEOUT_SEC,
    publicVisitorMode ? DEFAULT_VISITOR_SESSION_IDLE_TIMEOUT_SEC : 0
  );
  const killSwitchEnabled = parseBooleanFlag(env.LIVE_AVATAR_KILL_SWITCH, false);
  const spendGuardFirestoreEnabled = parseBooleanFlag(
    env.SPEND_GUARD_FIRESTORE_ENABLED,
    publicVisitorMode && Boolean(env.K_SERVICE)
  );

  const defaultHost =
    env.K_SERVICE || env.NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1';

  const defaultKnowledgePath = fs.existsSync(DEFAULT_KNOWLEDGE_BASE_PATH)
    ? DEFAULT_KNOWLEDGE_BASE_PATH
    : FALLBACK_KNOWLEDGE_SNAPSHOT_PATH;
  const defaultHeadshot = fs.existsSync(DEFAULT_HEADSHOT_PATH)
    ? DEFAULT_HEADSHOT_PATH
    : FALLBACK_HEADSHOT_PATH;

  const rawDirectives = env.PERSONA_DIRECTIVES_PATH?.trim();
  const personaDirectivesPath =
    rawDirectives && ['none', 'off', 'false'].includes(rawDirectives.toLowerCase())
      ? ''
      : resolveOptionalPath(rawDirectives, DEFAULT_PERSONA_DIRECTIVES_PATH);

  const rawFallbackModel = env.GOOGLE_LIVE_AVATAR_FALLBACK_MODEL?.trim();
  const googleLiveAvatarFallbackModel =
    rawFallbackModel && ['none', 'off', 'false'].includes(rawFallbackModel.toLowerCase())
      ? ''
      : rawFallbackModel || DEFAULT_GOOGLE_LIVE_AVATAR_FALLBACK_MODEL;

  return {
    port,
    host: env.HOST?.trim() || defaultHost,
    publicVisitorMode,
    maxConcurrentSessions,
    anamTokenRateLimitPerMin,
    dailySessionCap,
    dailyAnamSessionCap,
    dailyPerIpSessionCap,
    maxSessionDurationSec,
    sessionIdleTimeoutSec,
    killSwitchEnabled,
    spendGuardFirestoreEnabled,
    geminiApiKey: (env.GEMINI_API_KEY ?? env.GOOGLE_API_KEY ?? '').trim(),
    gcpProjectId: env.GCP_PROJECT_ID?.trim() || DEFAULT_GCP_PROJECT_ID,
    gcpLocation: env.GCP_LOCATION?.trim() || DEFAULT_GCP_LOCATION,
    geminiApiKeySecret: env.GEMINI_API_KEY_SECRET?.trim() || DEFAULT_GEMINI_API_KEY_SECRET,
    gcpSecretManagerEnabled,
    geminiLiveModel: env.GEMINI_LIVE_MODEL?.trim() || DEFAULT_GEMINI_LIVE_MODEL,
    geminiClonedTtsModel: env.GEMINI_CLONED_TTS_MODEL?.trim() || DEFAULT_GEMINI_CLONED_TTS_MODEL,
    geminiApiVersion: env.GEMINI_API_VERSION?.trim() || 'v1beta',
    geminiVoiceId: env.GEMINI_VOICE_ID?.trim() || DEFAULT_GEMINI_VOICE_ID,
    geminiReplicatedVoiceId: env.GEMINI_REPLICATED_VOICE_ID?.trim() || '',
    thinkingLevel: normalizeThinkingLevel(env.GEMINI_THINKING_LEVEL),
    defaultAvatarEngine: normalizeAvatarEngine(env.AVATAR_ENGINE),
    googleLiveAvatarUseVertex,
    googleLiveAvatarModel:
      env.GOOGLE_LIVE_AVATAR_MODEL?.trim() || DEFAULT_GOOGLE_LIVE_AVATAR_MODEL,
    googleLiveAvatarFallbackModel,
    googleLiveAvatarMode: normalizeGoogleAvatarMode(env.GOOGLE_LIVE_AVATAR_MODE),
    googleLiveAvatarName: env.GOOGLE_LIVE_AVATAR_NAME?.trim() || DEFAULT_GOOGLE_AVATAR_NAME,
    anamApiKey: env.ANAM_API_KEY?.trim() || '',
    anamApiKeySecret: env.ANAM_API_KEY_SECRET?.trim() || DEFAULT_ANAM_API_KEY_SECRET,
    anamAvatarId: env.ANAM_AVATAR_ID?.trim() || '',
    anamAvatarModel: env.ANAM_AVATAR_MODEL?.trim() || DEFAULT_ANAM_AVATAR_MODEL,
    anamApiBaseUrl: env.ANAM_API_BASE_URL?.trim() || DEFAULT_ANAM_API_BASE_URL,
    knowledgeBasePath: resolveOptionalPath(env.KNOWLEDGE_BASE_PATH, defaultKnowledgePath),
    personaDirectivesPath,
    headshotPath: resolveOptionalPath(env.HEADSHOT_PATH, defaultHeadshot),
    voiceSamplePath: resolveOptionalPath(env.VOICE_SAMPLE_PATH, ''),
    voiceConsentPath: resolveOptionalPath(env.VOICE_CONSENT_PATH, ''),
    voiceSampleGcsUri: env.VOICE_SAMPLE_GCS_URI?.trim() || '',
    voiceConsentGcsUri: env.VOICE_CONSENT_GCS_URI?.trim() || '',
    avatarImageGcsUri: env.AVATAR_IMAGE_GCS_URI?.trim() || '',
    uploadsDir,
    corsOrigin: env.CORS_ORIGIN?.trim() || '*',
    vadSilenceDurationMs,
    vadPrefixPaddingMs,
    vadStartSensitivity: startSensitivity,
    vadEndSensitivity: endSensitivity,
  };
}
