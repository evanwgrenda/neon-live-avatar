import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { LiveCallbacks, LiveServerMessage } from '@google/genai';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import {
  GOOGLE_VOICE_CONSENT_PHRASE,
  type AnamSessionTokenResponse,
  type ApiErrorResponse,
  type ConsentResetResponse,
  type ConsentUploadResponse,
  type HealthResponse,
  type ServerMessage,
  type VoiceEnrollResponse,
  type VoiceUploadResponse,
} from '../../shared/protocol.js';
import { createAvatarServer, type AvatarServerInstance } from '../src/app.js';
import {
  prepareCustomizedAvatarPortrait,
  readImageDimensions,
} from '../src/avatarPhotoPrep.js';
import { DEFAULT_HEADSHOT_PATH, loadConfig } from '../src/config.js';
import type {
  LiveSessionConnectRequest,
  LiveSessionFactory,
} from '../src/geminiLiveBridge.js';
import { ENROLLED_VOICE_FILENAME, MediaStore } from '../src/mediaStore.js';
import { detectMp4MimeWithCodecs } from '../src/mp4CodecInspector.js';
import {
  enrollReplicatedVoice,
  sha256Buffer,
  trimWavToMaxSeconds,
  type EnrollReplicatedVoiceFn,
} from '../src/voiceEnrollment.js';
import { resolveVoiceConfig } from '../src/voiceResolver.js';
import { describeWavMismatch, parseWavHeader, parseWavHeaderFromFile } from '../src/wavUtils.js';

const servers: AvatarServerInstance[] = [];
const sockets: WebSocket[] = [];
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'neon-avatar-eng-'));
  tempDirs.push(dir);
  return dir;
}

function makeWavBuffer(options?: {
  sampleRate?: number;
  channels?: number;
  bitsPerSample?: number;
  audioFormat?: number;
  durationSec?: number;
  includeJunkChunk?: boolean;
}): Buffer {
  const sampleRate = options?.sampleRate ?? 24000;
  const channels = options?.channels ?? 1;
  const bitsPerSample = options?.bitsPerSample ?? 16;
  const audioFormat = options?.audioFormat ?? 1;
  const durationSec = options?.durationSec ?? 0.5;
  const bytesPerSample = bitsPerSample / 8;
  const byteRate = sampleRate * channels * bytesPerSample;
  const blockAlign = channels * bytesPerSample;
  const dataSize = Math.round(byteRate * durationSec);

  const junkPayload = options?.includeJunkChunk ? Buffer.from('JUNK_METADATA_12') : null;
  const junkChunkSize = junkPayload ? 8 + junkPayload.length : 0;
  const totalSize = 44 + junkChunkSize + dataSize;
  const buf = Buffer.alloc(totalSize);

  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(totalSize - 8, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(audioFormat, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(blockAlign, 32);
  buf.writeUInt16LE(bitsPerSample, 34);

  let offset = 36;
  if (junkPayload) {
    buf.write('JUNK', offset, 'ascii');
    buf.writeUInt32LE(junkPayload.length, offset + 4);
    junkPayload.copy(buf, offset + 8);
    offset += 8 + junkPayload.length;
  }

  buf.write('data', offset, 'ascii');
  buf.writeUInt32LE(dataSize, offset + 4);
  return buf;
}

afterEach(async () => {
  while (sockets.length > 0) {
    const ws = sockets.pop();
    if (ws && ws.readyState !== WebSocket.CLOSED) ws.close();
  }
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

describe('WAV Header Parser & Native Gemini Voice Replication', () => {
  it('validates 24kHz 16-bit LE mono WAV headers including extra RIFF sub-chunks', () => {
    const valid = makeWavBuffer({ sampleRate: 24000, channels: 1, bitsPerSample: 16, includeJunkChunk: true });
    const parsed = parseWavHeader(valid);
    expect(parsed).toMatchObject({
      audioFormat: 1,
      channels: 1,
      sampleRate: 24000,
      bitsPerSample: 16,
      durationSec: 0.5,
      isGeminiVoiceCloneCompatible: true,
    });

    const stereo48k = makeWavBuffer({ sampleRate: 48000, channels: 2, bitsPerSample: 16 });
    const badParsed = parseWavHeader(stereo48k);
    expect(badParsed?.isGeminiVoiceCloneCompatible).toBe(false);
    expect(describeWavMismatch(badParsed, 'Consent')).toContain('48000Hz');
    expect(describeWavMismatch(badParsed, 'Consent')).toContain('channels=2');
  });

  it('enrolls replicated voices via POST /v1beta/voices, trims oversized WAVs, and redacts API keys on error', async () => {
    expect(GOOGLE_VOICE_CONSENT_PHRASE).toBe(
      'I am the owner of this voice and I consent to Google using this voice to create a synthetic voice model.'
    );

    // 1. trimWavToMaxSeconds trims 30s -> 25s cleanly while preserving 24kHz 16-bit mono header
    const longWav = makeWavBuffer({ durationSec: 30 });
    const trimmed = trimWavToMaxSeconds(longWav, 25);
    const trimmedInfo = parseWavHeader(trimmed);
    expect(trimmedInfo).toMatchObject({
      sampleRate: 24000,
      channels: 1,
      bitsPerSample: 16,
      durationSec: 25,
      isGeminiVoiceCloneCompatible: true,
    });

    const dir = makeTempDir();
    const samplePath = path.join(dir, 'voice.wav');
    const consentPath = path.join(dir, 'consent.wav');
    fs.writeFileSync(samplePath, makeWavBuffer({ durationSec: 1.0 }));
    fs.writeFileSync(consentPath, makeWavBuffer({ durationSec: 1.0 }));

    // 2. Success path sends x-goog-api-key header (never in URL) and store=true type=replicated
    let capturedUrl = '';
    let capturedKeyHeader = '';
    let capturedBody: Record<string, unknown> | null = null;
    const okFetch: typeof fetch = async (input, init) => {
      capturedUrl = String(input);
      const headers = new Headers(init?.headers);
      capturedKeyHeader = headers.get('x-goog-api-key') ?? '';
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          id: 'voice_evan_live_999',
          type: 'replicated',
          expire_time: '2027-12-03T00:00:00Z',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const okResult = await enrollReplicatedVoice({
      apiKey: 'secret-test-key-xyz',
      sampleWavPath: samplePath,
      consentWavPath: consentPath,
      displayName: 'Evan Grenda Cloned Voice',
      fetchFn: okFetch,
    });
    expect(okResult.ok).toBe(true);
    if (okResult.ok) {
      expect(okResult.voiceId).toBe('voice_evan_live_999');
      expect(okResult.sampleSha256).toBe(sha256Buffer(fs.readFileSync(samplePath)));
    }
    expect(capturedUrl).toBe('https://generativelanguage.googleapis.com/v1beta/voices');
    expect(capturedUrl).not.toContain('secret-test-key-xyz');
    expect(capturedKeyHeader).toBe('secret-test-key-xyz');
    expect(capturedBody).toMatchObject({
      store: true,
      voice: {
        type: 'replicated',
        display_name: 'Evan Grenda Cloned Voice',
      },
    });

    // 3. Error path surfaces verbatim consent mismatch and redacts API key
    const failFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          error: {
            code: 'FINISH_REASON_INPUT_VR_TAKEDOWN',
            message: 'The recorded phrase did not match (key=secret-test-key-xyz).',
          },
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } }
      );
    const failResult = await enrollReplicatedVoice({
      apiKey: 'secret-test-key-xyz',
      sampleWavPath: samplePath,
      consentWavPath: consentPath,
      fetchFn: failFetch,
    });
    expect(failResult.ok).toBe(false);
    if (!failResult.ok) {
      expect(failResult.errorCode).toBe('FINISH_REASON_INPUT_VR_TAKEDOWN');
      expect(failResult.errorMessage).toContain('did not match');
      expect(failResult.errorMessage).not.toContain('secret-test-key-xyz');
    }
  });

  it('auto-enrolls via POST /api/upload/consent + /api/voice/enroll, persists 0600 JSON, and eliminates 200Hz female fallback', async () => {
    const uploadsDir = makeTempDir();
    const capturedRequests: LiveSessionConnectRequest[] = [];

    const testSessionFactory: LiveSessionFactory = async (req) => {
      capturedRequests.push(req);
      queueMicrotask(() => {
        req.callbacks.onmessage({ setupComplete: {} } as LiveServerMessage);
      });
      return {
        sendRealtimeInput: () => {},
        sendClientContent: () => {},
        close: () => {},
      };
    };

    let enrollShouldSucceed = false;
    const mockEnrollFn: EnrollReplicatedVoiceFn = async ({ sampleWavPath, consentWavPath }) => {
      if (!enrollShouldSucceed) {
        return {
          ok: false,
          errorCode: 'FINISH_REASON_INPUT_VR_TAKEDOWN',
          errorMessage: 'The recorded phrase did not match the text on screen.',
        };
      }
      return {
        ok: true,
        voiceId: 'voice_evan_verified_01',
        enrolledAt: new Date().toISOString(),
        expireTime: '2027-12-03T00:00:00Z',
        sampleSha256: sha256Buffer(fs.readFileSync(sampleWavPath)),
        consentSha256: sha256Buffer(fs.readFileSync(consentWavPath)),
      };
    };

    const config = loadConfig({
      GEMINI_API_KEY: 'test-key-voice-clone',
      GCP_SECRET_MANAGER_ENABLED: 'false',
      UPLOADS_DIR: uploadsDir,
    });
    const server = createAvatarServer({
      config,
      sessionFactory: testSessionFactory,
      enrollVoiceFn: mockEnrollFn,
    });
    servers.push(server);
    const { port } = await server.start(0, '127.0.0.1');
    const baseUrl = `http://127.0.0.1:${port}`;

    // 1. Reject 48kHz stereo consent WAV cleanly
    const badConsent = await fetch(`${baseUrl}/api/upload/consent`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav' },
      body: new Uint8Array(makeWavBuffer({ sampleRate: 48000, channels: 2 })),
    });
    expect(badConsent.status).toBe(400);
    const badJson = (await badConsent.json()) as ApiErrorResponse;
    expect(badJson.code).toBe('INVALID_CONSENT_WAV');

    // 2. Upload valid 24kHz mono voice sample
    const voiceUp = await fetch(`${baseUrl}/api/upload/voice`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav' },
      body: new Uint8Array(makeWavBuffer({ durationSec: 1.0 })),
    });
    expect(voiceUp.status).toBe(200);
    const voiceJson = (await voiceUp.json()) as VoiceUploadResponse;
    expect(voiceJson.wavInfo?.isGeminiVoiceCloneCompatible).toBe(true);
    expect(voiceJson.voiceReplicationReady).toBe(false);
    expect(voiceJson.replicatedVoiceId).toBeNull();
    expect(voiceJson.voiceMode).toBe('preset-voice');

    // 3. Upload consent clip when Gemini Voices rejects phrase -> clip preserved, Charon fallback (NEVER inline replicatedVoiceConfig!)
    const consentFailRes = await fetch(`${baseUrl}/api/upload/consent`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav' },
      body: new Uint8Array(makeWavBuffer({ durationSec: 1.5 })),
    });
    expect(consentFailRes.status).toBe(200);
    const consentFailJson = (await consentFailRes.json()) as ConsentUploadResponse;
    expect(consentFailJson.ok).toBe(true);
    expect(consentFailJson.hasConsentClip).toBe(true);
    expect(consentFailJson.voiceReplicationReady).toBe(false);
    expect(consentFailJson.replicatedVoiceId).toBeNull();
    expect(consentFailJson.voiceEnrollmentError).toContain('did not match');
    expect(consentFailJson.voiceMode).toBe('preset-voice');

    // WS session MUST send Charon (explicit prebuiltVoiceConfig), NEVER inline replicatedVoiceConfig!
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/live`);
    sockets.push(ws);
    await new Promise<void>((resolve) => ws.once('open', () => resolve()));

    const waitReady = () =>
      new Promise<Extract<ServerMessage, { type: 'session.ready' }>>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timeout session.ready')), 3000);
        const onMsg = (data: WebSocket.RawData, isBinary: boolean) => {
          if (isBinary) return;
          const m = JSON.parse(data.toString()) as ServerMessage;
          if (m.type === 'session.ready') {
            clearTimeout(timer);
            ws.off('message', onMsg);
            resolve(m);
          }
        };
        ws.on('message', onMsg);
      });

    const readyFallbackPromise = waitReady();
    ws.send(JSON.stringify({ type: 'session.start' }));
    const readyFallback = await readyFallbackPromise;
    expect(readyFallback.voiceMode).toBe('preset-voice');
    expect(readyFallback.voiceId).toBe('Charon');
    expect(
      capturedRequests[0]?.config.speechConfig?.voiceConfig?.prebuiltVoiceConfig?.voiceName
    ).toBe('Charon');
    expect(
      capturedRequests[0]?.config.speechConfig?.voiceConfig?.replicatedVoiceConfig
    ).toBeUndefined();

    // 4. Retry verification via POST /api/voice/enroll -> mints & persists voice_... ID with 0600 perms
    enrollShouldSucceed = true;
    const enrollRes = await fetch(`${baseUrl}/api/voice/enroll`, { method: 'POST' });
    expect(enrollRes.status).toBe(200);
    const enrollJson = (await enrollRes.json()) as VoiceEnrollResponse;
    expect(enrollJson.ok).toBe(true);
    expect(enrollJson.voiceReplicationReady).toBe(true);
    expect(enrollJson.replicatedVoiceId).toBe('voice_evan_verified_01');
    expect(enrollJson.voiceEnrollmentError).toBeNull();
    expect(enrollJson.voiceMode).toBe('voice-sample');

    const persistedPath = path.join(uploadsDir, ENROLLED_VOICE_FILENAME);
    expect(fs.existsSync(persistedPath)).toBe(true);
    expect(fs.statSync(persistedPath).mode & 0o777).toBe(0o600);

    // 5. Next WS session activates hybrid cloned TTS for 'voice_evan_verified_01' while keeping gemini-4-live on Charon (no Tier-3 1008!)
    const readyVerifiedPromise = waitReady();
    ws.send(JSON.stringify({ type: 'session.start' }));
    const readyVerified = await readyVerifiedPromise;
    expect(readyVerified.voiceMode).toBe('voice-sample');
    expect(readyVerified.voiceId).toBe('voice_evan_verified_01');
    expect(readyVerified.voiceConsentVerified).toBe(true);
    expect(readyVerified.voiceModeNote).toContain('gemini-3.8-flash-lite-tts');
    expect(
      capturedRequests[1]?.config.speechConfig?.voiceConfig?.prebuiltVoiceConfig?.voiceName
    ).toBe('Charon');
    expect(
      capturedRequests[1]?.config.speechConfig?.voiceConfig?.replicatedVoiceConfig
    ).toBeUndefined();

    // 6. DELETE /api/upload/consent clears replicated-voice.json and disarms voice replication
    const delConsent = await fetch(`${baseUrl}/api/upload/consent`, { method: 'DELETE' });
    expect(delConsent.status).toBe(200);
    const delJson = (await delConsent.json()) as ConsentResetResponse;
    expect(delJson.hasConsentClip).toBe(false);
    expect(delJson.voiceReplicationReady).toBe(false);
    expect(delJson.replicatedVoiceId).toBeNull();
    expect(delJson.voiceMode).toBe('preset-voice');
    expect(fs.existsSync(persistedPath)).toBe(false);
  });

  it('falls back cleanly to preset voice for Vertex AI google-live-avatar sessions', () => {
    const dir = makeTempDir();
    const store = new MediaStore({ uploadsDir: dir, defaultHeadshotPath: '' });
    store.saveVoiceSample(makeWavBuffer({ durationSec: 1.0 }));
    store.saveConsentClip(makeWavBuffer({ durationSec: 1.0 }));

    const cfg = loadConfig({
      UPLOADS_DIR: dir,
      GOOGLE_LIVE_AVATAR_USE_VERTEX: 'true',
      GEMINI_REPLICATED_VOICE_ID: 'voice_evan_verified_01',
    });
    const resolved = resolveVoiceConfig(cfg, store, { avatarEngine: 'google-live-avatar' });
    expect(resolved.voiceMode).toBe('preset-voice');
    expect(resolved.speechConfig.voiceConfig?.prebuiltVoiceConfig?.voiceName).toBe('Charon');
    expect(resolved.voiceModeNote).toContain('Vertex AI');
  });
});

describe('Google Cloud Native Live Avatar Engine & Photo Prep', () => {
  it('prepares square evan.jpg into a 704x1280 9:16 portrait JPEG cleanly', async () => {
    const prepared = await prepareCustomizedAvatarPortrait(DEFAULT_HEADSHOT_PATH);
    expect(prepared.imageMimeType).toBe('image/jpeg');
    expect(prepared.width).toBe(704);
    expect(prepared.height).toBe(1280);
    const dims = readImageDimensions(Buffer.from(prepared.imageData, 'base64'));
    expect(dims).toEqual({ width: 704, height: 1280, mime: 'image/jpeg' });
  });

  it('wires Vertex AI avatarConfig (custom-photo & prebuilt), streams video.chunk, and classifies 1008/1007 errors', async () => {
    const capturedRequests: LiveSessionConnectRequest[] = [];
    let latestCallbacks: LiveCallbacks | null = null;

    const testSessionFactory: LiveSessionFactory = async (req) => {
      capturedRequests.push(req);
      latestCallbacks = req.callbacks;
      queueMicrotask(() => {
        req.callbacks.onmessage({ setupComplete: {} } as LiveServerMessage);
      });
      return {
        sendRealtimeInput: () => {},
        sendClientContent: () => {},
        close: () => {},
      };
    };

    const config = loadConfig({
      GEMINI_API_KEY: '',
      GCP_SECRET_MANAGER_ENABLED: 'false',
      GCP_PROJECT_ID: 'neon-christmas-2026',
      GCP_LOCATION: 'us-central1',
      UPLOADS_DIR: makeTempDir(),
    });
    const server = createAvatarServer({ config, sessionFactory: testSessionFactory });
    servers.push(server);
    const { port } = await server.start(0, '127.0.0.1');

    // Check /api/health reports all 3 engines
    const health = (await (await fetch(`http://127.0.0.1:${port}/api/health`)).json()) as HealthResponse;
    expect(health.engines['local-webgl'].configured).toBe(true);
    expect(health.engines['google-live-avatar'].model).toBe('gemini-4-live');
    expect(health.engines['google-live-avatar'].availablePrebuiltAvatars).toContain('Ben');

    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/live`);
    sockets.push(ws);
    await new Promise<void>((resolve) => ws.once('open', () => resolve()));

    const msgs: ServerMessage[] = [];
    ws.on('message', (d, isBin) => {
      if (!isBin) msgs.push(JSON.parse(d.toString()) as ServerMessage);
    });

    const waitFor = (pred: (m: ServerMessage) => boolean) =>
      new Promise<ServerMessage>((resolve, reject) => {
        const hit = msgs.find(pred);
        if (hit) return resolve(hit);
        const timer = setTimeout(() => reject(new Error('timeout')), 3000);
        const onMsg = () => {
          const found = msgs.find(pred);
          if (found) {
            clearTimeout(timer);
            ws.off('message', onMsg);
            resolve(found);
          }
        };
        ws.on('message', onMsg);
      });

    // 1. Custom photo mode
    ws.send(
      JSON.stringify({
        type: 'session.start',
        config: { avatarEngine: 'google-live-avatar', googleAvatarMode: 'custom-photo' },
      })
    );
    const readyCustom = await waitFor((m) => m.type === 'session.ready');
    expect(readyCustom).toMatchObject({
      type: 'session.ready',
      avatarEngine: 'google-live-avatar',
      googleAvatarMode: 'custom-photo',
      model: 'gemini-4-live',
    });
    expect(capturedRequests[0]?.useVertexAi).toBe(true);
    expect(capturedRequests[0]?.config.responseModalities).toEqual(['VIDEO']);
    expect(capturedRequests[0]?.config.thinkingConfig).toBeUndefined();
    expect(capturedRequests[0]?.config.avatarConfig?.customizedAvatar?.imageMimeType).toBe(
      'image/jpeg'
    );
    expect(capturedRequests[0]?.config.avatarConfig?.customizedAvatar?.imageData).toBeTruthy();

    // Forward video.chunk cleanly from Gemini Live
    const fakeFrameB64 = Buffer.from('FAKE_H264_NALU').toString('base64');
    latestCallbacks!.onmessage({
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { mimeType: 'video/h264', data: fakeFrameB64 } }],
        },
      },
    } as LiveServerMessage);
    const videoMsg = await waitFor((m) => m.type === 'video.chunk');
    expect(videoMsg).toMatchObject({
      type: 'video.chunk',
      mimeType: 'video/h264',
      data: fakeFrameB64,
    });

    // 2. Prebuilt mode + Vertex disabled close classification
    msgs.length = 0;
    ws.send(
      JSON.stringify({
        type: 'session.start',
        config: {
          avatarEngine: 'google-live-avatar',
          googleAvatarMode: 'prebuilt',
          googleAvatarName: 'Ben',
        },
      })
    );
    await waitFor((m) => m.type === 'session.ready');
    expect(capturedRequests[1]?.config.avatarConfig).toEqual({ avatarName: 'Ben' });

    latestCallbacks!.onclose?.({
      code: 1008,
      reason: 'Agent Platform API has not been used in project neon-christmas-2026 before or it is disabled.',
    } as CloseEvent);
    const errMsg = await waitFor((m) => m.type === 'error');
    expect(errMsg.type === 'error' && errMsg.code).toBe('VERTEX_API_DISABLED');
  });

  it('extracts exact fMP4 codecs (avc1.42C01F, mp4a.40.2), auto-falls back on Vertex 1008 model-not-found, and preserves continuous fMP4 across interrupts', async () => {
    // Build a synthetic minimal fMP4 init segment matching Vertex AI's exact avcC + esds payloads
    const box = (type: string, payload: Buffer): Buffer => {
      const header = Buffer.alloc(8);
      header.writeUInt32BE(8 + payload.length, 0);
      header.write(type, 4, 'ascii');
      return Buffer.concat([header, payload]);
    };
    const avcC = box('avcC', Buffer.from('0142c01fffe100046742c01f01000268ce', 'hex'));
    const avc1 = box('avc1', Buffer.concat([Buffer.alloc(78), avcC]));
    const videoStsd = box('stsd', Buffer.concat([Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]), avc1]));
    const videoTrak = box('trak', box('mdia', box('minf', box('stbl', videoStsd))));

    const esds = box(
      'esds',
      Buffer.from('00000000031900020004114015000000000000000000000005021308060102', 'hex')
    );
    const mp4a = box('mp4a', Buffer.concat([Buffer.alloc(28), esds]));
    const audioStsd = box('stsd', Buffer.concat([Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]), mp4a]));
    const audioTrak = box('trak', box('mdia', box('minf', box('stbl', audioStsd))));
    const initSegment = box('moov', Buffer.concat([videoTrak, audioTrak]));
    const mediaFragment = box('moof', Buffer.alloc(16));

    expect(detectMp4MimeWithCodecs(initSegment)).toBe(
      'video/mp4; codecs="avc1.42C01F, mp4a.40.2"'
    );
    expect(detectMp4MimeWithCodecs(mediaFragment)).toBeNull();

    const triedModels: string[] = [];
    let activeCallbacks: LiveCallbacks | null = null;
    const fallbackFactory: LiveSessionFactory = async (req) => {
      triedModels.push(req.model);
      activeCallbacks = req.callbacks;
      if (req.model === 'gemini-4-live') {
        queueMicrotask(() => {
          req.callbacks.onclose?.({
            code: 1008,
            reason:
              'Publisher model `projects/neon-christmas-2026/locations/us-central1/publishers/google/models/gemini-4-live` was not found',
          } as CloseEvent);
        });
      } else {
        queueMicrotask(() => {
          req.callbacks.onmessage({ setupComplete: {} } as LiveServerMessage);
        });
      }
      return {
        sendRealtimeInput: () => {},
        sendClientContent: () => {},
        close: () => {},
      };
    };

    const config = loadConfig({
      GEMINI_API_KEY: '',
      GCP_SECRET_MANAGER_ENABLED: 'false',
      GOOGLE_LIVE_AVATAR_MODEL: 'gemini-4-live',
      GOOGLE_LIVE_AVATAR_FALLBACK_MODEL: 'gemini-3.8-live',
      UPLOADS_DIR: makeTempDir(),
    });
    const server = createAvatarServer({ config, sessionFactory: fallbackFactory });
    servers.push(server);
    const { port } = await server.start(0, '127.0.0.1');

    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/live`);
    sockets.push(ws);
    await new Promise<void>((resolve) => ws.once('open', () => resolve()));

    const msgs: ServerMessage[] = [];
    ws.on('message', (d, isBin) => {
      if (!isBin) msgs.push(JSON.parse(d.toString()) as ServerMessage);
    });
    const waitFor = (pred: (m: ServerMessage) => boolean) =>
      new Promise<ServerMessage>((resolve, reject) => {
        const hit = msgs.find(pred);
        if (hit) return resolve(hit);
        const timer = setTimeout(() => reject(new Error('timeout')), 3000);
        const onMsg = () => {
          const found = msgs.find(pred);
          if (found) {
            clearTimeout(timer);
            ws.off('message', onMsg);
            resolve(found);
          }
        };
        ws.on('message', onMsg);
      });

    ws.send(
      JSON.stringify({
        type: 'session.start',
        config: { avatarEngine: 'google-live-avatar', googleAvatarMode: 'prebuilt', googleAvatarName: 'Ben' },
      })
    );

    const ready = await waitFor((m) => m.type === 'session.ready');
    expect(triedModels).toEqual(['gemini-4-live', 'gemini-3.8-live']);
    expect(ready).toMatchObject({
      type: 'session.ready',
      avatarEngine: 'google-live-avatar',
      model: 'gemini-3.8-live',
    });

    // Stream init chunk + idle fragment: must stay `listening` (not `speaking`) and carry exact codecs
    activeCallbacks!.onmessage({
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { mimeType: 'video/mp4', data: initSegment.toString('base64') } }],
        },
      },
    } as LiveServerMessage);
    const v0 = await waitFor((m) => m.type === 'video.chunk');
    expect(v0).toMatchObject({
      type: 'video.chunk',
      mimeType: 'video/mp4; codecs="avc1.42C01F, mp4a.40.2"',
    });
    expect(msgs.some((m) => m.type === 'state' && m.state === 'speaking')).toBe(false);

    // Output transcription transitions to speaking; client.interrupt must NOT drop continuous fMP4 fragments
    activeCallbacks!.onmessage({
      serverContent: { outputTranscription: { text: 'Hello from Neon Christmas!' } },
    } as LiveServerMessage);
    await waitFor((m) => m.type === 'state' && m.state === 'speaking');

    ws.send(JSON.stringify({ type: 'client.interrupt' }));
    await waitFor((m) => m.type === 'interrupted' && m.reason === 'client');

    activeCallbacks!.onmessage({
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { mimeType: 'video/mp4', data: mediaFragment.toString('base64') } }],
        },
      },
    } as LiveServerMessage);
    await waitFor(
      (m) => m.type === 'video.chunk' && m.data === mediaFragment.toString('base64')
    );
  });
});

describe('Anam.ai Audio Passthrough Session Token Broker', () => {
  it('returns MISSING_ANAM_KEY / MISSING_ANAM_AVATAR_ID when unconfigured and mints real passthrough token when configured', async () => {
    // 1. Unconfigured -> 503 MISSING_ANAM_KEY
    const serverNoKey = createAvatarServer({
      config: loadConfig({
        ANAM_API_KEY: '',
        ANAM_AVATAR_ID: '',
        GCP_SECRET_MANAGER_ENABLED: 'false',
        UPLOADS_DIR: makeTempDir(),
      }),
    });
    servers.push(serverNoKey);
    const { port: p1 } = await serverNoKey.start(0, '127.0.0.1');

    const resNoKey = await fetch(`http://127.0.0.1:${p1}/api/anam/session-token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(resNoKey.status).toBe(503);
    expect(((await resNoKey.json()) as ApiErrorResponse).code).toBe('MISSING_ANAM_KEY');

    // 2. Configured key (via Secret Manager fallback) + missing avatarId -> 400; with avatarId -> 200
    let sentUrl = '';
    let sentAuth = '';
    let sentBody: unknown = null;

    const mockAnamFetch: typeof fetch = async (input, init) => {
      sentUrl = String(input);
      sentAuth = String((init?.headers as Record<string, string>)?.Authorization ?? '');
      sentBody = JSON.parse(String(init?.body ?? '{}'));
      return new Response(JSON.stringify({ sessionToken: 'ephemeral_anam_tok_123' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const serverWithSm = createAvatarServer({
      config: loadConfig({
        ANAM_API_KEY: '',
        ANAM_AVATAR_ID: '',
        GEMINI_API_KEY: 'g-key',
        GCP_SECRET_MANAGER_ENABLED: 'true',
        UPLOADS_DIR: makeTempDir(),
      }),
      secretFetcher: async ({ secretName }) =>
        secretName === 'ANAM_API_KEY' ? 'anam_secret_from_sm' : null,
      anamFetchFn: mockAnamFetch,
    });
    servers.push(serverWithSm);
    const { port: p2 } = await serverWithSm.start(0, '127.0.0.1');

    const resNoAvatar = await fetch(`http://127.0.0.1:${p2}/api/anam/session-token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(resNoAvatar.status).toBe(400);
    expect(((await resNoAvatar.json()) as ApiErrorResponse).code).toBe('MISSING_ANAM_AVATAR_ID');

    const resOk = await fetch(`http://127.0.0.1:${p2}/api/anam/session-token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ avatarId: 'evan-anam-avatar-01' }),
    });
    expect(resOk.status).toBe(200);
    const tokenJson = (await resOk.json()) as AnamSessionTokenResponse;
    expect(tokenJson).toEqual({
      ok: true,
      sessionToken: 'ephemeral_anam_tok_123',
      avatarId: 'evan-anam-avatar-01',
      avatarModel: 'cara-4',
      audioSampleRate: 24000,
    });
    expect(sentUrl).toBe('https://api.anam.ai/v1/auth/session-token');
    expect(sentAuth).toBe('Bearer anam_secret_from_sm');
    expect(sentBody).toEqual({
      personaConfig: {
        avatarId: 'evan-anam-avatar-01',
        avatarModel: 'cara-4',
        enableAudioPassthrough: true,
      },
    });
  });
});

describe('Fast WAV header slice reader and MediaStore cache coherence', () => {
  it('parses full duration accurately from 4KB slice and falls back when metadata exceeds 4KB', () => {
    const dir = makeTempDir();

    // 1. Standard 3-second WAV (~144KB) — parsed solely from 4KB header probe
    const largeWav = makeWavBuffer({ durationSec: 3.0 });
    const largePath = path.join(dir, 'large.wav');
    fs.writeFileSync(largePath, largeWav);
    const sliceParsed = parseWavHeaderFromFile(largePath);
    const fullParsed = parseWavHeader(largeWav);
    expect(sliceParsed).toEqual(fullParsed);
    expect(sliceParsed?.durationSec).toBe(3);

    // 2. Oversized 6KB leading JUNK metadata before `data` — triggers automatic full-file fallback
    const junkSize = 6144;
    const dataSize = 24000 * 2 * 1; // 1.0s
    const totalSize = 44 + 8 + junkSize + dataSize;
    const padded = Buffer.alloc(totalSize);
    padded.write('RIFF', 0, 'ascii');
    padded.writeUInt32LE(totalSize - 8, 4);
    padded.write('WAVE', 8, 'ascii');
    padded.write('fmt ', 12, 'ascii');
    padded.writeUInt32LE(16, 16);
    padded.writeUInt16LE(1, 20);
    padded.writeUInt16LE(1, 22);
    padded.writeUInt32LE(24000, 24);
    padded.writeUInt32LE(48000, 28);
    padded.writeUInt16LE(2, 32);
    padded.writeUInt16LE(16, 34);
    padded.write('JUNK', 36, 'ascii');
    padded.writeUInt32LE(junkSize, 40);
    padded.write('data', 44 + junkSize, 'ascii');
    padded.writeUInt32LE(dataSize, 48 + junkSize);

    const paddedPath = path.join(dir, 'padded.wav');
    fs.writeFileSync(paddedPath, padded);
    const fallbackParsed = parseWavHeaderFromFile(paddedPath);
    expect(fallbackParsed).toEqual(parseWavHeader(padded));
    expect(fallbackParsed?.durationSec).toBe(1);
    expect(fallbackParsed?.isGeminiVoiceCloneCompatible).toBe(true);
  });

  it('invalidates MediaStore cached WAV metadata immediately on replace and reset', () => {
    const dir = makeTempDir();
    const store = new MediaStore({
      uploadsDir: dir,
      defaultHeadshotPath: DEFAULT_HEADSHOT_PATH,
    });

    store.saveVoiceSample(makeWavBuffer({ durationSec: 1.5 }));
    expect(store.getActiveVoiceSample()?.wavInfo?.durationSec).toBe(1.5);
    // Warm cache hit
    expect(store.getActiveVoiceSample()?.wavInfo?.durationSec).toBe(1.5);

    // Replace with new duration — must immediately reflect 2.5s
    store.saveVoiceSample(makeWavBuffer({ durationSec: 2.5 }));
    expect(store.getActiveVoiceSample()?.wavInfo?.durationSec).toBe(2.5);

    // Reset — must return null immediately
    store.resetVoiceSample();
    expect(store.getActiveVoiceSample()).toBeNull();
  });
});
