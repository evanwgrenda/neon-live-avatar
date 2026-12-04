import {
  ActivityHandling,
  EndSensitivity,
  GoogleGenAI,
  Modality,
  StartSensitivity,
  ThinkingLevel as GenAIThinkingLevel,
  type AvatarConfig,
  type LiveCallbacks,
  type LiveConnectConfig,
  type LiveServerMessage,
  type Session,
} from '@google/genai';
import {
  INPUT_SAMPLE_RATE,
  OUTPUT_SAMPLE_RATE,
  type AvatarEngine,
  type GoogleAvatarMode,
  type ServerMessage,
  type SessionStartConfig,
  type SessionState,
  type ThinkingLevel,
} from '../../shared/protocol.js';
import { prepareCustomizedAvatarPortrait } from './avatarPhotoPrep.js';
import {
  ClonedTtsTurnSynthesizer,
  type ClonedTtsStreamFactory,
} from './clonedTtsStream.js';
import {
  normalizeAvatarEngine,
  normalizeGoogleAvatarMode,
  normalizeThinkingLevel,
  type ServerConfig,
} from './config.js';
import type { KnowledgeStore } from './knowledgeParser.js';
import type { MediaStore } from './mediaStore.js';
import { detectMp4MimeWithCodecs } from './mp4CodecInspector.js';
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
  useVertexAi?: boolean;
  gcpProjectId?: string;
  gcpLocation?: string;
  apiKey?: string;
  apiVersion: string;
  model: string;
  config: LiveConnectConfig;
  callbacks: LiveCallbacks;
}

export type LiveSessionFactory = (
  req: LiveSessionConnectRequest
) => Promise<LiveSessionHandle>;

/**
 * Default production Gemini Live session connector powered directly by `@google/genai`.
 * Supports both Gemini Developer API (`GEMINI_API_KEY`, `gemini-4-live`) and
 * Google Cloud Vertex AI ADC (`vertexai: true`, `gemini-4-live` for Native Live Avatars).
 */
export const createGeminiLiveSession: LiveSessionFactory = async (req) => {
  const ai = req.useVertexAi
    ? new GoogleGenAI({
        vertexai: true,
        project: req.gcpProjectId,
        location: req.gcpLocation,
      })
    : new GoogleGenAI({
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
  avatarEngine?: AvatarEngine;
  avatarConfig?: AvatarConfig;
  model?: string;
}): LiveConnectConfig {
  const startSensitivity =
    params.serverConfig.vadStartSensitivity === 'START_SENSITIVITY_LOW'
      ? StartSensitivity.START_SENSITIVITY_LOW
      : StartSensitivity.START_SENSITIVITY_HIGH;

  const endSensitivity =
    params.serverConfig.vadEndSensitivity === 'END_SENSITIVITY_LOW'
      ? EndSensitivity.END_SENSITIVITY_LOW
      : EndSensitivity.END_SENSITIVITY_HIGH;

  const isGoogleLiveAvatar = params.avatarEngine === 'google-live-avatar';
  const targetModel = params.model ?? params.serverConfig.geminiLiveModel;
  const supportsThinkingConfig = !isGoogleLiveAvatar && /gemini-4/i.test(targetModel);

  const liveConfig: LiveConnectConfig = {
    responseModalities: isGoogleLiveAvatar ? [Modality.VIDEO] : [Modality.AUDIO],
    systemInstruction: params.systemInstruction,
    speechConfig: params.speechConfig,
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

  if (supportsThinkingConfig) {
    liveConfig.thinkingConfig = {
      thinkingLevel: mapThinkingLevelToGenAI(params.thinkingLevel),
    };
  }

  if (isGoogleLiveAvatar && params.avatarConfig) {
    liveConfig.avatarConfig = params.avatarConfig;
  }

  return liveConfig;
}

export interface BridgeOutputSink {
  sendJson: (message: ServerMessage) => void;
  sendAudioPcm: (pcm24kBuffer: Buffer) => void;
}

const VOICE_ACTIVITY_RMS_THRESHOLD = 0.012;

const BACKCHANNEL_TOKENS = new Set([
  'uh',
  'um',
  'hm',
  'hmm',
  'hmmm',
  'mm',
  'mmm',
  'mhm',
  'mmhmm',
  'mm-hmm',
  'uh-huh',
  'uhuh',
  'yeah',
  'yea',
  'yep',
  'yup',
  'yes',
  'right',
  'ok',
  'okay',
  'sure',
  'cool',
  'nice',
  'gotcha',
  'aha',
  'oh',
  'wow',
]);

/**
 * Returns true when an incoming ASR fragment is solely a short conversational backchannel
 * ("uh-huh", "yeah", "mm-hmm", "right", etc.) rather than a substantive barge-in interruption.
 */
export function isBackchannelUtterance(text: string): boolean {
  const cleaned = text
    .toLowerCase()
    .replace(/[.!?,;:"'()]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return true;
  if (cleaned.length > 18) return false;
  if (BACKCHANNEL_TOKENS.has(cleaned)) return true;
  const words = cleaned.split(' ');
  return words.length <= 2 && words.every((w) => BACKCHANNEL_TOKENS.has(w));
}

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
  private readonly clonedTtsStreamFactory?: ClonedTtsStreamFactory;
  private readonly secretCache?: SecretCache;
  private readonly secretFetcher?: SecretFetcher;

  private session: LiveSessionHandle | null = null;
  private clonedTts: ClonedTtsTurnSynthesizer | null = null;
  private state: SessionState = 'idle';
  private activeModel = '';
  private activeEngine: AvatarEngine = 'local-webgl';
  private activeGoogleAvatarMode?: GoogleAvatarMode;
  private activeGoogleAvatarName?: string;
  private activeVoiceId = '';
  private activeVoiceMode: 'voice-sample' | 'preset-voice' = 'preset-voice';
  private activeVoiceModeNote = '';
  private activeThinkingLevel: ThinkingLevel = 'low';
  private voiceConsentVerified = false;

  private readyEmitted = false;
  private stopping = false;
  private autoGreet = false;
  private turnFirstMediaSent = false;
  private liveTurnInProgress = false;
  private lastUserActivityAt: number | null = null;
  private suppressGenerationAudio = false;
  private detectedVideoMimeType: string | null = null;
  private nativeAudioFallbackBuffer: Buffer[] = [];
  private turnUsingNativeFallback = false;

  constructor(options: {
    config: ServerConfig;
    knowledgeStore: KnowledgeStore;
    mediaStore: MediaStore;
    sink: BridgeOutputSink;
    sessionFactory?: LiveSessionFactory;
    clonedTtsStreamFactory?: ClonedTtsStreamFactory;
    secretCache?: SecretCache;
    secretFetcher?: SecretFetcher;
  }) {
    this.config = options.config;
    this.knowledgeStore = options.knowledgeStore;
    this.mediaStore = options.mediaStore;
    this.sink = options.sink;
    this.sessionFactory = options.sessionFactory ?? createGeminiLiveSession;
    this.clonedTtsStreamFactory = options.clonedTtsStreamFactory;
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
      avatarEngine: this.activeEngine,
      ...(this.activeGoogleAvatarMode ? { googleAvatarMode: this.activeGoogleAvatarMode } : {}),
      ...(this.activeGoogleAvatarName ? { googleAvatarName: this.activeGoogleAvatarName } : {}),
      voiceId: this.activeVoiceId,
      voiceMode: this.activeVoiceMode,
      voiceModeNote: this.activeVoiceModeNote,
      ...(this.voiceConsentVerified ? { voiceConsentVerified: true } : {}),
      thinkingLevel: this.activeThinkingLevel,
      outputSampleRate: OUTPUT_SAMPLE_RATE,
    });
    this.setState('listening');
    this.triggerAutoGreetIfReady();
  }

  private triggerAutoGreetIfReady(): void {
    if (!this.autoGreet || !this.readyEmitted || !this.session || this.stopping) {
      return;
    }

    this.autoGreet = false;
    this.suppressGenerationAudio = false;
    this.turnFirstMediaSent = false;
    this.liveTurnInProgress = true;
    this.turnUsingNativeFallback = false;
    this.nativeAudioFallbackBuffer = [];
    this.lastUserActivityAt = Date.now();
    this.setState('thinking');

    // Silent opening trigger — intentionally does NOT emit `transcript.input` so Live Transcript
    // shows only Evan's natural spoken intro (zero fake "YOU:" bubble).
    try {
      this.session.sendClientContent({
        turns: [
          {
            role: 'user',
            parts: [
              {
                text: 'A visitor just clicked Start Conversation. Greet them warmly with your brief 1-2 sentence opening intro now.',
              },
            ],
          },
        ],
        turnComplete: true,
      });
    } catch (err) {
      this.liveTurnInProgress = false;
      const message = err instanceof Error ? err.message : 'Failed to trigger opening greeting.';
      this.setState('error');
      this.sink.sendJson({
        type: 'error',
        code: 'TEXT_SEND_FAILED',
        message,
      });
    }
  }

  async start(startConfig?: SessionStartConfig): Promise<void> {
    if (this.session) {
      this.stop();
    }

    this.stopping = false;
    this.autoGreet = Boolean(startConfig?.autoGreet);
    this.readyEmitted = false;
    this.turnFirstMediaSent = false;
    this.liveTurnInProgress = false;
    this.lastUserActivityAt = null;
    this.suppressGenerationAudio = false;
    this.voiceConsentVerified = false;
    this.detectedVideoMimeType = null;
    this.nativeAudioFallbackBuffer = [];
    this.turnUsingNativeFallback = false;

    const avatarEngine = startConfig?.avatarEngine
      ? normalizeAvatarEngine(startConfig.avatarEngine)
      : this.config.defaultAvatarEngine;
    const isGoogleLiveAvatar = avatarEngine === 'google-live-avatar';
    const useVertexAi = isGoogleLiveAvatar && this.config.googleLiveAvatarUseVertex;

    if (!useVertexAi) {
      if (!this.config.geminiApiKey) {
        await hydrateGeminiApiKey(this.config, {
          cache: this.secretCache,
          fetcher: this.secretFetcher,
        });
      }

      if (this.stopping) return;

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

    let avatarConfig: AvatarConfig | undefined;
    let googleAvatarMode: GoogleAvatarMode | undefined;
    let googleAvatarName: string | undefined;

    if (isGoogleLiveAvatar) {
      googleAvatarMode = startConfig?.googleAvatarMode
        ? normalizeGoogleAvatarMode(startConfig.googleAvatarMode)
        : this.config.googleLiveAvatarMode;
      googleAvatarName = startConfig?.googleAvatarName?.trim() || this.config.googleLiveAvatarName;

      if (googleAvatarMode === 'prebuilt') {
        avatarConfig = { avatarName: googleAvatarName };
      } else {
        const activePhoto = this.mediaStore.getActiveAvatar();
        if (!activePhoto) {
          this.setState('error');
          this.sink.sendJson({
            type: 'error',
            code: 'AVATAR_NOT_FOUND',
            message:
              'No headshot portrait available for Google Live Avatar custom-photo mode. Upload an avatar or switch to Prebuilt mode.',
          });
          return;
        }
        try {
          const prepared = await prepareCustomizedAvatarPortrait(activePhoto.filePath);
          if (this.stopping) return;
          avatarConfig = {
            customizedAvatar: {
              imageMimeType: prepared.imageMimeType,
              imageData: prepared.imageData,
            },
          };
        } catch (err) {
          const message =
            err instanceof Error ? err.message : 'Failed to prepare 9:16 portrait for Google Live Avatar.';
          this.setState('error');
          this.sink.sendJson({
            type: 'error',
            code: 'AVATAR_PREP_FAILED',
            message,
          });
          return;
        }
      }
    }

    const thinkingLevel = startConfig?.thinkingLevel
      ? normalizeThinkingLevel(startConfig.thinkingLevel)
      : this.config.thinkingLevel;

    const voice = resolveVoiceConfig(this.config, this.mediaStore, {
      voiceId: startConfig?.voiceId,
      useVoiceSample: startConfig?.useVoiceSample,
      avatarEngine,
    });

    this.activeEngine = avatarEngine;
    this.activeGoogleAvatarMode = googleAvatarMode;
    this.activeGoogleAvatarName = googleAvatarName;
    this.activeModel = isGoogleLiveAvatar
      ? this.config.googleLiveAvatarModel
      : this.config.geminiLiveModel;
    this.activeVoiceId = voice.voiceId;
    this.activeVoiceMode = voice.voiceMode;
    this.activeVoiceModeNote = voice.voiceModeNote;
    this.activeThinkingLevel = thinkingLevel;
    this.voiceConsentVerified = voice.usedCachedConsentSignature;

    this.clonedTts?.stop();
    this.clonedTts = null;
    if (voice.useHybridClonedTts && voice.replicatedVoiceId) {
      this.clonedTts = new ClonedTtsTurnSynthesizer({
        apiKey: this.config.geminiApiKey,
        apiVersion: this.config.geminiApiVersion,
        voiceId: voice.replicatedVoiceId,
        model: this.config.geminiClonedTtsModel,
        streamFactory: this.clonedTtsStreamFactory,
        onFirstAudio: () => {
          this.nativeAudioFallbackBuffer = [];
          if (!this.stopping && !this.suppressGenerationAudio) {
            this.emitFirstTurnMediaMetrics();
          }
        },
        onAudioPcm: (pcmChunk) => {
          if (!this.stopping && !this.suppressGenerationAudio && pcmChunk.length > 0) {
            this.sink.sendAudioPcm(pcmChunk);
          }
        },
        onError: (errMsg) => {
          if (this.stopping || this.suppressGenerationAudio || this.turnUsingNativeFallback) {
            return;
          }
          console.warn(
            `[neon-live-avatar] Cloned TTS unavailable for this turn (${errMsg}); falling back seamlessly to native Gemini Live voice.`
          );
          this.turnUsingNativeFallback = true;
          this.clonedTts?.interrupt();
          const buffered = this.nativeAudioFallbackBuffer;
          this.nativeAudioFallbackBuffer = [];
          for (const chunk of buffered) {
            if (chunk.length > 0) {
              this.emitFirstTurnMediaMetrics();
              this.sink.sendAudioPcm(chunk);
            }
          }
          if (!this.liveTurnInProgress) {
            this.turnUsingNativeFallback = false;
            this.suppressGenerationAudio = false;
            this.turnFirstMediaSent = false;
            this.lastUserActivityAt = null;
            this.sink.sendJson({ type: 'turn.complete' });
            if (!this.stopping) {
              this.setState('listening');
            }
          }
        },
        onTurnDrained: () => {
          if (this.stopping) return;
          this.nativeAudioFallbackBuffer = [];
          this.turnUsingNativeFallback = false;
          this.suppressGenerationAudio = false;
          this.turnFirstMediaSent = false;
          this.lastUserActivityAt = null;
          this.sink.sendJson({ type: 'turn.complete' });
          if (!this.stopping) {
            this.setState('listening');
          }
        },
      });
    }

    const fallbackModel =
      isGoogleLiveAvatar &&
      useVertexAi &&
      this.config.googleLiveAvatarFallbackModel &&
      this.config.googleLiveAvatarFallbackModel !== this.activeModel
        ? this.config.googleLiveAvatarFallbackModel
        : '';

    await this.connectSession({
      model: this.activeModel,
      useVertexAi,
      avatarEngine,
      avatarConfig,
      systemInstruction,
      thinkingLevel,
      speechConfig: voice.speechConfig,
      fallbackModel,
    });
  }

  private async connectSession(params: {
    model: string;
    useVertexAi: boolean;
    avatarEngine: AvatarEngine;
    avatarConfig?: AvatarConfig;
    systemInstruction: string;
    thinkingLevel: ThinkingLevel;
    speechConfig: LiveConnectConfig['speechConfig'];
    fallbackModel: string;
  }): Promise<void> {
    this.activeModel = params.model;
    this.detectedVideoMimeType = null;

    const liveConfig = buildGeminiLiveConnectConfig({
      serverConfig: this.config,
      systemInstruction: params.systemInstruction,
      thinkingLevel: params.thinkingLevel,
      speechConfig: params.speechConfig,
      avatarEngine: params.avatarEngine,
      avatarConfig: params.avatarConfig,
      model: params.model,
    });

    let retriedWithFallback = false;

    const triggerFallbackRetry = (): boolean => {
      if (retriedWithFallback || this.readyEmitted || this.stopping) return false;
      if (!params.useVertexAi || !params.fallbackModel) return false;
      retriedWithFallback = true;
      void this.connectSession({
        ...params,
        model: params.fallbackModel,
        fallbackModel: '',
      });
      return true;
    };

    try {
      const session = await this.sessionFactory({
        useVertexAi: params.useVertexAi,
        gcpProjectId: this.config.gcpProjectId,
        gcpLocation: this.config.gcpLocation,
        apiKey: params.useVertexAi ? undefined : this.config.geminiApiKey,
        apiVersion: this.config.geminiApiVersion,
        model: params.model,
        config: liveConfig,
        callbacks: {
          onopen: () => {
            // Setup frame is automatically dispatched by @google/genai; wait for setupComplete
          },
          onmessage: (msg) => {
            this.handleGeminiMessage(msg);
          },
          onerror: (errEvent) => {
            if (this.stopping || retriedWithFallback) return;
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
            if (retriedWithFallback) return;
            this.session = null;
            if (this.stopping) {
              this.setState('idle');
              return;
            }
            const code = typeof closeEvent?.code === 'number' ? closeEvent.code : 1006;
            const rawReason =
              typeof closeEvent?.reason === 'string' && closeEvent.reason.trim()
                ? closeEvent.reason.trim()
                : `Gemini Live connection closed (code ${code}).`;

            // If Vertex AI reports the primary Live Avatar model (e.g. gemini-4-live) is not yet
            // published on this project before setupComplete, transparently retry once with the
            // configured fallback Live Avatar model (e.g. gemini-3.8-live).
            if (
              code === 1008 &&
              /publisher model.*was not found/i.test(rawReason) &&
              triggerFallbackRetry()
            ) {
              return;
            }

            if (code !== 1000) {
              const classified = this.classifyCloseError(code, rawReason);
              this.setState('error');
              this.sink.sendJson({
                type: 'error',
                code: classified.code,
                message: classified.message,
              });
            } else {
              this.setState('idle');
            }
          },
        },
      });

      if (this.stopping || retriedWithFallback) {
        session.close();
        return;
      }

      this.session = session;
      const setupComplete = (session as Session).setupComplete;
      if (setupComplete) {
        this.captureConsentSignature(setupComplete.voiceConsentSignature?.signature);
        this.emitReadyIfNeeded();
      }
      // If `setupComplete` arrived via `onmessage` before `sessionFactory` resolved,
      // `this.session` was still null during `emitReadyIfNeeded()` — fire the one-shot autoGreet now.
      this.triggerAutoGreetIfReady();
    } catch (err) {
      if (this.stopping || retriedWithFallback) return;
      const rawMessage = err instanceof Error ? err.message : String(err);

      if (
        /publisher model.*was not found/i.test(rawMessage) &&
        triggerFallbackRetry()
      ) {
        return;
      }

      if (/api[ _-]?key|unauthorized|401|403/i.test(rawMessage)) {
        this.setState('error');
        this.sink.sendJson({
          type: 'error',
          code: 'INVALID_API_KEY',
          message: `Failed to connect to Gemini Live (${this.activeModel}): ${rawMessage}`,
        });
        return;
      }

      const codeMatch = rawMessage.match(/code\s+(\d{4})/i);
      const wsCode = codeMatch ? Number.parseInt(codeMatch[1], 10) : 1006;
      const classified = this.classifyCloseError(wsCode, rawMessage);
      const finalCode =
        classified.code === 'GEMINI_DISCONNECTED' ? 'GEMINI_CONNECT_FAILED' : classified.code;
      const finalMessage =
        classified.code === 'GEMINI_DISCONNECTED'
          ? `Failed to connect to Gemini Live (${this.activeModel}): ${rawMessage}`
          : classified.message;

      this.setState('error');
      this.sink.sendJson({
        type: 'error',
        code: finalCode,
        message: finalMessage,
      });
    }
  }

  private captureConsentSignature(signature?: string): void {
    if (signature && signature.trim()) {
      this.mediaStore.setCachedConsentSignature(signature);
      this.voiceConsentVerified = true;
    }
  }

  private classifyCloseError(
    wsCode: number,
    rawReason: string
  ): { code: string; message: string } {
    if (/agent platform api|aiplatform|has not been used.*disabled/i.test(rawReason)) {
      return {
        code: 'VERTEX_API_DISABLED',
        message: `Vertex AI / Agent Platform API is not enabled on GCP project "${this.config.gcpProjectId}". Enable aiplatform.googleapis.com (and ensure Live Avatar access) or switch to Anam.ai or Local WebGL. (${rawReason})`,
      };
    }

    if (/publisher model.*was not found/i.test(rawReason)) {
      return {
        code: 'VERTEX_MODEL_UNAVAILABLE',
        message: `Vertex AI model "${this.activeModel}" is not published or accessible on project "${this.config.gcpProjectId}" (${this.config.gcpLocation}). Configure GOOGLE_LIVE_AVATAR_FALLBACK_MODEL or switch to Local WebGL / Anam.ai. (${rawReason})`,
      };
    }

    if (
      this.activeEngine === 'google-live-avatar' &&
      (wsCode === 1007 || /avatar_config|customized avatar|customizedAvatar|allowlist/i.test(rawReason))
    ) {
      return {
        code: 'GOOGLE_AVATAR_NOT_ALLOWLISTED',
        message: `Google Cloud Native Live Avatar rejected this configuration (code ${wsCode}): ${rawReason}. Custom photo avatars require enterprise Vertex AI allowlisting — switch to Prebuilt mode (e.g. Ben) or Local WebGL / Anam.ai.`,
      };
    }

    if (/consent|vr_takedown|replicated/i.test(rawReason)) {
      this.mediaStore.clearCachedConsentSignature();
      return {
        code: 'VOICE_CONSENT_VERIFICATION_FAILED',
        message: `Gemini voice consent verification failed: ${rawReason}. Re-record the exact verbatim consent phrase in the Voice Cloning Studio or switch to a preset voice.`,
      };
    }

    return {
      code: 'GEMINI_DISCONNECTED',
      message: rawReason,
    };
  }

  private emitFirstTurnMediaMetrics(): void {
    if (this.turnFirstMediaSent) return;
    this.turnFirstMediaSent = true;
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

  private handleGeminiMessage(msg: LiveServerMessage): void {
    if (this.stopping) return;

    if (msg.setupComplete) {
      this.captureConsentSignature(msg.setupComplete.voiceConsentSignature?.signature);
      this.emitReadyIfNeeded();
    }

    const content = msg.serverContent;
    if (!content) return;

    this.emitReadyIfNeeded();

    // 1. Server-side VAD barge-in interruption (START_OF_ACTIVITY_INTERRUPTS)
    if (content.interrupted) {
      this.clonedTts?.interrupt();
      this.nativeAudioFallbackBuffer = [];
      this.turnUsingNativeFallback = false;
      this.liveTurnInProgress = false;
      this.suppressGenerationAudio = false;
      this.turnFirstMediaSent = false;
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
        // Only treat `inputTranscription` as a post-turn TTS barge-in AFTER gemini-4-live
        // has completed its generation (`!this.liveTurnInProgress`) — while `liveTurnInProgress`
        // is true, Gemini Live's server VAD emits `content.interrupted` for genuine barge-ins,
        // whereas `inputTranscription` frames are frequently trailing ASR finals from the user's
        // previous question. Also ignore brief conversational backchannels ("uh-huh", "yeah").
        if (
          !this.liveTurnInProgress &&
          text.trim().length > 0 &&
          !isBackchannelUtterance(text) &&
          this.clonedTts?.isActive()
        ) {
          this.clonedTts.interrupt();
          this.turnFirstMediaSent = false;
          this.sink.sendJson({ type: 'interrupted', reason: 'barge-in' });
          this.setState('listening');
        }
        if (!this.liveTurnInProgress) {
          this.lastUserActivityAt = Date.now();
          this.suppressGenerationAudio = false;
        }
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

    // 3. Real-time model speech transcription (+ hybrid cloned TTS synthesis when active)
    if (
      content.outputTranscription &&
      !this.suppressGenerationAudio &&
      (typeof content.outputTranscription.text === 'string' ||
        content.outputTranscription.finished)
    ) {
      this.liveTurnInProgress = true;
      const text = content.outputTranscription.text ?? '';
      const finished = Boolean(content.outputTranscription.finished);
      if (text.length > 0 || finished) {
        if (this.activeEngine === 'google-live-avatar' && text.length > 0) {
          this.emitFirstTurnMediaMetrics();
        }
        this.sink.sendJson({
          type: 'transcript.output',
          text,
          finished,
        });
        if (this.clonedTts && !this.turnUsingNativeFallback && text.length > 0) {
          this.clonedTts.pushTextDelta(text);
        }
      }
    }

    // 4. Native audio (24kHz PCM) & Google Live Avatar video stream chunks
    if (content.modelTurn?.parts) {
      this.liveTurnInProgress = true;
      for (const part of content.modelTurn.parts) {
        if (part.thought) continue;

        const inline = part.inlineData;
        if (!inline?.data) continue;

        const mime = (inline.mimeType ?? '').toLowerCase();
        if (mime.startsWith('video/')) {
          // Continuous fMP4 DASH streams (704x1280 H.264 + muxed 24kHz AAC-LC) stream
          // both idle and speaking frames continuously; never drop fragments on client.interrupt
          // (dropping a moof/mdat corrupts MSE decoding) and don't flip to `speaking` while idle.
          let outboundMime = inline.mimeType || mime;
          if (mime === 'video/mp4') {
            if (!this.detectedVideoMimeType) {
              this.detectedVideoMimeType = detectMp4MimeWithCodecs(
                Buffer.from(inline.data, 'base64')
              );
            }
            if (this.detectedVideoMimeType) {
              outboundMime = this.detectedVideoMimeType;
            }
          }
          this.sink.sendJson({
            type: 'video.chunk',
            mimeType: outboundMime,
            data: inline.data,
            timestampMs: Date.now(),
          });
        } else if (!this.suppressGenerationAudio && mime.startsWith('image/')) {
          this.emitFirstTurnMediaMetrics();
          this.sink.sendJson({
            type: 'video.chunk',
            mimeType: inline.mimeType || mime,
            data: inline.data,
            timestampMs: Date.now(),
          });
        } else if (
          !this.suppressGenerationAudio &&
          (!mime || mime.startsWith('audio/'))
        ) {
          const pcmBuffer = Buffer.from(inline.data, 'base64');
          if (pcmBuffer.length > 0) {
            if (!this.clonedTts || this.turnUsingNativeFallback) {
              this.emitFirstTurnMediaMetrics();
              this.sink.sendAudioPcm(pcmBuffer);
            } else if (
              !this.clonedTts.hasEmittedAudioThisTurn() &&
              this.nativeAudioFallbackBuffer.length < 180
            ) {
              // Hold a bounded copy of native Gemini Live audio until cloned TTS emits its first
              // byte so if all cloned TTS models hit 429/quota, we flush native audio seamlessly
              // instead of leaving the avatar mute.
              this.nativeAudioFallbackBuffer.push(pcmBuffer);
            }
          }
        }
      }
    }

    // 5. Turn completion
    if (content.turnComplete) {
      this.liveTurnInProgress = false;
      if (this.clonedTts && !this.turnUsingNativeFallback) {
        if (this.suppressGenerationAudio) {
          // Turn was manually interrupted by client; discard any residual buffered text and settle.
          this.clonedTts.interrupt();
          this.nativeAudioFallbackBuffer = [];
          this.suppressGenerationAudio = false;
          this.turnFirstMediaSent = false;
          this.lastUserActivityAt = null;
          this.sink.sendJson({ type: 'turn.complete' });
          if (!this.stopping) {
            this.setState('listening');
          }
        } else {
          // Hold `turn.complete` until all queued cloned TTS audio chunks finish streaming.
          this.clonedTts.markLiveTurnComplete();
        }
        return;
      }

      this.nativeAudioFallbackBuffer = [];
      this.turnUsingNativeFallback = false;
      this.suppressGenerationAudio = false;
      this.turnFirstMediaSent = false;
      this.lastUserActivityAt = null;
      this.sink.sendJson({ type: 'turn.complete' });
      if (!this.stopping) {
        this.setState('listening');
      }
    }
  }

  sendAudioPcm(pcm16kChunk: Buffer): void {
    if (!this.session || this.stopping || pcm16kChunk.length === 0) return;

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

    this.clonedTts?.interrupt();
    this.nativeAudioFallbackBuffer = [];
    this.turnUsingNativeFallback = false;
    this.liveTurnInProgress = true;
    this.suppressGenerationAudio = false;
    this.turnFirstMediaSent = false;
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

    this.clonedTts?.interrupt();
    this.nativeAudioFallbackBuffer = [];
    this.turnUsingNativeFallback = false;
    if (
      this.liveTurnInProgress ||
      (!this.clonedTts && (this.state === 'speaking' || this.state === 'thinking'))
    ) {
      this.suppressGenerationAudio = true;
    }
    this.turnFirstMediaSent = false;
    this.lastUserActivityAt = null;

    this.sink.sendJson({ type: 'interrupted', reason: 'client' });
    this.setState('listening');
  }

  stop(): void {
    this.stopping = true;
    this.autoGreet = false;
    this.clonedTts?.stop();
    this.clonedTts = null;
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
    this.turnFirstMediaSent = false;
    this.liveTurnInProgress = false;
    this.lastUserActivityAt = null;
    this.suppressGenerationAudio = false;
    this.voiceConsentVerified = false;
    this.detectedVideoMimeType = null;
    this.nativeAudioFallbackBuffer = [];
    this.turnUsingNativeFallback = false;
    this.setState('idle');
  }
}
