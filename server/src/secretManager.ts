import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ServerConfig } from './config.js';
import { getGcpAccessToken } from './gcpAuth.js';

const execFileAsync = promisify(execFile);

export const DEFAULT_GCP_PROJECT_ID = 'neon-christmas-2026';
export const DEFAULT_GEMINI_API_KEY_SECRET = 'GEMINI_API_KEY';

const PROJECT_ID_PATTERN = /^[a-z][a-z0-9-]{3,62}$/;
const SECRET_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,255}$/;
const NEGATIVE_CACHE_TTL_MS = 30_000;
const GCLOUD_TIMEOUT_MS = 8_000;

export type ApiKeySource = 'env' | 'gcp-secret-manager' | 'none';

export interface SecretFetchParams {
  projectId: string;
  secretName: string;
}

export type SecretFetcher = (params: SecretFetchParams) => Promise<string | null>;

interface CacheEntry {
  value: string | null;
  fetchedAt: number;
}

export class SecretCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<string, Promise<string | null>>();

  async getOrFetch(
    key: string,
    loader: () => Promise<string | null>,
    now = Date.now()
  ): Promise<string | null> {
    const existing = this.entries.get(key);
    if (existing) {
      if (existing.value !== null) {
        return existing.value;
      }
      if (now - existing.fetchedAt < NEGATIVE_CACHE_TTL_MS) {
        return null;
      }
    }

    const pending = this.inFlight.get(key);
    if (pending) return pending;

    const promise = loader()
      .then((val) => {
        const clean = typeof val === 'string' ? val.trim() : '';
        const stored = clean.length > 0 ? clean : null;
        this.entries.set(key, { value: stored, fetchedAt: Date.now() });
        return stored;
      })
      .catch(() => {
        this.entries.set(key, { value: null, fetchedAt: Date.now() });
        return null;
      })
      .finally(() => {
        this.inFlight.delete(key);
      });

    this.inFlight.set(key, promise);
    return promise;
  }

  clear(): void {
    this.entries.clear();
    this.inFlight.clear();
  }
}

export function isValidGcpProjectId(projectId: string): boolean {
  return PROJECT_ID_PATTERN.test(projectId.trim());
}

export function isValidSecretName(secretName: string): boolean {
  return SECRET_NAME_PATTERN.test(secretName.trim());
}

async function fetchViaRestApi(
  projectId: string,
  secretName: string,
  accessToken: string
): Promise<string | null> {
  const url = `https://secretmanager.googleapis.com/v1/projects/${encodeURIComponent(
    projectId
  )}/secrets/${encodeURIComponent(secretName)}/versions/latest:access`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GCLOUD_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { payload?: { data?: string } };
    const encoded = json?.payload?.data;
    if (!encoded) return null;
    const decoded = Buffer.from(encoded, 'base64').toString('utf8').trim();
    return decoded || null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetches a secret value from GCP Secret Manager without ever logging or echoing the secret.
 * Uses direct Secret Manager REST API when an OAuth access token is available
 * (GOOGLE_OAUTH_ACCESS_TOKEN or Cloud Run Metadata Server), otherwise delegates cleanly
 * to `gcloud secrets versions access latest`.
 */
export const fetchSecretFromGcp: SecretFetcher = async ({ projectId, secretName }) => {
  const cleanProject = projectId.trim();
  const cleanSecret = secretName.trim();
  if (!isValidGcpProjectId(cleanProject) || !isValidSecretName(cleanSecret)) {
    return null;
  }

  const oauthToken = await getGcpAccessToken();
  if (oauthToken) {
    const restVal = await fetchViaRestApi(cleanProject, cleanSecret, oauthToken);
    if (restVal) return restVal;
  }

  try {
    const { stdout } = await execFileAsync(
      'gcloud',
      [
        'secrets',
        'versions',
        'access',
        'latest',
        `--secret=${cleanSecret}`,
        `--project=${cleanProject}`,
      ],
      {
        timeout: GCLOUD_TIMEOUT_MS,
        maxBuffer: 64 * 1024,
        windowsHide: true,
      }
    );
    const trimmed = stdout.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    // Gracefully fall back without exposing stderr/stdout that could leak credentials
    return null;
  }
};

export interface HydrateApiKeyResult {
  apiKey: string;
  source: ApiKeySource;
}

/**
 * Resolves `GEMINI_API_KEY` with strict precedence:
 *   1. Explicit `process.env` / `.env` (`config.geminiApiKey`)
 *   2. GCP Secret Manager fallback (`GCP_PROJECT_ID` + `GEMINI_API_KEY_SECRET`), cached in memory
 *   3. Clean fallback to empty string so callers surface `MISSING_API_KEY`
 *
 * Mutates `config.geminiApiKey` when hydrated from Secret Manager so subsequent checks are instant.
 */
export async function hydrateGeminiApiKey(
  config: ServerConfig,
  options?: {
    cache?: SecretCache;
    fetcher?: SecretFetcher;
  }
): Promise<HydrateApiKeyResult> {
  if (config.geminiApiKey.trim()) {
    return { apiKey: config.geminiApiKey.trim(), source: 'env' };
  }

  if (!config.gcpSecretManagerEnabled) {
    return { apiKey: '', source: 'none' };
  }

  const projectId = config.gcpProjectId.trim();
  const secretName = config.geminiApiKeySecret.trim();
  if (!isValidGcpProjectId(projectId) || !isValidSecretName(secretName)) {
    return { apiKey: '', source: 'none' };
  }

  const fetcher = options?.fetcher ?? fetchSecretFromGcp;
  const cacheKey = `${projectId}:${secretName}`;
  const value = options?.cache
    ? await options.cache.getOrFetch(cacheKey, () => fetcher({ projectId, secretName }))
    : await fetcher({ projectId, secretName }).catch(() => null);

  if (value && value.trim()) {
    config.geminiApiKey = value.trim();
    return { apiKey: config.geminiApiKey, source: 'gcp-secret-manager' };
  }

  return { apiKey: '', source: 'none' };
}

/**
 * Resolves `ANAM_API_KEY` with the same precedence and zero-echo security rules:
 *   1. Explicit `process.env` / `.env` (`config.anamApiKey`)
 *   2. GCP Secret Manager fallback (`GCP_PROJECT_ID` + `ANAM_API_KEY_SECRET`), cached in memory
 *   3. Clean fallback to empty string so callers surface `MISSING_ANAM_KEY`
 */
export async function hydrateAnamApiKey(
  config: ServerConfig,
  options?: {
    cache?: SecretCache;
    fetcher?: SecretFetcher;
  }
): Promise<HydrateApiKeyResult> {
  if (config.anamApiKey.trim()) {
    return { apiKey: config.anamApiKey.trim(), source: 'env' };
  }

  if (!config.gcpSecretManagerEnabled) {
    return { apiKey: '', source: 'none' };
  }

  const projectId = config.gcpProjectId.trim();
  const secretName = config.anamApiKeySecret.trim();
  if (!isValidGcpProjectId(projectId) || !isValidSecretName(secretName)) {
    return { apiKey: '', source: 'none' };
  }

  const fetcher = options?.fetcher ?? fetchSecretFromGcp;
  const cacheKey = `${projectId}:${secretName}`;
  const value = options?.cache
    ? await options.cache.getOrFetch(cacheKey, () => fetcher({ projectId, secretName }))
    : await fetcher({ projectId, secretName }).catch(() => null);

  if (value && value.trim()) {
    config.anamApiKey = value.trim();
    return { apiKey: config.anamApiKey, source: 'gcp-secret-manager' };
  }

  return { apiKey: '', source: 'none' };
}
