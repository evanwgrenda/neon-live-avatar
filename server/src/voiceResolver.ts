import type { SpeechConfig } from '@google/genai';
import type { AvatarEngine, VoiceMode, WavFormatInfo } from '../../shared/protocol.js';
import {
  AVAILABLE_VOICES,
  DEFAULT_GEMINI_VOICE_ID,
  isReplicatedVoiceIdentifier,
  type ServerConfig,
} from './config.js';
import type { MediaStore } from './mediaStore.js';
import { describeWavMismatch } from './wavUtils.js';

const CANONICAL_PRESET_VOICES = new Map<string, string>(
  AVAILABLE_VOICES.map((voice) => [voice.id.toLowerCase(), voice.id])
);

/**
 * Strictly validates a requested preset voice against known Gemini Live preset voices.
 * Rejects stale/invalid strings such as `"replicated:voice.wav"` or unknown IDs so
 * `prebuiltVoiceConfig.voiceName` NEVER triggers Gemini 4 Live's ~200 Hz female default fallback.
 */
export function sanitizePresetVoiceId(
  requested: string | undefined,
  fallback: string = DEFAULT_GEMINI_VOICE_ID
): string {
  const normalizedRequested = (requested ?? '').trim().toLowerCase();
  const matchedRequested = CANONICAL_PRESET_VOICES.get(normalizedRequested);
  if (matchedRequested) {
    return matchedRequested;
  }
  const normalizedFallback = fallback.trim().toLowerCase();
  return CANONICAL_PRESET_VOICES.get(normalizedFallback) ?? DEFAULT_GEMINI_VOICE_ID;
}

export interface ResolvedVoiceSelection {
  voiceId: string;
  voiceMode: VoiceMode;
  voiceModeNote: string;
  hasVoiceSample: boolean;
  voiceSampleFilename: string | null;
  voiceSampleWav: WavFormatInfo | null;
  hasConsentClip: boolean;
  consentClipFilename: string | null;
  consentClipWav: WavFormatInfo | null;
  voiceReplicationReady: boolean;
  replicatedVoiceId: string | null;
  useHybridClonedTts: boolean;
  voiceEnrollmentError: string | null;
  usedCachedConsentSignature: boolean;
  speechConfig: SpeechConfig;
}

/**
 * Resolves the active Gemini Live voice configuration transparently without mocking.
 *
 * IMPORTANT: `gemini-4-live` silently ignores inline `replicatedVoiceConfig` and falls
 * back to its ~200 Hz default female voice. To prevent that silent fallback forever,
 * this resolver ONLY activates replicated voice mode when a verified `voice_...` /
 * `voicekey_...` identifier exists (enrolled via `POST /v1beta/voices` or provided in
 * `GEMINI_REPLICATED_VOICE_ID`), passed via `speechConfig.voiceConfig.voice`.
 *
 * Whenever no verified replicated voice ID exists yet, it ALWAYS sends an explicit
 * `prebuiltVoiceConfig` (defaulting to `Charon`, 139.5 Hz male baritone) so the Live
 * session NEVER falls back to an unset/default female voice.
 */
export function resolveVoiceConfig(
  config: ServerConfig,
  mediaStore: MediaStore,
  override?: {
    voiceId?: string;
    useVoiceSample?: boolean;
    avatarEngine?: AvatarEngine;
  }
): ResolvedVoiceSelection {
  const sample = mediaStore.getActiveVoiceSample();
  const consent = mediaStore.getActiveConsentClip();

  const hasVoiceSample = sample !== null;
  const voiceSampleFilename = sample?.filename ?? null;
  const voiceSampleWav = sample?.wavInfo ?? null;

  const hasConsentClip = consent !== null;
  const consentClipFilename = consent?.filename ?? null;
  const consentClipWav = consent?.wavInfo ?? null;

  const requestedVoiceId = override?.voiceId?.trim() || config.geminiVoiceId;
  const allowVoiceSample = override?.useVoiceSample !== false;
  const isVertexAvatarSession =
    override?.avatarEngine === 'google-live-avatar' && config.googleLiveAvatarUseVertex;

  const enrolledVoiceId = mediaStore.getEnrolledVoiceId();
  const enrollmentError = mediaStore.getVoiceEnrollmentError();

  const verifiedReplicatedId = isReplicatedVoiceIdentifier(requestedVoiceId)
    ? requestedVoiceId
    : config.geminiReplicatedVoiceId && isReplicatedVoiceIdentifier(config.geminiReplicatedVoiceId)
      ? config.geminiReplicatedVoiceId
      : enrolledVoiceId ?? '';

  const voiceReplicationReady = Boolean(verifiedReplicatedId);

  // Path 1: Verified Gemini Voices API replicated voice ID (`voice_...` / `voicekey_...`).
  // On Paid Tier 1/2, `gemini-4-live` rejects `voice_...` with 1008 ("requires Paid Quota Tier 3"),
  // while streaming `gemini-3.8-flash-lite-tts` synthesizes `voice_...` at ~750ms TTFB matching Evan's F0.
  // So we connect `gemini-4-live` safely with validated male preset `Charon` (muted server-side) for
  // real-time VAD, barge-in, and intelligence, and stream Evan's cloned voice via `clonedTtsStream`.
  const safeLivePreset = sanitizePresetVoiceId(undefined, config.geminiVoiceId);
  if (allowVoiceSample && verifiedReplicatedId && !isVertexAvatarSession) {
    return {
      voiceId: verifiedReplicatedId,
      voiceMode: 'voice-sample',
      voiceModeNote: `Cloned voice active via ${config.geminiLiveModel} + streaming ${config.geminiClonedTtsModel}.`,
      hasVoiceSample,
      voiceSampleFilename,
      voiceSampleWav,
      hasConsentClip,
      consentClipFilename,
      consentClipWav,
      voiceReplicationReady: true,
      replicatedVoiceId: verifiedReplicatedId,
      useHybridClonedTts: true,
      voiceEnrollmentError: null,
      usedCachedConsentSignature: true,
      speechConfig: {
        voiceConfig: {
          prebuiltVoiceConfig: {
            voiceName: safeLivePreset,
          },
        },
      },
    };
  }

  // Path 2: Explicit native Gemini Live preset voice (strictly validated — NEVER allows invalid names like "replicated:voice.wav" that trigger the 200 Hz female default)
  const presetVoiceId = sanitizePresetVoiceId(requestedVoiceId, config.geminiVoiceId);

  const inlinePairCompatible = Boolean(
    sample?.wavInfo?.isGeminiVoiceCloneCompatible &&
      consent?.wavInfo?.isGeminiVoiceCloneCompatible
  );

  let voiceModeNote = `Using native Gemini 4 Live voice "${presetVoiceId}".`;

  if (isVertexAvatarSession && verifiedReplicatedId) {
    voiceModeNote = `Google Cloud Vertex AI Live Avatars do not accept Gemini Developer API voice IDs — using native Gemini voice "${presetVoiceId}" for this engine.`;
  } else if (!allowVoiceSample && verifiedReplicatedId) {
    voiceModeNote = `Cloned voice "${verifiedReplicatedId}" is verified and ready — using native Gemini voice "${presetVoiceId}" while cloned voice is toggled off.`;
  } else if (enrollmentError) {
    voiceModeNote = `Voice verification failed (${enrollmentError}) — using native Gemini 4 Live voice "${presetVoiceId}" until consent is verified.`;
  } else if (hasVoiceSample && !sample?.wavInfo?.isGeminiVoiceCloneCompatible) {
    voiceModeNote = `Reference clip "${voiceSampleFilename}" saved, but ${describeWavMismatch(
      sample?.wavInfo ?? null,
      'voice sample'
    )} Using native Gemini voice "${presetVoiceId}".`;
  } else if (inlinePairCompatible) {
    voiceModeNote = `Voice sample and consent clip uploaded — verify consent with Gemini Voices API to activate cloned voice. Using "${presetVoiceId}" meanwhile.`;
  } else if (hasVoiceSample && !hasConsentClip) {
    voiceModeNote = `Voice sample "${voiceSampleFilename}" (24kHz mono WAV) saved! Record the Gemini API consent phrase to verify and mint your cloned voice ID — using "${presetVoiceId}" meanwhile.`;
  } else if (!hasVoiceSample && hasConsentClip) {
    voiceModeNote = `Verbal consent clip "${consentClipFilename}" saved! Record or upload a 10–30s 24kHz mono WAV voice sample to enroll your cloned voice — using "${presetVoiceId}" meanwhile.`;
  }

  return {
    voiceId: presetVoiceId,
    voiceMode: 'preset-voice',
    voiceModeNote,
    hasVoiceSample,
    voiceSampleFilename,
    voiceSampleWav,
    hasConsentClip,
    consentClipFilename,
    consentClipWav,
    voiceReplicationReady,
    replicatedVoiceId: verifiedReplicatedId || null,
    useHybridClonedTts: false,
    voiceEnrollmentError: verifiedReplicatedId ? null : enrollmentError,
    usedCachedConsentSignature: false,
    speechConfig: {
      voiceConfig: {
        prebuiltVoiceConfig: {
          voiceName: presetVoiceId,
        },
      },
    },
  };
}
