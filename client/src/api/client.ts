import type {
  AnamSessionTokenRequest,
  AnamSessionTokenResponse,
  ApiErrorResponse,
  AvatarResetResponse,
  AvatarUploadResponse,
  ConsentResetResponse,
  ConsentUploadResponse,
  HealthResponse,
  PersonaResponse,
  VoiceEnrollResponse,
  VoiceResetAllResponse,
  VoiceResetResponse,
  VoiceTestSampleResponse,
  VoiceUploadResponse,
} from '../../../shared/protocol';

export class ApiRequestError extends Error {
  public readonly code: string;
  public readonly status: number;

  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = 'ApiRequestError';
    this.code = code;
    this.status = status;
  }
}

async function parseJsonResponse<T>(res: Response): Promise<T> {
  let data: T | ApiErrorResponse | null = null;
  try {
    data = (await res.json()) as T | ApiErrorResponse;
  } catch {
    if (!res.ok) {
      throw new ApiRequestError('HTTP_ERROR', `Request failed (${res.status})`, res.status);
    }
    throw new ApiRequestError('INVALID_JSON', 'Received invalid JSON response from server.', res.status);
  }

  if (!res.ok) {
    const err = data as ApiErrorResponse | null;
    throw new ApiRequestError(
      err?.code || 'HTTP_ERROR',
      err?.message || `Request failed (${res.status})`,
      res.status,
    );
  }
  return data as T;
}

export async function fetchHealth(): Promise<HealthResponse> {
  const res = await fetch('/api/health', { cache: 'no-store' });
  return parseJsonResponse<HealthResponse>(res);
}

export async function fetchPersona(): Promise<PersonaResponse> {
  const res = await fetch('/api/persona', { cache: 'no-store' });
  return parseJsonResponse<PersonaResponse>(res);
}

export async function uploadAvatarFile(file: File): Promise<AvatarUploadResponse> {
  const form = new FormData();
  form.append('file', file);
  const res = await fetch('/api/upload/avatar', {
    method: 'POST',
    body: form,
  });
  return parseJsonResponse<AvatarUploadResponse>(res);
}

export async function resetAvatar(): Promise<AvatarResetResponse> {
  const res = await fetch('/api/upload/avatar', {
    method: 'DELETE',
  });
  return parseJsonResponse<AvatarResetResponse>(res);
}

export async function uploadVoiceFile(file: File): Promise<VoiceUploadResponse> {
  const form = new FormData();
  form.append('file', file);
  const res = await fetch('/api/upload/voice', {
    method: 'POST',
    body: form,
  });
  return parseJsonResponse<VoiceUploadResponse>(res);
}

export async function resetVoiceSample(): Promise<VoiceResetResponse> {
  const res = await fetch('/api/upload/voice', {
    method: 'DELETE',
  });
  return parseJsonResponse<VoiceResetResponse>(res);
}

export async function uploadConsentFile(file: File): Promise<ConsentUploadResponse> {
  const form = new FormData();
  form.append('file', file);
  const res = await fetch('/api/upload/consent', {
    method: 'POST',
    body: form,
  });
  return parseJsonResponse<ConsentUploadResponse>(res);
}

export async function resetConsentClip(): Promise<ConsentResetResponse> {
  const res = await fetch('/api/upload/consent', {
    method: 'DELETE',
  });
  return parseJsonResponse<ConsentResetResponse>(res);
}

export async function enrollReplicatedVoice(): Promise<VoiceEnrollResponse> {
  const res = await fetch('/api/voice/enroll', {
    method: 'POST',
  });
  return parseJsonResponse<VoiceEnrollResponse>(res);
}

export async function resetAllVoiceClips(): Promise<VoiceResetAllResponse> {
  const res = await fetch('/api/upload/voice-all', {
    method: 'DELETE',
  });
  return parseJsonResponse<VoiceResetAllResponse>(res);
}

export async function testVoiceSample(): Promise<VoiceTestSampleResponse> {
  const res = await fetch('/api/voice/test-sample', {
    method: 'POST',
  });
  return parseJsonResponse<VoiceTestSampleResponse>(res);
}

export async function requestAnamSessionToken(
  payload: AnamSessionTokenRequest = {},
): Promise<AnamSessionTokenResponse> {
  const res = await fetch('/api/anam/session-token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return parseJsonResponse<AnamSessionTokenResponse>(res);
}
