import {
  ActivityHandling,
  EndSensitivity,
  GoogleGenAI,
  Modality,
  StartSensitivity,
  ThinkingLevel as GenAIThinkingLevel,
  type LiveCallbacks,
  type LiveConnectConfig,
  type LiveServerMessage,
  type Session,
} from '@google/genai';
import {
  INPUT_SAMPLE_RATE,
  OUTPUT_SAMPLE_RATE,
  type ServerMessage,
  type SessionStartConfig,
  type SessionState,
  type ThinkingLevel,
} from '../../shared/protocol.js';
import { normalizeThinkingLevel, type ServerConfig } from './config.js';
import type { KnowledgeStore } from './knowledgeParser.js';
import type { MediaStore } from './mediaStore.js';
import { buildPersonaSystemInstruction } from './promptBuilder.js';
import {
  hydrateGeminiApiKey,
  type SecretCache,
  type SecretFetcher,
} from './secretManager.js';
import { resolveVoiceConfig } from './voiceResolver.js';

export interface LiveSessionHandle {
  sendRealtimeInput: Session['sendRealtimeInput'];
  sendClientContent: Session['sendClientContent'];
  close: Session['close'];
}

export interface LiveSessionConnectRequest {
  apiKey: string;
  apiVersion: string;
  model: string;
  config: LiveConnectConfig;
  callbacks: LiveCallbacks;
}

export type LiveSessionFactory = (
  req: LiveSessionConnectRequest
) => Promise<LiveSessionHandle>;

/**
 * Default production Gemini 4 Live session connector powered directly by `@google/genai`.
 */
export const createGeminiLiveSession: LiveSessionFactory = async (req) => {
  const ai = new GoogleGenAI({
    apiKey: req.apiKey,
    httpOptions: { apiVersion: req.apiVersion },
  });

  const session = await ai.live.connect({
    model: req.model,
    config: req.config,
    callbacks: req.callbacks,
  });

  return session;
};

export function mapThinkingLevelToGenAI(level: ThinkingLevel): GenAIThinkingLevel {
  switch (level) {
    case 'minimal':
      return GenAIThinkingLevel.MINIMAL;
    case 'low':
      return GenAIThinkingLevel.LOW;
    case 'medium':
      return GenAIThinkingLevel.MEDIUM;
    case 'high':
      return GenAIThinkingLevel.HIGH;
  }
}

export function buildGeminiLiveConnectConfig(params: {
  serverConfig: ServerConfig;
  systemInstruction: string;
  thinkingLevel: ThinkingLevel;
  speechConfig: LiveConnectConfig['speechConfig'];
}): LiveConnectConfig {
  const startSensitivity =
    params.serverConfig.vadStartSensitivity === 'START_SENSITIVITY_LOW'
      ? StartSensitivity.START_SENSITIVITY_LOW
      : StartSensitivity.START_SENSITIVITY_HIGH;

  const endSensitivity =
    params.serverConfig.vadEndSensitivity === 'END_SENSITIVITY_LOW'
      ? EndSensitivity.END_SENSITIVITY_LOW
      : EndSensitivity.END_SENSITIVITY_HIGH;

  return {
    responseModalities: [Modality.AUDIO],
    systemInstruction: params.systemInstruction,
    speechConfig: params.speechConfig,
    thinkingConfig: {
      thinkingLevel: mapThinkingLevelToGenAI(params.thinkingLevel),
    },
    inputAudioTranscription: {},
    outputAudioTranscription: {},
    realtimeInputConfig: {
      activityHandling: ActivityHandling.START_OF_ACTIVITY_INTERRUPTS,
      automaticActivityDetection: {
        disabled: false,
        startOfSpeechSensitivity: startSensitivity,
        endOfSpeechSensitivity: endSensitivity,
        prefixPaddingMs: params.serverConfig.vadPrefixPaddingMs,
        silenceDurationMs: params.serverConfig.vadSilenceDurationMs,
      },
    },
  };
}

export interface BridgeOutputSink {
  sendJson: (message: ServerMessage) => void;
  sendAudioPcm: (pcm24kBuffer: Buffer) => void;
}

const VOICE_ACTIVITY_RMS_THRESHOLD = 0.012;

export function computePcm16Rms(pcmChunk: Buffer): number {
  const sampleCount = Math.floor(pcmChunk.length / 2);
  if (sampleCount === 0) return 0;
  let sumSquares = 0;
  for (let i = 0; i < sampleCount; i++) {
    const sample = pcmChunk.readInt16LE(i * 2) / 32768;
    sumSquares += sample * sample;
  }
  return Math.sqrt(sumSquares / sampleCount);
}

export class GeminiLiveBridge {
  private readonly config: ServerConfig;
  private readonly knowledgeStore: KnowledgeStore;
  private readonly mediaStore: MediaStore;
  private readonly sink: BridgeOutputSink;
  private readonly sessionFactory: LiveSessionFactory;
  private readonly secretCache?: SecretCache;
  private readonly secretFetcher?: SecretFetcher;

  private session: LiveSessionHandle | null = null;
  private state: SessionState = 'idle';
  private activeModel = '';
  private activeVoiceId = '';
  private activeVoiceMode: 'voice-sample' | 'preset-voice' = 'preset-voice';
  private activeVoiceModeNote = '';
  private activeThinkingLevel: ThinkingLevel = 'low';

  private readyEmitted = false;
  private stopping = false;
  private turnFirstAudioSent = false;
  private lastUserActivityAt: number | null = null;
  private suppressGenerationAudio = false;

  constructor(options: {
    config: ServerConfig;
    knowledgeStore: KnowledgeStore;
    mediaStore: MediaStore;
    sink: BridgeOutputSink;
    sessionFactory?: LiveSessionFactory;
    secretCache?: SecretCache;
    secretFetcher?: SecretFetcher;
  }) {
    this.config = options.config;
    this.knowledgeStore = options.knowledgeStore;
    this.mediaStore = options.mediaStore;
    this.sink = options.sink;
    this.sessionFactory = options.sessionFactory ?? createGeminiLiveSession;
    this.secretCache = options.secretCache;
    this.secretFetcher = options.secretFetcher;
  }

  getState(): SessionState {
    return this.state;
  }

  private setState(nextState: SessionState): void {
    if (this.state === nextState) return;
    this.state = nextState;
    this.sink.sendJson({ type: 'state', state: nextState });
  }

  private emitReadyIfNeeded(): void {
    if (this.readyEmitted) return;
    this.readyEmitted = true;
    this.sink.sendJson({
      type: 'session.ready',
      model: this.activeModel,
      voiceId: this.activeVoiceId,
      voiceMode: this.activeVoiceMode,
      voiceModeNote: this.activeVoiceModeNote,
      thinkingLevel: this.activeThinkingLevel,
      outputSampleRate: OUTPUT_SAMPLE_RATE,
    });
    this.setState('listening');
  }

  async start(startConfig?: SessionStartConfig): Promise<void> {
    if (this.session) {
      this.stop();
    }

    this.stopping = false;
    this.readyEmitted = false;
    this.turnFirstAudioSent = false;
    this.lastUserActivityAt = null;
    this.suppressGenerationAudio = false;

    if (!this.config.geminiApiKey) {
      await hydrateGeminiApiKey(this.config, {
        cache: this.secretCache,
        fetcher: this.secretFetcher,
      });
    }

    if (this.stopping) {
      return;
    }

    if (!this.config.geminiApiKey) {
      this.setState('error');
      this.sink.sendJson({
        type: 'error',
        code: 'MISSING_API_KEY',
        message:
          'GEMINI_API_KEY is not configured and could not be loaded from GCP Secret Manager. Add GEMINI_API_KEY to .env or authenticate gcloud for GCP Secret Manager, then restart the server.',
      });
      return;
    }

    this.setState('connecting');

    let systemInstruction: string;
    try {
      const persona = this.knowledgeStore.get();
      systemInstruction = buildPersonaSystemInstruction(persona);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to parse persona knowledge base.';
      this.setState('error');
      this.sink.sendJson({
        type: 'error',
        code: 'KNOWLEDGE_PARSE_ERROR',
        message: msg,
      });
      return;
    }

    const thinkingLevel = startConfig?.thinkingLevel
      ? normalizeThinkingLevel(startConfig.thinkingLevel)
      : this.config.thinkingLevel;

    const voice = resolveVoiceConfig(this.config, this.mediaStore, {
      voiceId: startConfig?.voiceId,
      useVoiceSample: startConfig?.useVoiceSample,
    });

    this.activeModel = this.config.geminiLiveModel;
    this.activeVoiceId = voice.voiceId;
    this.activeVoiceMode = voice.voiceMode;
    this.activeVoiceModeNote = voice.voiceModeNote;
    this.activeThinkingLevel = thinkingLevel;

    const liveConfig = buildGeminiLiveConnectConfig({
      serverConfig: this.config,
      systemInstruction,
      thinkingLevel,
      speechConfig: voice.speechConfig,
    });

    try {
      const session = await this.sessionFactory({
        apiKey: this.config.geminiApiKey,
        apiVersion: this.config.geminiApiVersion,
        model: this.activeModel,
        config: liveConfig,
        callbacks: {
          onopen: () => {
            // Setup frame is automatically dispatched by @google/genai; wait for setupComplete
          },
          onmessage: (msg) => {
            this.handleGeminiMessage(msg);
          },
          onerror: (errEvent) => {
            if (this.stopping) return;
            const message =
              errEvent instanceof Error
                ? errEvent.message
                : typeof errEvent?.message === 'string' && errEvent.message
                  ? errEvent.message
                  : 'Gemini Live WebSocket error occurred.';
            this.setState('error');
            this.sink.sendJson({
              type: 'error',
              code: 'GEMINI_LIVE_ERROR',
              message,
            });
          },
          onclose: (closeEvent) => {
            this.session = null;
            if (this.stopping) {
              this.setState('idle');
              return;
            }
            const code = typeof closeEvent?.code === 'number' ? closeEvent.code : 1006;
            const reason =
              typeof closeEvent?.reason === 'string' && closeEvent.reason.trim()
                ? closeEvent.reason.trim()
                : `Gemini Live connection closed (code ${code}).`;
            if (code !== 1000) {
              this.setState('error');
              this.sink.sendJson({
                type: 'error',
                code: 'GEMINI_DISCONNECTED',
                message: reason,
              });
            } else {
              this.setState('idle');
            }
          },
        },
      });

      if (this.stopping) {
        session.close();
        return;
      }

      this.session = session;
      // If the upstream session already received setupComplete during connect(), reflect it immediately
      if ((session as Session).setupComplete) {
        this.emitReadyIfNeeded();
      }
    } catch (err) {
      if (this.stopping) return;
      const rawMessage = err instanceof Error ? err.message : String(err);
      const code = /api[ _-]?key|unauthorized|401|403/i.test(rawMessage)
        ? 'INVALID_API_KEY'
        : 'GEMINI_CONNECT_FAILED';
      this.setState('error');
      this.sink.sendJson({
        type: 'error',
        code,
        message: `Failed to connect to Gemini Live (${this.activeModel}): ${rawMessage}`,
      });
    }
  }

  private handleGeminiMessage(msg: LiveServerMessage): void {
    if (this.stopping) return;

    if (msg.setupComplete) {
      this.emitReadyIfNeeded();
    }

    const content = msg.serverContent;
    if (!content) return;

    // Ensure session.ready is emitted before any server content even if a relay omits setupComplete
    this.emitReadyIfNeeded();

    // 1. Server-side VAD barge-in interruption (START_OF_ACTIVITY_INTERRUPTS)
    if (content.interrupted) {
      this.suppressGenerationAudio = false;
      this.turnFirstAudioSent = false;
      this.lastUserActivityAt = Date.now();
      this.sink.sendJson({ type: 'interrupted', reason: 'barge-in' });
      this.setState('listening');
      return;
    }

    // 2. Real-time user speech transcription
    const inputTx = content.inputTranscription ?? content.interimInputTranscription;
    if (inputTx && (typeof inputTx.text === 'string' || inputTx.finished)) {
      const text = inputTx.text ?? '';
      const finished = Boolean(inputTx.finished);
      if (text.length > 0 || finished) {
        this.lastUserActivityAt = Date.now();
        this.suppressGenerationAudio = false;
        this.sink.sendJson({
          type: 'transcript.input',
          text,
          finished,
        });
        if (finished && this.state === 'listening') {
          this.setState('thinking');
        }
      }
    }

    // 3. Real-time model speech transcription
    if (
      content.outputTranscription &&
      !this.suppressGenerationAudio &&
      (typeof content.outputTranscription.text === 'string' ||
        content.outputTranscription.finished)
    ) {
      const text = content.outputTranscription.text ?? '';
      const finished = Boolean(content.outputTranscription.finished);
      if (text.length > 0 || finished) {
        this.sink.sendJson({
          type: 'transcript.output',
          text,
          finished,
        });
      }
    }

    // 4. Native 24kHz PCM audio output stream
    if (content.modelTurn?.parts && !this.suppressGenerationAudio) {
      for (const part of content.modelTurn.parts) {
        // Never leak internal thought tokens to audio or transcripts
        if (part.thought) continue;

        const inline = part.inlineData;
        if (inline?.data && (!inline.mimeType || inline.mimeType.startsWith('audio/'))) {
          const pcmBuffer = Buffer.from(inline.data, 'base64');
          if (pcmBuffer.length > 0) {
            if (!this.turnFirstAudioSent) {
              this.turnFirstAudioSent = true;
              this.setState('speaking');
              const ttfbMs =
                this.lastUserActivityAt !== null
                  ? Math.max(0, Date.now() - this.lastUserActivityAt)
                  : undefined;
              this.sink.sendJson({
                type: 'metrics',
                ...(ttfbMs !== undefined ? { ttfbMs } : {}),
                model: this.activeModel,
              });
            }
            this.sink.sendAudioPcm(pcmBuffer);
          }
        }
      }
    }

    // 5. Turn completion
    if (content.turnComplete) {
      this.suppressGenerationAudio = false;
      this.turnFirstAudioSent = false;
      this.lastUserActivityAt = null;
      this.sink.sendJson({ type: 'turn.complete' });
      this.setState('listening');
    }
  }

  sendAudioPcm(pcm16kChunk: Buffer): void {
    if (!this.session || this.stopping || pcm16kChunk.length === 0) return;

    // Only anchor TTFB timing from actual vocal activity while listening; never overwrite
    // timing during `thinking`/`speaking` or clear `suppressGenerationAudio` on ambient mic frames.
    if (
      this.state === 'listening' &&
      computePcm16Rms(pcm16kChunk) >= VOICE_ACTIVITY_RMS_THRESHOLD
    ) {
      this.lastUserActivityAt = Date.now();
    }

    try {
      this.session.sendRealtimeInput({
        audio: {
          mimeType: `audio/pcm;rate=${INPUT_SAMPLE_RATE}`,
          data: pcm16kChunk.toString('base64'),
        },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to stream audio to Gemini Live.';
      this.setState('error');
      this.sink.sendJson({
        type: 'error',
        code: 'AUDIO_SEND_FAILED',
        message,
      });
    }
  }

  sendTextTurn(text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;

    if (!this.session || this.stopping) {
      this.sink.sendJson({
        type: 'error',
        code: 'SESSION_NOT_ACTIVE',
        message: 'Start a live session before sending a message.',
      });
      return;
    }

    this.suppressGenerationAudio = false;
    this.turnFirstAudioSent = false;
    this.lastUserActivityAt = Date.now();
    this.sink.sendJson({ type: 'transcript.input', text: trimmed, finished: true });
    this.setState('thinking');

    try {
      this.session.sendClientContent({
        turns: [{ role: 'user', parts: [{ text: trimmed }] }],
        turnComplete: true,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to send text turn.';
      this.setState('error');
      this.sink.sendJson({
        type: 'error',
        code: 'TEXT_SEND_FAILED',
        message,
      });
    }
  }

  interrupt(): void {
    if (!this.session || this.stopping) return;

    // Only suppress remaining in-flight audio frames when a generation is actively
    // in progress (`speaking` or `thinking`); interrupting while already `listening`
    // must never swallow the next model turn.
    if (this.state === 'speaking' || this.state === 'thinking') {
      this.suppressGenerationAudio = true;
    }
    this.turnFirstAudioSent = false;
    this.lastUserActivityAt = null;

    this.sink.sendJson({ type: 'interrupted', reason: 'client' });
    this.setState('listening');
  }

  stop(): void {
    this.stopping = true;
    const active = this.session;
    this.session = null;
    if (active) {
      try {
        active.close();
      } catch {
        // Ignore close errors during teardown
      }
    }
    this.readyEmitted = false;
    this.turnFirstAudioSent = false;
    this.lastUserActivityAt = null;
    this.suppressGenerationAudio = false;
    this.setState('idle');
  }
}
