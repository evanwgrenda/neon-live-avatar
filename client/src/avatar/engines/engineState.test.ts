import { describe, expect, it } from 'vitest';
import type { EngineCapabilitiesMap } from '../../../../shared/protocol';
import {
  classifyVideoChunkMime,
  computeMseEvictionRange,
  computeMseLiveEdgeSeek,
  decodeBase64ToBytes,
  DEFAULT_GOOGLE_LIVE_MP4_MIME,
  formatAvatarEngineLabel,
  getEngineReadiness,
  prepareAnamPcmChunk,
  resolveMseMimeType,
  shouldMuteLocalSpeaker,
} from './engineState';

const MOCK_CAPABILITIES: EngineCapabilitiesMap = {
  'local-webgl': {
    configured: true,
    note: 'Local MediaPipe 478 WebGL2 ready.',
  },
  'google-live-avatar': {
    configured: false,
    useVertexAi: true,
    mode: 'custom-photo',
    model: 'gemini-4-live',
    projectId: 'neon-christmas-2026',
    location: 'us-central1',
    defaultAvatarName: 'Ben',
    availablePrebuiltAvatars: ['Ben', 'Ava'],
    note: 'Enable aiplatform.googleapis.com on neon-christmas-2026.',
  },
  anam: {
    configured: false,
    hasApiKey: true,
    hasAvatarId: false,
    avatarModel: 'cara-3',
    note: 'ANAM_AVATAR_ID not set yet.',
  },
};

describe('avatar engine state & PCM passthrough helpers', () => {
  it('computes accurate readiness badges and honors client Anam Avatar ID override', () => {
    expect(formatAvatarEngineLabel('local-webgl')).toBe('Local WebGL');
    expect(formatAvatarEngineLabel('anam')).toBe('Anam.ai');
    expect(formatAvatarEngineLabel('google-live-avatar')).toBe('Google Live');

    const local = getEngineReadiness('local-webgl', MOCK_CAPABILITIES);
    expect(local.ready).toBe(true);
    expect(local.badge).toBe('✦ Ready');

    const anamUnconfigured = getEngineReadiness('anam', MOCK_CAPABILITIES);
    expect(anamUnconfigured.ready).toBe(false);
    expect(anamUnconfigured.missingEnvVars).toEqual(['ANAM_AVATAR_ID']);

    // Supplying an override avatarId in Customize drawer makes Anam ready when server has API key
    const anamWithOverride = getEngineReadiness('anam', MOCK_CAPABILITIES, 'avatar-evan-123');
    expect(anamWithOverride.ready).toBe(true);
    expect(anamWithOverride.badge).toBe('✦ Ready');
    expect(anamWithOverride.missingEnvVars).toEqual([]);

    const google = getEngineReadiness('google-live-avatar', MOCK_CAPABILITIES);
    expect(google.ready).toBe(false);
    expect(google.badge).toBe('✧ Needs Setup');
  });

  it('mutes local speaker only when Anam WebRTC is actively streaming to prevent double audio', () => {
    expect(shouldMuteLocalSpeaker('anam', true)).toBe(true);
    expect(shouldMuteLocalSpeaker('anam', false)).toBe(false);
    expect(shouldMuteLocalSpeaker('local-webgl', true)).toBe(false);
    expect(shouldMuteLocalSpeaker('google-live-avatar', true)).toBe(false);
  });

  it('passes through 24kHz PCM 1:1 for Anam and resamples cleanly when another sample rate is requested', () => {
    const src = new Int16Array(480); // 20ms @ 24kHz
    for (let i = 0; i < src.length; i++) {
      src[i] = Math.round(Math.sin((2 * Math.PI * 300 * i) / 24000) * 12000);
    }

    const passthrough = prepareAnamPcmChunk(src.buffer, 24000);
    expect(passthrough.byteLength).toBe(480 * 2);
    expect(new Int16Array(passthrough.buffer)[12]).toBe(src[12]);

    const resampled16k = prepareAnamPcmChunk(src.buffer, 16000);
    expect(resampled16k.byteLength).toBe(320 * 2); // 20ms @ 16kHz
  });

  it('decodes base64 video payloads and classifies image vs MSE video MIME types', () => {
    const decoded = decodeBase64ToBytes('SGVsbG8=');
    expect(Array.from(decoded)).toEqual([72, 101, 108, 108, 111]);

    expect(classifyVideoChunkMime('image/jpeg')).toBe('image');
    expect(classifyVideoChunkMime('image/webp; charset=binary')).toBe('image');
    expect(classifyVideoChunkMime('video/mp4; codecs="avc1.42E01E"')).toBe('mse-video');
    expect(classifyVideoChunkMime('video/webm')).toBe('mse-video');
    expect(classifyVideoChunkMime('video/h264')).toBe('unsupported');
  });

  it('resolves bare video/mp4 codecs and computes MSE rolling eviction & live-edge seek', () => {
    expect(resolveMseMimeType('video/mp4')).toBe(DEFAULT_GOOGLE_LIVE_MP4_MIME);
    expect(resolveMseMimeType('video/mp4; codecs="avc1.42C01F, mp4a.40.2"')).toBe(
      'video/mp4; codecs="avc1.42C01F, mp4a.40.2"',
    );
    expect(resolveMseMimeType('video/webm; codecs="vp9, opus"')).toBe(
      'video/webm; codecs="vp9, opus"',
    );

    // No eviction when buffer duration <= 12s or currentTime <= 8s
    expect(computeMseEvictionRange(0, 10, 9)).toBeNull();
    expect(computeMseEvictionRange(0, 15, 7)).toBeNull();
    // Evicts from start up to currentTime - 5 once buffer > 12s and currentTime > 8s
    expect(computeMseEvictionRange(0, 15, 14)).toEqual({ start: 0, end: 9 });

    // Seeks into non-zero initial DASH tfdt start
    expect(computeMseLiveEdgeSeek(0.12, 0.5, 0)).toBe(0.12);
    // No seek when within 0.75s live-edge budget
    expect(computeMseLiveEdgeSeek(0, 5.0, 4.5)).toBeNull();
    // Gently catches up to bufferedEnd - 0.15 when lag exceeds 0.75s
    expect(computeMseLiveEdgeSeek(0, 10.0, 8.8)).toBeCloseTo(9.85, 5);
  });
});
