import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { LiveServerMessage } from '@google/genai';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import type { ApiErrorResponse, HealthResponse, ServerMessage } from '../../shared/protocol.js';
import { createAvatarServer, type AvatarServerInstance } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import type { LiveSessionFactory } from '../src/geminiLiveBridge.js';
import { DailySpendGuard, hashClientIp } from '../src/spendGuard.js';

const servers: AvatarServerInstance[] = [];
const sockets: WebSocket[] = [];
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'neon-spend-guard-'));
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
    if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('DailySpendGuard (kill switch, daily caps, per-IP caps, UTC rollover, Firestore sync)', () => {
  it('enforces total daily cap, Anam daily cap, per-IP cap, and resets cleanly at UTC midnight', async () => {
    let fakeNow = Date.parse('2026-12-03T23:59:50Z');
    const guard = new DailySpendGuard({
      gcpProjectId: 'neon-christmas-2026',
      firestoreEnabled: false,
      killSwitchEnabled: false,
      dailySessionCap: 3,
      dailyAnamSessionCap: 2,
      dailyPerIpSessionCap: 2,
      maxSessionDurationSec: 180,
      sessionIdleTimeoutSec: 45,
      nowFn: () => fakeNow,
    });

    // Visitor A: 2 Anam tokens allowed, 3rd blocked by per-IP cap
    expect((await guard.checkAndConsumeAnamToken('1.1.1.1')).allowed).toBe(true);
    expect((await guard.checkAndConsumeAnamToken('1.1.1.1')).allowed).toBe(true);
    const ipCapRes = await guard.checkAndConsumeAnamToken('1.1.1.1');
    expect(ipCapRes.allowed).toBe(false);
    if (!ipCapRes.allowed) expect(ipCapRes.code).toBe('IP_DAILY_CAP_REACHED');

    // Visitor B: Anam daily cap (2) already hit -> returns ANAM_DAILY_CAP_REACHED with Local WebGL fallback flag
    const anamCapRes = await guard.checkAndConsumeAnamToken('2.2.2.2');
    expect(anamCapRes.allowed).toBe(false);
    if (!anamCapRes.allowed) {
      expect(anamCapRes.code).toBe('ANAM_DAILY_CAP_REACHED');
      expect(anamCapRes.fallbackToLocalWebgl).toBe(true);
    }

    // Live sessions: 3 total allowed across IPs, 4th blocked by DAILY_SESSION_CAP_REACHED
    expect((await guard.checkAndConsumeLiveSession('1.1.1.1')).allowed).toBe(true);
    expect((await guard.checkAndConsumeLiveSession('1.1.1.1')).allowed).toBe(true);
    expect((await guard.checkAndConsumeLiveSession('2.2.2.2')).allowed).toBe(true);
    const totalCapRes = await guard.checkAndConsumeLiveSession('3.3.3.3');
    expect(totalCapRes.allowed).toBe(false);
    if (!totalCapRes.allowed) expect(totalCapRes.code).toBe('DAILY_SESSION_CAP_REACHED');

    // Midnight UTC rollover resets all counters automatically
    fakeNow = Date.parse('2026-12-04T00:00:05Z');
    expect((await guard.checkAndConsumeAnamToken('1.1.1.1')).allowed).toBe(true);
    expect((await guard.checkAndConsumeLiveSession('1.1.1.1')).allowed).toBe(true);
    expect(guard.getSnapshot().dateUtc).toBe('2026-12-04');
  });

  it('hydrates existing daily usage from Firestore REST and writes atomic increments using hashed IPs', async () => {
    const ipHash = hashClientIp('203.0.113.42');
    const commitBodies: string[] = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (init?.method === 'GET' && url.includes('/documents/neon_avatar_usage/2026-12-03')) {
        return new Response(
          JSON.stringify({
            fields: {
              totalSessions: { integerValue: '49' },
              anamTokens: { integerValue: '29' },
              ipSessions: { mapValue: { fields: { [ipHash]: { integerValue: '1' } } } },
              ipAnamTokens: { mapValue: { fields: { [ipHash]: { integerValue: '1' } } } },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (init?.method === 'POST' && url.includes(':commit')) {
        commitBodies.push(String(init.body ?? ''));
        return new Response(JSON.stringify({ writeResults: [{}] }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    };

    const guard = new DailySpendGuard({
      gcpProjectId: 'neon-christmas-2026',
      firestoreEnabled: true,
      killSwitchEnabled: false,
      dailySessionCap: 50,
      dailyAnamSessionCap: 30,
      dailyPerIpSessionCap: 5,
      maxSessionDurationSec: 180,
      sessionIdleTimeoutSec: 45,
      tokenProvider: async () => 'fake-firestore-token',
      fetchFn: mockFetch,
      nowFn: () => Date.parse('2026-12-03T18:00:00Z'),
    });

    const synced = await guard.syncFromFirestore(true);
    expect(synced).toBe(true);
    expect(guard.getSnapshot()).toMatchObject({
      totalSessionsToday: 49,
      anamTokensToday: 29,
      firestoreBacked: true,
    });

    // 50th session & 30th Anam token allowed, 51st & 31st blocked!
    expect((await guard.checkAndConsumeAnamToken('203.0.113.42')).allowed).toBe(true);
    const overAnam = await guard.checkAndConsumeAnamToken('203.0.113.99');
    expect(overAnam.allowed).toBe(false);

    expect((await guard.checkAndConsumeLiveSession('203.0.113.42')).allowed).toBe(true);
    const overTotal = await guard.checkAndConsumeLiveSession('203.0.113.99');
    expect(overTotal.allowed).toBe(false);

    await new Promise((r) => setTimeout(r, 20));
    expect(commitBodies.length).toBe(2);
    // Raw IP must NEVER appear in Firestore payloads
    expect(commitBodies.join('\n')).not.toContain('203.0.113.42');
    expect(commitBodies.join('\n')).toContain(ipHash);
  });

  it('enforces kill switch, /api/health spendGuard telemetry, and server-side idle/duration cutoffs on /ws/live', async () => {
    const sessionFactory: LiveSessionFactory = async (req) => {
      queueMicrotask(() => req.callbacks.onmessage({ setupComplete: {} } as LiveServerMessage));
      return { sendRealtimeInput: () => {}, sendClientContent: () => {}, close: () => {} };
    };

    // 1. Kill switch blocks both Anam token minting (503) and WS session.start
    const killConfig = loadConfig({
      PUBLIC_VISITOR_MODE: 'true',
      LIVE_AVATAR_KILL_SWITCH: 'true',
      GEMINI_API_KEY: 'test-key-kill',
      ANAM_API_KEY: 'test-anam-key',
      ANAM_AVATAR_ID: 'evan-id',
      GCP_SECRET_MANAGER_ENABLED: 'false',
      UPLOADS_DIR: makeTempDir(),
    });
    const killServer = createAvatarServer({ config: killConfig, sessionFactory });
    servers.push(killServer);
    const { port: killPort } = await killServer.start(0, '127.0.0.1');

    const health = (await (await fetch(`http://127.0.0.1:${killPort}/api/health`)).json()) as HealthResponse;
    expect(health.spendGuard?.killSwitchEnabled).toBe(true);

    const tokRes = await fetch(`http://127.0.0.1:${killPort}/api/anam/session-token`, { method: 'POST' });
    expect(tokRes.status).toBe(503);
    expect(((await tokRes.json()) as ApiErrorResponse).code).toBe('KILL_SWITCH_ACTIVE');

    const wsKill = new WebSocket(`ws://127.0.0.1:${killPort}/ws/live`);
    sockets.push(wsKill);
    const killMessages: ServerMessage[] = [];
    wsKill.on('message', (d, isBin) => {
      if (!isBin) killMessages.push(JSON.parse(d.toString('utf8')) as ServerMessage);
    });
    await new Promise<void>((resolve) => wsKill.once('open', () => resolve()));
    wsKill.send(JSON.stringify({ type: 'session.start' }));
    await new Promise((r) => setTimeout(r, 40));
    expect(killMessages.some((m) => m.type === 'error' && m.code === 'KILL_SWITCH_ACTIVE')).toBe(true);

    // 2. Idle silence timeout terminates an abandoned WS session cleanly
    const idleConfig = loadConfig({
      PUBLIC_VISITOR_MODE: 'true',
      SESSION_IDLE_TIMEOUT_SEC: '1',
      MAX_SESSION_DURATION_SEC: '60',
      GEMINI_API_KEY: 'test-key-idle',
      GCP_SECRET_MANAGER_ENABLED: 'false',
      UPLOADS_DIR: makeTempDir(),
    });
    const idleServer = createAvatarServer({ config: idleConfig, sessionFactory });
    servers.push(idleServer);
    const { port: idlePort } = await idleServer.start(0, '127.0.0.1');

    const wsIdle = new WebSocket(`ws://127.0.0.1:${idlePort}/ws/live`);
    sockets.push(wsIdle);
    const idleMessages: ServerMessage[] = [];
    let closed = false;
    wsIdle.on('message', (d, isBin) => {
      if (!isBin) idleMessages.push(JSON.parse(d.toString('utf8')) as ServerMessage);
    });
    wsIdle.on('close', () => {
      closed = true;
    });
    await new Promise<void>((resolve) => wsIdle.once('open', () => resolve()));
    wsIdle.send(JSON.stringify({ type: 'session.start' }));
    await new Promise((r) => setTimeout(r, 1250));

    expect(idleMessages.some((m) => m.type === 'error' && m.code === 'SESSION_IDLE_TIMEOUT')).toBe(true);
    expect(closed).toBe(true);
  });
});
