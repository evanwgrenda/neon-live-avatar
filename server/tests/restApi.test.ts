import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  ApiErrorResponse,
  AvatarResetResponse,
  AvatarUploadResponse,
  HealthResponse,
  PersonaResponse,
  VoiceResetResponse,
  VoiceUploadResponse,
} from '../../shared/protocol.js';
import { createAvatarServer, type AvatarServerInstance } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { MediaStore } from '../src/mediaStore.js';
import { resolveVoiceConfig } from '../src/voiceResolver.js';

const servers: AvatarServerInstance[] = [];
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'neon-avatar-api-'));
  tempDirs.push(dir);
  return dir;
}

// Minimal valid 1x1 PNG header + bytes
function makeValidPngBuffer(): Buffer {
  return Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
    0xde,
  ]);
}

// Valid RIFF/WAVE 24kHz 16-bit signed LE mono PCM (0.2s)
function makeValidWavBuffer(): Buffer {
  const dataSize = 24000 * 2 * 0.2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(24000, 24);
  buf.writeUInt32LE(48000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

async function startTestServer(envOverrides: Record<string, string> = {}) {
  const uploadsDir = makeTempDir();
  const config = loadConfig({
    ...process.env,
    GEMINI_API_KEY: '',
    GOOGLE_API_KEY: '',
    GEMINI_REPLICATED_VOICE_ID: '',
    GCP_SECRET_MANAGER_ENABLED: 'false',
    UPLOADS_DIR: uploadsDir,
    ...envOverrides,
  });
  const server = createAvatarServer({ config });
  servers.push(server);
  const { port } = await server.start(0, '127.0.0.1');
  return { server, baseUrl: `http://127.0.0.1:${port}`, uploadsDir };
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

describe('REST API endpoints & media uploads', () => {
  it('serves /api/health, /api/persona, and default /api/avatar-image cleanly', async () => {
    const { baseUrl } = await startTestServer();

    const healthRes = await fetch(`${baseUrl}/api/health`);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as HealthResponse;
    expect(health.ok).toBe(true);
    expect(health.geminiConfigured).toBe(false);
    expect(health.model).toBe('gemini-4-live');
    expect(health.voiceMode).toBe('preset-voice');
    expect(health.hasVoiceSample).toBe(false);
    expect(health.personaName).toBe('Evan Grenda');

    const personaRes = await fetch(`${baseUrl}/api/persona`);
    expect(personaRes.status).toBe(200);
    const persona = (await personaRes.json()) as PersonaResponse;
    expect(persona.name).toBe('Evan Grenda');
    expect(persona.role).toMatch(/Google/i);
    expect(persona.bioSummary).toContain('Gemini');
    expect(persona.factCount).toBeGreaterThan(40);
    expect(persona.metrics.length).toBeGreaterThanOrEqual(4);
    expect(persona.availableVoices.length).toBeGreaterThanOrEqual(5);
    expect(persona.avatarUrl).toMatch(/^\/api\/avatar-image\?v=\d+$/);

    const imgRes = await fetch(`${baseUrl}${persona.avatarUrl}`);
    expect(imgRes.status).toBe(200);
    expect(imgRes.headers.get('content-type')).toBe('image/jpeg');
    expect(imgRes.headers.get('cache-control')).toContain('no-store');
    const bytes = Buffer.from(await imgRes.arrayBuffer());
    expect(bytes[0]).toBe(0xff);
    expect(bytes[1]).toBe(0xd8);
    expect(bytes[2]).toBe(0xff);
  });

  it('supports multipart & raw avatar uploads, rejects fake images, and reverts on DELETE', async () => {
    const { baseUrl } = await startTestServer();

    // 1. Reject spoofed non-image payload
    const badForm = new FormData();
    badForm.append('file', new Blob(['not an image at all'], { type: 'image/jpeg' }), 'fake.jpg');
    const badRes = await fetch(`${baseUrl}/api/upload/avatar`, { method: 'POST', body: badForm });
    expect(badRes.status).toBe(400);
    const badJson = (await badRes.json()) as ApiErrorResponse;
    expect(badJson.ok).toBe(false);
    expect(badJson.code).toBe('UNSUPPORTED_IMAGE_FORMAT');

    // 2. Upload valid PNG via multipart form-data
    const pngBytes = makeValidPngBuffer();
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(pngBytes)], { type: 'image/png' }), 'custom.png');
    const upRes = await fetch(`${baseUrl}/api/upload/avatar`, { method: 'POST', body: form });
    expect(upRes.status).toBe(200);
    const upJson = (await upRes.json()) as AvatarUploadResponse;
    expect(upJson.ok).toBe(true);
    expect(upJson.avatarUrl).toMatch(/^\/api\/avatar-image\?v=\d+$/);

    const activeImg = await fetch(`${baseUrl}${upJson.avatarUrl}`);
    expect(activeImg.status).toBe(200);
    expect(activeImg.headers.get('content-type')).toBe('image/png');

    // 3. DELETE reverts cleanly to default JPEG headshot
    const delRes = await fetch(`${baseUrl}/api/upload/avatar`, { method: 'DELETE' });
    expect(delRes.status).toBe(200);
    const delJson = (await delRes.json()) as AvatarResetResponse;
    expect(delJson.ok).toBe(true);
    expect(delJson.isCustomAvatar).toBe(false);

    const revertedImg = await fetch(`${baseUrl}${delJson.avatarUrl}`);
    expect(revertedImg.headers.get('content-type')).toBe('image/jpeg');
  });

  it('supports voice reference upload, magic-byte validation, transparent fallback, and reset', async () => {
    const { baseUrl } = await startTestServer();

    // 1. Reject invalid audio bytes
    const badRes = await fetch(`${baseUrl}/api/upload/voice`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav' },
      body: Buffer.from('not-audio-bytes-here'),
    });
    expect(badRes.status).toBe(400);
    const badJson = (await badRes.json()) as ApiErrorResponse;
    expect(badJson.code).toBe('UNSUPPORTED_AUDIO_FORMAT');

    // 2. Upload valid WAV clip via raw body
    const wavBytes = makeValidWavBuffer();
    const upRes = await fetch(`${baseUrl}/api/upload/voice`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav' },
      body: new Uint8Array(wavBytes),
    });
    expect(upRes.status).toBe(200);
    const upJson = (await upRes.json()) as VoiceUploadResponse;
    expect(upJson.ok).toBe(true);
    expect(upJson.hasVoiceSample).toBe(true);
    expect(upJson.filename).toBe('voice.wav');
    // Without consent clip or Tier-3 replicated voice ID, transparently stays preset-voice (never faked)
    expect(upJson.voiceMode).toBe('preset-voice');
    expect(upJson.voiceModeNote).toContain('consent');

    // 3. DELETE clears sample
    const delRes = await fetch(`${baseUrl}/api/upload/voice`, { method: 'DELETE' });
    expect(delRes.status).toBe(200);
    const delJson = (await delRes.json()) as VoiceResetResponse;
    expect(delJson.ok).toBe(true);
    expect(delJson.hasVoiceSample).toBe(false);
    expect(delJson.voiceMode).toBe('preset-voice');
  });

  it('prevents unverified inline replicatedVoiceConfig female fallback and activates only verified voice_ IDs', () => {
    const dir = makeTempDir();
    const consentPath = path.join(dir, 'consent.wav');
    fs.writeFileSync(consentPath, makeValidWavBuffer());

    const mediaStore = new MediaStore({
      uploadsDir: path.join(dir, 'uploads'),
      defaultHeadshotPath: '',
      defaultVoiceConsentPath: consentPath,
    });
    mediaStore.saveVoiceSample(makeValidWavBuffer());

    // Even when both 24kHz WAV clips exist, unverified inline replicatedVoiceConfig MUST NOT be sent
    // (gemini-4-live silently ignores it and falls back to its ~200 Hz female default voice!).
    const configUnverified = loadConfig({
      UPLOADS_DIR: path.join(dir, 'uploads'),
      VOICE_CONSENT_PATH: consentPath,
    });
    const unverified = resolveVoiceConfig(configUnverified, mediaStore);
    expect(unverified.voiceMode).toBe('preset-voice');
    expect(unverified.voiceReplicationReady).toBe(false);
    expect(unverified.replicatedVoiceId).toBeNull();
    expect(unverified.speechConfig.voiceConfig?.replicatedVoiceConfig).toBeUndefined();
    expect(unverified.speechConfig.voiceConfig?.prebuiltVoiceConfig?.voiceName).toBe('Charon');

    // Verified voice_... ID via GEMINI_REPLICATED_VOICE_ID activates hybrid cloned TTS cleanly
    const configWithId = loadConfig({
      UPLOADS_DIR: path.join(dir, 'uploads'),
      GEMINI_REPLICATED_VOICE_ID: 'voice_evan_verified_123',
    });
    const idReplicated = resolveVoiceConfig(configWithId, mediaStore);
    expect(idReplicated.voiceMode).toBe('voice-sample');
    expect(idReplicated.voiceReplicationReady).toBe(true);
    expect(idReplicated.useHybridClonedTts).toBe(true);
    expect(idReplicated.replicatedVoiceId).toBe('voice_evan_verified_123');
    expect(idReplicated.voiceId).toBe('voice_evan_verified_123');
    expect(idReplicated.speechConfig.voiceConfig?.prebuiltVoiceConfig?.voiceName).toBe('Charon');
    expect(idReplicated.speechConfig.voiceConfig?.replicatedVoiceConfig).toBeUndefined();
  });
});
