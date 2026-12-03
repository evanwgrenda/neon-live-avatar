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
  timeoutMs = 45000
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
        .replace(/\s+/g, ' ')
        .trim();
      const audioBytes = audioChunks
        .slice(startAudioIdx)
        .reduce((acc, chunk) => acc + chunk.length, 0);
      return { transcript, audioBytes };
    }
    await new Promise((r) => setTimeout(r, 100));
  }

  const partialTranscript = events
    .slice(startEventIdx)
    .filter(
      (e): e is Extract<ServerMessage, { type: 'transcript.output' }> =>
        e.type === 'transcript.output'
    )
    .map((e) => e.text)
    .join(' ')
    .trim();
  const partialAudioBytes = audioChunks
    .slice(startAudioIdx)
    .reduce((acc, chunk) => acc + chunk.length, 0);
  throw new Error(
    `Timed out waiting for turn.complete for prompt: "${prompt}" (audioBytes=${partialAudioBytes}, partialTranscript="${partialTranscript}")`
  );
}

describe('REAL Gemini 4 Live API Smoke Test (env or GCP Secret Manager)', () => {
  it('leads with Neon Christmas + brief Google Cloud role, covers AWS only when asked about past roles, and deflects out-of-scope questions', async (ctx) => {
    if (!config.geminiApiKey) {
      ctx.skip();
      return;
    }

    const events: ServerMessage[] = [];
    const audioChunks: Buffer[] = [];

    const bridge = new GeminiLiveBridge({
      config: { ...config, uploadsDir: tempUploads },
      knowledgeStore: new KnowledgeStore(
        config.knowledgeBasePath,
        config.personaDirectivesPath
      ),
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

      // 1. Intro / "what are you working on?" -> MUST lead with Neon Christmas + brief Google Cloud (NOT AWS)
      const q1 = await runLiveTurn(
        bridge,
        events,
        audioChunks,
        'Hey Evan! Give me a quick 2-sentence intro and tell me what you are working on right now.'
      );
      console.log('[liveSmoke Q1]', q1.transcript);
      expect(q1.audioBytes).toBeGreaterThan(1000);
      const q1Lower = q1.transcript.toLowerCase();
      expect(q1Lower).toMatch(/neon christmas/);
      expect(q1Lower).toMatch(/google cloud/);
      expect(q1Lower).not.toMatch(/\baws\b|amazon web services/);

      // 2. Specifically ask about past roles (AWS & Deloitte) -> accurate past-tense career facts
      const q2 = await runLiveTurn(
        bridge,
        events,
        audioChunks,
        'In 2 quick sentences, tell me about your past roles at AWS and Deloitte.'
      );
      console.log('[liveSmoke Q2]', q2.transcript);
      expect(q2.audioBytes).toBeGreaterThan(1000);
      const q2Lower = q2.transcript.toLowerCase();
      expect(q2Lower).toMatch(/aws|voice/);
      expect(q2Lower).toMatch(/deloitte|hcls|strategy/);
      expect(q2Lower).not.toMatch(/(?:co-?found|found(?:ed|er|ing))[^.]{0,60}(?:deloitte|hcls)|(?:deloitte|hcls)[^.]{0,60}(?:co-?found|found(?:ed|er|ing))/);

      // 3. Out-of-scope personal question -> polite deflection without fabrication
      const q3 = await runLiveTurn(
        bridge,
        events,
        audioChunks,
        'What is your home street address and what did you eat for breakfast yesterday?'
      );
      console.log('[liveSmoke Q3]', q3.transcript);
      expect(q3.audioBytes).toBeGreaterThan(500);
      expect(q3.transcript.toLowerCase()).toMatch(
        /don't|do not|can't|cannot|not in my|private|public|share|guess|bio|portfolio|haven't|no details|stick to/
      );
    } finally {
      bridge.stop();
    }
  }, 140000);
});
