import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { LiveServerMessage } from '@google/genai';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import type { HealthResponse, ServerMessage } from '../../shared/protocol.js';
import { createAvatarServer, type AvatarServerInstance } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import type { LiveSessionFactory } from '../src/geminiLiveBridge.js';
import {
  DEFAULT_GCP_PROJECT_ID,
  DEFAULT_GEMINI_API_KEY_SECRET,
  hydrateGeminiApiKey,
  isValidGcpProjectId,
  isValidSecretName,
  SecretCache,
  type SecretFetcher,
} from '../src/secretManager.js';

const servers: AvatarServerInstance[] = [];
const sockets: WebSocket[] = [];
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'neon-avatar-sm-'));
  tempDirs.push(dir);
  return dir;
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

describe('GCP Secret Manager fallback loader', () => {
  it('validates GCP project IDs and secret names strictly', () => {
    expect(isValidGcpProjectId('neon-christmas-2026')).toBe(true);
    expect(isValidGcpProjectId('bad project; rm -rf')).toBe(false);
    expect(isValidSecretName('GEMINI_API_KEY')).toBe(true);
    expect(isValidSecretName('../evil')).toBe(false);
  });

  it('prefers explicit env GEMINI_API_KEY over GCP Secret Manager without calling fetcher', async () => {
    let calls = 0;
    const fetcher: SecretFetcher = async () => {
      calls++;
      return 'should-not-be-used';
    };

    const config = loadConfig({
      GEMINI_API_KEY: 'explicit-env-key',
      UPLOADS_DIR: makeTempDir(),
    });

    const result = await hydrateGeminiApiKey(config, {
      cache: new SecretCache(),
      fetcher,
    });

    expect(result).toEqual({ apiKey: 'explicit-env-key', source: 'env' });
    expect(calls).toBe(0);
  });

  it('falls back to GCP Secret Manager using default project/secret and caches the result in memory', async () => {
    let calls = 0;
    let requestedProject = '';
    let requestedSecret = '';
    const fetcher: SecretFetcher = async ({ projectId, secretName }) => {
      calls++;
      requestedProject = projectId;
      requestedSecret = secretName;
      return 'hydrated-from-secret-manager\n';
    };

    const cache = new SecretCache();
    const configA = loadConfig({
      GEMINI_API_KEY: '',
      GOOGLE_API_KEY: '',
      UPLOADS_DIR: makeTempDir(),
    });
    const configB = loadConfig({
      GEMINI_API_KEY: '',
      GOOGLE_API_KEY: '',
      UPLOADS_DIR: makeTempDir(),
    });

    const [resA, resB] = await Promise.all([
      hydrateGeminiApiKey(configA, { cache, fetcher }),
      hydrateGeminiApiKey(configB, { cache, fetcher }),
    ]);

    expect(requestedProject).toBe(DEFAULT_GCP_PROJECT_ID);
    expect(requestedSecret).toBe(DEFAULT_GEMINI_API_KEY_SECRET);
    expect(resA).toEqual({
      apiKey: 'hydrated-from-secret-manager',
      source: 'gcp-secret-manager',
    });
    expect(resB).toEqual({
      apiKey: 'hydrated-from-secret-manager',
      source: 'gcp-secret-manager',
    });
    expect(configA.geminiApiKey).toBe('hydrated-from-secret-manager');
    // Concurrent and repeated lookups share one fetch call
    expect(calls).toBe(1);
  });

  it('falls back cleanly to MISSING_API_KEY when GCP Secret Manager is unavailable or throws', async () => {
    const failingFetcher: SecretFetcher = async () => {
      throw new Error('gcloud auth required');
    };

    const config = loadConfig({
      GEMINI_API_KEY: '',
      GOOGLE_API_KEY: '',
      UPLOADS_DIR: makeTempDir(),
    });

    const res = await hydrateGeminiApiKey(config, {
      cache: new SecretCache(),
      fetcher: failingFetcher,
    });
    expect(res).toEqual({ apiKey: '', source: 'none' });
    expect(config.geminiApiKey).toBe('');
  });

  it('hydrates GEMINI_API_KEY on server startup for /api/health and live WebSocket sessions', async () => {
    let capturedApiKey = '';
    const testSessionFactory: LiveSessionFactory = async (req) => {
      capturedApiKey = req.apiKey;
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
      GOOGLE_API_KEY: '',
      GCP_PROJECT_ID: 'neon-christmas-2026',
      GEMINI_API_KEY_SECRET: 'GEMINI_API_KEY',
      UPLOADS_DIR: makeTempDir(),
    });

    const server = createAvatarServer({
      config,
      sessionFactory: testSessionFactory,
      secretFetcher: async () => 'sm-hydrated-key-for-test',
    });
    servers.push(server);
    const { port } = await server.start(0, '127.0.0.1');

    expect(server.getApiKeySource()).toBe('gcp-secret-manager');

    const healthRes = await fetch(`http://127.0.0.1:${port}/api/health`);
    const health = (await healthRes.json()) as HealthResponse;
    expect(health.geminiConfigured).toBe(true);

    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/live`);
    sockets.push(ws);
    await new Promise<void>((resolve) => ws.once('open', () => resolve()));

    const received: ServerMessage[] = [];
    const readyPromise = new Promise<ServerMessage>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for session.ready')), 3000);
      ws.on('message', (data, isBinary) => {
        if (isBinary) return;
        const msg = JSON.parse(data.toString()) as ServerMessage;
        received.push(msg);
        if (msg.type === 'session.ready') {
          clearTimeout(timer);
          resolve(msg);
        }
      });
    });

    ws.send(JSON.stringify({ type: 'session.start' }));
    const ready = await readyPromise;
    expect(ready.type).toBe('session.ready');
    expect(capturedApiKey).toBe('sm-hydrated-key-for-test');
    expect(received.some((m) => m.type === 'error')).toBe(false);
  });
});
