import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { LiveCallbacks, LiveServerMessage } from '@google/genai';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import type { ClientMessage, ServerMessage } from '../../shared/protocol.js';
import { createAvatarServer, type AvatarServerInstance } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import type {
  LiveSessionConnectRequest,
  LiveSessionFactory,
  LiveSessionHandle,
} from '../src/geminiLiveBridge.js';

const servers: AvatarServerInstance[] = [];
const sockets: WebSocket[] = [];
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'neon-avatar-ws-'));
  tempDirs.push(dir);
  return dir;
}

interface WsHarness {
  ws: WebSocket;
  jsonMessages: ServerMessage[];
  binaryChunks: Buffer[];
  sendJson: (msg: ClientMessage) => void;
  sendBinary: (buf: Buffer) => void;
  waitForJson: (predicate: (m: ServerMessage) => boolean, timeoutMs?: number) => Promise<ServerMessage>;
  waitForBinaryCount: (count: number, timeoutMs?: number) => Promise<Buffer[]>;
}

async function connectWs(url: string): Promise<WsHarness> {
  const ws = new WebSocket(url);
  sockets.push(ws);

  const jsonMessages: ServerMessage[] = [];
  const binaryChunks: Buffer[] = [];
  const waiters: Array<() => void> = [];

  const notify = () => {
    for (const fn of waiters) fn();
  };

  ws.on('message', (data, isBinary) => {
    if (isBinary) {
      binaryChunks.push(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer));
    } else {
      const text = Buffer.isBuffer(data) ? data.toString('utf8') : String(data);
      jsonMessages.push(JSON.parse(text) as ServerMessage);
    }
    notify();
  });

  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', (err) => reject(err));
  });

  const waitForJson = (
    predicate: (m: ServerMessage) => boolean,
    timeoutMs = 3000
  ): Promise<ServerMessage> => {
    const existing = jsonMessages.find(predicate);
    if (existing) return Promise.resolve(existing);

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(
          new Error(
            `Timed out waiting for WS JSON message. Received: ${JSON.stringify(jsonMessages)}`
          )
        );
      }, timeoutMs);

      const check = () => {
        const hit = jsonMessages.find(predicate);
        if (hit) {
          clearTimeout(timer);
          resolve(hit);
        }
      };
      waiters.push(check);
    });
  };

  const waitForBinaryCount = (count: number, timeoutMs = 3000): Promise<Buffer[]> => {
    if (binaryChunks.length >= count) return Promise.resolve(binaryChunks);

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(
          new Error(`Timed out waiting for ${count} binary frames (got ${binaryChunks.length})`)
        );
      }, timeoutMs);

      const check = () => {
        if (binaryChunks.length >= count) {
          clearTimeout(timer);
          resolve(binaryChunks);
        }
      };
      waiters.push(check);
    });
  };

  return {
    ws,
    jsonMessages,
    binaryChunks,
    sendJson: (msg) => ws.send(JSON.stringify(msg)),
    sendBinary: (buf) => ws.send(buf, { binary: true }),
    waitForJson,
    waitForBinaryCount,
  };
}

afterEach(async () => {
  while (sockets.length > 0) {
    const ws = sockets.pop();
    if (ws && ws.readyState !== WebSocket.CLOSED) {
      ws.close();
    }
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

describe('WebSocket /ws/live protocol, Gemini 4 Live config, and barge-in handling', () => {
  it('returns MISSING_API_KEY error on session.start without faking audio when GEMINI_API_KEY is unset', async () => {
    const config = loadConfig({
      GEMINI_API_KEY: '',
      GOOGLE_API_KEY: '',
      GCP_SECRET_MANAGER_ENABLED: 'false',
      UPLOADS_DIR: makeTempDir(),
    });
    const server = createAvatarServer({ config });
    servers.push(server);
    const { port } = await server.start(0, '127.0.0.1');

    const client = await connectWs(`ws://127.0.0.1:${port}/ws/live`);
    await client.waitForJson((m) => m.type === 'state' && m.state === 'idle');

    client.sendJson({ type: 'session.start' });

    const err = await client.waitForJson((m) => m.type === 'error');
    expect(err.type === 'error' && err.code).toBe('MISSING_API_KEY');
    expect(client.binaryChunks.length).toBe(0);
  });

  it('wires Gemini 4 Live config, streams bidirectional PCM audio, filters thoughts, and forwards barge-in interrupts', async () => {
    let capturedReq: LiveSessionConnectRequest | null = null;
    let capturedCallbacks: LiveCallbacks | null = null;
    const sentRealtimeInputs: unknown[] = [];
    const sentClientContents: unknown[] = [];
    let closedCount = 0;

    const testSessionFactory: LiveSessionFactory = async (req) => {
      capturedReq = req;
      capturedCallbacks = req.callbacks;
      const handle: LiveSessionHandle = {
        sendRealtimeInput: (params) => {
          sentRealtimeInputs.push(params);
        },
        sendClientContent: (params) => {
          sentClientContents.push(params);
        },
        close: () => {
          closedCount++;
        },
      };
      // Simulate upstream setupComplete immediately after connect resolves
      queueMicrotask(() => {
        req.callbacks.onmessage({ setupComplete: {} } as LiveServerMessage);
      });
      return handle;
    };

    const config = loadConfig({
      GEMINI_API_KEY: 'test-key-for-protocol-harness-only',
      UPLOADS_DIR: makeTempDir(),
    });
    const server = createAvatarServer({ config, sessionFactory: testSessionFactory });
    servers.push(server);
    const { port } = await server.start(0, '127.0.0.1');

    const client = await connectWs(`ws://127.0.0.1:${port}/ws/live`);
    client.sendJson({
      type: 'session.start',
      config: { voiceId: 'Orus', thinkingLevel: 'medium' },
    });

    const ready = await client.waitForJson((m) => m.type === 'session.ready');
    expect(ready).toMatchObject({
      type: 'session.ready',
      model: 'gemini-4-live',
      voiceId: 'Orus',
      voiceMode: 'preset-voice',
      thinkingLevel: 'medium',
      outputSampleRate: 24000,
    });

    // Verify exact Gemini 4 Live API parameters passed to @google/genai
    expect(capturedReq).not.toBeNull();
    const req = capturedReq!;
    expect(req.model).toBe('gemini-4-live');
    expect(req.apiVersion).toBe('v1beta');
    expect(req.config.responseModalities).toEqual(['AUDIO']);
    expect(req.config.thinkingConfig?.thinkingLevel).toBe('MEDIUM');
    expect(req.config.realtimeInputConfig?.activityHandling).toBe('START_OF_ACTIVITY_INTERRUPTS');
    expect(req.config.realtimeInputConfig?.automaticActivityDetection?.disabled).toBe(false);
    expect(req.config.speechConfig?.voiceConfig?.prebuiltVoiceConfig?.voiceName).toBe('Orus');
    expect(String(req.config.systemInstruction)).toContain('Evan Grenda');
    expect(String(req.config.systemInstruction)).toContain('Voice AI');

    // Stream client 16kHz PCM audio binary frame -> forwarded to Gemini realtimeInput
    const micChunk = Buffer.from([0x10, 0x00, 0x20, 0x00, 0x30, 0x00, 0x40, 0x00]);
    client.sendBinary(micChunk);
    await new Promise((r) => setTimeout(r, 40));
    expect(sentRealtimeInputs.length).toBe(1);
    expect(sentRealtimeInputs[0]).toEqual({
      audio: {
        mimeType: 'audio/pcm;rate=16000',
        data: micChunk.toString('base64'),
      },
    });

    // Send text.turn -> forwarded to Gemini sendClientContent
    client.sendJson({ type: 'text.turn', text: 'Tell me about your AWS Voice AI work.' });
    await new Promise((r) => setTimeout(r, 40));
    expect(sentClientContents.length).toBe(1);

    // Simulate upstream Gemini 24kHz PCM audio + output transcription + internal thought (must be filtered)
    const outPcm = Buffer.from([0x01, 0x02, 0x03, 0x04, 0x05, 0x06]);
    capturedCallbacks!.onmessage({
      serverContent: {
        outputTranscription: { text: 'At AWS, I built a $150M Voice AI pipeline.', finished: false },
        modelTurn: {
          parts: [
            { text: 'internal reasoning thought', thought: true },
            { inlineData: { mimeType: 'audio/pcm;rate=24000', data: outPcm.toString('base64') } },
          ],
        },
      },
    } as LiveServerMessage);

    const chunks = await client.waitForBinaryCount(1);
    expect(chunks[0].equals(outPcm)).toBe(true);
    const speakingState = await client.waitForJson(
      (m) => m.type === 'state' && m.state === 'speaking'
    );
    expect(speakingState.type).toBe('state');
    const metric = await client.waitForJson((m) => m.type === 'metrics');
    expect(metric.type === 'metrics' && metric.model).toBe('gemini-4-live');
    const outTx = await client.waitForJson((m) => m.type === 'transcript.output');
    expect(outTx.type === 'transcript.output' && outTx.text).toContain('$150M Voice AI pipeline');

    // 1. Server-side VAD barge-in interruption
    capturedCallbacks!.onmessage({
      serverContent: { interrupted: true },
    } as LiveServerMessage);

    const bargeIn = await client.waitForJson(
      (m) => m.type === 'interrupted' && m.reason === 'barge-in'
    );
    expect(bargeIn).toEqual({ type: 'interrupted', reason: 'barge-in' });

    // 2. Client-initiated interrupt while speaking must keep suppressing trailing audio
    // even as continuous ambient mic PCM chunks keep streaming over the WebSocket.
    const secondTurnPcm = Buffer.from([0x11, 0x22, 0x33, 0x44]);
    capturedCallbacks!.onmessage({
      serverContent: {
        modelTurn: {
          parts: [
            {
              inlineData: {
                mimeType: 'audio/pcm;rate=24000',
                data: secondTurnPcm.toString('base64'),
              },
            },
          ],
        },
      },
    } as LiveServerMessage);
    await client.waitForBinaryCount(2);

    client.sendJson({ type: 'client.interrupt' });
    const clientInt = await client.waitForJson(
      (m) => m.type === 'interrupted' && m.reason === 'client'
    );
    expect(clientInt).toEqual({ type: 'interrupted', reason: 'client' });

    // Stream continuous silent & ambient mic PCM frames immediately after client.interrupt
    const silentMicFrame = Buffer.alloc(640, 0);
    client.sendBinary(silentMicFrame);
    client.sendBinary(micChunk);
    await new Promise((r) => setTimeout(r, 40));

    // Trailing audio from the interrupted turn must STILL be suppressed!
    const trailingPcm = Buffer.from([0x99, 0x88, 0x77, 0x66]);
    capturedCallbacks!.onmessage({
      serverContent: {
        modelTurn: {
          parts: [
            {
              inlineData: {
                mimeType: 'audio/pcm;rate=24000',
                data: trailingPcm.toString('base64'),
              },
            },
          ],
        },
      },
    } as LiveServerMessage);
    await new Promise((r) => setTimeout(r, 40));
    expect(client.binaryChunks.length).toBe(2);

    // Turn complete re-arms normal playback
    capturedCallbacks!.onmessage({
      serverContent: { turnComplete: true },
    } as LiveServerMessage);
    await client.waitForJson((m) => m.type === 'turn.complete');

    // 3. Interrupting while already `listening` must NOT swallow the next model turn
    client.sendJson({ type: 'client.interrupt' });
    await new Promise((r) => setTimeout(r, 30));

    const thirdTurnPcm = Buffer.from([0xaa, 0xbb, 0xcc, 0xdd]);
    capturedCallbacks!.onmessage({
      serverContent: {
        modelTurn: {
          parts: [
            {
              inlineData: {
                mimeType: 'audio/pcm;rate=24000',
                data: thirdTurnPcm.toString('base64'),
              },
            },
          ],
        },
      },
    } as LiveServerMessage);
    const chunksAfterIdleInt = await client.waitForBinaryCount(3);
    expect(chunksAfterIdleInt[2].equals(thirdTurnPcm)).toBe(true);

    capturedCallbacks!.onmessage({
      serverContent: { turnComplete: true },
    } as LiveServerMessage);
    await new Promise((r) => setTimeout(r, 30));

    // 4. TTFB accuracy: silent mic PCM chunks during `thinking` must NOT reset lastUserActivityAt
    const metricsCountBefore = client.jsonMessages.filter((m) => m.type === 'metrics').length;
    client.sendJson({ type: 'text.turn', text: 'What did you build at Deloitte?' });
    await new Promise((r) => setTimeout(r, 45));
    client.sendBinary(silentMicFrame);
    await new Promise((r) => setTimeout(r, 45));

    const fourthTurnPcm = Buffer.from([0x0a, 0x0b, 0x0c, 0x0d]);
    capturedCallbacks!.onmessage({
      serverContent: {
        modelTurn: {
          parts: [
            {
              inlineData: {
                mimeType: 'audio/pcm;rate=24000',
                data: fourthTurnPcm.toString('base64'),
              },
            },
          ],
        },
      },
    } as LiveServerMessage);
    await client.waitForBinaryCount(4);

    const metricsAfter = client.jsonMessages.filter(
      (m): m is Extract<ServerMessage, { type: 'metrics' }> => m.type === 'metrics'
    );
    expect(metricsAfter.length).toBeGreaterThan(metricsCountBefore);
    const latestMetric = metricsAfter[metricsAfter.length - 1];
    expect(latestMetric.ttfbMs).toBeGreaterThanOrEqual(70);

    // Session stop cleanly closes upstream Gemini session
    client.sendJson({ type: 'session.stop' });
    await new Promise((r) => setTimeout(r, 40));
    expect(closedCount).toBe(1);
  });

  it('triggers a one-shot silent opening intro when autoGreet is true (zero transcript.input) and stays silent when false or omitted', async () => {
    const sentClientContents: unknown[] = [];

    // Simulate real @google/genai timing where setupComplete arrives inside onmessage BEFORE sessionFactory resolves
    const sessionFactory: LiveSessionFactory = async (req) => {
      req.callbacks.onmessage({ setupComplete: {} } as LiveServerMessage);
      return {
        sendRealtimeInput: () => {},
        sendClientContent: (payload) => {
          sentClientContents.push(payload);
        },
        close: () => {},
      };
    };

    const config = loadConfig({
      ...process.env,
      GEMINI_API_KEY: 'test-key-autogreet',
      GEMINI_REPLICATED_VOICE_ID: '',
      GCP_SECRET_MANAGER_ENABLED: 'false',
      PUBLIC_VISITOR_MODE: 'true',
      UPLOADS_DIR: makeTempDir(),
    });

    const server = createAvatarServer({ config, sessionFactory });
    servers.push(server);
    const { port } = await server.start(0, '127.0.0.1');

    const client = await connectWs(`ws://127.0.0.1:${port}/ws/live`);
    await client.waitForJson((m) => m.type === 'state' && m.state === 'idle');

    // 1. autoGreet: true -> triggers silent sendClientContent immediately after session.ready with ZERO transcript.input
    client.sendJson({ type: 'session.start', config: { autoGreet: true } });
    await client.waitForJson((m) => m.type === 'session.ready');
    await client.waitForJson((m) => m.type === 'state' && m.state === 'thinking');
    await new Promise((r) => setTimeout(r, 30));

    expect(sentClientContents.length).toBe(1);
    expect(JSON.stringify(sentClientContents[0])).toContain('Start Conversation');
    expect(client.jsonMessages.some((m) => m.type === 'transcript.input')).toBe(false);

    // 2. autoGreet: false -> MUST NOT trigger unsolicited intro (even in Public Visitor Mode)
    client.sendJson({ type: 'session.stop' });
    await new Promise((r) => setTimeout(r, 20));
    const countBeforeFalse = sentClientContents.length;
    client.sendJson({ type: 'session.start', config: { autoGreet: false } });
    await new Promise((r) => setTimeout(r, 50));
    expect(sentClientContents.length).toBe(countBeforeFalse);

    // 3. omitted autoGreet -> MUST NOT trigger unsolicited intro
    client.sendJson({ type: 'session.stop' });
    await new Promise((r) => setTimeout(r, 20));
    client.sendJson({ type: 'session.start' });
    await new Promise((r) => setTimeout(r, 50));
    expect(sentClientContents.length).toBe(countBeforeFalse);
  });
});
