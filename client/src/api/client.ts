import type {
  ApiErrorResponse,
  AvatarResetResponse,
  AvatarUploadResponse,
  HealthResponse,
  PersonaResponse,
  VoiceResetResponse,
  VoiceUploadResponse,
} from '../../../shared/protocol';

async function parseJsonResponse<T>(res: Response): Promise<T> {
  const data = (await res.json()) as T | ApiErrorResponse;
  if (!res.ok) {
    const err = data as ApiErrorResponse;
    throw new Error(err?.message || `Request failed (${res.status})`);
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
