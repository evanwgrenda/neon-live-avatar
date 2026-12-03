import {
  OUTPUT_SAMPLE_RATE,
  type AnamSessionTokenRequest,
  type AnamSessionTokenResponse,
} from '../../shared/protocol.js';
import type { ServerConfig } from './config.js';
import {
  hydrateAnamApiKey,
  type SecretCache,
  type SecretFetcher,
} from './secretManager.js';

export class AnamApiError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, statusCode: number, message: string) {
    super(message);
    this.name = 'AnamApiError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export type FetchLike = typeof fetch;

/**
 * Mints a short-lived ephemeral Anam.ai session token configured for
 * Audio Passthrough (`enableAudioPassthrough: true`) so the browser can pipe
 * Gemini 4 Live's 24kHz Int16 LE mono PCM audio directly into Anam's WebRTC avatar.
 *
 * Never exposes `ANAM_API_KEY` to the browser or logs it.
 */
export async function createAnamSessionToken(
  config: ServerConfig,
  request: AnamSessionTokenRequest = {},
  options?: {
    cache?: SecretCache;
    secretFetcher?: SecretFetcher;
    fetchFn?: FetchLike;
  }
): Promise<AnamSessionTokenResponse> {
  const hydrated = await hydrateAnamApiKey(config, {
    cache: options?.cache,
    fetcher: options?.secretFetcher,
  });

  if (!hydrated.apiKey) {
    throw new AnamApiError(
      'MISSING_ANAM_KEY',
      503,
      'ANAM_API_KEY is not configured. Add ANAM_API_KEY (from Anam Lab) to .env or GCP Secret Manager, then retry.'
    );
  }

  const avatarId = request.avatarId?.trim() || config.anamAvatarId.trim();
  if (!avatarId) {
    throw new AnamApiError(
      'MISSING_ANAM_AVATAR_ID',
      400,
      'ANAM_AVATAR_ID is not configured. Set ANAM_AVATAR_ID in .env or enter an Avatar ID from Anam Lab in the Customize drawer.'
    );
  }

  const avatarModel = request.avatarModel?.trim() || config.anamAvatarModel.trim() || 'cara-4';
  const baseUrl = config.anamApiBaseUrl.replace(/\/+$/, '');
  const endpoint = `${baseUrl}/v1/auth/session-token`;
  const fetchFn = options?.fetchFn ?? fetch;

  let res: Response;
  try {
    res = await fetchFn(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${hydrated.apiKey}`,
      },
      body: JSON.stringify({
        personaConfig: {
          avatarId,
          avatarModel,
          enableAudioPassthrough: true,
        },
      }),
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new AnamApiError(
      'ANAM_NETWORK_ERROR',
      502,
      `Could not reach Anam.ai session-token endpoint: ${detail}`
    );
  }

  let bodyText = '';
  try {
    bodyText = await res.text();
  } catch {
    bodyText = '';
  }

  if (!res.ok) {
    let upstreamMessage = `Anam.ai returned HTTP ${res.status}.`;
    try {
      const parsed = JSON.parse(bodyText) as { message?: string; error?: string };
      if (parsed.message || parsed.error) {
        upstreamMessage = `Anam.ai error (${res.status}): ${parsed.message || parsed.error}`;
      }
    } catch {
      if (bodyText.trim()) {
        upstreamMessage = `Anam.ai error (${res.status}): ${bodyText.trim().slice(0, 200)}`;
      }
    }
    const code = res.status === 401 || res.status === 403 ? 'ANAM_AUTH_ERROR' : 'ANAM_API_ERROR';
    throw new AnamApiError(code, res.status >= 400 && res.status < 600 ? res.status : 502, upstreamMessage);
  }

  let parsed: { sessionToken?: string };
  try {
    parsed = JSON.parse(bodyText) as { sessionToken?: string };
  } catch {
    throw new AnamApiError(
      'ANAM_INVALID_RESPONSE',
      502,
      'Anam.ai returned a non-JSON response when minting a session token.'
    );
  }

  const sessionToken = typeof parsed.sessionToken === 'string' ? parsed.sessionToken.trim() : '';
  if (!sessionToken) {
    throw new AnamApiError(
      'ANAM_INVALID_RESPONSE',
      502,
      'Anam.ai response did not include a sessionToken.'
    );
  }

  return {
    ok: true,
    sessionToken,
    avatarId,
    avatarModel,
    audioSampleRate: OUTPUT_SAMPLE_RATE,
  };
}
