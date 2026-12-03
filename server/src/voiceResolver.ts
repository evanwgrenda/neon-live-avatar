import fs from 'node:fs';
import type { SpeechConfig } from '@google/genai';
import type { VoiceMode } from '../../shared/protocol.js';
import { isReplicatedVoiceIdentifier, type ServerConfig } from './config.js';
import { detectAudioFormat, type MediaStore } from './mediaStore.js';

export interface ResolvedVoiceSelection {
  voiceId: string;
  voiceMode: VoiceMode;
  voiceModeNote: string;
  hasVoiceSample: boolean;
  voiceSampleFilename: string | null;
  speechConfig: SpeechConfig;
}

/**
 * Resolves the active Gemini 4 Live voice configuration transparently without mocking.
 *
 * Supported real paths:
 * 1. Verified Tier-3 Gemini replicated voice ID (`voice_...` / `voicekey_...` / `voices/...`)
 *    via `GEMINI_REPLICATED_VOICE_ID` or requested `voiceId`.
 * 2. Inline WAV reference clip + WAV consent clip (`VOICE_SAMPLE_PATH` + `VOICE_CONSENT_PATH`)
 *    wired directly into `@google/genai`'s `VoiceConfig.replicatedVoiceConfig`.
 * 3. Native Gemini 4 Live preset voice (`Charon`, `Puck`, `Orus`, `Fenrir`, `Kore`, `Aoede`, `Zephyr`)
 *    via `VoiceConfig.prebuiltVoiceConfig`.
 */
export function resolveVoiceConfig(
  config: ServerConfig,
  mediaStore: MediaStore,
  override?: { voiceId?: string; useVoiceSample?: boolean }
): ResolvedVoiceSelection {
  const sample = mediaStore.getActiveVoiceSample();
  const hasVoiceSample = sample !== null;
  const voiceSampleFilename = sample?.filename ?? null;
  const requestedVoiceId = override?.voiceId?.trim() || config.geminiVoiceId;
  const allowVoiceSample = override?.useVoiceSample !== false;

  // Path 1: Verified Gemini 4 Live replicated voice identifier (Tier-3 Voices API)
  const explicitReplicatedId = isReplicatedVoiceIdentifier(requestedVoiceId)
    ? requestedVoiceId
    : config.geminiReplicatedVoiceId && isReplicatedVoiceIdentifier(config.geminiReplicatedVoiceId)
      ? config.geminiReplicatedVoiceId
      : '';

  if (allowVoiceSample && explicitReplicatedId) {
    return {
      voiceId: explicitReplicatedId,
      voiceMode: 'voice-sample',
      voiceModeNote: 'Using verified Gemini 4 Live replicated voice profile.',
      hasVoiceSample,
      voiceSampleFilename,
      speechConfig: {
        voiceConfig: {
          voice: explicitReplicatedId,
        },
      },
    };
  }

  // Path 2: Inline Gemini 4 Live ReplicatedVoiceConfig when BOTH WAV sample and WAV consent clip exist
  if (
    allowVoiceSample &&
    sample &&
    sample.mime === 'audio/wav' &&
    config.voiceConsentPath &&
    fs.existsSync(config.voiceConsentPath)
  ) {
    const sampleBuf = fs.readFileSync(sample.filePath);
    const consentBuf = fs.readFileSync(config.voiceConsentPath);
    const sampleFmt = detectAudioFormat(sampleBuf);
    const consentFmt = detectAudioFormat(consentBuf);
    if (sampleFmt?.ext === 'wav' && consentFmt?.ext === 'wav') {
      return {
        voiceId: `replicated:${sample.filename}`,
        voiceMode: 'voice-sample',
        voiceModeNote:
          'Using inline WAV voice reference + consent recording with Gemini 4 Live ReplicatedVoiceConfig.',
        hasVoiceSample: true,
        voiceSampleFilename,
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
  }

  // Path 3: Native Gemini 4 Live preset voice (clean fallback when only a reference clip is uploaded)
  const presetVoiceId = isReplicatedVoiceIdentifier(requestedVoiceId)
    ? config.geminiVoiceId
    : requestedVoiceId;

  const voiceModeNote = hasVoiceSample
    ? `Reference clip "${voiceSampleFilename}" saved. Native Gemini 4 Live voice replication requires Tier-3 access plus a verbal consent WAV (VOICE_CONSENT_PATH) or GEMINI_REPLICATED_VOICE_ID — using native Gemini voice "${presetVoiceId}".`
    : `Using native Gemini 4 Live voice "${presetVoiceId}".`;

  return {
    voiceId: presetVoiceId,
    voiceMode: 'preset-voice',
    voiceModeNote,
    hasVoiceSample,
    voiceSampleFilename,
    speechConfig: {
      voiceConfig: {
        prebuiltVoiceConfig: {
          voiceName: presetVoiceId,
        },
      },
    },
  };
}
