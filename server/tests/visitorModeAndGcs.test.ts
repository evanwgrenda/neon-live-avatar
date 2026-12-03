import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { LiveServerMessage } from '@google/genai';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import type {
  AnamSessionTokenResponse,
  ApiErrorResponse,
  HealthResponse,
  PersonaResponse,
  ServerMessage,
} from '../../shared/protocol.js';
import { createAvatarServer, type AvatarServerInstance } from '../src/app.js';
import {
  FALLBACK_KNOWLEDGE_SNAPSHOT_PATH,
  loadConfig,
} from '../src/config.js';
import {
  hydratePrivateGcsAssets,
  parseGcsUri,
} from '../src/gcsAssetLoader.js';
import type {
  LiveSessionConnectRequest,
  LiveSessionFactory,
} from '../src/geminiLiveBridge.js';
import { loadKnowledgeBase } from '../src/knowledgeParser.js';

const servers: AvatarServerInstance[] = [];
const sockets: WebSocket[] = [];
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'neon-avatar-prod-'));
  tempDirs.push(dir);
  return dir;
}

function make24kWav(durationSec = 0.25): Buffer {
  const dataSize = Math.round(24000 * 2 * durationSec);
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(24000, 24);
  buf.writeUInt32LE(48000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);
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

describe('Private GCS Asset Loader & Standalone Knowledge Snapshot', () => {
  it('validates gs:// URIs strictly and rejects path traversal or non-gs schemes', () => {
    expect(parseGcsUri('gs://neon-christmas-2026-private-avatar/neon-live-avatar/voice.wav')).toEqual({
      bucket: 'neon-christmas-2026-private-avatar',
      object: 'neon-live-avatar/voice.wav',
    });
    expect(parseGcsUri('https://storage.googleapis.com/bucket/file.wav')).toBeNull();
    expect(parseGcsUri('gs://my-bucket/../etc/passwd')).toBeNull();
    expect(parseGcsUri('gs://my-bucket/')).toBeNull();
  });

  it('hydrates private GCS assets with 0600 permissions and skips existing local files', async () => {
    const uploadsDir = makeTempDir();
    const fetchedUrls: string[] = [];
    const wavBytes = make24kWav(0.2);
    const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1]);

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      fetchedUrls.push(url);
      expect((init?.headers as Record<string, string>)?.Authorization).toBe('Bearer fake-gcs-tok');
      const body = url.includes('avatar.jpg') ? jpegBytes : wavBytes;
      return new Response(new Uint8Array(body), { status: 200 });
    };

    const first = await hydratePrivateGcsAssets(
      {
        uploadsDir,
        voiceSampleGcsUri: 'gs://neon-christmas-2026-private-avatar/neon-live-avatar/voice.wav',
        voiceConsentGcsUri: 'gs://neon-christmas-2026-private-avatar/neon-live-avatar/consent.wav',
        avatarImageGcsUri: 'gs://neon-christmas-2026-private-avatar/neon-live-avatar/avatar.jpg',
      },
      {
        tokenProvider: async () => 'fake-gcs-tok',
        fetchFn: mockFetch,
      }
    );

    expect(first.failed).toEqual([]);
    expect(first.downloaded.sort()).toEqual(['avatar.jpg', 'consent.wav', 'voice.wav']);
    expect(fetchedUrls.length).toBe(3);

    const voiceStat = fs.statSync(path.join(uploadsDir, 'voice.wav'));
    expect(voiceStat.mode & 0o777).toBe(0o600);

    // Second run skips already-hydrated files without making network calls
    const second = await hydratePrivateGcsAssets(
      {
        uploadsDir,
        voiceSampleGcsUri: 'gs://neon-christmas-2026-private-avatar/neon-live-avatar/voice.wav',
        voiceConsentGcsUri: 'gs://neon-christmas-2026-private-avatar/neon-live-avatar/consent.wav',
        avatarImageGcsUri: 'gs://neon-christmas-2026-private-avatar/neon-live-avatar/avatar.jpg',
      },
      {
        tokenProvider: async () => 'fake-gcs-tok',
        fetchFn: mockFetch,
      }
    );
    expect(second.downloaded).toEqual([]);
    expect(second.skipped.sort()).toEqual(['avatar.jpg', 'consent.wav', 'voice.wav']);
    expect(fetchedUrls.length).toBe(3);
  });

  it('loads the standalone knowledge/evan-knowledge.json snapshot cleanly without phone numbers', () => {
    expect(fs.existsSync(FALLBACK_KNOWLEDGE_SNAPSHOT_PATH)).toBe(true);
    const parsed = loadKnowledgeBase(FALLBACK_KNOWLEDGE_SNAPSHOT_PATH);
    expect(parsed.name).toBe('Evan Grenda');
    expect(parsed.role).toMatch(/Google/i);
    expect(parsed.bioSummary).toContain('Gemini');
    expect(parsed.venturesAndCommunity.some((v) => v.name.includes('Neon Christmas'))).toBe(true);
    expect(parsed.factCount).toBeGreaterThan(100);
    expect(parsed.links.some((l) => l.url.startsWith('tel:'))).toBe(false);
    const raw = fs.readFileSync(FALLBACK_KNOWLEDGE_SNAPSHOT_PATH, 'utf8');
    expect(raw).not.toContain('716-200-6934');
  });
});

describe('Locked Public Visitor Mode (uploads 403, Anam lock + rate limit, WS lock + concurrency cap)', () => {
  it('enforces 403 on uploads, locks Anam avatar & rate limits, and locks WS engine + cloned voice + session cap', async () => {
    const uploadsDir = makeTempDir();
    fs.writeFileSync(path.join(uploadsDir, 'voice.wav'), make24kWav(0.3));
    fs.writeFileSync(path.join(uploadsDir, 'consent.wav'), make24kWav(0.3));

    const capturedConnects: LiveSessionConnectRequest[] = [];
    const testSessionFactory: LiveSessionFactory = async (req) => {
      capturedConnects.push(req);
      queueMicrotask(() => {
        req.callbacks.onmessage({ setupComplete: {} } as LiveServerMessage);
      });
      return {
        sendRealtimeInput: () => {},
        sendClientContent: () => {},
        close: () => {},
      };
    };

    let anamRequestedAvatarId = '';
    const mockAnamFetch: typeof fetch = async (_input, init) => {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as {
        personaConfig?: { avatarId?: string };
      };
      anamRequestedAvatarId = parsed.personaConfig?.avatarId ?? '';
      return new Response(JSON.stringify({ sessionToken: 'locked-visitor-token' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const config = loadConfig({
      PUBLIC_VISITOR_MODE: 'true',
      MAX_CONCURRENT_SESSIONS: '1',
      ANAM_TOKEN_RATE_LIMIT_PER_MIN: '2',
      AVATAR_ENGINE: 'anam',
      GEMINI_API_KEY: 'test-key-visitor-mode',
      GEMINI_REPLICATED_VOICE_ID: 'voice_evan_prod_verified',
      ANAM_API_KEY: 'test-anam-key',
      ANAM_AVATAR_ID: 'evan-locked-avatar-id',
      GCP_SECRET_MANAGER_ENABLED: 'false',
      UPLOADS_DIR: uploadsDir,
    });

    const server = createAvatarServer({
      config,
      sessionFactory: testSessionFactory,
      anamFetchFn: mockAnamFetch,
    });
    servers.push(server);
    const { port } = await server.start(0, '127.0.0.1');
    const baseUrl = `http://127.0.0.1:${port}`;

    // 1. /api/health & /api/persona expose publicVisitorMode: true & verified replicatedVoiceId
    const health = (await (await fetch(`${baseUrl}/api/health`)).json()) as HealthResponse;
    const persona = (await (await fetch(`${baseUrl}/api/persona`)).json()) as PersonaResponse;
    expect(health.publicVisitorMode).toBe(true);
    expect(persona.publicVisitorMode).toBe(true);
    expect(persona.voiceReplicationReady).toBe(true);
    expect(persona.replicatedVoiceId).toBe('voice_evan_prod_verified');

    // 2. All upload/delete/enroll mutations return 403 VISITOR_MODE_LOCKED
    for (const [method, endpoint] of [
      ['POST', '/api/upload/avatar'],
      ['DELETE', '/api/upload/avatar'],
      ['POST', '/api/upload/voice'],
      ['DELETE', '/api/upload/voice'],
      ['POST', '/api/upload/consent'],
      ['DELETE', '/api/upload/consent'],
      ['POST', '/api/voice/enroll'],
    ] as const) {
      const res = await fetch(`${baseUrl}${endpoint}`, {
        method,
        body: method === 'POST' ? new Uint8Array(make24kWav(0.2)) : undefined,
      });
      expect(res.status).toBe(403);
      const err = (await res.json()) as ApiErrorResponse;
      expect(err.code).toBe('VISITOR_MODE_LOCKED');
    }

    // 3. POST /api/anam/session-token ignores visitor avatarId override & enforces rate limit
    const tok1 = await fetch(`${baseUrl}/api/anam/session-token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ avatarId: 'attacker-custom-avatar' }),
    });
    expect(tok1.status).toBe(200);
    expect(((await tok1.json()) as AnamSessionTokenResponse).avatarId).toBe(
      'evan-locked-avatar-id'
    );
    expect(anamRequestedAvatarId).toBe('evan-locked-avatar-id');

    const tok2 = await fetch(`${baseUrl}/api/anam/session-token`, { method: 'POST' });
    expect(tok2.status).toBe(200);
    const tok3 = await fetch(`${baseUrl}/api/anam/session-token`, { method: 'POST' });
    expect(tok3.status).toBe(429);
    expect(((await tok3.json()) as ApiErrorResponse).code).toBe('RATE_LIMITED');

    // 4. WS /ws/live locks session.start to Anam + cloned voice (ignoring visitor overrides)
    const ws1 = new WebSocket(`ws://127.0.0.1:${port}/ws/live`);
    sockets.push(ws1);
    await new Promise<void>((r) => ws1.once('open', () => r()));

    const ready1 = await new Promise<ServerMessage>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('timeout ready1')), 3000);
      ws1.on('message', (d, isBin) => {
        if (isBin) return;
        const m = JSON.parse(d.toString()) as ServerMessage;
        if (m.type === 'session.ready') {
          clearTimeout(t);
          resolve(m);
        }
      });
      // Attempt to override engine & disable voice cloning -> must be ignored!
      ws1.send(
        JSON.stringify({
          type: 'session.start',
          config: { avatarEngine: 'local-webgl', voiceId: 'Puck', useVoiceSample: false },
        })
      );
    });

    expect(ready1).toMatchObject({
      type: 'session.ready',
      avatarEngine: 'anam',
      voiceMode: 'voice-sample',
      voiceId: 'voice_evan_prod_verified',
    });
    expect(
      capturedConnects[0]?.config.speechConfig?.voiceConfig?.prebuiltVoiceConfig?.voiceName
    ).toBe('Charon');
    expect(
      capturedConnects[0]?.config.speechConfig?.voiceConfig?.replicatedVoiceConfig
    ).toBeUndefined();

    // 5. Second concurrent WS session exceeds MAX_CONCURRENT_SESSIONS=1 -> MAX_SESSIONS_REACHED
    const ws2 = new WebSocket(`ws://127.0.0.1:${port}/ws/live`);
    sockets.push(ws2);
    await new Promise<void>((r) => ws2.once('open', () => r()));

    const err2 = await new Promise<ServerMessage>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('timeout err2')), 3000);
      ws2.on('message', (d, isBin) => {
        if (isBin) return;
        const m = JSON.parse(d.toString()) as ServerMessage;
        if (m.type === 'error') {
          clearTimeout(t);
          resolve(m);
        }
      });
      ws2.send(JSON.stringify({ type: 'session.start' }));
    });
    expect(err2.type === 'error' && err2.code).toBe('MAX_SESSIONS_REACHED');
  });
});
