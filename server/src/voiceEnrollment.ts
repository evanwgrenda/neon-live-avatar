import crypto from 'node:crypto';
import fs from 'node:fs';
import { isReplicatedVoiceIdentifier } from './config.js';
import { parseWavHeader } from './wavUtils.js';

export const DEFAULT_VOICES_API_BASE_URL = 'https://generativelanguage.googleapis.com';
export const DEFAULT_VOICES_API_VERSION = 'v1beta';
export const MAX_ENROLLMENT_SAMPLE_SECONDS = 25;

export interface EnrollReplicatedVoiceParams {
  apiKey: string;
  sampleWavPath: string;
  consentWavPath: string;
  displayName?: string;
  apiVersion?: string;
  apiBaseUrl?: string;
  maxSampleSeconds?: number;
  fetchFn?: typeof fetch;
}

export type EnrollReplicatedVoiceResult =
  | {
      ok: true;
      voiceId: string;
      enrolledAt: string;
      expireTime: string | null;
      sampleSha256: string;
      consentSha256: string;
    }
  | {
      ok: false;
      errorCode: string;
      errorMessage: string;
    };

export type EnrollReplicatedVoiceFn = (
  params: EnrollReplicatedVoiceParams
) => Promise<EnrollReplicatedVoiceResult>;

export function sha256Buffer(buffer: Buffer): string {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/**
 * Safely trims a RIFF/WAVE PCM clip to at most `maxSeconds` while preserving
 * exact sample rate, channel count, and bit depth in a clean 44-byte header.
 * Returns the original buffer untouched if already within the duration limit
 * or if the buffer is not a standard PCM WAV.
 */
export function trimWavToMaxSeconds(
  buffer: Buffer,
  maxSeconds = MAX_ENROLLMENT_SAMPLE_SECONDS
): Buffer {
  if (maxSeconds <= 0 || buffer.length < 44) return buffer;
  const info = parseWavHeader(buffer);
  if (!info || info.audioFormat !== 1 || info.durationSec <= maxSeconds) {
    return buffer;
  }

  let offset = 12;
  let dataStart = -1;
  let dataSize = 0;

  while (offset + 8 <= buffer.length) {
    const chunkId = buffer.subarray(offset, offset + 4).toString('ascii');
    const chunkSize = buffer.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;

    if (chunkId === 'data') {
      dataStart = bodyStart;
      dataSize = Math.min(chunkSize, Math.max(0, buffer.length - bodyStart));
      break;
    }

    const nextOffset = bodyStart + chunkSize + (chunkSize % 2);
    if (nextOffset <= offset) break;
    offset = nextOffset;
  }

  if (dataStart < 0 || dataSize <= 0) return buffer;

  const bytesPerSample = Math.max(1, Math.floor(info.bitsPerSample / 8));
  const blockAlign = info.channels * bytesPerSample;
  const byteRate = info.sampleRate * blockAlign;
  const rawMaxBytes = Math.floor(maxSeconds * byteRate);
  const alignedMaxBytes = rawMaxBytes - (rawMaxBytes % blockAlign);

  if (alignedMaxBytes <= 0 || dataSize <= alignedMaxBytes) {
    return buffer;
  }

  const pcm = buffer.subarray(dataStart, dataStart + alignedMaxBytes);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(info.channels, 22);
  header.writeUInt32LE(info.sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(info.bitsPerSample, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.length, 40);

  return Buffer.concat([header, pcm]);
}

function sanitizeErrorText(text: string, apiKey: string): string {
  const cleaned = text.trim();
  if (!apiKey) return cleaned;
  return cleaned.split(apiKey).join('[REDACTED]');
}

/**
 * Enrolls a speaker's reference voice sample + verbal consent clip via the live
 * Gemini API Voices endpoint (`POST /v1beta/voices`, `type: "replicated"`, `store: true`),
 * returning a verified persistent `voice_...` ID accepted by `gemini-4-live` and TTS models.
 */
export async function enrollReplicatedVoice(
  params: EnrollReplicatedVoiceParams
): Promise<EnrollReplicatedVoiceResult> {
  const apiKey = params.apiKey.trim();
  if (!apiKey) {
    return {
      ok: false,
      errorCode: 'MISSING_API_KEY',
      errorMessage: 'GEMINI_API_KEY is required to verify consent and enroll a cloned voice.',
    };
  }

  let sampleBuf: Buffer;
  let consentBuf: Buffer;
  try {
    sampleBuf = fs.readFileSync(params.sampleWavPath);
    consentBuf = fs.readFileSync(params.consentWavPath);
  } catch (err) {
    return {
      ok: false,
      errorCode: 'AUDIO_READ_FAILED',
      errorMessage:
        err instanceof Error
          ? `Could not read voice/consent WAV files: ${err.message}`
          : 'Could not read voice/consent WAV files.',
    };
  }

  const sampleSha256 = sha256Buffer(sampleBuf);
  const consentSha256 = sha256Buffer(consentBuf);

  const trimmedSample = trimWavToMaxSeconds(
    sampleBuf,
    params.maxSampleSeconds ?? MAX_ENROLLMENT_SAMPLE_SECONDS
  );

  const apiBase = (params.apiBaseUrl ?? DEFAULT_VOICES_API_BASE_URL).replace(/\/+$/, '');
  const apiVersion = (params.apiVersion ?? DEFAULT_VOICES_API_VERSION).replace(/^\/+|\/+$/g, '');
  const url = `${apiBase}/${apiVersion}/voices`;
  const fetchFn = params.fetchFn ?? fetch;

  const requestBody = {
    store: true,
    voice: {
      type: 'replicated',
      display_name: params.displayName?.trim() || 'Neon Live Avatar Voice',
      language_code: 'en-US',
      replicated: {
        source_audio: {
          data: trimmedSample.toString('base64'),
          mime_type: 'audio/wav',
        },
        consent_audio: {
          data: consentBuf.toString('base64'),
          mime_type: 'audio/wav',
        },
      },
    },
  };

  let response: Response;
  try {
    response = await fetchFn(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify(requestBody),
    });
  } catch (err) {
    return {
      ok: false,
      errorCode: 'VOICES_API_NETWORK_ERROR',
      errorMessage: sanitizeErrorText(
        err instanceof Error
          ? `Failed to reach Gemini Voices API: ${err.message}`
          : 'Failed to reach Gemini Voices API.',
        apiKey
      ),
    };
  }

  const rawText = await response.text();
  let parsed: Record<string, unknown> | null = null;
  try {
    const candidate: unknown = JSON.parse(rawText);
    if (candidate && typeof candidate === 'object') {
      parsed = candidate as Record<string, unknown>;
    }
  } catch {
    parsed = null;
  }

  if (!response.ok) {
    const errObj =
      parsed && typeof parsed.error === 'object' && parsed.error !== null
        ? (parsed.error as Record<string, unknown>)
        : null;
    const rawCode = errObj?.code ?? errObj?.status ?? `HTTP_${response.status}`;
    const rawMsg =
      typeof errObj?.message === 'string' && errObj.message.trim()
        ? errObj.message.trim()
        : rawText.trim() || `Gemini Voices API returned HTTP ${response.status}.`;
    return {
      ok: false,
      errorCode: String(rawCode),
      errorMessage: sanitizeErrorText(rawMsg, apiKey),
    };
  }

  const candidateId =
    typeof parsed?.id === 'string' && parsed.id.trim()
      ? parsed.id.trim()
      : typeof parsed?.key === 'string' && parsed.key.trim()
        ? parsed.key.trim()
        : '';

  if (!candidateId || !isReplicatedVoiceIdentifier(candidateId)) {
    return {
      ok: false,
      errorCode: 'INVALID_VOICES_RESPONSE',
      errorMessage:
        'Gemini Voices API succeeded but did not return a valid replicated voice identifier (voice_... or voicekey_...).',
    };
  }

  const expireTime =
    typeof parsed?.expire_time === 'string' && parsed.expire_time.trim()
      ? parsed.expire_time.trim()
      : null;

  return {
    ok: true,
    voiceId: candidateId,
    enrolledAt: new Date().toISOString(),
    expireTime,
    sampleSha256,
    consentSha256,
  };
}
