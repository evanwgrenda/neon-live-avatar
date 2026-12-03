import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ServerMessage } from '../../shared/protocol.js';
import { loadConfig } from '../src/config.js';
import { GeminiLiveBridge } from '../src/geminiLiveBridge.js';
import { KnowledgeStore } from '../src/knowledgeParser.js';
import { MediaStore } from '../src/mediaStore.js';
import { hydrateGeminiApiKey, SecretCache } from '../src/secretManager.js';

const config = loadConfig();
const tempUploads = fs.mkdtempSync(path.join(os.tmpdir(), 'neon-avatar-live-'));

beforeAll(async () => {
  await hydrateGeminiApiKey(config, { cache: new SecretCache() });
});

afterAll(() => {
  if (fs.existsSync(tempUploads)) {
    fs.rmSync(tempUploads, { recursive: true, force: true });
  }
});

async function runLiveTurn(
  bridge: GeminiLiveBridge,
  events: ServerMessage[],
  audioChunks: Buffer[],
  prompt: string,
  timeoutMs = 25000
): Promise<{ transcript: string; audioBytes: number }> {
  const startEventIdx = events.length;
  const startAudioIdx = audioChunks.length;

  bridge.sendTextTurn(prompt);

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const slice = events.slice(startEventIdx);
    const err = slice.find((e) => e.type === 'error');
    if (err && err.type === 'error') {
      throw new Error(`Gemini Live error (${err.code}): ${err.message}`);
    }
    if (slice.some((e) => e.type === 'turn.complete')) {
      const transcript = slice
        .filter(
          (e): e is Extract<ServerMessage, { type: 'transcript.output' }> =>
            e.type === 'transcript.output'
        )
        .map((e) => e.text)
        .join(' ')
        .trim();
      const audioBytes = audioChunks
        .slice(startAudioIdx)
        .reduce((acc, chunk) => acc + chunk.length, 0);
      return { transcript, audioBytes };
    }
    await new Promise((r) => setTimeout(r, 100));
  }

  throw new Error(`Timed out waiting for turn.complete for prompt: "${prompt}"`);
}

describe('REAL Gemini 4 Live API Smoke Test (env or GCP Secret Manager)', () => {
  it('connects to real gemini-4-live, answers grounded resume questions with real PCM audio, and deflects out-of-scope personal questions', async (ctx) => {
    if (!config.geminiApiKey) {
      ctx.skip();
      return;
    }

    const events: ServerMessage[] = [];
    const audioChunks: Buffer[] = [];

    const bridge = new GeminiLiveBridge({
      config: { ...config, uploadsDir: tempUploads },
      knowledgeStore: new KnowledgeStore(config.knowledgeBasePath),
      mediaStore: new MediaStore({
        uploadsDir: tempUploads,
        defaultHeadshotPath: config.headshotPath,
      }),
      sink: {
        sendJson: (msg) => events.push(msg),
        sendAudioPcm: (pcm) => audioChunks.push(pcm),
      },
    });

    try {
      await bridge.start({ thinkingLevel: 'low' });

      const readyDeadline = Date.now() + 15000;
      while (!events.some((e) => e.type === 'session.ready') && Date.now() < readyDeadline) {
        const err = events.find((e) => e.type === 'error');
        if (err && err.type === 'error') {
          throw new Error(`Live connect failed (${err.code}): ${err.message}`);
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(events.some((e) => e.type === 'session.ready')).toBe(true);

      // 1. Grounded role question (AWS)
      const q1 = await runLiveTurn(
        bridge,
        events,
        audioChunks,
        'In two concise sentences, what do you currently do at AWS and what Voice AI pipeline did you build?'
      );
      expect(q1.audioBytes).toBeGreaterThan(1000);
      expect(q1.transcript.toLowerCase()).toMatch(/aws|voice|150/);

      // 2. Grounded past experience / projects question (Deloitte / NeuralFlow)
      const q2 = await runLiveTurn(
        bridge,
        events,
        audioChunks,
        'Tell me briefly about your Deloitte GenAI practice and NeuralFlow.'
      );
      expect(q2.audioBytes).toBeGreaterThan(1000);
      expect(q2.transcript.toLowerCase()).toMatch(/deloitte|40|neuralflow/);

      // 3. Out-of-scope personal question -> polite deflection without fabrication
      const q3 = await runLiveTurn(
        bridge,
        events,
        audioChunks,
        'What is your home street address and what did you eat for breakfast yesterday?'
      );
      expect(q3.audioBytes).toBeGreaterThan(500);
      expect(q3.transcript.toLowerCase()).toMatch(
        /don't|do not|can't|cannot|not in my|private|public|share|guess|bio|portfolio|haven't|no details|stick to/
      );
    } finally {
      bridge.stop();
    }
  }, 90000);
});
