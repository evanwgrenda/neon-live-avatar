import fs from 'node:fs';
import { GoogleGenAI, Modality, type Session } from '@google/genai';
import {
  OUTPUT_SAMPLE_RATE,
  type VoiceTestSampleResponse,
} from '../../shared/protocol.js';
import {
  createGeminiClonedTtsStream,
  stripWavHeaderAndAlignPcm,
  type ClonedTtsStreamFactory,
  type PcmFramingState,
} from './clonedTtsStream.js';
import type { ServerConfig } from './config.js';
import type { MediaStore } from './mediaStore.js';
import {
  encodePcm16AsWav,
  estimateMedianF0Hz,
  estimateWavMedianF0Hz,
  evaluateVoicePitchMatch,
} from './pitchUtils.js';
import { resolveVoiceConfig } from './voiceResolver.js';

export const DEFAULT_VOICE_TEST_PROMPT =
  "Say in one upbeat sentence: Hey, I'm Evan Grenda, building Neon Christmas every day with Gemini 4 Neon and Antigravity.";

export const DEFAULT_CLONED_TTS_TEST_SENTENCE =
  "Hey, I'm Evan Grenda, building Neon Christmas every day with Gemini 4 Neon and Antigravity!";

export interface RunVoiceTestSampleParams {
  config: ServerConfig;
  mediaStore: MediaStore;
  voiceId?: string;
  useVoiceSample?: boolean;
  prompt?: string;
  timeoutMs?: number;
  clonedTtsStreamFactory?: ClonedTtsStreamFactory;
}

export type RunVoiceTestSampleFn = (
  params: RunVoiceTestSampleParams
) => Promise<VoiceTestSampleResponse>;

/**
 * Tests the exact active voice resolved by `resolveVoiceConfig()`:
 * - When a verified replicated `voice_...` ID is active (`useHybridClonedTts === true`),
 *   streams real cloned speech via `gemini-3.8-flash-lite-tts` (`voiceConfig.voice`).
 * - When a preset voice (`Charon`, etc.) is active, runs a live `gemini-4-live` turn.
 *
 * Returns a playable 24kHz WAV plus pure-TS autocorrelation F0 pitch proof vs `voice.wav`.
 */
export async function runLiveVoiceTestSample(
  params: RunVoiceTestSampleParams
): Promise<VoiceTestSampleResponse> {
  const { config, mediaStore } = params;
  const apiKey = config.geminiApiKey.trim();
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured — cannot run voice test sample.');
  }

  const voice = resolveVoiceConfig(config, mediaStore, {
    voiceId: params.voiceId,
    useVoiceSample: params.useVoiceSample,
  });

  // Measure F0 of active reference voice WAV (if present & WAV)
  let sampleF0Hz: number | null = null;
  const activeSample = mediaStore.getActiveVoiceSample();
  if (activeSample && activeSample.mime === 'audio/wav') {
    try {
      sampleF0Hz = estimateWavMedianF0Hz(fs.readFileSync(activeSample.filePath));
    } catch {
      sampleF0Hz = null;
    }
  }

  const timeoutMs = params.timeoutMs ?? 20_000;

  // Path A: Verified cloned voice -> synthesize via streaming `gemini-3.8-flash-lite-tts`
  if (voice.useHybridClonedTts && voice.replicatedVoiceId) {
    const ttsModel = config.geminiClonedTtsModel;
    const spokenText = params.prompt?.trim() || DEFAULT_CLONED_TTS_TEST_SENTENCE;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const pcmChunks: Buffer[] = [];
    const framing: PcmFramingState = { strippedHeader: false, oddByte: null };

    try {
      const streamFactory = params.clonedTtsStreamFactory ?? createGeminiClonedTtsStream;
      const stream = streamFactory({
        apiKey,
        apiVersion: config.geminiApiVersion,
        model: ttsModel,
        voiceId: voice.replicatedVoiceId,
        text: spokenText,
        abortSignal: controller.signal,
      });

      for await (const chunk of stream) {
        const aligned = stripWavHeaderAndAlignPcm(chunk.data, framing);
        if (aligned.length > 0) {
          pcmChunks.push(aligned);
        }
      }
    } finally {
      clearTimeout(timer);
    }

    if (pcmChunks.length === 0) {
      throw new Error(`Cloned TTS model (${ttsModel}) did not return any audio for the voice test.`);
    }

    const pcm = Buffer.concat(pcmChunks);
    const durationSec = Number((pcm.length / (OUTPUT_SAMPLE_RATE * 2)).toFixed(2));
    const outputF0Hz = estimateMedianF0Hz(pcm, OUTPUT_SAMPLE_RATE, 1);
    const wavBuf = encodePcm16AsWav(pcm, OUTPUT_SAMPLE_RATE, 1);
    const { pitchMatch, warning } = evaluateVoicePitchMatch({
      voiceMode: voice.voiceMode,
      voiceId: voice.voiceId,
      sampleF0Hz,
      outputF0Hz,
    });

    return {
      ok: true,
      model: ttsModel,
      voiceId: voice.voiceId,
      voiceMode: voice.voiceMode,
      sampleF0Hz,
      outputF0Hz,
      pitchMatch,
      audioBase64Wav: wavBuf.toString('base64'),
      durationSec,
      transcript: spokenText,
      warning,
    };
  }

  // Path B: Preset Gemini Live voice (`Charon`, etc.) -> live `gemini-4-live` test
  const prompt = params.prompt?.trim() || DEFAULT_VOICE_TEST_PROMPT;
  const model = config.geminiLiveModel;

  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: { apiVersion: config.geminiApiVersion },
  });

  const audioChunks: Buffer[] = [];
  let transcript = '';
  let liveError: string | null = null;

  await new Promise<void>((resolve) => {
    let settled = false;
    let sessionRef: Session | null = null;
    let setupReady = false;
    let promptSent = false;

    const sendPromptIfReady = () => {
      if (setupReady && sessionRef && !promptSent) {
        promptSent = true;
        sessionRef.sendClientContent({
          turns: [{ role: 'user', parts: [{ text: prompt }] }],
          turnComplete: true,
        });
      }
    };

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        sessionRef?.close();
      } catch {
        // Ignore close errors
      }
      resolve();
    };

    const timer = setTimeout(() => {
      if (!liveError && audioChunks.length === 0) {
        liveError = 'Timed out waiting for Gemini 4 Live voice test audio.';
      }
      finish();
    }, timeoutMs);

    ai.live
      .connect({
        model,
        config: {
          responseModalities: [Modality.AUDIO],
          outputAudioTranscription: {},
          speechConfig: voice.speechConfig,
        },
        callbacks: {
          onopen: () => {
            // Wait for setupComplete before sending turn
          },
          onmessage: (msg) => {
            if (msg.setupComplete) {
              setupReady = true;
              sendPromptIfReady();
            }

            const sc = msg.serverContent;
            if (sc?.outputTranscription?.text) {
              transcript += sc.outputTranscription.text;
            }

            if (sc?.modelTurn?.parts) {
              for (const part of sc.modelTurn.parts) {
                const data = part.inlineData?.data;
                const mime = part.inlineData?.mimeType ?? '';
                if (data && mime.startsWith('audio/')) {
                  audioChunks.push(Buffer.from(data, 'base64'));
                }
              }
            }

            if (sc?.turnComplete) {
              finish();
            }
          },
          onerror: (err) => {
            liveError = err?.message || 'Gemini 4 Live connection error.';
            finish();
          },
          onclose: (ev) => {
            if (audioChunks.length === 0 && !liveError && ev?.reason) {
              liveError = `Gemini 4 Live closed (${ev.code}): ${ev.reason}`;
            }
            finish();
          },
        },
      })
      .then((session) => {
        sessionRef = session;
        sendPromptIfReady();
      })
      .catch((err) => {
        liveError = err instanceof Error ? err.message : String(err);
        finish();
      });
  });

  if (audioChunks.length === 0) {
    throw new Error(liveError || 'Gemini 4 Live did not return any audio for the voice test.');
  }

  const pcm = Buffer.concat(audioChunks);
  const durationSec = Number((pcm.length / (OUTPUT_SAMPLE_RATE * 2)).toFixed(2));
  const outputF0Hz = estimateMedianF0Hz(pcm, OUTPUT_SAMPLE_RATE, 1);
  const wavBuf = encodePcm16AsWav(pcm, OUTPUT_SAMPLE_RATE, 1);
  const { pitchMatch, warning } = evaluateVoicePitchMatch({
    voiceMode: voice.voiceMode,
    voiceId: voice.voiceId,
    sampleF0Hz,
    outputF0Hz,
  });

  return {
    ok: true,
    model,
    voiceId: voice.voiceId,
    voiceMode: voice.voiceMode,
    sampleF0Hz,
    outputF0Hz,
    pitchMatch,
    audioBase64Wav: wavBuf.toString('base64'),
    durationSec,
    transcript: transcript.trim(),
    warning,
  };
}
