import fs from 'node:fs';
import type { SpeechConfig } from '@google/genai';
import type { AvatarEngine, VoiceMode, WavFormatInfo } from '../../shared/protocol.js';
import { isReplicatedVoiceIdentifier, type ServerConfig } from './config.js';
import type { MediaStore } from './mediaStore.js';
import { describeWavMismatch } from './wavUtils.js';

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
  usedCachedConsentSignature: boolean;
  speechConfig: SpeechConfig;
}

/**
 * Resolves the active Gemini Live voice configuration transparently without mocking.
 *
 * Supported real paths:
 * 1. Verified Tier-3 Gemini replicated voice ID (`voice_...` / `voicekey_...`)
 *    via `GEMINI_REPLICATED_VOICE_ID` or requested `voiceId`.
 * 2. Inline 24kHz 16-bit LE mono WAV reference clip (`server/uploads/voice.wav` or `VOICE_SAMPLE_PATH`)
 *    + matching 24kHz 16-bit LE mono WAV verbal consent clip (`server/uploads/consent.wav` or
 *    `VOICE_CONSENT_PATH`) wired directly into `@google/genai`'s `VoiceConfig.replicatedVoiceConfig`
 *    (automatically reusing cached `voiceConsentSignature` when available).
 * 3. Native Gemini Live preset voice (`Charon`, `Puck`, `Orus`, `Fenrir`, `Kore`, `Aoede`, `Zephyr`)
 *    via `VoiceConfig.prebuiltVoiceConfig`.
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

  const explicitReplicatedId = isReplicatedVoiceIdentifier(requestedVoiceId)
    ? requestedVoiceId
    : config.geminiReplicatedVoiceId && isReplicatedVoiceIdentifier(config.geminiReplicatedVoiceId)
      ? config.geminiReplicatedVoiceId
      : '';

  const inlinePairReady = Boolean(
    sample?.wavInfo?.isGeminiVoiceCloneCompatible &&
      consent?.wavInfo?.isGeminiVoiceCloneCompatible
  );
  const voiceReplicationReady = Boolean(explicitReplicatedId || inlinePairReady);

  // Path 1: Verified Gemini Tier-3 replicated voice identifier
  if (allowVoiceSample && explicitReplicatedId) {
    return {
      voiceId: explicitReplicatedId,
      voiceMode: 'voice-sample',
      voiceModeNote: 'Using verified Gemini Live replicated voice profile ID.',
      hasVoiceSample,
      voiceSampleFilename,
      voiceSampleWav,
      hasConsentClip,
      consentClipFilename,
      consentClipWav,
      voiceReplicationReady: true,
      usedCachedConsentSignature: false,
      speechConfig: {
        voiceConfig: {
          voice: explicitReplicatedId,
        },
      },
    };
  }

  // Path 2: Inline Gemini 4 Live ReplicatedVoiceConfig (24kHz 16-bit LE mono WAV sample + consent)
  if (allowVoiceSample && inlinePairReady && sample && consent && !isVertexAvatarSession) {
    const sampleBuf = fs.readFileSync(sample.filePath);
    const cachedSig = mediaStore.getCachedConsentSignature();

    if (cachedSig) {
      return {
        voiceId: `replicated:${sample.filename}`,
        voiceMode: 'voice-sample',
        voiceModeNote:
          'Native Gemini 4 Live voice replication active (24kHz WAV sample + cached consent signature).',
        hasVoiceSample: true,
        voiceSampleFilename,
        voiceSampleWav,
        hasConsentClip: true,
        consentClipFilename,
        consentClipWav,
        voiceReplicationReady: true,
        usedCachedConsentSignature: true,
        speechConfig: {
          voiceConfig: {
            replicatedVoiceConfig: {
              mimeType: 'audio/wav',
              voiceSampleAudio: sampleBuf.toString('base64'),
              voiceConsentSignature: { signature: cachedSig },
            },
          },
        },
      };
    }

    const consentBuf = fs.readFileSync(consent.filePath);
    return {
      voiceId: `replicated:${sample.filename}`,
      voiceMode: 'voice-sample',
      voiceModeNote:
        'Native Gemini 4 Live voice replication armed (24kHz 16-bit mono WAV voice sample + verbal consent clip).',
      hasVoiceSample: true,
      voiceSampleFilename,
      voiceSampleWav,
      hasConsentClip: true,
      consentClipFilename,
      consentClipWav,
      voiceReplicationReady: true,
      usedCachedConsentSignature: false,
      speechConfig: {
        voiceConfig: {
          replicatedVoiceConfig: {
            mimeType: 'audio/wav',
            voiceSampleAudio: sampleBuf.toString('base64'),
            consentAudio: consentBuf.toString('base64'),
          },
        },
      },
    };
  }

  // Path 3: Native Gemini Live preset voice with transparent explanation
  const presetVoiceId = isReplicatedVoiceIdentifier(requestedVoiceId)
    ? config.geminiVoiceId
    : requestedVoiceId;

  let voiceModeNote = `Using native Gemini 4 Live voice "${presetVoiceId}".`;

  if (isVertexAvatarSession && inlinePairReady) {
    voiceModeNote = `Google Cloud Vertex AI Live Avatars do not support inline consentAudio — using native Gemini voice "${presetVoiceId}" for this engine.`;
  } else if (hasVoiceSample && !sample?.wavInfo?.isGeminiVoiceCloneCompatible) {
    voiceModeNote = `Reference clip "${voiceSampleFilename}" saved, but ${describeWavMismatch(
      sample?.wavInfo ?? null,
      'voice sample'
    )} Using native Gemini voice "${presetVoiceId}".`;
  } else if (hasVoiceSample && !hasConsentClip) {
    voiceModeNote = `Voice sample "${voiceSampleFilename}" (24kHz mono WAV) saved! Record or upload the matching 24kHz WAV verbal consent clip to arm native voice replication — using "${presetVoiceId}" meanwhile.`;
  } else if (!hasVoiceSample && hasConsentClip) {
    voiceModeNote = `Verbal consent clip "${consentClipFilename}" saved! Record or upload a 10–30s 24kHz mono WAV voice sample to arm native voice replication — using "${presetVoiceId}" meanwhile.`;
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
