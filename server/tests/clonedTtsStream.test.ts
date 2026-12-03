import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { LiveCallbacks, LiveServerMessage } from '@google/genai';
import { afterEach, describe, expect, it } from 'vitest';
import type { ServerMessage } from '../../shared/protocol.js';
import {
  ClonedTtsTurnSynthesizer,
  extractSpeakableChunks,
  stripWavHeaderAndAlignPcm,
  type ClonedTtsStreamFactory,
  type PcmFramingState,
} from '../src/clonedTtsStream.js';
import { loadConfig } from '../src/config.js';
import {
  GeminiLiveBridge,
  type LiveSessionFactory,
} from '../src/geminiLiveBridge.js';
import { KnowledgeStore } from '../src/knowledgeParser.js';
import { MediaStore } from '../src/mediaStore.js';
import { encodePcm16AsWav } from '../src/pitchUtils.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'neon-avatar-tts-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Hybrid Cloned TTS Stream (sentence chunker, WAV/PCM framing, barge-in)', () => {
  it('extracts speakable sentences and long clause boundaries while stripping markdown', () => {
    const step1 = extractSpeakableChunks('**Hey**, I am Evan Grenda! Building ', false);
    expect(step1.sentences).toEqual(['Hey, I am Evan Grenda!']);
    expect(step1.remainder).toBe('Building ');

    const step2 = extractSpeakableChunks(
      step1.remainder + 'Neon Christmas every single day in LA, and shipping live AI apps',
      false
    );
    expect(step2.sentences).toEqual(['Building Neon Christmas every single day in LA,']);
    expect(step2.remainder).toBe('and shipping live AI apps');

    const step3 = extractSpeakableChunks(step2.remainder, true);
    expect(step3.sentences).toEqual(['and shipping live AI apps']);
    expect(step3.remainder).toBe('');
  });

  it('strips RIFF/WAVE headers cleanly and carries odd bytes across chunk boundaries', () => {
    const pcmPayload = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
    const wav = encodePcm16AsWav(pcmPayload, 24000, 1);

    // Split WAV across odd-length chunks: header + first 3 bytes, then next 3 bytes, then last 2 bytes
    const state: PcmFramingState = { strippedHeader: false, oddByte: null };
    const out1 = stripWavHeaderAndAlignPcm(wav.subarray(0, 47), state); // 44 header + 3 PCM bytes -> emits 2, carries 1
    const out2 = stripWavHeaderAndAlignPcm(wav.subarray(47, 50), state); // 1 carried + 3 = 4 PCM bytes -> emits 4
    const out3 = stripWavHeaderAndAlignPcm(wav.subarray(50), state); // 2 PCM bytes -> emits 2

    expect(out1.length % 2).toBe(0);
    expect(out2.length % 2).toBe(0);
    expect(out3.length % 2).toBe(0);
    expect(Buffer.concat([out1, out2, out3])).toEqual(pcmPayload);

    // Raw audio/l16 (no RIFF header) passes through untouched with odd-byte carry-over
    const rawState: PcmFramingState = { strippedHeader: false, oddByte: null };
    const r1 = stripWavHeaderAndAlignPcm(Buffer.from([10, 20, 30]), rawState);
    const r2 = stripWavHeaderAndAlignPcm(Buffer.from([40, 50, 60]), rawState);
    expect(r1).toEqual(Buffer.from([10, 20]));
    expect(r2).toEqual(Buffer.from([30, 40, 50, 60]));
  });

  it('streams queued sentences sequentially, holds turn.complete until drained, and aborts cleanly on barge-in', async () => {
    const receivedSentences: string[] = [];
    const emittedAudio: Buffer[] = [];
    let firstAudioCount = 0;
    let drainedCount = 0;

    const mockFactory: ClonedTtsStreamFactory = async function* (req) {
      receivedSentences.push(req.text);
      yield {
        data: Buffer.from([1, 2, 3, 4]),
        mimeType: 'audio/l16; rate=24000; channels=1',
      };
      await new Promise((r) => setTimeout(r, 15));
      if (req.abortSignal.aborted) return;
      yield {
        data: Buffer.from([5, 6, 7, 8]),
        mimeType: 'audio/l16; rate=24000; channels=1',
      };
    };

    const synth = new ClonedTtsTurnSynthesizer({
      apiKey: 'test-key',
      apiVersion: 'v1beta',
      voiceId: 'voice_evan_test_01',
      streamFactory: mockFactory,
      onFirstAudio: () => {
        firstAudioCount += 1;
      },
      onAudioPcm: (chunk) => {
        emittedAudio.push(chunk);
      },
      onTurnDrained: () => {
        drainedCount += 1;
      },
    });

    synth.pushTextDelta('First sentence here. ');
    synth.pushTextDelta('Second sentence too.');
    synth.markLiveTurnComplete();

    // Wait for both sequential sentences to drain
    await new Promise((r) => setTimeout(r, 120));

    expect(receivedSentences).toEqual(['First sentence here.', 'Second sentence too.']);
    expect(firstAudioCount).toBe(1);
    expect(drainedCount).toBe(1);
    expect(Buffer.concat(emittedAudio).length).toBe(16);

    // Now test immediate barge-in cancellation via AbortController
    let observedAbort = false;
    const blockingFactory: ClonedTtsStreamFactory = async function* (req) {
      req.abortSignal.addEventListener('abort', () => {
        observedAbort = true;
      });
      yield { data: Buffer.from([9, 9]), mimeType: 'audio/l16; rate=24000; channels=1' };
      await new Promise((r) => setTimeout(r, 200));
      if (req.abortSignal.aborted) return;
      yield { data: Buffer.from([8, 8]), mimeType: 'audio/l16; rate=24000; channels=1' };
    };

    const bargeAudio: Buffer[] = [];
    let bargeDrained = 0;
    const synth2 = new ClonedTtsTurnSynthesizer({
      apiKey: 'test-key',
      apiVersion: 'v1beta',
      voiceId: 'voice_evan_test_01',
      streamFactory: blockingFactory,
      onFirstAudio: () => {},
      onAudioPcm: (c) => bargeAudio.push(c),
      onTurnDrained: () => {
        bargeDrained += 1;
      },
    });

    synth2.pushTextDelta('Sentence one. Sentence two.');
    await new Promise((r) => setTimeout(r, 25));
    synth2.interrupt();
    await new Promise((r) => setTimeout(r, 60));

    expect(observedAbort).toBe(true);
    expect(bargeDrained).toBe(0);
    expect(Buffer.concat(bargeAudio)).toEqual(Buffer.from([9, 9]));
  });

  it('mutes gemini-4-live preset audio in GeminiLiveBridge and streams ONLY cloned TTS audio until drained', async () => {
    const dir = makeTempDir();
    const kbPath = path.join(dir, 'persona.json');
    fs.writeFileSync(
      kbPath,
      JSON.stringify({ name: 'Evan Grenda', role: 'AI GTM Lead', location: 'Marina del Rey, CA', bio: 'Builder.' })
    );

    const config = loadConfig({
      GEMINI_API_KEY: 'test-key-hybrid',
      GEMINI_REPLICATED_VOICE_ID: 'voice_evan_cloned_777',
      GCP_SECRET_MANAGER_ENABLED: 'false',
      UPLOADS_DIR: path.join(dir, 'uploads'),
      KNOWLEDGE_BASE_PATH: kbPath,
      PERSONA_DIRECTIVES_PATH: 'none',
    });

    let liveCallbacks: LiveCallbacks | null = null;
    const sessionFactory: LiveSessionFactory = async (req) => {
      liveCallbacks = req.callbacks;
      queueMicrotask(() => {
        req.callbacks.onmessage({ setupComplete: {} } as LiveServerMessage);
      });
      return {
        sendRealtimeInput: () => {},
        sendClientContent: () => {},
        close: () => {},
      };
    };

    const clonedPcmMarker = Buffer.from([0x11, 0x22, 0x33, 0x44]);
    const presetPcmMarker = Buffer.from([0xaa, 0xbb, 0xcc, 0xdd]);
    let ttsCalledVoiceId = '';
    const ttsFactory: ClonedTtsStreamFactory = async function* (req) {
      ttsCalledVoiceId = req.voiceId;
      await new Promise((r) => setTimeout(r, 30));
      if (req.abortSignal.aborted) return;
      yield { data: clonedPcmMarker, mimeType: 'audio/l16; rate=24000; channels=1' };
    };

    const sentEvents: ServerMessage[] = [];
    const sentAudio: Buffer[] = [];
    const bridge = new GeminiLiveBridge({
      config,
      knowledgeStore: new KnowledgeStore(kbPath, ''),
      mediaStore: new MediaStore({ uploadsDir: config.uploadsDir, defaultHeadshotPath: '' }),
      sink: {
        sendJson: (m) => sentEvents.push(m),
        sendAudioPcm: (b) => sentAudio.push(b),
      },
      sessionFactory,
      clonedTtsStreamFactory: ttsFactory,
    });

    await bridge.start();
    await new Promise((r) => setTimeout(r, 15));

    // Simulate gemini-4-live emitting BOTH preset Charon audio AND outputTranscription + turnComplete
    liveCallbacks?.onmessage({
      serverContent: {
        outputTranscription: { text: 'Hello from my real cloned voice!', finished: true },
        modelTurn: {
          parts: [
            { inlineData: { mimeType: 'audio/pcm;rate=24000', data: presetPcmMarker.toString('base64') } },
          ],
        },
        turnComplete: true,
      },
    } as LiveServerMessage);

    // Immediately after live turnComplete, turn.complete MUST be held until cloned TTS finishes!
    expect(sentEvents.some((e) => e.type === 'turn.complete')).toBe(false);

    await new Promise((r) => setTimeout(r, 80));

    expect(ttsCalledVoiceId).toBe('voice_evan_cloned_777');
    expect(Buffer.concat(sentAudio)).toEqual(clonedPcmMarker);
    expect(sentEvents.some((e) => e.type === 'turn.complete')).toBe(true);
    bridge.stop();
  });
});
