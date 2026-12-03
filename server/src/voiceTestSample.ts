import fs from 'node:fs';
import { GoogleGenAI, Modality, type Session } from '@google/genai';
import {
  OUTPUT_SAMPLE_RATE,
  type VoiceTestSampleResponse,
} from '../../shared/protocol.js';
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

export interface RunVoiceTestSampleParams {
  config: ServerConfig;
  mediaStore: MediaStore;
  voiceId?: string;
  useVoiceSample?: boolean;
  prompt?: string;
  timeoutMs?: number;
}

export type RunVoiceTestSampleFn = (
  params: RunVoiceTestSampleParams
) => Promise<VoiceTestSampleResponse>;

/**
 * Opens a short real `gemini-4-live` session using the exact same `resolveVoiceConfig()`
 * as `/ws/live`, captures the synthesized 24kHz PCM audio, measures acoustic F0 pitch
 * against `server/uploads/voice.wav`, and returns a playable WAV + pitch match proof.
 */
export async function runLiveVoiceTestSample(
  params: RunVoiceTestSampleParams
): Promise<VoiceTestSampleResponse> {
  const { config, mediaStore } = params;
  const apiKey = config.geminiApiKey.trim();
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured — cannot run Gemini 4 Live voice test.');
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

  const prompt = params.prompt?.trim() || DEFAULT_VOICE_TEST_PROMPT;
  const timeoutMs = params.timeoutMs ?? 20_000;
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
