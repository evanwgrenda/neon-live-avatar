import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { LiveCallbacks, LiveServerMessage } from '@google/genai';
import { afterEach, describe, expect, it } from 'vitest';
import type { ServerMessage } from '../../shared/protocol.js';
import {
  clearClonedTtsCooldownsForTest,
  ClonedTtsTurnSynthesizer,
  extractSpeakableChunks,
  FALLBACK_CLONED_TTS_MODEL,
  polishTtsSegmentPcm,
  stripWavHeaderAndAlignPcm,
  type ClonedTtsStreamFactory,
  type PcmFramingState,
} from '../src/clonedTtsStream.js';
import { loadConfig } from '../src/config.js';
import {
  GeminiLiveBridge,
  isBackchannelUtterance,
  type LiveSessionFactory,
} from '../src/geminiLiveBridge.js';
import { KnowledgeStore } from '../src/knowledgeParser.js';
import { MediaStore } from '../src/mediaStore.js';
import { encodePcm16AsWav } from '../src/pitchUtils.js';
import { runLiveVoiceTestSample } from '../src/voiceTestSample.js';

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

    // Eager first-chunk mode splits long unpunctuated openings cleanly at a phrase boundary
    const eagerUnpunctuated = extractSpeakableChunks(
      'I lead Enterprise AI go to market across Southern California at Google Cloud',
      false,
      { eagerFirstChunk: true }
    );
    expect(eagerUnpunctuated.sentences).toEqual(['I lead Enterprise AI go to market']);
    expect(eagerUnpunctuated.remainder).toBe('across Southern California at Google Cloud');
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

  it('prefetches subsequent sentences concurrently while preserving strict PCM ordering and aborting all prefetches on barge-in', async () => {
    const startOrder: string[] = [];
    const emittedMarkers: number[] = [];
    const abortedSentences: string[] = [];
    let drained = false;

    const pipelinedFactory: ClonedTtsStreamFactory = async function* (req) {
      startOrder.push(req.text);
      req.abortSignal.addEventListener('abort', () => abortedSentences.push(req.text));
      // Sentence 2 finishes its simulated network TTFB faster than Sentence 1 to verify strict ordering
      const delay = req.text.startsWith('One') ? 45 : 10;
      await new Promise((r) => setTimeout(r, delay));
      if (req.abortSignal.aborted) return;
      const marker = req.text.startsWith('One') ? 1 : 2;
      yield { data: Buffer.from([marker, 0]), mimeType: 'audio/l16; rate=24000; channels=1' };
      await new Promise((r) => setTimeout(r, 10));
      if (req.abortSignal.aborted) return;
      yield { data: Buffer.from([marker, 1]), mimeType: 'audio/l16; rate=24000; channels=1' };
    };

    const synth = new ClonedTtsTurnSynthesizer({
      apiKey: 'test-key',
      apiVersion: 'v1beta',
      voiceId: 'voice_evan_test_01',
      streamFactory: pipelinedFactory,
      onFirstAudio: () => {},
      onAudioPcm: (chunk) => emittedMarkers.push(chunk[0]!),
      onTurnDrained: () => {
        drained = true;
      },
    });

    synth.pushTextDelta('One first sentence. Two second sentence.');
    synth.markLiveTurnComplete();

    // Wait 15ms — Sentence 2 should ALREADY have been prefetched while Sentence 1 is still waiting!
    await new Promise((r) => setTimeout(r, 15));
    expect(startOrder).toEqual(['One first sentence.', 'Two second sentence.']);

    await new Promise((r) => setTimeout(r, 90));
    expect(emittedMarkers).toEqual([1, 1, 2, 2]);
    expect(drained).toBe(true);

    // Verify interrupt aborts BOTH active and prefetched streams simultaneously
    synth.pushTextDelta('One slow. Two prefetched.');
    synth.markLiveTurnComplete();
    await new Promise((r) => setTimeout(r, 10));
    synth.interrupt();
    expect(abortedSentences).toContain('One slow.');
    expect(abortedSentences).toContain('Two prefetched.');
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

  it('aborts draining cloned TTS immediately on user voice barge-in (inputTranscription) or client.interrupt without poisoning the next turn', async () => {
    const dir = makeTempDir();
    const kbPath = path.join(dir, 'persona.json');
    fs.writeFileSync(
      kbPath,
      JSON.stringify({ name: 'Evan Grenda', role: 'AI GTM Lead', location: 'Marina del Rey, CA', bio: 'Builder.' })
    );

    const config = loadConfig({
      GEMINI_API_KEY: 'test-key-bargein',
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

    const abortedTexts: string[] = [];
    const ttsFactory: ClonedTtsStreamFactory = async function* (req) {
      req.abortSignal.addEventListener('abort', () => abortedTexts.push(req.text));
      yield { data: Buffer.from([1, 0, 2, 0]), mimeType: 'audio/l16; rate=24000; channels=1' };
      await new Promise((r) => setTimeout(r, 120));
      if (req.abortSignal.aborted) return;
      yield { data: Buffer.from([3, 0, 4, 0]), mimeType: 'audio/l16; rate=24000; channels=1' };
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

    // Turn 1: live finishes early, cloned TTS is still draining
    liveCallbacks?.onmessage({
      serverContent: {
        outputTranscription: { text: 'Long turn one that gets interrupted.', finished: true },
        turnComplete: true,
      },
    } as LiveServerMessage);

    await new Promise((r) => setTimeout(r, 25));

    // User speaks during cloned TTS tail -> inputTranscription arrives (NOT content.interrupted)
    liveCallbacks?.onmessage({
      serverContent: {
        inputTranscription: { text: 'Wait, tell me about Gemini!', finished: false },
      },
    } as LiveServerMessage);

    expect(abortedTexts).toEqual(['Long turn one that gets interrupted.']);
    expect(sentEvents.some((e) => e.type === 'interrupted' && e.reason === 'barge-in')).toBe(true);
    expect(sentEvents.some((e) => e.type === 'turn.complete')).toBe(false);

    // Turn 2 starts and is interrupted by client.interrupt AFTER live turnComplete
    liveCallbacks?.onmessage({
      serverContent: {
        outputTranscription: { text: 'Turn two response.', finished: true },
        turnComplete: true,
      },
    } as LiveServerMessage);
    await new Promise((r) => setTimeout(r, 25));

    bridge.interrupt();
    expect(abortedTexts).toContain('Turn two response.');

    // Turn 3 arrives immediately without prior inputTranscription — MUST NOT be suppressed!
    const audioCountBeforeTurn3 = sentAudio.length;
    liveCallbacks?.onmessage({
      serverContent: {
        outputTranscription: { text: 'Turn three plays cleanly!', finished: true },
        turnComplete: true,
      },
    } as LiveServerMessage);

    await new Promise((r) => setTimeout(r, 180));
    expect(sentAudio.length).toBeGreaterThan(audioCountBeforeTurn3);
    expect(sentEvents.some((e) => e.type === 'turn.complete')).toBe(true);
    bridge.stop();
  });

  it('runLiveVoiceTestSample synthesizes via gemini-3.8-flash-lite-tts with F0 pitch proof when replicated voice ID is active', async () => {
    const dir = makeTempDir();
    const uploadsDir = path.join(dir, 'uploads');
    fs.mkdirSync(uploadsDir, { recursive: true });

    // Synthesize a clean 135 Hz sine wave 24kHz mono WAV as both voice.wav and mock cloned TTS output
    const sampleRate = 24000;
    const freqHz = 135;
    const sampleCount = sampleRate; // 1.0s
    const pcm = Buffer.alloc(sampleCount * 2);
    for (let i = 0; i < sampleCount; i++) {
      const val = Math.round(Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * 14000);
      pcm.writeInt16LE(val, i * 2);
    }
    const refWav = encodePcm16AsWav(pcm, sampleRate, 1);
    fs.writeFileSync(path.join(uploadsDir, 'voice.wav'), refWav);

    const config = loadConfig({
      GEMINI_API_KEY: 'test-key-voice-sample',
      GEMINI_REPLICATED_VOICE_ID: 'voice_evan_test_sample_01',
      GCP_SECRET_MANAGER_ENABLED: 'false',
      UPLOADS_DIR: uploadsDir,
    });
    const mediaStore = new MediaStore({ uploadsDir, defaultHeadshotPath: '' });

    let calledModel = '';
    let calledVoiceId = '';
    const mockTtsFactory: ClonedTtsStreamFactory = async function* (req) {
      calledModel = req.model;
      calledVoiceId = req.voiceId;
      // Split WAV header + odd boundary to exercise framing inside test-sample too
      yield { data: refWav.subarray(0, 44 + 1001), mimeType: 'audio/wav' };
      yield { data: refWav.subarray(44 + 1001), mimeType: 'audio/wav' };
    };

    const res = await runLiveVoiceTestSample({
      config,
      mediaStore,
      clonedTtsStreamFactory: mockTtsFactory,
    });

    expect(res.ok).toBe(true);
    expect(calledModel).toBe('gemini-3.8-flash-lite-tts');
    expect(calledVoiceId).toBe('voice_evan_test_sample_01');
    expect(res.model).toBe('gemini-3.8-flash-lite-tts');
    expect(res.voiceMode).toBe('voice-sample');
    expect(res.voiceId).toBe('voice_evan_test_sample_01');
    expect(res.sampleF0Hz).not.toBeNull();
    expect(res.outputF0Hz).not.toBeNull();
    expect(Math.abs((res.outputF0Hz ?? 0) - 135)).toBeLessThan(3);
    expect(res.pitchMatch).toBe(true);
    expect(res.warning).toBeNull();
    expect(res.durationSec).toBe(1);
  });

  it('prevents false barge-in interrupts from late inputTranscription finals and brief backchannels while keeping real barge-in immediate', async () => {
    expect(isBackchannelUtterance('uh-huh')).toBe(true);
    expect(isBackchannelUtterance('mm-hmm.')).toBe(true);
    expect(isBackchannelUtterance('yeah, right')).toBe(true);
    expect(isBackchannelUtterance('Wait, tell me about Gemini!')).toBe(false);
    expect(isBackchannelUtterance('Hold on')).toBe(false);

    const dir = makeTempDir();
    const kbPath = path.join(dir, 'persona.json');
    fs.writeFileSync(
      kbPath,
      JSON.stringify({ name: 'Evan Grenda', role: 'AI GTM Lead', location: 'Marina del Rey, CA', bio: 'Builder.' })
    );

    const config = loadConfig({
      GEMINI_API_KEY: 'test-key-backchannel',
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

    let abortedCount = 0;
    const ttsFactory: ClonedTtsStreamFactory = async function* (req) {
      req.abortSignal.addEventListener('abort', () => {
        abortedCount += 1;
      });
      yield { data: Buffer.from([1, 2, 3, 4]), mimeType: 'audio/l16; rate=24000; channels=1' };
      await new Promise((r) => setTimeout(r, 45));
      if (req.abortSignal.aborted) return;
      yield { data: Buffer.from([5, 6, 7, 8]), mimeType: 'audio/l16; rate=24000; channels=1' };
    };

    const sentEvents: ServerMessage[] = [];
    const bridge = new GeminiLiveBridge({
      config,
      knowledgeStore: new KnowledgeStore(kbPath, ''),
      mediaStore: new MediaStore({ uploadsDir: config.uploadsDir, defaultHeadshotPath: '' }),
      sink: {
        sendJson: (m) => sentEvents.push(m),
        sendAudioPcm: () => {},
      },
      sessionFactory,
      clonedTtsStreamFactory: ttsFactory,
    });

    await bridge.start();
    await new Promise((r) => setTimeout(r, 15));

    // Active live generation receives late inputTranscription final from user's previous turn -> MUST NOT interrupt
    liveCallbacks?.onmessage({
      serverContent: {
        outputTranscription: { text: 'Right now I lead Enterprise AI GTM at Google Cloud. ', finished: false },
      },
    } as LiveServerMessage);
    await new Promise((r) => setTimeout(r, 10));
    liveCallbacks?.onmessage({
      serverContent: {
        inputTranscription: { text: 'at Google?', finished: true },
      },
    } as LiveServerMessage);
    liveCallbacks?.onmessage({
      serverContent: {
        outputTranscription: { text: 'Happy to share more.', finished: true },
        turnComplete: true,
      },
    } as LiveServerMessage);
    await new Promise((r) => setTimeout(r, 15));

    // Brief backchannel during post-turn TTS drain -> MUST NOT abort closing sentence
    liveCallbacks?.onmessage({
      serverContent: {
        inputTranscription: { text: 'uh-huh', finished: false },
      },
    } as LiveServerMessage);
    await new Promise((r) => setTimeout(r, 120));

    expect(abortedCount).toBe(0);
    expect(sentEvents.filter((e) => e.type === 'interrupted')).toHaveLength(0);
    expect(sentEvents.some((e) => e.type === 'turn.complete')).toBe(true);
    bridge.stop();
  });

  it('preserves abbreviations, initialisms, domains, decimals, and ellipses without unnatural mid-token TTS splits and polishes PCM seams', () => {
    const abbr = extractSpeakableChunks(
      'Working with Dr. Rivera across the U.S. market on Anam.ai v2.0 today. Next sentence here.',
      false
    );
    expect(abbr.sentences).toEqual([
      'Working with Dr. Rivera across the U.S. market on Anam.ai v2.0 today.',
    ]);
    expect(abbr.remainder).toBe('Next sentence here.');

    const ellipsis = extractSpeakableChunks(
      'Well... honestly, voice interfaces feel way more natural. Try asking me something.',
      false
    );
    expect(ellipsis.sentences).toEqual([
      'Well... honestly, voice interfaces feel way more natural.',
    ]);

    const leadSilence = Buffer.alloc(24000 * 0.18 * 2, 0);
    const speech = Buffer.alloc(24000 * 0.1 * 2);
    for (let i = 0; i < speech.length / 2; i++) {
      speech.writeInt16LE(i % 2 === 0 ? 16000 : -16000, i * 2);
    }
    const tailSilence = Buffer.alloc(24000 * 0.2 * 2, 0);
    const raw = Buffer.concat([leadSilence, speech, tailSilence]);
    const polished = polishTtsSegmentPcm(raw, { trimLeadToZero: true });

    expect(polished.length).toBeLessThan(9000);
    expect(Math.abs(polished.readInt16LE(0))).toBe(0);
  });

  it('fails over cloned TTS from flash-lite-tts to flash-tts on 429 and falls back seamlessly to native Gemini Live audio if all TTS models hit 429', async () => {
    clearClonedTtsCooldownsForTest();

    // 1. Primary model 429 -> transparently retries on gemini-3.8-flash-tts keeping cloned voice
    const attemptedModels: string[] = [];
    const emitted: Buffer[] = [];
    let drained = false;
    const failoverFactory: ClonedTtsStreamFactory = async function* (req) {
      attemptedModels.push(req.model);
      if (req.model === 'gemini-3.8-flash-lite-tts') {
        throw new Error('{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","message":"Quota exceeded"}}');
      }
      yield { data: Buffer.from([7, 7, 8, 8]), mimeType: 'audio/l16; rate=24000; channels=1' };
    };

    const synth = new ClonedTtsTurnSynthesizer({
      apiKey: 'test-key',
      apiVersion: 'v1beta',
      voiceId: 'voice_evan_cloned_777',
      streamFactory: failoverFactory,
      onFirstAudio: () => {},
      onAudioPcm: (b) => emitted.push(b),
      onTurnDrained: () => {
        drained = true;
      },
    });
    synth.pushTextDelta('Failover test sentence.');
    synth.markLiveTurnComplete();
    await new Promise((r) => setTimeout(r, 40));

    expect(attemptedModels).toEqual(['gemini-3.8-flash-lite-tts', FALLBACK_CLONED_TTS_MODEL]);
    expect(Buffer.concat(emitted)).toEqual(Buffer.from([7, 7, 8, 8]));
    expect(drained).toBe(true);

    // 2. When BOTH cloned TTS models hit 429 in GeminiLiveBridge, flush buffered native Charon audio instead of going mute!
    clearClonedTtsCooldownsForTest();
    const dir = makeTempDir();
    const kbPath = path.join(dir, 'persona.json');
    fs.writeFileSync(
      kbPath,
      JSON.stringify({ name: 'Evan Grenda', role: 'AI GTM Lead', location: 'Marina del Rey, CA', bio: 'Builder.' })
    );
    const config = loadConfig({
      GEMINI_API_KEY: 'test-key-429-fallback',
      GEMINI_REPLICATED_VOICE_ID: 'voice_evan_cloned_777',
      GCP_SECRET_MANAGER_ENABLED: 'false',
      UPLOADS_DIR: path.join(dir, 'uploads'),
      KNOWLEDGE_BASE_PATH: kbPath,
      PERSONA_DIRECTIVES_PATH: 'none',
    });

    let liveCallbacks: LiveCallbacks | null = null;
    const sessionFactory: LiveSessionFactory = async (req) => {
      liveCallbacks = req.callbacks;
      queueMicrotask(() => req.callbacks.onmessage({ setupComplete: {} } as LiveServerMessage));
      return { sendRealtimeInput: () => {}, sendClientContent: () => {}, close: () => {} };
    };

    const all429Factory: ClonedTtsStreamFactory = async function* () {
      if (Date.now() < 0) {
        yield { data: Buffer.alloc(0), mimeType: 'audio/l16; rate=24000; channels=1' };
      }
      throw new Error('429 RESOURCE_EXHAUSTED');
    };

    const nativePcm = Buffer.from([0x21, 0x22, 0x23, 0x24]);
    const sentAudio: Buffer[] = [];
    const sentEvents: ServerMessage[] = [];
    const bridge = new GeminiLiveBridge({
      config,
      knowledgeStore: new KnowledgeStore(kbPath, ''),
      mediaStore: new MediaStore({ uploadsDir: config.uploadsDir, defaultHeadshotPath: '' }),
      sink: {
        sendJson: (m) => sentEvents.push(m),
        sendAudioPcm: (b) => sentAudio.push(b),
      },
      sessionFactory,
      clonedTtsStreamFactory: all429Factory,
    });

    await bridge.start();
    await new Promise((r) => setTimeout(r, 15));

    liveCallbacks?.onmessage({
      serverContent: {
        outputTranscription: { text: 'Fallback audio must play!', finished: true },
        modelTurn: {
          parts: [
            { inlineData: { mimeType: 'audio/pcm;rate=24000', data: nativePcm.toString('base64') } },
          ],
        },
        turnComplete: true,
      },
    } as LiveServerMessage);

    await new Promise((r) => setTimeout(r, 60));
    expect(Buffer.concat(sentAudio)).toEqual(nativePcm);
    expect(sentEvents.some((e) => e.type === 'turn.complete')).toBe(true);
    bridge.stop();
    clearClonedTtsCooldownsForTest();
  });
});
