import fs from 'node:fs';
import path from 'node:path';
import type { ServerConfig } from './config.js';
import { getGcpAccessToken, type AccessTokenProvider } from './gcpAuth.js';

const GCS_URI_PATTERN = /^gs:\/\/([a-z0-9][a-z0-9._-]{1,61}[a-z0-9])\/(.+)$/;
const DOWNLOAD_TIMEOUT_MS = 20_000;
const MAX_GCS_ASSET_BYTES = 20 * 1024 * 1024; // 20 MB safety cap

export interface ParsedGcsUri {
  bucket: string;
  object: string;
}

export interface GcsHydrationSummary {
  downloaded: string[];
  skipped: string[];
  failed: Array<{ target: string; reason: string }>;
}

/**
 * Validates and parses a `gs://bucket/object` URI strictly.
 * Rejects path traversal segments (`..`), empty paths, or non-`gs://` schemes.
 */
export function parseGcsUri(uri: string): ParsedGcsUri | null {
  const trimmed = uri.trim();
  const match = GCS_URI_PATTERN.exec(trimmed);
  if (!match) return null;

  const bucket = match[1];
  const object = match[2].replace(/^\/+/, '');
  if (!object || object.endsWith('/')) return null;

  const segments = object.split('/');
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    return null;
  }

  return { bucket, object };
}

/**
 * Downloads a single private GCS object over the GCS JSON API (`alt=media`)
 * using OAuth Bearer auth and writes it atomically with mode `0600`.
 * Never prints tokens or secret payload bytes.
 */
export async function downloadGcsObject(
  gcsUri: string,
  destPath: string,
  options?: {
    tokenProvider?: AccessTokenProvider;
    fetchFn?: typeof fetch;
  }
): Promise<void> {
  const parsed = parseGcsUri(gcsUri);
  if (!parsed) {
    throw new Error(`Invalid GCS URI: "${gcsUri}"`);
  }

  const fetchFn = options?.fetchFn ?? fetch;
  const tokenProvider = options?.tokenProvider ?? (() => getGcpAccessToken(fetchFn));
  const accessToken = await tokenProvider();
  if (!accessToken) {
    throw new Error('No GCP OAuth access token available to read private GCS bucket.');
  }

  const url = `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(
    parsed.bucket
  )}/o/${encodeURIComponent(parsed.object)}?alt=media`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);

  let buf: Buffer;
  try {
    const res = await fetchFn(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`GCS download failed with HTTP ${res.status} for ${parsed.bucket}/${parsed.object}`);
    }
    const arrayBuf = await res.arrayBuffer();
    buf = Buffer.from(arrayBuf);
  } finally {
    clearTimeout(timer);
  }

  if (buf.length === 0) {
    throw new Error(`Downloaded GCS object is empty: ${parsed.bucket}/${parsed.object}`);
  }
  if (buf.length > MAX_GCS_ASSET_BYTES) {
    throw new Error(`Downloaded GCS object exceeds 20MB limit: ${parsed.bucket}/${parsed.object}`);
  }

  const dir = path.dirname(destPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${destPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, buf, { mode: 0o600 });
  fs.chmodSync(tmpPath, 0o600);
  fs.renameSync(tmpPath, destPath);
}

function inferAvatarExtFromUri(gcsUri: string): '.jpg' | '.png' | '.webp' {
  const ext = path.extname(gcsUri.trim()).toLowerCase();
  if (ext === '.png') return '.png';
  if (ext === '.webp') return '.webp';
  return '.jpg';
}

function hasExistingPrefixFile(dir: string, prefix: 'avatar' | 'voice' | 'consent'): boolean {
  if (!fs.existsSync(dir)) return false;
  return fs.readdirSync(dir).some((name) => name.startsWith(`${prefix}.`) && !name.includes('.tmp-'));
}

/**
 * Hydrates Evan's private voice sample, verbal consent clip, and avatar portrait
 * from a private GCS bucket into `config.uploadsDir` (mode `0600`) on startup
 * whenever the target asset does not already exist locally.
 */
export async function hydratePrivateGcsAssets(
  config: Pick<
    ServerConfig,
    'uploadsDir' | 'voiceSampleGcsUri' | 'voiceConsentGcsUri' | 'avatarImageGcsUri'
  >,
  options?: {
    tokenProvider?: AccessTokenProvider;
    fetchFn?: typeof fetch;
  }
): Promise<GcsHydrationSummary> {
  const summary: GcsHydrationSummary = {
    downloaded: [],
    skipped: [],
    failed: [],
  };

  const tasks: Array<{
    prefix: 'voice' | 'consent' | 'avatar';
    uri: string;
    destFilename: string;
  }> = [];

  if (config.voiceSampleGcsUri.trim()) {
    tasks.push({
      prefix: 'voice',
      uri: config.voiceSampleGcsUri.trim(),
      destFilename: 'voice.wav',
    });
  }
  if (config.voiceConsentGcsUri.trim()) {
    tasks.push({
      prefix: 'consent',
      uri: config.voiceConsentGcsUri.trim(),
      destFilename: 'consent.wav',
    });
  }
  if (config.avatarImageGcsUri.trim()) {
    tasks.push({
      prefix: 'avatar',
      uri: config.avatarImageGcsUri.trim(),
      destFilename: `avatar${inferAvatarExtFromUri(config.avatarImageGcsUri)}`,
    });
  }

  if (tasks.length === 0) return summary;

  fs.mkdirSync(config.uploadsDir, { recursive: true });

  // Share one OAuth token lookup across all concurrent asset downloads
  let cachedTokenPromise: Promise<string | null> | null = null;
  const sharedTokenProvider: AccessTokenProvider = () => {
    if (!cachedTokenPromise) {
      const baseProvider =
        options?.tokenProvider ?? (() => getGcpAccessToken(options?.fetchFn ?? fetch));
      cachedTokenPromise = baseProvider();
    }
    return cachedTokenPromise;
  };

  await Promise.all(
    tasks.map(async (task) => {
      if (hasExistingPrefixFile(config.uploadsDir, task.prefix)) {
        summary.skipped.push(task.destFilename);
        return;
      }
      const destPath = path.join(config.uploadsDir, task.destFilename);
      try {
        await downloadGcsObject(task.uri, destPath, {
          tokenProvider: sharedTokenProvider,
          fetchFn: options?.fetchFn,
        });
        summary.downloaded.push(task.destFilename);
      } catch (err) {
        summary.failed.push({
          target: task.destFilename,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    })
  );

  return summary;
}
