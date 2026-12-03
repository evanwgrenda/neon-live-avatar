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
  type VoiceResetResponse,
  type VoiceUploadResponse,
} from '../../shared/protocol.js';
import {
  AnamApiError,
  createAnamSessionToken,
  type FetchLike,
} from './anamClient.js';
import {
  AVAILABLE_VOICES,
  GOOGLE_PREBUILT_AVATARS,
  loadConfig,
  REPO_ROOT,
  type ServerConfig,
} from './config.js';
import {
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
import { resolveVoiceConfig } from './voiceResolver.js';

export interface CreateAvatarServerOptions {
  config?: ServerConfig;
  knowledgeStore?: KnowledgeStore;
  mediaStore?: MediaStore;
  sessionFactory?: LiveSessionFactory;
  secretFetcher?: SecretFetcher;
  anamFetchFn?: FetchLike;
}

export interface AvatarServerInstance {
  app: express.Express;
  httpServer: http.Server;
  wss: WebSocketServer;
  config: ServerConfig;
  knowledgeStore: KnowledgeStore;
  mediaStore: MediaStore;
  getApiKeySource: () => ApiKeySource;
  start: (port?: number, host?: string) => Promise<{ port: number; host: string }>;
  close: () => Promise<void>;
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
  app.use(cors({ origin: config.corsOrigin }));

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
      geminiConfigured: Boolean(config.geminiApiKey),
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
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as AnamSessionTokenRequest;
    try {
      const result = await createAnamSessionToken(config, body, {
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

  app.post('/api/upload/avatar', createUploadMiddleware(MAX_AVATAR_BYTES), (req, res) => {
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

  app.delete('/api/upload/avatar', (_req, res) => {
    const reset = mediaStore.resetAvatar();
    const payload: AvatarResetResponse = {
      ok: true,
      avatarUrl: reset.avatarUrl,
      isCustomAvatar: false,
    };
    res.json(payload);
  });

  app.post('/api/upload/voice', createUploadMiddleware(MAX_VOICE_BYTES), (req, res) => {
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
      const voice = resolveVoiceConfig(config, mediaStore);
      const payload: VoiceUploadResponse = {
        ok: true,
        hasVoiceSample: true,
        filename: saved.filename,
        wavInfo: saved.wavInfo,
        hasConsentClip: voice.hasConsentClip,
        voiceReplicationReady: voice.voiceReplicationReady,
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

  app.delete('/api/upload/voice', (_req, res) => {
    mediaStore.resetVoiceSample();
    const voice = resolveVoiceConfig(config, mediaStore);
    const payload: VoiceResetResponse = {
      ok: true,
      hasVoiceSample: false,
      hasConsentClip: voice.hasConsentClip,
      voiceReplicationReady: voice.voiceReplicationReady,
      voiceId: voice.voiceId,
      voiceMode: voice.voiceMode,
      voiceModeNote: voice.voiceModeNote,
    };
    res.json(payload);
  });

  app.post('/api/upload/consent', createUploadMiddleware(MAX_VOICE_BYTES), (req, res) => {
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
      const voice = resolveVoiceConfig(config, mediaStore);
      const payload: ConsentUploadResponse = {
        ok: true,
        hasConsentClip: true,
        filename: saved.filename,
        wavInfo: saved.wavInfo,
        voiceReplicationReady: voice.voiceReplicationReady,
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

  app.delete('/api/upload/consent', (_req, res) => {
    mediaStore.resetConsentClip();
    const voice = resolveVoiceConfig(config, mediaStore);
    const payload: ConsentResetResponse = {
      ok: true,
      hasConsentClip: false,
      voiceReplicationReady: voice.voiceReplicationReady,
      voiceId: voice.voiceId,
      voiceMode: voice.voiceMode,
      voiceModeNote: voice.voiceModeNote,
    };
    res.json(payload);
  });

  // Serve built client bundle when running production `npm run build && npm start`
  const clientDistDir = path.join(REPO_ROOT, 'client', 'dist');
  if (fs.existsSync(path.join(clientDistDir, 'index.html'))) {
    app.use(express.static(clientDistDir));
  }

  /* ------------------------------------------------------------------------ */
  /* HTTP + WebSocket Server (/ws/live)                                       */
  /* ------------------------------------------------------------------------ */

  const httpServer = http.createServer(app);
  const wss = new WebSocketServer({ server: httpServer, path: '/ws/live' });

  wss.on('connection', (ws) => {
    let bridge: GeminiLiveBridge | null = null;

    const sendJson = (message: ServerMessage): void => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(message));
      }
    };

    const sendAudioPcm = (pcm24kBuffer: Buffer): void => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(pcm24kBuffer, { binary: true });
      }
    };

    sendJson({ type: 'state', state: 'idle' });

    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (isBinary) {
        if (bridge) {
          bridge.sendAudioPcm(rawDataToBuffer(data));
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
          if (bridge) {
            bridge.stop();
          }
          bridge = new GeminiLiveBridge({
            config,
            knowledgeStore,
            mediaStore,
            sink: { sendJson, sendAudioPcm },
            sessionFactory: options.sessionFactory,
            secretCache,
            secretFetcher: options.secretFetcher,
          });
          void bridge.start(parsed.config);
          break;
        }
        case 'session.stop': {
          if (bridge) {
            bridge.stop();
            bridge = null;
          } else {
            sendJson({ type: 'state', state: 'idle' });
          }
          break;
        }
        case 'client.interrupt': {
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
      if (bridge) {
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
    const hydrated = await hydrateGeminiApiKey(config, {
      cache: secretCache,
      fetcher: options.secretFetcher,
    });
    apiKeySource = hydrated.source;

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
    start,
    close,
  };
}
