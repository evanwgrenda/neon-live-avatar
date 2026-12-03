import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const METADATA_TOKEN_URL =
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';
const METADATA_TIMEOUT_MS = 1_500;
const GCLOUD_TIMEOUT_MS = 6_000;

export type AccessTokenProvider = () => Promise<string | null>;

/**
 * Fetches a short-lived GCP OAuth2 access token without ever logging or echoing it.
 *
 * Precedence:
 *   1. `process.env.GOOGLE_OAUTH_ACCESS_TOKEN`
 *   2. Cloud Run / GCE Metadata Server (`metadata.google.internal`)
 *   3. Local `gcloud auth print-access-token` CLI fallback
 */
export async function getGcpAccessToken(fetchFn: typeof fetch = fetch): Promise<string | null> {
  const envToken = process.env.GOOGLE_OAUTH_ACCESS_TOKEN?.trim();
  if (envToken) return envToken;

  // Cloud Run / GCE Metadata Server (fast path inside Docker on Cloud Run)
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), METADATA_TIMEOUT_MS);
  try {
    const res = await fetchFn(METADATA_TOKEN_URL, {
      headers: { 'Metadata-Flavor': 'Google' },
      signal: controller.signal,
    });
    if (res.ok) {
      const json = (await res.json()) as { access_token?: string };
      const token = typeof json.access_token === 'string' ? json.access_token.trim() : '';
      if (token) return token;
    }
  } catch {
    // Expected outside GCE/Cloud Run; fall back to local gcloud CLI
  } finally {
    clearTimeout(timer);
  }

  // Local developer fallback via gcloud CLI
  try {
    const { stdout } = await execFileAsync('gcloud', ['auth', 'print-access-token'], {
      timeout: GCLOUD_TIMEOUT_MS,
      maxBuffer: 64 * 1024,
      windowsHide: true,
    });
    const token = stdout.trim();
    return token.length > 0 ? token : null;
  } catch {
    return null;
  }
}
