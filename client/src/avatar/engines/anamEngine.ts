import type { AgentAudioInputStream, AnamClient } from '@anam-ai/js-sdk';
import {
  OUTPUT_SAMPLE_RATE,
  type AnamSessionTokenRequest,
  type AnamSessionTokenResponse,
} from '../../../../shared/protocol';
import { ApiRequestError, requestAnamSessionToken } from '../../api/client';
import { prepareAnamPcmChunk } from './engineState';
import type { AvatarEngineConnectionState } from './types';

export interface AnamEngineCallbacks {
  onStateChange?: (state: AvatarEngineConnectionState, detail: string, errorCode?: string) => void;
  onVideoPlayStarted?: () => void;
  onClosed?: (reason: string) => void;
}

/**
 * Real Anam.ai WebRTC Audio Passthrough engine adapter using `@anam-ai/js-sdk`.
 * Requests a short-lived ephemeral session token from `/api/anam/session-token`,
 * streams photorealistic WebRTC video into `<video>`, and pipes Gemini 4 Live
 * 24kHz signed 16-bit LE mono PCM chunks directly into `AgentAudioInputStream`.
 */
type AnamSdkModule = typeof import('@anam-ai/js-sdk');
let cachedAnamSdkPromise: Promise<AnamSdkModule> | null = null;

function loadAnamSdk(): Promise<AnamSdkModule> {
  if (!cachedAnamSdkPromise) {
    cachedAnamSdkPromise = import('@anam-ai/js-sdk').catch((err) => {
      cachedAnamSdkPromise = null;
      throw err;
    });
  }
  return cachedAnamSdkPromise;
}

export class AnamAvatarEngine {
  private readonly callbacks: AnamEngineCallbacks;
  private client: AnamClient | null = null;
  private audioInputStream: AgentAudioInputStream | null = null;
  private targetSampleRate: number = OUTPUT_SAMPLE_RATE;
  private streaming = false;
  private activeSequence = false;
  private connectEpoch = 0;

  constructor(callbacks: AnamEngineCallbacks = {}) {
    this.callbacks = callbacks;
  }

  public preloadSdk(): void {
    void loadAnamSdk().catch(() => undefined);
  }

  public isStreaming(): boolean {
    return this.streaming && this.audioInputStream !== null;
  }

  public getTargetSampleRate(): number {
    return this.targetSampleRate;
  }

  public async connect(
    videoElementId: string,
    tokenRequest: AnamSessionTokenRequest = {},
  ): Promise<AnamSessionTokenResponse> {
    const epoch = ++this.connectEpoch;
    await this.disconnect();

    this.callbacks.onStateChange?.('connecting', 'Requesting ephemeral Anam session token…');

    // Overlap dynamic @anam-ai/js-sdk chunk fetch/parse with the server token HTTP round-trip
    const sdkPromise = loadAnamSdk();
    const tokenPromise = requestAnamSessionToken(tokenRequest);

    let tokenRes: AnamSessionTokenResponse;
    try {
      tokenRes = await tokenPromise;
    } catch (err) {
      // Prevent unhandled rejection if SDK load also fails
      void sdkPromise.catch(() => undefined);
      if (epoch !== this.connectEpoch) {
        throw err;
      }
      const code = err instanceof ApiRequestError ? err.code : 'ANAM_TOKEN_ERROR';
      const message =
        err instanceof Error ? err.message : 'Unable to obtain Anam.ai session token.';
      const nextState: AvatarEngineConnectionState =
        code === 'MISSING_ANAM_KEY' || code === 'MISSING_ANAM_AVATAR_ID' ? 'needs-setup' : 'error';
      this.callbacks.onStateChange?.(nextState, message, code);
      throw err;
    }

    if (epoch !== this.connectEpoch) {
      return tokenRes;
    }

    this.callbacks.onStateChange?.('connecting', 'Connecting Anam WebRTC avatar stream…');

    const { AnamEvent, createClient } = await sdkPromise;
    if (epoch !== this.connectEpoch) {
      return tokenRes;
    }

    const client = createClient(tokenRes.sessionToken, {
      disableInputAudio: true,
    });
    this.client = client;
    this.targetSampleRate = tokenRes.audioSampleRate || OUTPUT_SAMPLE_RATE;

    client.addListener(AnamEvent.VIDEO_PLAY_STARTED, () => {
      if (this.client !== client) return;
      this.streaming = true;
      this.callbacks.onStateChange?.(
        'streaming',
        `Anam WebRTC live (${tokenRes.avatarModel} · ${this.targetSampleRate / 1000}kHz PCM)`,
      );
      this.callbacks.onVideoPlayStarted?.();
    });

    client.addListener(AnamEvent.CONNECTION_CLOSED, (reason, details) => {
      if (this.client !== client) return;
      this.streaming = false;
      this.audioInputStream = null;
      this.activeSequence = false;
      const summary = details ? `${String(reason)}: ${details}` : String(reason);
      this.callbacks.onStateChange?.('idle', `Anam stream closed (${summary})`);
      this.callbacks.onClosed?.(summary);
    });

    client.addListener(AnamEvent.SERVER_WARNING, (warning) => {
      if (this.client !== client) return;
      console.warn('[AnamAvatarEngine] Server warning:', warning);
    });

    try {
      await client.streamToVideoElement(videoElementId);
      if (epoch !== this.connectEpoch) {
        await client.stopStreaming().catch(() => undefined);
        return tokenRes;
      }

      this.audioInputStream = client.createAgentAudioInputStream({
        encoding: 'pcm_s16le',
        sampleRate: this.targetSampleRate,
        channels: 1,
      });
      this.streaming = true;
      this.activeSequence = false;
      this.callbacks.onStateChange?.(
        'streaming',
        `Anam WebRTC live (${tokenRes.avatarModel} · ${this.targetSampleRate / 1000}kHz PCM)`,
      );
      return tokenRes;
    } catch (err) {
      await this.disconnect();
      const message =
        err instanceof Error ? err.message : 'Failed to initialize Anam WebRTC stream.';
      this.callbacks.onStateChange?.('error', message, 'ANAM_WEBRTC_ERROR');
      throw err;
    }
  }

  public pushAudioChunk(pcm24kBuffer: ArrayBuffer): boolean {
    if (!this.streaming || !this.audioInputStream || pcm24kBuffer.byteLength < 2) {
      return false;
    }
    const payload = prepareAnamPcmChunk(pcm24kBuffer, this.targetSampleRate);
    if (payload.byteLength === 0) return false;
    try {
      this.audioInputStream.sendAudioChunk(payload);
      this.activeSequence = true;
      return true;
    } catch (err) {
      console.warn('[AnamAvatarEngine] Failed to send PCM audio chunk:', err);
      return false;
    }
  }

  public endAudioSequence(): void {
    if (!this.audioInputStream || !this.activeSequence) return;
    this.activeSequence = false;
    try {
      this.audioInputStream.endSequence();
    } catch {
      // Ignore sequence-end errors during teardown
    }
  }

  public interrupt(): void {
    if (!this.client) return;
    try {
      this.client.interruptPersona();
    } catch {
      // Ignore if session already closed
    }
    if (this.audioInputStream && this.activeSequence) {
      this.activeSequence = false;
      try {
        this.audioInputStream.endSequence();
      } catch {
        // Ignore
      }
    }
  }

  public async disconnect(): Promise<void> {
    const active = this.client;
    this.client = null;
    this.audioInputStream = null;
    this.streaming = false;
    this.activeSequence = false;

    if (active) {
      try {
        await active.stopStreaming();
      } catch {
        // Ignore teardown errors
      }
    }
  }
}
