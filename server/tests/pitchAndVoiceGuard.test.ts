import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  ApiErrorResponse,
  VoiceResetAllResponse,
  VoiceTestSampleResponse,
} from '../../shared/protocol.js';
import { createAvatarServer, type AvatarServerInstance } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { ENROLLED_VOICE_FILENAME, MediaStore } from '../src/mediaStore.js';
import {
  encodePcm16AsWav,
  estimateMedianF0Hz,
  estimateWavMedianF0Hz,
  evaluateVoicePitchMatch,
} from '../src/pitchUtils.js';
import { resolveVoiceConfig, sanitizePresetVoiceId } from '../src/voiceResolver.js';

const servers: AvatarServerInstance[] = [];
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'neon-avatar-pitch-'));
  tempDirs.push(dir);
  return dir;
}

function makeSinePcm16(freqHz: number, durationSec = 0.6, sampleRate = 24000, amp = 0.5): Buffer {
  const totalSamples = Math.floor(sampleRate * durationSec);
  const pcm = Buffer.alloc(totalSamples * 2);
  for (let i = 0; i < totalSamples; i++) {
    const val = Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * amp;
    pcm.writeInt16LE(Math.round(val * 32767), i * 2);
  }
  return pcm;
}

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop();
    if (s) await s.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Acoustic F0 Pitch Analyzer (pitchUtils.ts)', () => {
  it('accurately measures synthetic 130 Hz (male) and 200 Hz (female) 24kHz PCM16 sine waves', () => {
    const pcm130 = makeSinePcm16(130, 0.7, 24000);
    const pcm200 = makeSinePcm16(200, 0.7, 24000);
    const silence = Buffer.alloc(24000 * 2);

    const f0Male = estimateMedianF0Hz(pcm130, 24000);
    const f0Female = estimateMedianF0Hz(pcm200, 24000);
    const f0Silence = estimateMedianF0Hz(silence, 24000);

    expect(f0Male).not.toBeNull();
    expect(Math.abs((f0Male ?? 0) - 130)).toBeLessThanOrEqual(2);

    expect(f0Female).not.toBeNull();
    expect(Math.abs((f0Female ?? 0) - 200)).toBeLessThanOrEqual(2);

    expect(f0Silence).toBeNull();

    // Round-trip via WAV encoder + WAV F0 helper
    const wav130 = encodePcm16AsWav(pcm130, 24000, 1);
    const wavF0 = estimateWavMedianF0Hz(wav130);
    expect(Math.abs((wavF0 ?? 0) - 130)).toBeLessThanOrEqual(2);
  });

  it('flags ~200 Hz female default fallback warnings and passes matching male pitches', () => {
    const matchedClone = evaluateVoicePitchMatch({
      voiceMode: 'voice-sample',
      voiceId: 'voice_evan_ok',
      sampleF0Hz: 130.4,
      outputF0Hz: 134.2,
    });
    expect(matchedClone.pitchMatch).toBe(true);
    expect(matchedClone.warning).toBeNull();

    const driftedClone = evaluateVoicePitchMatch({
      voiceMode: 'voice-sample',
      voiceId: 'voice_evan_drift',
      sampleF0Hz: 130.4,
      outputF0Hz: 200.0,
    });
    expect(driftedClone.pitchMatch).toBe(false);
    expect(driftedClone.warning).toContain('200');
    expect(driftedClone.warning?.toLowerCase()).toContain('female');

    const goodCharon = evaluateVoicePitchMatch({
      voiceMode: 'preset-voice',
      voiceId: 'Charon',
      sampleF0Hz: 130.4,
      outputF0Hz: 139.5,
    });
    expect(goodCharon.pitchMatch).toBe(true);
    expect(goodCharon.warning).toBeNull();

    const badCharon = evaluateVoicePitchMatch({
      voiceMode: 'preset-voice',
      voiceId: 'Charon',
      sampleF0Hz: 130.4,
      outputF0Hz: 202.1,
    });
    expect(badCharon.pitchMatch).toBe(false);
    expect(badCharon.warning).toContain('202.1');
  });
});

describe('Strict presetVoiceId Sanitization (blocks stale "replicated:voice.wav" female fallback)', () => {
  it('rejects "replicated:voice.wav" and unknown voice names, normalizing to valid canonical Gemini presets', () => {
    expect(sanitizePresetVoiceId('replicated:voice.wav', 'Charon')).toBe('Charon');
    expect(sanitizePresetVoiceId('totally-invalid-name', 'Charon')).toBe('Charon');
    expect(sanitizePresetVoiceId('', 'Orus')).toBe('Orus');
    expect(sanitizePresetVoiceId('  puck ', 'Charon')).toBe('Puck');
    expect(sanitizePresetVoiceId('CHARON', 'Puck')).toBe('Charon');
    expect(sanitizePresetVoiceId('bad-voice', 'also-bad')).toBe('Charon');

    const dir = makeTempDir();
    const store = new MediaStore({ uploadsDir: dir, defaultHeadshotPath: '' });
    const cfg = loadConfig({ UPLOADS_DIR: dir, GEMINI_VOICE_ID: 'Charon' });

    const resolved = resolveVoiceConfig(cfg, store, {
      voiceId: 'replicated:voice.wav',
      useVoiceSample: false,
    });
    expect(resolved.voiceMode).toBe('preset-voice');
    expect(resolved.voiceId).toBe('Charon');
    expect(resolved.speechConfig.voiceConfig?.prebuiltVoiceConfig?.voiceName).toBe('Charon');
    expect(resolved.speechConfig.voiceConfig?.replicatedVoiceConfig).toBeUndefined();
  });
});

describe('Voice Test Sample & Reset-All Endpoints (with Visitor Mode 403 Locks)', () => {
  it('serves POST /api/voice/test-sample and DELETE /api/upload/voice-all cleanly', async () => {
    const uploadsDir = makeTempDir();
    const wav130 = encodePcm16AsWav(makeSinePcm16(130, 0.5), 24000, 1);

    const config = loadConfig({
      GEMINI_API_KEY: 'test-key-voice-sample',
      GCP_SECRET_MANAGER_ENABLED: 'false',
      UPLOADS_DIR: uploadsDir,
    });

    const server = createAvatarServer({
      config,
      testVoiceSampleFn: async () => ({
        ok: true,
        model: 'gemini-4-live',
        voiceId: 'Charon',
        voiceMode: 'preset-voice',
        sampleF0Hz: 130.0,
        outputF0Hz: 138.5,
        pitchMatch: true,
        audioBase64Wav: wav130.toString('base64'),
        durationSec: 0.5,
        transcript: "Hey, I'm Evan Grenda, building Neon Christmas every day.",
        warning: null,
      }),
    });
    servers.push(server);
    const { port } = await server.start(0, '127.0.0.1');
    const baseUrl = `http://127.0.0.1:${port}`;

    // Save sample, consent, and enrolled JSON
    server.mediaStore.saveVoiceSample(wav130);
    server.mediaStore.saveConsentClip(wav130);
    server.mediaStore.saveEnrolledVoiceRecord({
      voiceId: 'voice_temp_reset_test',
      enrolledAt: new Date().toISOString(),
      sampleSha256: 'abc',
      consentSha256: 'def',
    });

    // 1. POST /api/voice/test-sample returns playable WAV + F0 pitch telemetry
    const testRes = await fetch(`${baseUrl}/api/voice/test-sample`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ voiceId: 'replicated:voice.wav' }),
    });
    expect(testRes.status).toBe(200);
    const testJson = (await testRes.json()) as VoiceTestSampleResponse;
    expect(testJson.ok).toBe(true);
    expect(testJson.outputF0Hz).toBe(138.5);
    expect(testJson.pitchMatch).toBe(true);
    expect(testJson.audioBase64Wav.length).toBeGreaterThan(20);

    // 2. DELETE /api/upload/voice-all wipes voice, consent, and replicated-voice.json cleanly
    const resetRes = await fetch(`${baseUrl}/api/upload/voice-all`, { method: 'DELETE' });
    expect(resetRes.status).toBe(200);
    const resetJson = (await resetRes.json()) as VoiceResetAllResponse;
    expect(resetJson).toMatchObject({
      ok: true,
      hasVoiceSample: false,
      hasConsentClip: false,
      voiceReplicationReady: false,
      replicatedVoiceId: null,
      voiceEnrollmentError: null,
      voiceId: 'Charon',
      voiceMode: 'preset-voice',
    });
    expect(fs.existsSync(path.join(uploadsDir, 'voice.wav'))).toBe(false);
    expect(fs.existsSync(path.join(uploadsDir, 'consent.wav'))).toBe(false);
    expect(fs.existsSync(path.join(uploadsDir, ENROLLED_VOICE_FILENAME))).toBe(false);
  });

  it('locks POST /api/voice/test-sample and DELETE /api/upload/voice-all with 403 in Public Visitor Mode', async () => {
    const config = loadConfig({
      PUBLIC_VISITOR_MODE: 'true',
      GEMINI_API_KEY: 'test-key-visitor',
      GCP_SECRET_MANAGER_ENABLED: 'false',
      UPLOADS_DIR: makeTempDir(),
    });
    const server = createAvatarServer({ config });
    servers.push(server);
    const { port } = await server.start(0, '127.0.0.1');
    const baseUrl = `http://127.0.0.1:${port}`;

    const r1 = await fetch(`${baseUrl}/api/voice/test-sample`, { method: 'POST' });
    expect(r1.status).toBe(403);
    expect(((await r1.json()) as ApiErrorResponse).code).toBe('VISITOR_MODE_LOCKED');

    const r2 = await fetch(`${baseUrl}/api/upload/voice-all`, { method: 'DELETE' });
    expect(r2.status).toBe(403);
    expect(((await r2.json()) as ApiErrorResponse).code).toBe('VISITOR_MODE_LOCKED');
  });
});
