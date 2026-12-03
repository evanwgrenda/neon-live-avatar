import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const GOOGLE_AVATAR_MIN_WIDTH = 704;
export const GOOGLE_AVATAR_MIN_HEIGHT = 1280;

export interface PreparedCustomizedAvatar {
  imageMimeType: 'image/jpeg';
  imageData: string;
  width: number;
  height: number;
}

export interface ImageDimensions {
  width: number;
  height: number;
  mime: 'image/jpeg' | 'image/png' | 'image/webp';
}

/**
 * Reads image width & height directly from PNG/JPEG/WebP headers without native dependencies.
 */
export function readImageDimensions(buffer: Buffer): ImageDimensions | null {
  if (buffer.length < 24) return null;

  // PNG: IHDR chunk at fixed offset 16..24
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47
  ) {
    return {
      width: buffer.readUInt32BE(16),
      height: buffer.readUInt32BE(20),
      mime: 'image/png',
    };
  }

  // JPEG: walk markers until SOF0/SOF1/SOF2
  if (buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < buffer.length) {
      if (buffer[offset] !== 0xff) {
        offset++;
        continue;
      }
      const marker = buffer[offset + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        offset += 2;
        continue;
      }
      if (marker === 0xd9 || marker === 0xda) break;
      const segLen = buffer.readUInt16BE(offset + 2);
      if (segLen < 2) break;
      if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
        return {
          height: buffer.readUInt16BE(offset + 5),
          width: buffer.readUInt16BE(offset + 7),
          mime: 'image/jpeg',
        };
      }
      offset += 2 + segLen;
    }
    return null;
  }

  // WebP: VP8X extended header
  if (
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    const chunkType = buffer.subarray(12, 16).toString('ascii');
    if (chunkType === 'VP8X' && buffer.length >= 30) {
      const width = 1 + buffer.readUIntLE(24, 3);
      const height = 1 + buffer.readUIntLE(27, 3);
      return { width, height, mime: 'image/webp' };
    }
  }

  return null;
}

export function isGoogleAvatarPortraitReady(dims: ImageDimensions | null): boolean {
  if (!dims || dims.mime !== 'image/jpeg') return false;
  if (dims.width < GOOGLE_AVATAR_MIN_WIDTH || dims.height < GOOGLE_AVATAR_MIN_HEIGHT) {
    return false;
  }
  const ratio = dims.width / dims.height;
  const targetRatio = 9 / 16; // 0.5625
  return Math.abs(ratio - targetRatio) <= 0.03;
}

/**
 * Prepares the active headshot photo into a 9:16 portrait JPEG (>= 704x1280)
 * required by Google Cloud Live Avatar `customizedAvatar` without stretching
 * or distorting facial proportions.
 */
export async function prepareCustomizedAvatarPortrait(
  sourceFilePath: string
): Promise<PreparedCustomizedAvatar> {
  if (!sourceFilePath || !fs.existsSync(sourceFilePath)) {
    throw new Error(`Avatar source image does not exist: ${sourceFilePath}`);
  }

  const raw = fs.readFileSync(sourceFilePath);
  const dims = readImageDimensions(raw);

  if (isGoogleAvatarPortraitReady(dims) && dims) {
    return {
      imageMimeType: 'image/jpeg',
      imageData: raw.toString('base64'),
      width: dims.width,
      height: dims.height,
    };
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'neon-avatar-prep-'));
  const intermediateJpg = path.join(tmpDir, 'scaled.jpg');
  const finalJpg = path.join(tmpDir, 'portrait-704x1280.jpg');

  try {
    // 1. Prefer macOS built-in `sips`: scale width to 704 preserving aspect ratio,
    // then center-pad to 704x1280 on warm void #070301 so the portrait is never distorted.
    if (process.platform === 'darwin') {
      await execFileAsync(
        'sips',
        [
          '-s',
          'format',
          'jpeg',
          '--resampleWidth',
          String(GOOGLE_AVATAR_MIN_WIDTH),
          sourceFilePath,
          '--out',
          intermediateJpg,
        ],
        { timeout: 10_000 }
      );
      await execFileAsync(
        'sips',
        [
          '-s',
          'format',
          'jpeg',
          '--padToHeightWidth',
          String(GOOGLE_AVATAR_MIN_HEIGHT),
          String(GOOGLE_AVATAR_MIN_WIDTH),
          '--padColor',
          '070301',
          intermediateJpg,
          '--out',
          finalJpg,
        ],
        { timeout: 10_000 }
      );
      const outBuf = fs.readFileSync(finalJpg);
      return {
        imageMimeType: 'image/jpeg',
        imageData: outBuf.toString('base64'),
        width: GOOGLE_AVATAR_MIN_WIDTH,
        height: GOOGLE_AVATAR_MIN_HEIGHT,
      };
    }

    // 2. Cross-platform fallback via ffmpeg if installed on Linux/CI
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-i',
        sourceFilePath,
        '-vf',
        `scale=${GOOGLE_AVATAR_MIN_WIDTH}:${GOOGLE_AVATAR_MIN_HEIGHT}:force_original_aspect_ratio=decrease,pad=${GOOGLE_AVATAR_MIN_WIDTH}:${GOOGLE_AVATAR_MIN_HEIGHT}:(ow-iw)/2:(oh-ih)/2:color=#070301`,
        '-frames:v',
        '1',
        finalJpg,
      ],
      { timeout: 10_000 }
    );
    const outBuf = fs.readFileSync(finalJpg);
    return {
      imageMimeType: 'image/jpeg',
      imageData: outBuf.toString('base64'),
      width: GOOGLE_AVATAR_MIN_WIDTH,
      height: GOOGLE_AVATAR_MIN_HEIGHT,
    };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Unable to fit headshot to 9:16 704x1280 JPEG for Google Live Avatar (${detail}). Upload a 704x1280 9:16 JPEG portrait or install ffmpeg.`
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
