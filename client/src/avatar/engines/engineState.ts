import {
  OUTPUT_SAMPLE_RATE,
  type AvatarEngine,
  type EngineCapabilitiesMap,
} from '../../../../shared/protocol';
import { resamplePcm16Linear } from '../../audio/wavRecorder';
import type { EngineReadiness } from './types';

export function formatAvatarEngineLabel(engine: AvatarEngine): string {
  switch (engine) {
    case 'anam':
      return 'Anam.ai';
    case 'google-live-avatar':
      return 'Google Live';
    case 'local-webgl':
    default:
      return 'Local WebGL';
  }
}

export function formatAvatarEngineShortTag(engine: AvatarEngine): string {
  switch (engine) {
    case 'anam':
      return 'ANAM WEBRTC';
    case 'google-live-avatar':
      return 'GOOGLE LIVE VIDEO';
    case 'local-webgl':
    default:
      return 'LOCAL WEBGL2';
  }
}

export function getEngineReadiness(
  engine: AvatarEngine,
  engines?: EngineCapabilitiesMap | null,
  anamAvatarIdOverride?: string,
): EngineReadiness {
  if (engine === 'local-webgl') {
    return {
      ready: true,
      badge: '✦ Ready',
      note:
        engines?.['local-webgl']?.note ??
        'MediaPipe 478 + WebGL2 local portrait renderer (zero external keys).',
      missingEnvVars: [],
    };
  }

  if (engine === 'anam') {
    const status = engines?.anam;
    const hasApiKey = Boolean(status?.hasApiKey);
    const hasAvatarId = Boolean(status?.hasAvatarId || anamAvatarIdOverride?.trim());
    const missingEnvVars: string[] = [];
    if (!hasApiKey) missingEnvVars.push('ANAM_API_KEY');
    if (!hasAvatarId) missingEnvVars.push('ANAM_AVATAR_ID');
    const ready = hasApiKey && hasAvatarId;

    return {
      ready,
      badge: ready ? '✦ Ready' : '✧ Needs Setup',
      note:
        status?.note ??
        (ready
          ? 'Anam.ai WebRTC audio passthrough ready (24kHz PCM).'
          : 'Add ANAM_API_KEY and ANAM_AVATAR_ID from Anam Lab to .env to stream photorealistic WebRTC video.'),
      missingEnvVars,
    };
  }

  // google-live-avatar
  const status = engines?.['google-live-avatar'];
  const ready = Boolean(status?.configured);
  const missingEnvVars: string[] = [];
  if (!ready) {
    missingEnvVars.push('GOOGLE_LIVE_AVATAR_USE_VERTEX=true');
    if (!status?.projectId) missingEnvVars.push('GCP_PROJECT_ID');
  }

  return {
    ready,
    badge: ready ? '✦ Ready' : '✧ Needs Setup',
    note:
      status?.note ??
      'Requires Vertex AI (gemini-4-live) with aiplatform.googleapis.com enabled and Live Avatar allowlisting.',
    missingEnvVars,
  };
}

/**
 * When Anam WebRTC renders synchronized avatar audio through `<video>`, mute our local
 * Web Audio speaker output (keeping AnalyserNode active for amber halo & RMS telemetry)
 * so the user never hears double audio.
 */
export function shouldMuteLocalSpeaker(engine: AvatarEngine, anamStreaming: boolean): boolean {
  return engine === 'anam' && anamStreaming;
}

/**
 * Prepares a raw 24kHz signed 16-bit LE mono PCM chunk for Anam's AgentAudioInputStream.
 * Passes through zero-resample when Anam expects 24kHz; linearly resamples otherwise.
 */
export function prepareAnamPcmChunk(
  pcm24kBuffer: ArrayBuffer,
  targetSampleRate: number = OUTPUT_SAMPLE_RATE,
): Uint8Array {
  if (pcm24kBuffer.byteLength < 2) {
    return new Uint8Array(0);
  }
  if (targetSampleRate === OUTPUT_SAMPLE_RATE || targetSampleRate <= 0) {
    return new Uint8Array(pcm24kBuffer.slice(0));
  }
  const input = new Int16Array(pcm24kBuffer);
  const resampled = resamplePcm16Linear(input, OUTPUT_SAMPLE_RATE, targetSampleRate);
  return new Uint8Array(resampled.buffer, resampled.byteOffset, resampled.byteLength);
}

/**
 * Decodes a base64 string into raw bytes (works cleanly in both browser and Node/Vitest).
 */
export function decodeBase64ToBytes(base64: string): Uint8Array {
  const cleaned = base64.replace(/\s+/g, '');
  if (!cleaned) return new Uint8Array(0);

  if (typeof atob === 'function') {
    const binary = atob(cleaned);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }

  // Fallback for Node test environments without global atob
  const nodeBuf = (
    globalThis as unknown as { Buffer?: { from: (s: string, enc: string) => Uint8Array } }
  ).Buffer;
  if (nodeBuf) {
    const raw = nodeBuf.from(cleaned, 'base64');
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }

  return new Uint8Array(0);
}

export const DEFAULT_GOOGLE_LIVE_MP4_MIME = 'video/mp4; codecs="avc1.42C01F, mp4a.40.2"';

export function classifyVideoChunkMime(mimeType: string): 'image' | 'mse-video' | 'unsupported' {
  const normalized = mimeType.trim().toLowerCase().split(';')[0] ?? '';
  if (
    normalized === 'image/jpeg' ||
    normalized === 'image/jpg' ||
    normalized === 'image/png' ||
    normalized === 'image/webp'
  ) {
    return 'image';
  }
  if (normalized === 'video/mp4' || normalized === 'video/webm') {
    return 'mse-video';
  }
  return 'unsupported';
}

/**
 * Resolves bare `video/mp4` (rejected by Chrome's `MediaSource.isTypeSupported`)
 * into the explicit H.264 + 24kHz AAC-LC codec string used by Google Live Avatars.
 */
export function resolveMseMimeType(mimeType: string): string {
  const trimmed = mimeType.trim();
  if (!trimmed) return DEFAULT_GOOGLE_LIVE_MP4_MIME;
  const lower = trimmed.toLowerCase();
  if (lower === 'video/mp4' || (lower.startsWith('video/mp4') && !lower.includes('codecs='))) {
    return DEFAULT_GOOGLE_LIVE_MP4_MIME;
  }
  return trimmed;
}

/**
 * Computes rolling MSE SourceBuffer eviction bounds so continuous ~33 chunks/sec
 * fMP4 streaming never accumulates unbounded memory or hits QuotaExceededError.
 */
export function computeMseEvictionRange(
  bufferedStart: number,
  bufferedEnd: number,
  currentTime: number,
): { start: number; end: number } | null {
  if (bufferedEnd - bufferedStart > 12 && currentTime > 8) {
    const removeEnd = Math.max(bufferedStart, currentTime - 5);
    if (removeEnd > bufferedStart + 0.5) {
      return { start: bufferedStart, end: removeEnd };
    }
  }
  return null;
}

/**
 * Computes a gentle live-edge catch-up seek timestamp when playback falls behind
 * (or starts before a non-zero initial DASH `tfdt` timestamp).
 */
export function computeMseLiveEdgeSeek(
  bufferedStart: number,
  bufferedEnd: number,
  currentTime: number,
  maxLagSec = 0.75,
  targetLagSec = 0.15,
): number | null {
  if (!Number.isFinite(bufferedStart) || !Number.isFinite(bufferedEnd) || bufferedEnd <= bufferedStart) {
    return null;
  }
  if (currentTime < bufferedStart) {
    return bufferedStart;
  }
  if (bufferedEnd - currentTime > maxLagSec) {
    return Math.max(bufferedStart, bufferedEnd - targetLagSec);
  }
  return null;
}
