import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import cors from 'cors';
import multer from 'multer';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import {
  GOOGLE_VOICE_CONSENT_PHRASE,
  type AnamSessionTokenRequest,
  type ApiErrorResponse,
  type AvatarResetResponse,
  type AvatarUploadResponse,
  type ClientMessage,
  type ConsentResetResponse,
  type ConsentUploadResponse,
  type EngineCapabilitiesMap,
  type HealthResponse,
  type PersonaResponse,
  type ServerMessage,
  type SessionStartConfig,
  type VoiceEnrollResponse,
  type VoiceResetAllResponse,
  type VoiceResetResponse,
  type VoiceTestSampleResponse,
  type VoiceUploadResponse,
} from '../../shared/protocol.js';
import {
  AnamApiError,
  createAnamSessionToken,
  type FetchLike,
} from './anamClient.js';
import type { ClonedTtsStreamFactory } from './clonedTtsStream.js';
import {
  AVAILABLE_VOICES,
  GOOGLE_PREBUILT_AVATARS,
  loadConfig,
  REPO_ROOT,
  type ServerConfig,
} from './config.js';
import type { AccessTokenProvider } from './gcpAuth.js';
import {
  hydratePrivateGcsAssets,
  type GcsHydrationSummary,
} from './gcsAssetLoader.js';
import {
  computePcm16Rms,
  GeminiLiveBridge,
  type LiveSessionFactory,
} from './geminiLiveBridge.js';
import { KnowledgeStore } from './knowledgeParser.js';
import {
  MAX_AVATAR_BYTES,
  MAX_VOICE_BYTES,
  MediaStore,
  MediaValidationError,
} from './mediaStore.js';
import {
  hydrateGeminiApiKey,
  SecretCache,
  type ApiKeySource,
  type SecretFetcher,
} from './secretManager.js';
import { DailySpendGuard } from './spendGuard.js';
import {
  enrollReplicatedVoice,
  type EnrollReplicatedVoiceFn,
} from './voiceEnrollment.js';
import { resolveVoiceConfig } from './voiceResolver.js';
import {
  runLiveVoiceTestSample,
  type RunVoiceTestSampleFn,
} from './voiceTestSample.js';

export interface CreateAvatarServerOptions {
  config?: ServerConfig;
  knowledgeStore?: KnowledgeStore;
  mediaStore?: MediaStore;
  sessionFactory?: LiveSessionFactory;
  clonedTtsStreamFactory?: ClonedTtsStreamFactory;
  secretFetcher?: SecretFetcher;
  anamFetchFn?: FetchLike;
  gcsFetchFn?: FetchLike;
  gcsTokenProvider?: AccessTokenProvider;
  spendGuard?: DailySpendGuard;
  spendGuardFetchFn?: typeof fetch;
  spendGuardTokenProvider?: AccessTokenProvider;
  enrollVoiceFn?: EnrollReplicatedVoiceFn;
  testVoiceSampleFn?: RunVoiceTestSampleFn;
}

export interface AvatarServerInstance {
  app: express.Express;
  httpServer: http.Server;
  wss: WebSocketServer;
  config: ServerConfig;
  knowledgeStore: KnowledgeStore;
  mediaStore: MediaStore;
  getApiKeySource: () => ApiKeySource;
  getGcsHydrationSummary: () => GcsHydrationSummary;
  start: (port?: number, host?: string) => Promise<{ port: number; host: string }>;
  close: () => Promise<void>;
}

class SlidingWindowRateLimiter {
  private readonly hits = new Map<string, number[]>();
  private readonly maxRequests: number;
  private readonly windowMs: number;

  constructor(maxRequests: number, windowMs = 60_000) {
    this.maxRequests = maxRequests;
    this.windowMs = windowMs;
  }

  allow(key: string, now = Date.now()): boolean {
    const cutoff = now - this.windowMs;
    const prev = this.hits.get(key) ?? [];
    const recent = prev.filter((ts) => ts > cutoff);
    if (recent.length >= this.maxRequests) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(now);
    this.hits.set(key, recent);
    // Keep memory bounded under burst traffic
    if (this.hits.size > 1000) {
      for (const [k, list] of this.hits) {
        if (list.every((ts) => ts <= cutoff)) {
          this.hits.delete(k);
        }
      }
    }
    return true;
  }
}

function sendApiError(res: Response, statusCode: number, code: string, message: string): void {
  const payload: ApiErrorResponse = { ok: false, code, message };
  res.status(statusCode).json(payload);
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

function createUploadMiddleware(maxBytes: number) {
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: maxBytes, files: 1 },
  });
  const rawParser = express.raw({
    type: '*/*',
    limit: maxBytes + 1024,
  });

  return (req: Request, res: Response, next: NextFunction): void => {
    const contentType = (req.headers['content-type'] ?? '').toLowerCase();
    if (contentType.startsWith('multipart/form-data')) {
      upload.single('file')(req, res, (err: unknown) => {
        if (err instanceof multer.MulterError) {
          if (err.code === 'LIMIT_FILE_SIZE') {
            sendApiError(
              res,
              413,
              'FILE_TOO_LARGE',
              `Uploaded file exceeds maximum allowed size of ${maxBytes / (1024 * 1024)}MB.`
            );
            return;
          }
          sendApiError(res, 400, 'UPLOAD_ERROR', err.message);
          return;
        }
        if (err instanceof Error) {
          sendApiError(res, 400, 'UPLOAD_ERROR', err.message);
          return;
        }
        next();
      });
      return;
    }

    rawParser(req, res, (err: unknown) => {
      if (err) {
        const status =
          typeof err === 'object' &&
          err !== null &&
          'status' in err &&
          Number((err as { status: number }).status) === 413
            ? 413
            : 400;
        const code = status === 413 ? 'FILE_TOO_LARGE' : 'UPLOAD_ERROR';
        const message = err instanceof Error ? err.message : 'Failed to parse upload body.';
        sendApiError(res, status, code, message);
        return;
      }
      next();
    });
  };
}

function extractUploadedBuffer(req: Request): Buffer | null {
  if (req.file?.buffer && req.file.buffer.length > 0) {
    return req.file.buffer;
  }
  if (Buffer.isBuffer(req.body) && req.body.length > 0) {
    return req.body;
  }
  return null;
}

function buildEngineCapabilities(config: ServerConfig): EngineCapabilitiesMap {
  const hasAnamKey = Boolean(config.anamApiKey.trim());
  const hasAnamAvatarId = Boolean(config.anamAvatarId.trim());
  const anamConfigured = hasAnamKey && hasAnamAvatarId;

  let anamNote = 'Ready for photorealistic Anam.ai Audio Passthrough (24kHz PCM).';
  if (!hasAnamKey && !hasAnamAvatarId) {
    anamNote = 'Set ANAM_API_KEY and ANAM_AVATAR_ID from Anam Lab in .env to enable Anam.ai.';
  } else if (!hasAnamKey) {
    anamNote = 'Set ANAM_API_KEY in .env (or GCP Secret Manager) to mint Anam session tokens.';
  } else if (!hasAnamAvatarId) {
    anamNote = 'ANAM_API_KEY configured — set ANAM_AVATAR_ID in .env or enter an Avatar ID in Customize.';
  }

  const googleConfigured = config.googleLiveAvatarUseVertex
    ? Boolean(config.gcpProjectId.trim() && config.gcpLocation.trim())
    : Boolean(config.geminiApiKey.trim());

  const googleNote = config.googleLiveAvatarUseVertex
    ? `Vertex AI (${config.gcpProjectId}/${config.gcpLocation}) ready for Prebuilt avatars (e.g. ${config.googleLiveAvatarName}) streaming live 704×1280 H.264+AAC fMP4 (prefers ${config.googleLiveAvatarModel}${config.googleLiveAvatarFallbackModel ? `, auto-falls back to ${config.googleLiveAvatarFallbackModel} if Vertex hasn't published ${config.googleLiveAvatarModel}` : ''}). Custom Photo mode requires enterprise project allowlisting.`
    : `Gemini Developer API mode using ${config.googleLiveAvatarModel}. Note: Google Live Avatar avatarConfig requires Vertex AI ADC.`;

  return {
    'local-webgl': {
      configured: true,
      note: 'Built-in MediaPipe 478 + WebGL2 talking-head renderer driven by live Gemini 4 Live 24kHz audio.',
    },
    'google-live-avatar': {
      configured: googleConfigured,
      useVertexAi: config.googleLiveAvatarUseVertex,
      mode: config.googleLiveAvatarMode,
      model: config.googleLiveAvatarModel,
      projectId: config.gcpProjectId,
      location: config.gcpLocation,
      defaultAvatarName: config.googleLiveAvatarName,
      availablePrebuiltAvatars: [...GOOGLE_PREBUILT_AVATARS],
      note: googleNote,
    },
    anam: {
      configured: anamConfigured,
      hasApiKey: hasAnamKey,
      hasAvatarId: hasAnamAvatarId,
      ...(hasAnamAvatarId ? { avatarId: config.anamAvatarId } : {}),
      avatarModel: config.anamAvatarModel,
      note: anamNote,
    },
  };
}

export function createAvatarServer(options: CreateAvatarServerOptions = {}): AvatarServerInstance {
  const config = options.config ?? loadConfig();
  const secretCache = new SecretCache();
  let apiKeySource: ApiKeySource = config.geminiApiKey ? 'env' : 'none';
  let gcsHydrationSummary: GcsHydrationSummary = { downloaded: [], skipped: [], failed: [] };
  const anamRateLimiter = new SlidingWindowRateLimiter(config.anamTokenRateLimitPerMin, 60_000);
  const spendGuard =
    options.spendGuard ??
    new DailySpendGuard({
      gcpProjectId: config.gcpProjectId,
      firestoreEnabled: config.spendGuardFirestoreEnabled,
      killSwitchEnabled: config.killSwitchEnabled,
      dailySessionCap: config.dailySessionCap,
      dailyAnamSessionCap: config.dailyAnamSessionCap,
      dailyPerIpSessionCap: config.dailyPerIpSessionCap,
      maxSessionDurationSec: config.maxSessionDurationSec,
      sessionIdleTimeoutSec: config.sessionIdleTimeoutSec,
      fetchFn: options.spendGuardFetchFn,
      tokenProvider: options.spendGuardTokenProvider,
    });
  const activeBridges = new Set<GeminiLiveBridge>();
  const knowledgeStore =
    options.knowledgeStore ??
    new KnowledgeStore(config.knowledgeBasePath, config.personaDirectivesPath);
  const mediaStore =
    options.mediaStore ??
    new MediaStore({
      uploadsDir: config.uploadsDir,
      defaultHeadshotPath: config.headshotPath,
      defaultVoiceSamplePath: config.voiceSamplePath,
      defaultVoiceConsentPath: config.voiceConsentPath,
    });

  try {
    knowledgeStore.get();
  } catch (err) {
    console.warn(
      `[server] Warning: initial knowledge base load failed (${err instanceof Error ? err.message : String(err)})`
    );
  }

  const app = express();
  app.set('trust proxy', true);
  app.use(cors({ origin: config.corsOrigin }));

  const rejectInVisitorMode = (_req: Request, res: Response, next: NextFunction): void => {
    if (config.publicVisitorMode) {
      sendApiError(
        res,
        403,
        'VISITOR_MODE_LOCKED',
        'Avatar and voice uploads are disabled in public visitor mode.'
      );
      return;
    }
    next();
  };

  const enrollVoiceFn = options.enrollVoiceFn ?? enrollReplicatedVoice;
  const testVoiceSampleFn = options.testVoiceSampleFn ?? runLiveVoiceTestSample;

  const attemptVoiceEnrollment = async (): Promise<{
    attempted: boolean;
    ok: boolean;
    replicatedVoiceId: string | null;
    voiceEnrollmentError: string | null;
  }> => {
    const sample = mediaStore.getActiveVoiceSample();
    const consent = mediaStore.getActiveConsentClip();
    if (
      !sample?.wavInfo?.isGeminiVoiceCloneCompatible ||
      !consent?.wavInfo?.isGeminiVoiceCloneCompatible
    ) {
      return {
        attempted: false,
        ok: false,
        replicatedVoiceId: mediaStore.getEnrolledVoiceId(),
        voiceEnrollmentError: null,
      };
    }

    if (!config.geminiApiKey) {
      await hydrateGeminiApiKey(config, {
        cache: secretCache,
        fetcher: options.secretFetcher,
      });
    }

    if (!config.geminiApiKey) {
      const msg = 'GEMINI_API_KEY is not configured — cannot verify consent with Gemini Voices API.';
      mediaStore.setVoiceEnrollmentError(msg);
      return {
        attempted: true,
        ok: false,
        replicatedVoiceId: null,
        voiceEnrollmentError: msg,
      };
    }

    let personaName = 'Neon Live Avatar';
    try {
      personaName = knowledgeStore.get().name;
    } catch {
      // Fallback display name
    }

    const result = await enrollVoiceFn({
      apiKey: config.geminiApiKey,
      sampleWavPath: sample.filePath,
      consentWavPath: consent.filePath,
      displayName: `${personaName} Cloned Voice`,
      apiVersion: config.geminiApiVersion,
    });

    if (result.ok) {
      mediaStore.saveEnrolledVoiceRecord({
        voiceId: result.voiceId,
        enrolledAt: result.enrolledAt,
        expireTime: result.expireTime,
        sampleSha256: result.sampleSha256,
        consentSha256: result.consentSha256,
      });
      console.log(
        `[neon-live-avatar] Verified Gemini Voices replicated voice enrolled: ${result.voiceId} (expires=${result.expireTime ?? 'sliding-1y'})`
      );
      return {
        attempted: true,
        ok: true,
        replicatedVoiceId: result.voiceId,
        voiceEnrollmentError: null,
      };
    }

    mediaStore.setVoiceEnrollmentError(result.errorMessage);
    return {
      attempted: true,
      ok: false,
      replicatedVoiceId: null,
      voiceEnrollmentError: result.errorMessage,
    };
  };

  /* ------------------------------------------------------------------------ */
  /* REST Endpoints                                                           */
  /* ------------------------------------------------------------------------ */

  app.get('/api/health', (_req, res) => {
    const voice = resolveVoiceConfig(config, mediaStore);
    const engines = buildEngineCapabilities(config);
    let personaName = 'Unknown Persona';
    let knowledgeSource = config.knowledgeBasePath;
    try {
      const persona = knowledgeStore.get();
      personaName = persona.name;
      knowledgeSource = persona.knowledgeSource;
    } catch {
      // Keep health endpoint responsive even if knowledge base file is temporarily missing
    }

    const payload: HealthResponse = {
      ok: true,
      publicVisitorMode: config.publicVisitorMode,
      geminiConfigured: Boolean(config.geminiApiKey),
      spendGuard: spendGuard.getSnapshot(),
      model: config.geminiLiveModel,
      avatarEngine: config.defaultAvatarEngine,
      engines,
      voiceId: voice.voiceId,
      voiceMode: voice.voiceMode,
      voiceModeNote: voice.voiceModeNote,
      hasVoiceSample: voice.hasVoiceSample,
      voiceSampleFilename: voice.voiceSampleFilename,
      hasConsentClip: voice.hasConsentClip,
      consentClipFilename: voice.consentClipFilename,
      voiceReplicationReady: voice.voiceReplicationReady,
      replicatedVoiceId: voice.replicatedVoiceId,
      voiceEnrollmentError: voice.voiceEnrollmentError,
      consentPhrase: GOOGLE_VOICE_CONSENT_PHRASE,
      thinkingLevel: config.thinkingLevel,
      knowledgeSource,
      personaName,
    };

    res.json(payload);
  });

  app.get('/api/persona', (_req, res) => {
    try {
      const persona = knowledgeStore.get();
      const voice = resolveVoiceConfig(config, mediaStore);
      const avatar = mediaStore.getActiveAvatar();
      const engines = buildEngineCapabilities(config);

      const payload: PersonaResponse = {
        publicVisitorMode: config.publicVisitorMode,
        name: persona.name,
        role: persona.role,
        location: persona.location,
        tagline: persona.tagline,
        bioSummary: persona.bioSummary,
        focusAreas: persona.focusAreas,
        metrics: persona.metrics,
        knowledgeSource: persona.knowledgeSource,
        factCount: persona.factCount,
        avatarUrl: mediaStore.getAvatarUrl(),
        isCustomAvatar: avatar?.isCustom ?? false,
        avatarEngine: config.defaultAvatarEngine,
        engines,
        voiceId: voice.voiceId,
        voiceMode: voice.voiceMode,
        voiceModeNote: voice.voiceModeNote,
        hasVoiceSample: voice.hasVoiceSample,
        voiceSampleFilename: voice.voiceSampleFilename,
        voiceSampleWav: voice.voiceSampleWav,
        hasConsentClip: voice.hasConsentClip,
        consentClipFilename: voice.consentClipFilename,
        consentClipWav: voice.consentClipWav,
        voiceReplicationReady: voice.voiceReplicationReady,
        replicatedVoiceId: voice.replicatedVoiceId,
        voiceEnrollmentError: voice.voiceEnrollmentError,
        consentPhrase: GOOGLE_VOICE_CONSENT_PHRASE,
        availableVoices: AVAILABLE_VOICES,
        thinkingLevel: config.thinkingLevel,
      };

      res.json(payload);
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Unable to load persona knowledge base.';
      sendApiError(res, 500, 'KNOWLEDGE_LOAD_ERROR', message);
    }
  });

  app.get('/api/avatar-image', (_req, res) => {
    const active = mediaStore.getActiveAvatar();
    if (!active) {
      sendApiError(
        res,
        404,
        'AVATAR_NOT_FOUND',
        'No headshot image found. Configure HEADSHOT_PATH or upload an avatar via POST /api/upload/avatar.'
      );
      return;
    }

    res.setHeader('Content-Type', active.mime);
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.setHeader('Pragma', 'no-cache');

    const stream = fs.createReadStream(active.filePath);
    stream.on('error', () => {
      if (!res.headersSent) {
        sendApiError(res, 500, 'AVATAR_READ_ERROR', 'Failed to stream active avatar image.');
      } else {
        res.end();
      }
    });
    stream.pipe(res);
  });

  app.post('/api/anam/session-token', express.json({ limit: '64kb' }), async (req, res) => {
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    if (config.publicVisitorMode && !anamRateLimiter.allow(clientIp)) {
      sendApiError(
        res,
        429,
        'RATE_LIMITED',
        'Too many avatar session requests — please wait a moment and try again.'
      );
      return;
    }

    const spendDecision = await spendGuard.checkAndConsumeAnamToken(clientIp);
    if (!spendDecision.allowed) {
      sendApiError(res, spendDecision.statusCode, spendDecision.code, spendDecision.message);
      return;
    }

    const rawBody = (
      req.body && typeof req.body === 'object' ? req.body : {}
    ) as AnamSessionTokenRequest;
    // In public visitor mode, lock Anam session tokens strictly to the configured server avatar.
    const effectiveRequest: AnamSessionTokenRequest = config.publicVisitorMode
      ? { avatarId: config.anamAvatarId, avatarModel: config.anamAvatarModel }
      : rawBody;

    try {
      const result = await createAnamSessionToken(config, effectiveRequest, {
        cache: secretCache,
        secretFetcher: options.secretFetcher,
        fetchFn: options.anamFetchFn,
      });
      res.json(result);
    } catch (err) {
      if (err instanceof AnamApiError) {
        sendApiError(res, err.statusCode, err.code, err.message);
        return;
      }
      sendApiError(
        res,
        500,
        'ANAM_TOKEN_ERROR',
        err instanceof Error ? err.message : 'Failed to create Anam.ai session token.'
      );
    }
  });

  app.post(
    '/api/upload/avatar',
    rejectInVisitorMode,
    createUploadMiddleware(MAX_AVATAR_BYTES),
    (req, res) => {
    const buffer = extractUploadedBuffer(req);
    if (!buffer) {
      sendApiError(
        res,
        400,
        'MISSING_FILE',
        'No image file received. Send multipart form-data with field "file" or a raw JPEG/PNG/WebP body.'
      );
      return;
    }

    try {
      const saved = mediaStore.saveAvatar(buffer);
      const payload: AvatarUploadResponse = {
        ok: true,
        avatarUrl: saved.avatarUrl,
        isCustomAvatar: true,
      };
      res.json(payload);
    } catch (err) {
      if (err instanceof MediaValidationError) {
        const status = err.code === 'FILE_TOO_LARGE' ? 413 : err.statusCode;
        sendApiError(res, status, err.code, err.message);
        return;
      }
      sendApiError(
        res,
        500,
        'AVATAR_SAVE_FAILED',
        err instanceof Error ? err.message : 'Failed to save avatar image.'
      );
    }
  });

  app.delete('/api/upload/avatar', rejectInVisitorMode, (_req, res) => {
    const reset = mediaStore.resetAvatar();
    const payload: AvatarResetResponse = {
      ok: true,
      avatarUrl: reset.avatarUrl,
      isCustomAvatar: false,
    };
    res.json(payload);
  });

  app.post(
    '/api/upload/voice',
    rejectInVisitorMode,
    createUploadMiddleware(MAX_VOICE_BYTES),
    async (req, res) => {
    const buffer = extractUploadedBuffer(req);
    if (!buffer) {
      sendApiError(
        res,
        400,
        'MISSING_FILE',
        'No audio clip received. Send multipart form-data with field "file" or a raw WAV/MP3/WebM/M4A body.'
      );
      return;
    }

    try {
      const saved = mediaStore.saveVoiceSample(buffer);
      if (saved.wavInfo?.isGeminiVoiceCloneCompatible && mediaStore.getActiveConsentClip()) {
        await attemptVoiceEnrollment();
      }
      const voice = resolveVoiceConfig(config, mediaStore);
      const payload: VoiceUploadResponse = {
        ok: true,
        hasVoiceSample: true,
        filename: saved.filename,
        wavInfo: saved.wavInfo,
        hasConsentClip: voice.hasConsentClip,
        voiceReplicationReady: voice.voiceReplicationReady,
        replicatedVoiceId: voice.replicatedVoiceId,
        voiceEnrollmentError: voice.voiceEnrollmentError,
        voiceMode: voice.voiceMode,
        voiceModeNote: voice.voiceModeNote,
      };
      res.json(payload);
    } catch (err) {
      if (err instanceof MediaValidationError) {
        const status = err.code === 'FILE_TOO_LARGE' ? 413 : err.statusCode;
        sendApiError(res, status, err.code, err.message);
        return;
      }
      sendApiError(
        res,
        500,
        'VOICE_SAVE_FAILED',
        err instanceof Error ? err.message : 'Failed to save voice reference audio.'
      );
    }
  });

  app.delete('/api/upload/voice', rejectInVisitorMode, (_req, res) => {
    mediaStore.resetVoiceSample();
    const voice = resolveVoiceConfig(config, mediaStore);
    const payload: VoiceResetResponse = {
      ok: true,
      hasVoiceSample: false,
      hasConsentClip: voice.hasConsentClip,
      voiceReplicationReady: voice.voiceReplicationReady,
      replicatedVoiceId: voice.replicatedVoiceId,
      voiceEnrollmentError: voice.voiceEnrollmentError,
      voiceId: voice.voiceId,
      voiceMode: voice.voiceMode,
      voiceModeNote: voice.voiceModeNote,
    };
    res.json(payload);
  });

  app.post(
    '/api/upload/consent',
    rejectInVisitorMode,
    createUploadMiddleware(MAX_VOICE_BYTES),
    async (req, res) => {
    const buffer = extractUploadedBuffer(req);
    if (!buffer) {
      sendApiError(
        res,
        400,
        'MISSING_FILE',
        'No consent WAV file received. Send multipart form-data with field "file" or a raw 24kHz 16-bit mono WAV body.'
      );
      return;
    }

    try {
      const saved = mediaStore.saveConsentClip(buffer);
      const activeSample = mediaStore.getActiveVoiceSample();
      if (activeSample?.wavInfo?.isGeminiVoiceCloneCompatible) {
        await attemptVoiceEnrollment();
      }
      const voice = resolveVoiceConfig(config, mediaStore);
      const payload: ConsentUploadResponse = {
        ok: true,
        hasConsentClip: true,
        filename: saved.filename,
        wavInfo: saved.wavInfo,
        voiceReplicationReady: voice.voiceReplicationReady,
        replicatedVoiceId: voice.replicatedVoiceId,
        voiceEnrollmentError: voice.voiceEnrollmentError,
        voiceMode: voice.voiceMode,
        voiceModeNote: voice.voiceModeNote,
      };
      res.json(payload);
    } catch (err) {
      if (err instanceof MediaValidationError) {
        const status = err.code === 'FILE_TOO_LARGE' ? 413 : err.statusCode;
        sendApiError(res, status, err.code, err.message);
        return;
      }
      sendApiError(
        res,
        500,
        'CONSENT_SAVE_FAILED',
        err instanceof Error ? err.message : 'Failed to save verbal consent audio.'
      );
    }
  });

  app.delete('/api/upload/consent', rejectInVisitorMode, (_req, res) => {
    mediaStore.resetConsentClip();
    const voice = resolveVoiceConfig(config, mediaStore);
    const payload: ConsentResetResponse = {
      ok: true,
      hasConsentClip: false,
      voiceReplicationReady: voice.voiceReplicationReady,
      replicatedVoiceId: voice.replicatedVoiceId,
      voiceEnrollmentError: voice.voiceEnrollmentError,
      voiceId: voice.voiceId,
      voiceMode: voice.voiceMode,
      voiceModeNote: voice.voiceModeNote,
    };
    res.json(payload);
  });

  app.post('/api/voice/enroll', rejectInVisitorMode, async (_req, res) => {
    const sample = mediaStore.getActiveVoiceSample();
    const consent = mediaStore.getActiveConsentClip();
    if (!sample?.wavInfo?.isGeminiVoiceCloneCompatible || !consent?.wavInfo?.isGeminiVoiceCloneCompatible) {
      sendApiError(
        res,
        400,
        'MISSING_VOICE_CLIPS',
        'Both a 24kHz 16-bit mono WAV voice sample and verbal consent clip are required before verifying with Gemini Voices API.'
      );
      return;
    }

    const enrollment = await attemptVoiceEnrollment();
    const voice = resolveVoiceConfig(config, mediaStore);
    const payload: VoiceEnrollResponse = {
      ok: enrollment.ok,
      voiceReplicationReady: voice.voiceReplicationReady,
      replicatedVoiceId: voice.replicatedVoiceId,
      voiceEnrollmentError: voice.voiceEnrollmentError,
      voiceId: voice.voiceId,
      voiceMode: voice.voiceMode,
      voiceModeNote: voice.voiceModeNote,
    };
    res.json(payload);
  });

  app.delete('/api/upload/voice-all', rejectInVisitorMode, (_req, res) => {
    mediaStore.resetVoiceSample();
    mediaStore.resetConsentClip();
    const voice = resolveVoiceConfig(config, mediaStore);
    const payload: VoiceResetAllResponse = {
      ok: true,
      hasVoiceSample: false,
      hasConsentClip: false,
      voiceReplicationReady: false,
      replicatedVoiceId: null,
      voiceEnrollmentError: null,
      voiceId: voice.voiceId,
      voiceMode: voice.voiceMode,
      voiceModeNote: voice.voiceModeNote,
    };
    res.json(payload);
  });

  app.post(
    '/api/voice/test-sample',
    rejectInVisitorMode,
    express.json({ limit: '32kb' }),
    async (req, res) => {
      if (!config.geminiApiKey) {
        await hydrateGeminiApiKey(config, {
          cache: secretCache,
          fetcher: options.secretFetcher,
        });
      }

      if (!config.geminiApiKey) {
        sendApiError(
          res,
          400,
          'MISSING_API_KEY',
          'GEMINI_API_KEY is not configured — cannot run Gemini 4 Live voice test.'
        );
        return;
      }

      const body = (req.body ?? {}) as {
        voiceId?: string;
        useVoiceSample?: boolean;
        prompt?: string;
      };

      try {
        const result: VoiceTestSampleResponse = await testVoiceSampleFn({
          config,
          mediaStore,
          voiceId: typeof body.voiceId === 'string' ? body.voiceId : undefined,
          useVoiceSample:
            typeof body.useVoiceSample === 'boolean' ? body.useVoiceSample : undefined,
          prompt: typeof body.prompt === 'string' ? body.prompt : undefined,
        });
        res.json(result);
      } catch (err) {
        const rawMsg =
          err instanceof Error ? err.message : 'Failed to run Gemini 4 Live voice test sample.';
        const safeMsg = config.geminiApiKey
          ? rawMsg.split(config.geminiApiKey).join('[REDACTED]')
          : rawMsg;
        sendApiError(res, 502, 'VOICE_TEST_FAILED', safeMsg);
      }
    }
  );

  // Serve built client bundle + SPA fallback in production (`npm run build && npm start` / Cloud Run)
  const clientDistDir = path.join(REPO_ROOT, 'client', 'dist');
  const clientIndexHtml = path.join(clientDistDir, 'index.html');
  const clientFaviconSvg = path.join(clientDistDir, 'favicon.svg');

  app.get('/favicon.ico', (_req, res) => {
    if (fs.existsSync(clientFaviconSvg)) {
      res.type('image/svg+xml').sendFile(clientFaviconSvg);
      return;
    }
    res.status(204).end();
  });

  if (fs.existsSync(clientIndexHtml)) {
    app.use(
      express.static(clientDistDir, {
        index: 'index.html',
        maxAge: '1h',
        setHeaders: (res, filePath) => {
          if (filePath.endsWith('index.html')) {
            res.setHeader('Cache-Control', 'no-cache');
          }
        },
      })
    );
    app.get(/^(?!\/api(?:\/|$)|\/ws(?:\/|$)).*/, (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(clientIndexHtml);
    });
  }

  /* ------------------------------------------------------------------------ */
  /* HTTP + WebSocket Server (/ws/live)                                       */
  /* ------------------------------------------------------------------------ */

  const httpServer = http.createServer(app);
  const wss = new WebSocketServer({ server: httpServer, path: '/ws/live' });

  const extractWsClientIp = (req: http.IncomingMessage): string => {
    const forwarded = req.headers['x-forwarded-for'];
    if (typeof forwarded === 'string' && forwarded.trim()) {
      return forwarded.split(',')[0]?.trim() || 'unknown';
    }
    if (Array.isArray(forwarded) && forwarded[0]) {
      return forwarded[0].split(',')[0]?.trim() || 'unknown';
    }
    return req.socket.remoteAddress || 'unknown';
  };

  wss.on('connection', (ws, req) => {
    const clientIp = extractWsClientIp(req);
    let bridge: GeminiLiveBridge | null = null;
    let durationTimer: ReturnType<typeof setTimeout> | null = null;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let socketClosed = false;

    const clearSessionTimers = (): void => {
      if (durationTimer) {
        clearTimeout(durationTimer);
        durationTimer = null;
      }
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };

    const sendJson = (message: ServerMessage): void => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(message));
      }
    };

    const terminateForLimit = (code: string, message: string): void => {
      clearSessionTimers();
      if (bridge) {
        activeBridges.delete(bridge);
        bridge.stop();
        bridge = null;
      }
      sendJson({ type: 'state', state: 'error' });
      sendJson({ type: 'error', code, message });
      if (ws.readyState === WebSocket.OPEN) {
        ws.close(1000, code);
      }
    };

    const resetIdleTimer = (): void => {
      if (config.sessionIdleTimeoutSec <= 0 || !bridge || socketClosed) return;
      if (idleTimer) {
        clearTimeout(idleTimer);
      }
      idleTimer = setTimeout(() => {
        terminateForLimit(
          'SESSION_IDLE_TIMEOUT',
          `Paused after ${config.sessionIdleTimeoutSec} seconds of silence to preserve live streaming capacity — click Start Conversation whenever you are ready!`
        );
      }, config.sessionIdleTimeoutSec * 1000);
    };

    const startSessionTimers = (): void => {
      clearSessionTimers();
      if (config.maxSessionDurationSec > 0) {
        const mins = Math.max(1, Math.round(config.maxSessionDurationSec / 60));
        durationTimer = setTimeout(() => {
          terminateForLimit(
            'SESSION_DURATION_LIMIT',
            `Your ${mins}-minute live demo session wrapped up — click Start Conversation anytime to chat again!`
          );
        }, config.maxSessionDurationSec * 1000);
      }
      resetIdleTimer();
    };

    const sendJsonTracked = (message: ServerMessage): void => {
      if (message.type === 'transcript.input' || message.type === 'transcript.output') {
        resetIdleTimer();
      }
      sendJson(message);
    };

    const sendAudioPcm = (pcm24kBuffer: Buffer): void => {
      if (pcm24kBuffer.length > 0) {
        resetIdleTimer();
      }
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(pcm24kBuffer, { binary: true });
      }
    };

    sendJson({ type: 'state', state: 'idle' });

    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (isBinary) {
        if (bridge) {
          const pcmBuf = rawDataToBuffer(data);
          if (config.sessionIdleTimeoutSec > 0 && computePcm16Rms(pcmBuf) >= 0.012) {
            resetIdleTimer();
          }
          bridge.sendAudioPcm(pcmBuf);
        }
        return;
      }

      let parsed: ClientMessage;
      try {
        parsed = JSON.parse(rawDataToBuffer(data).toString('utf8')) as ClientMessage;
      } catch {
        sendJson({
          type: 'error',
          code: 'INVALID_JSON',
          message: 'Control frame must be valid JSON.',
        });
        return;
      }

      if (!parsed || typeof parsed !== 'object' || typeof parsed.type !== 'string') {
        sendJson({
          type: 'error',
          code: 'INVALID_MESSAGE',
          message: 'Control frame is missing required "type" field.',
        });
        return;
      }

      switch (parsed.type) {
        case 'session.start': {
          clearSessionTimers();
          if (bridge) {
            activeBridges.delete(bridge);
            bridge.stop();
            bridge = null;
          }
          const startCfg = parsed.config;
          void (async () => {
            const spendDecision = await spendGuard.checkAndConsumeLiveSession(clientIp);
            if (socketClosed || ws.readyState !== WebSocket.OPEN) return;
            if (!spendDecision.allowed) {
              sendJson({ type: 'state', state: 'error' });
              sendJson({
                type: 'error',
                code: spendDecision.code,
                message: spendDecision.message,
              });
              return;
            }
            if (activeBridges.size >= config.maxConcurrentSessions) {
              sendJson({ type: 'state', state: 'error' });
              sendJson({
                type: 'error',
                code: 'MAX_SESSIONS_REACHED',
                message:
                  'Evan’s live avatar is currently busy with other visitors — please try again in a moment.',
              });
              return;
            }
            const voiceState = resolveVoiceConfig(config, mediaStore);
            const effectiveStartConfig: SessionStartConfig | undefined = config.publicVisitorMode
              ? {
                  avatarEngine: config.defaultAvatarEngine,
                  thinkingLevel: config.thinkingLevel,
                  useVoiceSample: voiceState.voiceReplicationReady,
                  googleAvatarMode: config.googleLiveAvatarMode,
                  googleAvatarName: config.googleLiveAvatarName,
                  ...(typeof startCfg?.autoGreet === 'boolean'
                    ? { autoGreet: startCfg.autoGreet }
                    : {}),
                }
              : startCfg;

            const nextBridge = new GeminiLiveBridge({
              config,
              knowledgeStore,
              mediaStore,
              sink: { sendJson: sendJsonTracked, sendAudioPcm },
              sessionFactory: options.sessionFactory,
              clonedTtsStreamFactory: options.clonedTtsStreamFactory,
              secretCache,
              secretFetcher: options.secretFetcher,
            });
            bridge = nextBridge;
            activeBridges.add(nextBridge);
            startSessionTimers();
            void nextBridge.start(effectiveStartConfig);
          })();
          break;
        }
        case 'session.stop': {
          clearSessionTimers();
          if (bridge) {
            activeBridges.delete(bridge);
            bridge.stop();
            bridge = null;
          } else {
            sendJson({ type: 'state', state: 'idle' });
          }
          break;
        }
        case 'client.interrupt': {
          resetIdleTimer();
          if (bridge) {
            bridge.interrupt();
          }
          break;
        }
        case 'text.turn': {
          if (typeof parsed.text !== 'string') {
            sendJson({
              type: 'error',
              code: 'INVALID_MESSAGE',
              message: 'text.turn requires a string "text" property.',
            });
            return;
          }
          if (!bridge) {
            sendJson({
              type: 'error',
              code: 'SESSION_NOT_ACTIVE',
              message: 'Send session.start before sending text.turn.',
            });
            return;
          }
          resetIdleTimer();
          bridge.sendTextTurn(parsed.text);
          break;
        }
        default: {
          sendJson({
            type: 'error',
            code: 'UNKNOWN_MESSAGE_TYPE',
            message: `Unsupported client message type: "${String((parsed as { type?: unknown }).type)}"`,
          });
        }
      }
    });

    const cleanup = (): void => {
      socketClosed = true;
      clearSessionTimers();
      if (bridge) {
        activeBridges.delete(bridge);
        bridge.stop();
        bridge = null;
      }
    };

    ws.on('close', cleanup);
    ws.on('error', cleanup);
  });

  const start = async (
    port = config.port,
    host = config.host
  ): Promise<{ port: number; host: string }> => {
    const [hydrated, gcsSummary] = await Promise.all([
      hydrateGeminiApiKey(config, {
        cache: secretCache,
        fetcher: options.secretFetcher,
      }),
      hydratePrivateGcsAssets(config, {
        tokenProvider: options.gcsTokenProvider,
        fetchFn: options.gcsFetchFn,
      }),
      spendGuard.syncFromFirestore(true),
    ]);
    apiKeySource = hydrated.source;
    gcsHydrationSummary = gcsSummary;
    if (gcsSummary.downloaded.length > 0) {
      console.log(
        `[neon-live-avatar] Hydrated private GCS assets: ${gcsSummary.downloaded.join(', ')}`
      );
    }
    if (gcsSummary.failed.length > 0) {
      console.warn(
        `[neon-live-avatar] Private GCS hydration warnings: ${gcsSummary.failed
          .map((f) => `${f.target} (${f.reason})`)
          .join('; ')}`
      );
    }

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        httpServer.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        httpServer.off('error', onError);
        resolve();
      };
      httpServer.once('error', onError);
      httpServer.once('listening', onListening);
      httpServer.listen(port, host);
    });

    const addr = httpServer.address();
    const resolvedPort = typeof addr === 'object' && addr ? addr.port : port;
    return { port: resolvedPort, host };
  };

  const close = async (): Promise<void> => {
    for (const client of wss.clients) {
      client.close(1000, 'Server shutting down');
    }
    await new Promise<void>((resolve) => {
      wss.close(() => resolve());
    });
    httpServer.closeAllConnections?.();
    await new Promise<void>((resolve) => {
      httpServer.close(() => resolve());
    });
  };

  return {
    app,
    httpServer,
    wss,
    config,
    knowledgeStore,
    mediaStore,
    getApiKeySource: () => apiKeySource,
    getGcsHydrationSummary: () => gcsHydrationSummary,
    start,
    close,
  };
}
