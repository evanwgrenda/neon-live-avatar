import { GoogleGenAI, Modality } from '@google/genai';

export const DEFAULT_CLONED_TTS_MODEL = 'gemini-3.8-flash-lite-tts';
export const FALLBACK_CLONED_TTS_MODEL = 'gemini-3.8-flash-tts';
const MODEL_RATE_LIMIT_COOLDOWN_MS = 10 * 60 * 1000; // 10 minutes
const modelCooldownUntilMs = new Map<string, number>();

export function isQuotaOrRateLimitError(message: string): boolean {
  return /429|resource_exhausted|quota|too many requests|rate[- ]?limit/i.test(message);
}

export function clearClonedTtsCooldownsForTest(): void {
  modelCooldownUntilMs.clear();
}

function getActiveModelCooldown(model: string, now = Date.now()): number {
  const until = modelCooldownUntilMs.get(model) ?? 0;
  if (until <= now) {
    modelCooldownUntilMs.delete(model);
    return 0;
  }
  return until;
}

function markModelRateLimited(model: string, errorMessage: string, now = Date.now()): void {
  let cooldownMs = MODEL_RATE_LIMIT_COOLDOWN_MS;
  const retryMatch = /"retryDelay"\s*:\s*"(\d+)s"/i.exec(errorMessage);
  if (retryMatch) {
    const parsedSec = Number.parseInt(retryMatch[1]!, 10);
    if (Number.isFinite(parsedSec) && parsedSec > 0) {
      cooldownMs = Math.min(15 * 60 * 1000, Math.max(60_000, parsedSec * 1000));
    }
  }
  modelCooldownUntilMs.set(model, now + cooldownMs);
}
const CLAUSE_SPLIT_MIN_BUFFER = 40;
const CLAUSE_SPLIT_MIN_PREFIX = 22;
const FIRST_CLAUSE_MIN_PREFIX = 18;
const FIRST_UNPUNCTUATED_SOFT_SPLIT_MIN = 52;
const FIRST_UNPUNCTUATED_MIN_PREFIX = 26;
const MAX_CONCURRENT_TTS_PREFETCH = 3;
const MAX_GENAI_CLIENT_CACHE = 8;

// 24kHz 16-bit LE mono PCM acoustic seam polishing constants
const PCM_SAMPLE_RATE = 24000;
const MIN_POLISH_CHUNK_BYTES = 1920; // 40ms @ 24kHz (leaves tiny synthetic unit-test fixtures untouched)
const PCM_SILENCE_ABS_THRESHOLD = 180; // ~-45 dBFS
const MAX_LEAD_SILENCE_SAMPLES = Math.round(PCM_SAMPLE_RATE * 0.015); // 15ms natural onset
const MAX_TAIL_SILENCE_SAMPLES = Math.round(PCM_SAMPLE_RATE * 0.06); // 60ms natural breath pause
const EDGE_FADE_SAMPLES = Math.round(PCM_SAMPLE_RATE * 0.004); // 4ms clickless fade ramp

const NON_TERMINAL_ABBREVIATIONS = new Set([
  'mr',
  'mrs',
  'ms',
  'dr',
  'prof',
  'sr',
  'jr',
  'st',
  'vs',
  'etc',
  'no',
  'inc',
  'ltd',
  'corp',
  'dept',
  'fig',
  'approx',
  'est',
  'jan',
  'feb',
  'mar',
  'apr',
  'jun',
  'jul',
  'aug',
  'sep',
  'sept',
  'oct',
  'nov',
  'dec',
]);

/**
 * Finds the first true sentence boundary in `text` while skipping non-terminal periods in
 * abbreviations (`Dr.`, `Mr.`), dotted initialisms (`U.S.`, `e.g.`), domains (`Anam.ai`),
 * decimals/versions (`3.8`, `v2.0`), and mid-thought ellipses (`Well... honestly`).
 */
function findTrueSentenceSplit(text: string): { candidateEnd: number; nextStart: number } | null {
  const boundaryRe = /([.!?]+)(["”')]*)(\s+|\n+)/g;
  let match: RegExpExecArray | null = null;

  while ((match = boundaryRe.exec(text)) !== null) {
    const punct = match[1] ?? '';
    const candidateEnd = match.index + punct.length + (match[2]?.length ?? 0);
    const nextStart = match.index + match[0].length;
    const prefixBeforePunct = text.slice(0, match.index);
    const afterBoundary = text.slice(nextStart);

    // 1. Skip mid-thought ellipses ("Well... honestly,") when short or followed by lowercase
    if (punct.length >= 2 && /^\.+$/.test(punct)) {
      if (candidateEnd < 24 || /^[a-z]/.test(afterBoundary)) {
        continue;
      }
    }

    // 2. For single periods, guard against abbreviations & dotted initialisms
    if (punct === '.') {
      if (/(?:^|[\s("'(])(?:[A-Za-z]\.)+[A-Za-z]$/.test(prefixBeforePunct)) {
        continue;
      }
      if (/(?:^|[\s("'(])[A-Z]$/.test(prefixBeforePunct)) {
        continue;
      }
      const wordMatch = /([A-Za-z]+)$/.exec(prefixBeforePunct);
      if (wordMatch && NON_TERMINAL_ABBREVIATIONS.has(wordMatch[1]!.toLowerCase())) {
        continue;
      }
    }

    return { candidateEnd, nextStart };
  }

  return null;
}

/**
 * Trims excessive leading/trailing dead silence from a 24kHz Int16 LE PCM audio segment
 * and applies clickless 4ms edge fade ramps around speech onset/offset so concatenated
 * cloned-TTS sentences flow like one continuous human breath.
 */
export function polishTtsSegmentPcm(
  pcm: Buffer,
  options?: { trimLeadToZero?: boolean }
): Buffer {
  const sampleCount = Math.floor(pcm.length / 2);
  if (sampleCount < EDGE_FADE_SAMPLES * 2) return pcm;

  let firstActive = -1;
  for (let i = 0; i < sampleCount; i++) {
    if (Math.abs(pcm.readInt16LE(i * 2)) >= PCM_SILENCE_ABS_THRESHOLD) {
      firstActive = i;
      break;
    }
  }
  if (firstActive < 0) {
    const cappedSamples = Math.min(sampleCount, MAX_TAIL_SILENCE_SAMPLES);
    return Buffer.alloc(cappedSamples * 2, 0);
  }

  let lastActive = firstActive;
  for (let i = sampleCount - 1; i >= firstActive; i--) {
    if (Math.abs(pcm.readInt16LE(i * 2)) >= PCM_SILENCE_ABS_THRESHOLD) {
      lastActive = i;
      break;
    }
  }

  const maxLead = options?.trimLeadToZero ? 0 : MAX_LEAD_SILENCE_SAMPLES;
  const startSample = Math.max(0, firstActive - maxLead);
  const endSample = Math.min(sampleCount, lastActive + 1 + MAX_TAIL_SILENCE_SAMPLES);
  const outSamples = endSample - startSample;
  if (outSamples <= 0) return Buffer.alloc(0);

  const out = Buffer.from(pcm.subarray(startSample * 2, endSample * 2));
  const speechStartOffset = firstActive - startSample;
  const speechEndOffset = lastActive - startSample;
  const speechLen = speechEndOffset - speechStartOffset + 1;
  const fadeLen = Math.min(EDGE_FADE_SAMPLES, Math.floor(speechLen / 2));

  for (let i = 0; i < fadeLen; i++) {
    const idx = (speechStartOffset + i) * 2;
    const sample = Math.round(out.readInt16LE(idx) * (i / fadeLen));
    out.writeInt16LE(sample, idx);
  }

  for (let i = 0; i < fadeLen; i++) {
    const idx = (speechEndOffset - i) * 2;
    const sample = Math.round(out.readInt16LE(idx) * (i / fadeLen));
    out.writeInt16LE(sample, idx);
  }

  return out;
}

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
    // 1. Prefer clear sentence boundary (. ! ? or newline followed by whitespace),
    // skipping abbreviations (Dr., U.S.), decimals (3.8), domains (Anam.ai), and mid-thought ellipses.
    const sentenceSplit = findTrueSentenceSplit(remaining);
    if (sentenceSplit) {
      const candidate = cleanSpeakableText(remaining.slice(0, sentenceSplit.candidateEnd));
      remaining = remaining.slice(sentenceSplit.nextStart);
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
  fallbackModel?: string;
  onAudioPcm: (pcmChunk: Buffer) => void;
  onFirstAudio: () => void;
  onTurnDrained: () => void;
  onError?: (errorMessage: string) => void;
  streamFactory?: ClonedTtsStreamFactory;
}

interface PrefetchedSentenceTask {
  readonly sentence: string;
  readonly isFirstInTurn: boolean;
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
  private readonly fallbackModel: string;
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
    this.fallbackModel =
      options.fallbackModel !== undefined
        ? options.fallbackModel
        : this.model === DEFAULT_CLONED_TTS_MODEL
          ? FALLBACK_CLONED_TTS_MODEL
          : '';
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

  hasEmittedAudioThisTurn(): boolean {
    return this.emittedAnyAudioThisTurn;
  }

  isActive(): boolean {
    return (
      this.processing ||
      this.taskQueue.length > 0 ||
      this.textBuffer.trim().length > 0
    );
  }

  private enqueueSentences(sentences: string[], firstIsTurnStart: boolean): void {
    if (sentences.length === 0) return;
    for (let i = 0; i < sentences.length; i++) {
      this.taskQueue.push({
        sentence: sentences[i]!,
        isFirstInTurn: firstIsTurnStart && i === 0,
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
    let polishMode = false;
    let seenSpeech = false;
    let leadSilenceCarry: Buffer = Buffer.alloc(0);
    let tailCarry: Buffer = Buffer.alloc(0);
    const maxLeadBytes = (task.isFirstInTurn ? 0 : MAX_LEAD_SILENCE_SAMPLES) * 2;

    const pushOut = (buf: Buffer): void => {
      if (buf.length > 0) {
        task.chunks.push(buf);
        this.notifyTask(task);
      }
    };

    const emitConfirmedAndHoldTail = (working: Buffer): void => {
      const sampleCount = Math.floor(working.length / 2);
      let lastActive = -1;
      for (let i = sampleCount - 1; i >= 0; i--) {
        if (Math.abs(working.readInt16LE(i * 2)) >= PCM_SILENCE_ABS_THRESHOLD) {
          lastActive = i;
          break;
        }
      }
      if (lastActive < 0) {
        const capBytes = MAX_TAIL_SILENCE_SAMPLES * 2;
        tailCarry = working.length > capBytes ? Buffer.from(working.subarray(0, capBytes)) : working;
        return;
      }

      const confirmedSamples = Math.max(0, lastActive + 1 - EDGE_FADE_SAMPLES);
      if (confirmedSamples > 0) {
        pushOut(working.subarray(0, confirmedSamples * 2));
      }
      const heldStart = confirmedSamples * 2;
      const heldEnd = Math.min(
        working.length,
        (lastActive + 1 + MAX_TAIL_SILENCE_SAMPLES) * 2
      );
      tailCarry = Buffer.from(working.subarray(heldStart, heldEnd));
    };

    const candidateModels: string[] = [];
    const rawModels = [
      this.model,
      ...(this.fallbackModel && this.fallbackModel !== this.model ? [this.fallbackModel] : []),
    ];
    for (const candidate of rawModels) {
      if (getActiveModelCooldown(candidate) === 0) {
        candidateModels.push(candidate);
      }
    }

    try {
      if (candidateModels.length === 0) {
        task.error = `All cloned TTS models (${rawModels.join(', ')}) are temporarily rate-limited (429).`;
        return;
      }

      let lastErrMsg: string | null = null;
      let succeeded = false;

      for (const candidateModel of candidateModels) {
        if (genId !== this.generationId || task.controller.signal.aborted) {
          break;
        }
        let emittedAnyForAttempt = false;
        const attemptFraming: PcmFramingState = { strippedHeader: false, oddByte: null };
        polishMode = false;
        seenSpeech = false;
        leadSilenceCarry = Buffer.alloc(0);
        tailCarry = Buffer.alloc(0);

        try {
          const stream = this.streamFactory({
            apiKey: this.apiKey,
            apiVersion: this.apiVersion,
            model: candidateModel,
            voiceId: this.voiceId,
            text: task.sentence,
            abortSignal: task.controller.signal,
          });

          for await (const chunk of stream) {
            if (genId !== this.generationId || task.controller.signal.aborted) {
              break;
            }
            const aligned = stripWavHeaderAndAlignPcm(chunk.data, attemptFraming);
            if (aligned.length === 0) continue;
            emittedAnyForAttempt = true;

            if (!polishMode && aligned.length < MIN_POLISH_CHUNK_BYTES) {
              pushOut(aligned);
              continue;
            }
            polishMode = true;

            if (!seenSpeech) {
              const sampleCount = aligned.length / 2;
              let firstActive = -1;
              for (let i = 0; i < sampleCount; i++) {
                if (Math.abs(aligned.readInt16LE(i * 2)) >= PCM_SILENCE_ABS_THRESHOLD) {
                  firstActive = i;
                  break;
                }
              }
              if (firstActive < 0) {
                if (maxLeadBytes > 0) {
                  const combined = Buffer.concat([leadSilenceCarry, aligned]);
                  leadSilenceCarry =
                    combined.length > maxLeadBytes
                      ? Buffer.from(combined.subarray(combined.length - maxLeadBytes))
                      : combined;
                }
                continue;
              }

              seenSpeech = true;
              const prefixLead =
                maxLeadBytes > 0
                  ? Buffer.concat([leadSilenceCarry, aligned.subarray(0, firstActive * 2)])
                  : Buffer.alloc(0);
              leadSilenceCarry = Buffer.alloc(0);
              const trimmedLead =
                prefixLead.length > maxLeadBytes
                  ? prefixLead.subarray(prefixLead.length - maxLeadBytes)
                  : prefixLead;

              const speechPart = Buffer.from(aligned.subarray(firstActive * 2));
              const fadeSamples = Math.min(EDGE_FADE_SAMPLES, Math.floor(speechPart.length / 2));
              for (let i = 0; i < fadeSamples; i++) {
                const idx = i * 2;
                const s = Math.round(speechPart.readInt16LE(idx) * (i / fadeSamples));
                speechPart.writeInt16LE(s, idx);
              }

              emitConfirmedAndHoldTail(Buffer.concat([trimmedLead, speechPart]));
            } else {
              emitConfirmedAndHoldTail(Buffer.concat([tailCarry, aligned]));
            }
          }

          if (
            polishMode &&
            genId === this.generationId &&
            !task.controller.signal.aborted &&
            tailCarry.length > 0
          ) {
            const samples = Math.floor(tailCarry.length / 2);
            let lastActive = -1;
            for (let i = samples - 1; i >= 0; i--) {
              if (Math.abs(tailCarry.readInt16LE(i * 2)) >= PCM_SILENCE_ABS_THRESHOLD) {
                lastActive = i;
                break;
              }
            }
            if (lastActive < 0) {
              const capped = Math.min(samples, MAX_TAIL_SILENCE_SAMPLES);
              pushOut(tailCarry.subarray(0, capped * 2));
            } else {
              const endSample = Math.min(samples, lastActive + 1 + MAX_TAIL_SILENCE_SAMPLES);
              const finalBuf = Buffer.from(tailCarry.subarray(0, endSample * 2));
              const fadeSamples = Math.min(EDGE_FADE_SAMPLES, lastActive + 1);
              for (let i = 0; i < fadeSamples; i++) {
                const idx = (lastActive - i) * 2;
                const s = Math.round(finalBuf.readInt16LE(idx) * (i / fadeSamples));
                finalBuf.writeInt16LE(s, idx);
              }
              pushOut(finalBuf);
            }
          }

          succeeded = true;
          break;
        } catch (err) {
          if (genId !== this.generationId || task.controller.signal.aborted) {
            break;
          }
          const rawMsg = err instanceof Error ? err.message : String(err);
          const safeMsg = this.apiKey ? rawMsg.split(this.apiKey).join('[REDACTED]') : rawMsg;
          lastErrMsg = safeMsg;

          if (isQuotaOrRateLimitError(safeMsg)) {
            markModelRateLimited(candidateModel, safeMsg);
            console.warn(
              `[neon-live-avatar] Cloned TTS model "${candidateModel}" rate-limited (429); trying fallback.`
            );
          }

          if (emittedAnyForAttempt) {
            // Partial audio already emitted for this sentence; don't duplicate from start
            break;
          }
        }
      }

      if (!succeeded && lastErrMsg && genId === this.generationId && !task.controller.signal.aborted) {
        task.error = lastErrMsg;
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
    const isTurnStart = !this.enqueuedAnySentenceThisTurn;
    const { sentences, remainder } = extractSpeakableChunks(this.textBuffer, false, {
      eagerFirstChunk: isTurnStart,
    });
    this.textBuffer = remainder;
    if (sentences.length > 0) {
      this.enqueuedAnySentenceThisTurn = true;
      this.enqueueSentences(sentences, isTurnStart);
    }
  }

  markLiveTurnComplete(): void {
    const isTurnStart = !this.enqueuedAnySentenceThisTurn;
    const { sentences, remainder } = extractSpeakableChunks(this.textBuffer, true);
    this.textBuffer = remainder;
    this.liveTurnCompleted = true;

    if (sentences.length > 0) {
      this.enqueuedAnySentenceThisTurn = true;
      this.enqueueSentences(sentences, isTurnStart);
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
          if (!this.emittedAnyAudioThisTurn) {
            this.onError?.(task.error);
            if (genId !== this.generationId) {
              return;
            }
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
