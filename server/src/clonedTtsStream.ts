import { GoogleGenAI, Modality } from '@google/genai';

export const DEFAULT_CLONED_TTS_MODEL = 'gemini-3.8-flash-lite-tts';
const CLAUSE_SPLIT_MIN_BUFFER = 40;
const CLAUSE_SPLIT_MIN_PREFIX = 22;

export interface ClonedTtsStreamChunk {
  data: Buffer;
  mimeType: string;
}

export interface ClonedTtsStreamRequest {
  apiKey: string;
  apiVersion: string;
  model: string;
  voiceId: string;
  text: string;
  abortSignal: AbortSignal;
}

export type ClonedTtsStreamFactory = (
  req: ClonedTtsStreamRequest
) => AsyncIterable<ClonedTtsStreamChunk>;

export interface PcmFramingState {
  strippedHeader: boolean;
  oddByte: number | null;
}

/**
 * Cleans light markdown/formatting artifacts so TTS never reads asterisks or backticks aloud.
 */
function cleanSpeakableText(raw: string): string {
  return raw
    .replace(/[*_`~#]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Splits streamed transcript deltas into natural speakable sentences or clauses so
 * cloned TTS can start emitting audio fast (~750ms TTFB) without waiting for an entire paragraph.
 */
export function extractSpeakableChunks(
  buffer: string,
  flushAll: boolean
): { sentences: string[]; remainder: string } {
  const sentences: string[] = [];
  let remaining = buffer;

  while (remaining.length > 0) {
    // 1. Prefer clear sentence boundary (. ! ? or newline followed by whitespace)
    const sentenceMatch = /^([\s\S]*?[.!?]+["”')]*)(?:\s+|\n+)([\s\S]*)$/.exec(remaining);
    if (sentenceMatch) {
      const candidate = cleanSpeakableText(sentenceMatch[1] ?? '');
      remaining = sentenceMatch[2] ?? '';
      if (/[a-zA-Z0-9]/.test(candidate)) {
        sentences.push(candidate);
      }
      continue;
    }

    // 2. For longer unpunctuated runs, split on a natural clause boundary (comma/semicolon/colon/em-dash)
    if (remaining.length >= CLAUSE_SPLIT_MIN_BUFFER) {
      const clauseRegex = /([;:—,]|\s-\s)\s+/g;
      let match: RegExpExecArray | null = null;
      let splitAt = -1;
      while ((match = clauseRegex.exec(remaining)) !== null) {
        const endIdx = match.index + match[0].length;
        if (endIdx >= CLAUSE_SPLIT_MIN_PREFIX) {
          splitAt = endIdx;
          break;
        }
      }
      if (splitAt > 0) {
        const candidate = cleanSpeakableText(remaining.slice(0, splitAt));
        remaining = remaining.slice(splitAt);
        if (/[a-zA-Z0-9]/.test(candidate)) {
          sentences.push(candidate);
        }
        continue;
      }
    }

    break;
  }

  if (flushAll && remaining.trim().length > 0) {
    const tail = cleanSpeakableText(remaining);
    remaining = '';
    if (/[a-zA-Z0-9]/.test(tail)) {
      sentences.push(tail);
    }
  }

  return { sentences, remainder: remaining };
}

/**
 * Strips any leading RIFF/WAVE header (canonical 44-byte or extended sub-chunks) on the first
 * chunk of a TTS stream and enforces strict even-byte 16-bit LE PCM framing across chunk boundaries
 * by carrying over any stray odd trailing byte to the next chunk.
 */
export function stripWavHeaderAndAlignPcm(
  rawChunk: Buffer,
  state: PcmFramingState
): Buffer {
  if (rawChunk.length === 0) return Buffer.alloc(0);

  let working = rawChunk;

  if (!state.strippedHeader) {
    state.strippedHeader = true;
    if (
      working.length >= 12 &&
      working.subarray(0, 4).toString('ascii') === 'RIFF' &&
      working.subarray(8, 12).toString('ascii') === 'WAVE'
    ) {
      let offset = 12;
      let dataStart = -1;
      while (offset + 8 <= working.length) {
        const chunkId = working.subarray(offset, offset + 4).toString('ascii');
        const chunkSize = working.readUInt32LE(offset + 4);
        const bodyStart = offset + 8;
        if (chunkId === 'data') {
          dataStart = bodyStart;
          break;
        }
        const nextOffset = bodyStart + chunkSize + (chunkSize % 2);
        if (nextOffset <= offset) break;
        offset = nextOffset;
      }
      working = dataStart >= 0 ? working.subarray(dataStart) : working.subarray(Math.min(44, working.length));
    }
  }

  if (state.oddByte !== null) {
    const prefix = Buffer.from([state.oddByte]);
    state.oddByte = null;
    working = Buffer.concat([prefix, working]);
  }

  if (working.length === 0) {
    return Buffer.alloc(0);
  }

  if (working.length % 2 === 1) {
    state.oddByte = working[working.length - 1]!;
    working = working.subarray(0, working.length - 1);
  }

  return working;
}

/**
 * Live streaming factory backed by `gemini-3.8-flash-lite-tts` `generateContentStream`
 * emitting raw 24kHz 16-bit signed LE mono PCM chunks in Evan's verified cloned voice.
 */
export async function* createGeminiClonedTtsStream(
  req: ClonedTtsStreamRequest
): AsyncIterable<ClonedTtsStreamChunk> {
  const ai = new GoogleGenAI({
    apiKey: req.apiKey,
    httpOptions: { apiVersion: req.apiVersion },
  });

  const stream = await ai.models.generateContentStream({
    model: req.model,
    contents: req.text,
    config: {
      responseModalities: [Modality.AUDIO],
      speechConfig: {
        voiceConfig: {
          voice: req.voiceId,
        },
      },
      abortSignal: req.abortSignal,
    },
  });

  for await (const chunk of stream) {
    if (req.abortSignal.aborted) break;
    const parts = chunk.candidates?.[0]?.content?.parts ?? [];
    for (const part of parts) {
      if (req.abortSignal.aborted) break;
      const data = part.inlineData?.data;
      const mimeType = part.inlineData?.mimeType ?? '';
      if (data && (!mimeType || mimeType.toLowerCase().startsWith('audio/'))) {
        yield {
          data: Buffer.from(data, 'base64'),
          mimeType: mimeType || 'audio/l16; rate=24000; channels=1',
        };
      }
    }
  }
}

export interface ClonedTtsTurnSynthesizerOptions {
  apiKey: string;
  apiVersion: string;
  voiceId: string;
  model?: string;
  onAudioPcm: (pcmChunk: Buffer) => void;
  onFirstAudio: () => void;
  onTurnDrained: () => void;
  onError?: (errorMessage: string) => void;
  streamFactory?: ClonedTtsStreamFactory;
}

/**
 * Manages sequential sentence-level cloned TTS streaming for a live session with
 * instant AbortController barge-in cancellation and deterministic `turn.complete` ordering.
 */
export class ClonedTtsTurnSynthesizer {
  private readonly apiKey: string;
  private readonly apiVersion: string;
  private readonly voiceId: string;
  private readonly model: string;
  private readonly onAudioPcm: (pcmChunk: Buffer) => void;
  private readonly onFirstAudio: () => void;
  private readonly onTurnDrained: () => void;
  private readonly onError?: (errorMessage: string) => void;
  private readonly streamFactory: ClonedTtsStreamFactory;

  private generationId = 0;
  private activeAbortController: AbortController | null = null;
  private textBuffer = '';
  private sentenceQueue: string[] = [];
  private processing = false;
  private liveTurnCompleted = false;
  private emittedFirstAudioThisTurn = false;
  private emittedAnyAudioThisTurn = false;

  constructor(options: ClonedTtsTurnSynthesizerOptions) {
    this.apiKey = options.apiKey;
    this.apiVersion = options.apiVersion;
    this.voiceId = options.voiceId;
    this.model = options.model ?? DEFAULT_CLONED_TTS_MODEL;
    this.onAudioPcm = options.onAudioPcm;
    this.onFirstAudio = options.onFirstAudio;
    this.onTurnDrained = options.onTurnDrained;
    this.onError = options.onError;
    this.streamFactory = options.streamFactory ?? createGeminiClonedTtsStream;
  }

  getVoiceId(): string {
    return this.voiceId;
  }

  getModel(): string {
    return this.model;
  }

  isActive(): boolean {
    return (
      this.processing ||
      this.sentenceQueue.length > 0 ||
      this.textBuffer.trim().length > 0
    );
  }

  pushTextDelta(delta: string): void {
    if (!delta) return;
    this.liveTurnCompleted = false;
    this.textBuffer += delta;
    const { sentences, remainder } = extractSpeakableChunks(this.textBuffer, false);
    this.textBuffer = remainder;
    if (sentences.length > 0) {
      this.sentenceQueue.push(...sentences);
      void this.drainQueue(this.generationId);
    }
  }

  markLiveTurnComplete(): void {
    const { sentences, remainder } = extractSpeakableChunks(this.textBuffer, true);
    this.textBuffer = remainder;
    if (sentences.length > 0) {
      this.sentenceQueue.push(...sentences);
    }
    this.liveTurnCompleted = true;

    if (!this.processing && this.sentenceQueue.length === 0) {
      this.finishDrainedTurn(this.generationId);
      return;
    }

    void this.drainQueue(this.generationId);
  }

  interrupt(): void {
    this.generationId += 1;
    if (this.activeAbortController) {
      this.activeAbortController.abort();
      this.activeAbortController = null;
    }
    this.textBuffer = '';
    this.sentenceQueue = [];
    this.processing = false;
    this.liveTurnCompleted = false;
    this.emittedFirstAudioThisTurn = false;
    this.emittedAnyAudioThisTurn = false;
  }

  stop(): void {
    this.interrupt();
  }

  private finishDrainedTurn(genId: number): void {
    if (genId !== this.generationId) return;
    this.liveTurnCompleted = false;
    this.emittedFirstAudioThisTurn = false;
    this.emittedAnyAudioThisTurn = false;
    this.onTurnDrained();
  }

  private async drainQueue(genId: number): Promise<void> {
    if (this.processing || genId !== this.generationId) return;
    this.processing = true;

    try {
      while (genId === this.generationId && this.sentenceQueue.length > 0) {
        const sentence = this.sentenceQueue.shift()!;
        const controller = new AbortController();
        this.activeAbortController = controller;
        const framingState: PcmFramingState = { strippedHeader: false, oddByte: null };

        try {
          const stream = this.streamFactory({
            apiKey: this.apiKey,
            apiVersion: this.apiVersion,
            model: this.model,
            voiceId: this.voiceId,
            text: sentence,
            abortSignal: controller.signal,
          });

          for await (const chunk of stream) {
            if (genId !== this.generationId || controller.signal.aborted) {
              break;
            }
            const aligned = stripWavHeaderAndAlignPcm(chunk.data, framingState);
            if (aligned.length > 0) {
              if (!this.emittedFirstAudioThisTurn) {
                this.emittedFirstAudioThisTurn = true;
                this.onFirstAudio();
              }
              this.emittedAnyAudioThisTurn = true;
              this.onAudioPcm(aligned);
            }
          }
        } catch (err) {
          if (genId !== this.generationId || controller.signal.aborted) {
            return;
          }
          const rawMsg = err instanceof Error ? err.message : String(err);
          const safeMsg = this.apiKey ? rawMsg.split(this.apiKey).join('[REDACTED]') : rawMsg;
          console.warn(`[neon-live-avatar] Cloned TTS stream warning (${this.model}): ${safeMsg}`);
          if (!this.emittedAnyAudioThisTurn && this.sentenceQueue.length === 0) {
            this.onError?.(safeMsg);
          }
        } finally {
          if (this.activeAbortController === controller) {
            this.activeAbortController = null;
          }
        }
      }
    } finally {
      if (genId === this.generationId) {
        this.processing = false;
        if (this.sentenceQueue.length > 0) {
          void this.drainQueue(genId);
        } else if (this.liveTurnCompleted) {
          this.finishDrainedTurn(genId);
        }
      }
    }
  }
}
