import { GoogleGenAI, Modality } from '@google/genai';

export const DEFAULT_CLONED_TTS_MODEL = 'gemini-3.8-flash-lite-tts';
const CLAUSE_SPLIT_MIN_BUFFER = 40;
const CLAUSE_SPLIT_MIN_PREFIX = 22;
const FIRST_CLAUSE_MIN_PREFIX = 18;
const FIRST_UNPUNCTUATED_SOFT_SPLIT_MIN = 52;
const FIRST_UNPUNCTUATED_MIN_PREFIX = 26;
const MAX_CONCURRENT_TTS_PREFETCH = 3;
const MAX_GENAI_CLIENT_CACHE = 8;

const cachedGenAiClients = new Map<string, GoogleGenAI>();

function getCachedGenAiClient(apiKey: string, apiVersion: string): GoogleGenAI {
  const key = `${apiVersion}::${apiKey}`;
  const existing = cachedGenAiClients.get(key);
  if (existing) return existing;
  if (cachedGenAiClients.size >= MAX_GENAI_CLIENT_CACHE) {
    const oldestKey = cachedGenAiClients.keys().next().value;
    if (oldestKey !== undefined) {
      cachedGenAiClients.delete(oldestKey);
    }
  }
  const client = new GoogleGenAI({
    apiKey,
    httpOptions: { apiVersion },
  });
  cachedGenAiClients.set(key, client);
  return client;
}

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

export interface ExtractSpeakableChunksOptions {
  /**
   * When true (before the first sentence of a turn has been dispatched to TTS),
   * flush eagerly on early clause punctuation or a natural phrase boundary in
   * long unpunctuated runs to minimize first-audio TTFB.
   */
  eagerFirstChunk?: boolean;
}

/**
 * Splits streamed transcript deltas into natural speakable sentences or clauses so
 * cloned TTS can start emitting audio fast (~600-750ms TTFB) without waiting for an entire paragraph.
 */
export function extractSpeakableChunks(
  buffer: string,
  flushAll: boolean,
  options?: ExtractSpeakableChunksOptions
): { sentences: string[]; remainder: string } {
  const sentences: string[] = [];
  let remaining = buffer;
  let eager = Boolean(options?.eagerFirstChunk);

  while (remaining.length > 0) {
    // 1. Prefer clear sentence boundary (. ! ? or newline followed by whitespace)
    const sentenceMatch = /^([\s\S]*?[.!?]+["”')]*)(?:\s+|\n+)([\s\S]*)$/.exec(remaining);
    if (sentenceMatch) {
      const candidate = cleanSpeakableText(sentenceMatch[1] ?? '');
      remaining = sentenceMatch[2] ?? '';
      if (/[a-zA-Z0-9]/.test(candidate)) {
        sentences.push(candidate);
        eager = false;
      }
      continue;
    }

    // 2. Clause boundary (comma/semicolon/colon/em-dash)
    const minBuf = eager ? FIRST_CLAUSE_MIN_PREFIX : CLAUSE_SPLIT_MIN_BUFFER;
    const minPrefix = eager ? FIRST_CLAUSE_MIN_PREFIX : CLAUSE_SPLIT_MIN_PREFIX;
    if (remaining.length >= minBuf) {
      const clauseRegex = /([;:—,]|\s-\s)\s+/g;
      let match: RegExpExecArray | null = null;
      let splitAt = -1;
      while ((match = clauseRegex.exec(remaining)) !== null) {
        const endIdx = match.index + match[0].length;
        if (endIdx >= minPrefix) {
          splitAt = endIdx;
          break;
        }
      }
      if (splitAt > 0) {
        const candidate = cleanSpeakableText(remaining.slice(0, splitAt));
        remaining = remaining.slice(splitAt);
        if (/[a-zA-Z0-9]/.test(candidate)) {
          sentences.push(candidate);
          eager = false;
        }
        continue;
      }
    }

    // 3. On the very first chunk of a turn, prevent multi-second stalls on long
    // unpunctuated clauses by splitting cleanly at a natural phrase/conjunction boundary.
    if (eager && remaining.length >= FIRST_UNPUNCTUATED_SOFT_SPLIT_MIN) {
      const conjunctionRegex = /\s+(?:where|which|that|while|when|because|and|with|for|across|at|in|on)\s+/gi;
      let match: RegExpExecArray | null = null;
      let splitAt = -1;
      while ((match = conjunctionRegex.exec(remaining)) !== null) {
        if (match.index >= FIRST_UNPUNCTUATED_MIN_PREFIX) {
          splitAt = match.index;
          break;
        }
      }
      if (splitAt < 0) {
        const lastSpace = remaining.lastIndexOf(' ', FIRST_UNPUNCTUATED_SOFT_SPLIT_MIN);
        if (lastSpace >= FIRST_UNPUNCTUATED_MIN_PREFIX) {
          splitAt = lastSpace;
        }
      }
      if (splitAt > 0) {
        const candidate = cleanSpeakableText(remaining.slice(0, splitAt));
        remaining = remaining.slice(splitAt).trimStart();
        if (/[a-zA-Z0-9]/.test(candidate)) {
          sentences.push(candidate);
          eager = false;
          continue;
        }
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
  const ai = getCachedGenAiClient(req.apiKey, req.apiVersion);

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

interface PrefetchedSentenceTask {
  readonly sentence: string;
  readonly controller: AbortController;
  readonly chunks: Buffer[];
  chunkReadIndex: number;
  started: boolean;
  done: boolean;
  error: string | null;
  waiter: (() => void) | null;
}

/**
 * Manages ordered sentence-level cloned TTS streaming with bounded concurrent prefetching
 * (eliminating inter-sentence TTFB gaps), instant AbortController barge-in cancellation across
 * all in-flight streams, and deterministic `turn.complete` ordering.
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
  private textBuffer = '';
  private taskQueue: PrefetchedSentenceTask[] = [];
  private inFlightPrefetches = 0;
  private processing = false;
  private liveTurnCompleted = false;
  private enqueuedAnySentenceThisTurn = false;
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
      this.taskQueue.length > 0 ||
      this.textBuffer.trim().length > 0
    );
  }

  private enqueueSentences(sentences: string[]): void {
    if (sentences.length === 0) return;
    for (const sentence of sentences) {
      this.taskQueue.push({
        sentence,
        controller: new AbortController(),
        chunks: [],
        chunkReadIndex: 0,
        started: false,
        done: false,
        error: null,
        waiter: null,
      });
    }
    this.kickPrefetches(this.generationId);
    void this.drainQueue(this.generationId);
  }

  private notifyTask(task: PrefetchedSentenceTask): void {
    const resolve = task.waiter;
    if (resolve) {
      task.waiter = null;
      resolve();
    }
  }

  private kickPrefetches(genId: number): void {
    if (genId !== this.generationId) return;
    for (const task of this.taskQueue) {
      if (this.inFlightPrefetches >= MAX_CONCURRENT_TTS_PREFETCH) break;
      if (task.started || task.done || task.controller.signal.aborted) continue;
      task.started = true;
      this.inFlightPrefetches += 1;
      void this.runPrefetchTask(task, genId);
    }
  }

  private async runPrefetchTask(task: PrefetchedSentenceTask, genId: number): Promise<void> {
    const framingState: PcmFramingState = { strippedHeader: false, oddByte: null };
    try {
      const stream = this.streamFactory({
        apiKey: this.apiKey,
        apiVersion: this.apiVersion,
        model: this.model,
        voiceId: this.voiceId,
        text: task.sentence,
        abortSignal: task.controller.signal,
      });

      for await (const chunk of stream) {
        if (genId !== this.generationId || task.controller.signal.aborted) {
          break;
        }
        const aligned = stripWavHeaderAndAlignPcm(chunk.data, framingState);
        if (aligned.length > 0) {
          task.chunks.push(aligned);
          this.notifyTask(task);
        }
      }
    } catch (err) {
      if (genId === this.generationId && !task.controller.signal.aborted) {
        const rawMsg = err instanceof Error ? err.message : String(err);
        const safeMsg = this.apiKey ? rawMsg.split(this.apiKey).join('[REDACTED]') : rawMsg;
        task.error = safeMsg;
      }
    } finally {
      task.done = true;
      this.notifyTask(task);
      if (genId === this.generationId) {
        this.inFlightPrefetches = Math.max(0, this.inFlightPrefetches - 1);
        this.kickPrefetches(genId);
      }
    }
  }

  pushTextDelta(delta: string): void {
    if (!delta) return;
    this.liveTurnCompleted = false;
    this.textBuffer += delta;
    const { sentences, remainder } = extractSpeakableChunks(this.textBuffer, false, {
      eagerFirstChunk: !this.enqueuedAnySentenceThisTurn,
    });
    this.textBuffer = remainder;
    if (sentences.length > 0) {
      this.enqueuedAnySentenceThisTurn = true;
      this.enqueueSentences(sentences);
    }
  }

  markLiveTurnComplete(): void {
    const { sentences, remainder } = extractSpeakableChunks(this.textBuffer, true);
    this.textBuffer = remainder;
    this.liveTurnCompleted = true;

    if (sentences.length > 0) {
      this.enqueuedAnySentenceThisTurn = true;
      this.enqueueSentences(sentences);
      return;
    }

    if (!this.processing && this.taskQueue.length === 0) {
      this.finishDrainedTurn(this.generationId);
      return;
    }

    void this.drainQueue(this.generationId);
  }

  interrupt(): void {
    this.generationId += 1;
    const tasks = this.taskQueue;
    this.taskQueue = [];
    for (const task of tasks) {
      task.controller.abort();
      task.done = true;
      this.notifyTask(task);
    }
    this.inFlightPrefetches = 0;
    this.textBuffer = '';
    this.processing = false;
    this.liveTurnCompleted = false;
    this.enqueuedAnySentenceThisTurn = false;
    this.emittedFirstAudioThisTurn = false;
    this.emittedAnyAudioThisTurn = false;
  }

  stop(): void {
    this.interrupt();
  }

  private finishDrainedTurn(genId: number): void {
    if (genId !== this.generationId) return;
    this.liveTurnCompleted = false;
    this.enqueuedAnySentenceThisTurn = false;
    this.emittedFirstAudioThisTurn = false;
    this.emittedAnyAudioThisTurn = false;
    this.onTurnDrained();
  }

  private async drainQueue(genId: number): Promise<void> {
    if (this.processing || genId !== this.generationId) return;
    this.processing = true;

    try {
      while (genId === this.generationId && this.taskQueue.length > 0) {
        this.kickPrefetches(genId);
        const task = this.taskQueue[0]!;

        while (genId === this.generationId) {
          if (task.chunkReadIndex < task.chunks.length) {
            const aligned = task.chunks[task.chunkReadIndex]!;
            task.chunks[task.chunkReadIndex] = Buffer.alloc(0);
            task.chunkReadIndex += 1;
            if (aligned.length > 0) {
              if (!this.emittedFirstAudioThisTurn) {
                this.emittedFirstAudioThisTurn = true;
                this.onFirstAudio();
              }
              this.emittedAnyAudioThisTurn = true;
              this.onAudioPcm(aligned);
            }
            continue;
          }

          if (task.done || task.controller.signal.aborted) {
            break;
          }

          await new Promise<void>((resolve) => {
            task.waiter = resolve;
          });
        }

        if (genId !== this.generationId) {
          return;
        }

        // Remove the drained head task before checking remaining queue length
        if (this.taskQueue[0] === task) {
          this.taskQueue.shift();
        }

        if (task.error) {
          console.warn(`[neon-live-avatar] Cloned TTS stream warning (${this.model}): ${task.error}`);
          if (!this.emittedAnyAudioThisTurn && this.taskQueue.length === 0) {
            this.onError?.(task.error);
          }
        }
      }
    } finally {
      if (genId === this.generationId) {
        this.processing = false;
        if (this.taskQueue.length > 0) {
          void this.drainQueue(genId);
        } else if (this.liveTurnCompleted) {
          this.finishDrainedTurn(genId);
        }
      }
    }
  }
}
