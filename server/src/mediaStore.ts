import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { WavFormatInfo } from '../../shared/protocol.js';
import { isReplicatedVoiceIdentifier } from './config.js';
import { describeWavMismatch, parseWavHeader } from './wavUtils.js';

export const MAX_AVATAR_BYTES = 10 * 1024 * 1024; // 10 MB
export const MAX_VOICE_BYTES = 15 * 1024 * 1024; // 15 MB
export const ENROLLED_VOICE_FILENAME = 'replicated-voice.json';

export interface EnrolledVoiceRecord {
  voiceId: string;
  enrolledAt: string;
  expireTime?: string | null;
  sampleSha256: string;
  consentSha256: string;
}

export type DetectedImageFormat = {
  ext: 'jpg' | 'png' | 'webp';
  mime: 'image/jpeg' | 'image/png' | 'image/webp';
};

export type DetectedAudioFormat = {
  ext: 'wav' | 'mp3' | 'webm' | 'm4a';
  mime: 'audio/wav' | 'audio/mpeg' | 'audio/webm' | 'audio/mp4';
};

export interface ActiveAvatarInfo {
  filePath: string;
  mime: string;
  isCustom: boolean;
}

export interface ActiveVoiceSampleInfo {
  filePath: string;
  filename: string;
  mime: string;
  isUploaded: boolean;
  wavInfo: WavFormatInfo | null;
}

export interface ActiveConsentClipInfo {
  filePath: string;
  filename: string;
  mime: 'audio/wav';
  isUploaded: boolean;
  wavInfo: WavFormatInfo;
}

/**
 * Validates image format strictly using file header magic bytes.
 */
export function detectImageFormat(buffer: Buffer): DetectedImageFormat | null {
  if (buffer.length < 12) return null;

  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { ext: 'jpg', mime: 'image/jpeg' };
  }

  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return { ext: 'png', mime: 'image/png' };
  }

  if (
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { ext: 'webp', mime: 'image/webp' };
  }

  return null;
}

/**
 * Validates audio format strictly using container magic bytes.
 */
export function detectAudioFormat(buffer: Buffer): DetectedAudioFormat | null {
  if (buffer.length < 12) return null;

  if (
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WAVE'
  ) {
    return { ext: 'wav', mime: 'audio/wav' };
  }

  if (
    buffer[0] === 0x1a &&
    buffer[1] === 0x45 &&
    buffer[2] === 0xdf &&
    buffer[3] === 0xa3
  ) {
    return { ext: 'webm', mime: 'audio/webm' };
  }

  if (buffer.subarray(4, 8).toString('ascii') === 'ftyp') {
    return { ext: 'm4a', mime: 'audio/mp4' };
  }

  if (buffer.subarray(0, 3).toString('ascii') === 'ID3') {
    return { ext: 'mp3', mime: 'audio/mpeg' };
  }
  if (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0 && (buffer[1] & 0x06) !== 0) {
    return { ext: 'mp3', mime: 'audio/mpeg' };
  }

  return null;
}

function mimeFromImageExt(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  return 'image/jpeg';
}

function mimeFromAudioExt(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.wav') return 'audio/wav';
  if (ext === '.webm') return 'audio/webm';
  if (ext === '.m4a' || ext === '.mp4') return 'audio/mp4';
  return 'audio/mpeg';
}

export class MediaValidationError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.name = 'MediaValidationError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export class MediaStore {
  private readonly uploadsDir: string;
  private readonly defaultHeadshotPath: string;
  private readonly defaultVoiceSamplePath: string;
  private readonly defaultVoiceConsentPath: string;
  private avatarVersion = Date.now();
  private cachedConsentSignature: { key: string; signature: string } | null = null;
  private voiceEnrollmentError: string | null = null;
  private readonly fileShaCache = new Map<string, { fingerprint: string; sha256: string }>();

  constructor(options: {
    uploadsDir: string;
    defaultHeadshotPath: string;
    defaultVoiceSamplePath?: string;
    defaultVoiceConsentPath?: string;
  }) {
    this.uploadsDir = path.resolve(options.uploadsDir);
    this.defaultHeadshotPath = options.defaultHeadshotPath;
    this.defaultVoiceSamplePath = options.defaultVoiceSamplePath ?? '';
    this.defaultVoiceConsentPath = options.defaultVoiceConsentPath ?? '';
    fs.mkdirSync(this.uploadsDir, { recursive: true });
  }

  private getEnrolledVoiceFilePath(): string {
    return path.join(this.uploadsDir, ENROLLED_VOICE_FILENAME);
  }

  private computeFileSha256(filePath: string): string {
    const fingerprint = this.fileFingerprint(filePath);
    const cached = this.fileShaCache.get(filePath);
    if (cached && cached.fingerprint === fingerprint) {
      return cached.sha256;
    }
    const sha256 = crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
    this.fileShaCache.set(filePath, { fingerprint, sha256 });
    return sha256;
  }

  private findUploadedFile(prefix: 'avatar' | 'voice' | 'consent'): string | null {
    if (!fs.existsSync(this.uploadsDir)) return null;
    const entries = fs.readdirSync(this.uploadsDir);
    const match = entries.find((name) => name.startsWith(`${prefix}.`));
    return match ? path.join(this.uploadsDir, match) : null;
  }

  private removeUploadedFiles(prefix: 'avatar' | 'voice' | 'consent'): void {
    if (!fs.existsSync(this.uploadsDir)) return;
    for (const name of fs.readdirSync(this.uploadsDir)) {
      if (name.startsWith(`${prefix}.`)) {
        fs.unlinkSync(path.join(this.uploadsDir, name));
      }
    }
  }

  private fileFingerprint(filePath: string): string {
    const stat = fs.statSync(filePath);
    return `${filePath}:${stat.mtimeMs}:${stat.size}`;
  }

  getAvatarUrl(): string {
    return `/api/avatar-image?v=${this.avatarVersion}`;
  }

  getActiveAvatar(): ActiveAvatarInfo | null {
    const uploaded = this.findUploadedFile('avatar');
    if (uploaded && fs.existsSync(uploaded)) {
      return {
        filePath: uploaded,
        mime: mimeFromImageExt(uploaded),
        isCustom: true,
      };
    }

    if (this.defaultHeadshotPath && fs.existsSync(this.defaultHeadshotPath)) {
      return {
        filePath: this.defaultHeadshotPath,
        mime: mimeFromImageExt(this.defaultHeadshotPath),
        isCustom: false,
      };
    }

    return null;
  }

  saveAvatar(buffer: Buffer): { avatarUrl: string; format: DetectedImageFormat } {
    if (buffer.length === 0) {
      throw new MediaValidationError('EMPTY_FILE', 'Uploaded avatar image is empty.');
    }
    if (buffer.length > MAX_AVATAR_BYTES) {
      throw new MediaValidationError(
        'FILE_TOO_LARGE',
        `Avatar image exceeds the maximum allowed size of ${MAX_AVATAR_BYTES / (1024 * 1024)}MB.`
      );
    }

    const format = detectImageFormat(buffer);
    if (!format) {
      throw new MediaValidationError(
        'UNSUPPORTED_IMAGE_FORMAT',
        'Invalid image file. Only JPEG, PNG, and WebP images are accepted.'
      );
    }

    fs.mkdirSync(this.uploadsDir, { recursive: true });
    this.removeUploadedFiles('avatar');
    const targetPath = path.join(this.uploadsDir, `avatar.${format.ext}`);
    fs.writeFileSync(targetPath, buffer);
    this.avatarVersion = Date.now();

    return {
      avatarUrl: this.getAvatarUrl(),
      format,
    };
  }

  resetAvatar(): { avatarUrl: string } {
    this.removeUploadedFiles('avatar');
    this.avatarVersion = Date.now();
    return { avatarUrl: this.getAvatarUrl() };
  }

  getActiveVoiceSample(): ActiveVoiceSampleInfo | null {
    const resolveInfo = (filePath: string, isUploaded: boolean): ActiveVoiceSampleInfo => {
      const mime = mimeFromAudioExt(filePath);
      let wavInfo: WavFormatInfo | null = null;
      if (mime === 'audio/wav') {
        try {
          wavInfo = parseWavHeader(fs.readFileSync(filePath));
        } catch {
          wavInfo = null;
        }
      }
      return {
        filePath,
        filename: path.basename(filePath),
        mime,
        isUploaded,
        wavInfo,
      };
    };

    const uploaded = this.findUploadedFile('voice');
    if (uploaded && fs.existsSync(uploaded)) {
      return resolveInfo(uploaded, true);
    }

    if (this.defaultVoiceSamplePath && fs.existsSync(this.defaultVoiceSamplePath)) {
      return resolveInfo(this.defaultVoiceSamplePath, false);
    }

    return null;
  }

  saveVoiceSample(buffer: Buffer): {
    filename: string;
    format: DetectedAudioFormat;
    wavInfo: WavFormatInfo | null;
  } {
    if (buffer.length === 0) {
      throw new MediaValidationError('EMPTY_FILE', 'Uploaded voice audio clip is empty.');
    }
    if (buffer.length > MAX_VOICE_BYTES) {
      throw new MediaValidationError(
        'FILE_TOO_LARGE',
        `Voice audio clip exceeds the maximum allowed size of ${MAX_VOICE_BYTES / (1024 * 1024)}MB.`
      );
    }

    const format = detectAudioFormat(buffer);
    if (!format) {
      throw new MediaValidationError(
        'UNSUPPORTED_AUDIO_FORMAT',
        'Invalid audio file. Only WAV, MP3, WebM, and M4A audio clips are accepted.'
      );
    }

    const wavInfo = format.ext === 'wav' ? parseWavHeader(buffer) : null;

    fs.mkdirSync(this.uploadsDir, { recursive: true });
    this.removeUploadedFiles('voice');
    const filename = `voice.${format.ext}`;
    const targetPath = path.join(this.uploadsDir, filename);
    fs.writeFileSync(targetPath, buffer);
    this.clearEnrolledVoiceRecord();

    return { filename, format, wavInfo };
  }

  resetVoiceSample(): void {
    this.removeUploadedFiles('voice');
    this.clearEnrolledVoiceRecord();
  }

  getActiveConsentClip(): ActiveConsentClipInfo | null {
    const resolveConsent = (filePath: string, isUploaded: boolean): ActiveConsentClipInfo | null => {
      try {
        const wavInfo = parseWavHeader(fs.readFileSync(filePath));
        if (!wavInfo) return null;
        return {
          filePath,
          filename: path.basename(filePath),
          mime: 'audio/wav',
          isUploaded,
          wavInfo,
        };
      } catch {
        return null;
      }
    };

    const uploaded = this.findUploadedFile('consent');
    if (uploaded && fs.existsSync(uploaded)) {
      return resolveConsent(uploaded, true);
    }

    if (this.defaultVoiceConsentPath && fs.existsSync(this.defaultVoiceConsentPath)) {
      return resolveConsent(this.defaultVoiceConsentPath, false);
    }

    return null;
  }

  saveConsentClip(buffer: Buffer): { filename: string; wavInfo: WavFormatInfo } {
    if (buffer.length === 0) {
      throw new MediaValidationError('EMPTY_FILE', 'Uploaded consent audio clip is empty.');
    }
    if (buffer.length > MAX_VOICE_BYTES) {
      throw new MediaValidationError(
        'FILE_TOO_LARGE',
        `Consent audio clip exceeds the maximum allowed size of ${MAX_VOICE_BYTES / (1024 * 1024)}MB.`
      );
    }

    const format = detectAudioFormat(buffer);
    if (!format || format.ext !== 'wav') {
      throw new MediaValidationError(
        'INVALID_CONSENT_WAV',
        'Consent recording must be a 24kHz 16-bit signed LE mono PCM WAV file.'
      );
    }

    const wavInfo = parseWavHeader(buffer);
    if (!wavInfo || !wavInfo.isGeminiVoiceCloneCompatible) {
      throw new MediaValidationError(
        'INVALID_CONSENT_WAV',
        describeWavMismatch(wavInfo, 'Consent recording')
      );
    }

    fs.mkdirSync(this.uploadsDir, { recursive: true });
    this.removeUploadedFiles('consent');
    const filename = 'consent.wav';
    const targetPath = path.join(this.uploadsDir, filename);
    fs.writeFileSync(targetPath, buffer);
    this.clearCachedConsentSignature();
    this.clearEnrolledVoiceRecord();

    return { filename, wavInfo };
  }

  resetConsentClip(): void {
    this.removeUploadedFiles('consent');
    this.clearCachedConsentSignature();
    this.clearEnrolledVoiceRecord();
  }

  getEnrolledVoiceRecord(): EnrolledVoiceRecord | null {
    const filePath = this.getEnrolledVoiceFilePath();
    if (!fs.existsSync(filePath)) return null;
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<EnrolledVoiceRecord>;
      if (
        !parsed ||
        typeof parsed.voiceId !== 'string' ||
        !isReplicatedVoiceIdentifier(parsed.voiceId) ||
        typeof parsed.enrolledAt !== 'string' ||
        typeof parsed.sampleSha256 !== 'string' ||
        typeof parsed.consentSha256 !== 'string'
      ) {
        return null;
      }

      // If local audio clips exist, verify SHA-256 hashes match so stale enrollments are never reused.
      const sample = this.getActiveVoiceSample();
      const consent = this.getActiveConsentClip();
      if (sample && consent) {
        const currentSampleSha = this.computeFileSha256(sample.filePath);
        const currentConsentSha = this.computeFileSha256(consent.filePath);
        if (
          currentSampleSha !== parsed.sampleSha256 ||
          currentConsentSha !== parsed.consentSha256
        ) {
          return null;
        }
      }

      return {
        voiceId: parsed.voiceId.trim(),
        enrolledAt: parsed.enrolledAt,
        expireTime: typeof parsed.expireTime === 'string' ? parsed.expireTime : null,
        sampleSha256: parsed.sampleSha256,
        consentSha256: parsed.consentSha256,
      };
    } catch {
      return null;
    }
  }

  getEnrolledVoiceId(): string | null {
    return this.getEnrolledVoiceRecord()?.voiceId ?? null;
  }

  saveEnrolledVoiceRecord(record: EnrolledVoiceRecord): void {
    fs.mkdirSync(this.uploadsDir, { recursive: true });
    const filePath = this.getEnrolledVoiceFilePath();
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(record, null, 2) + '\n', { mode: 0o600 });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, filePath);
    fs.chmodSync(filePath, 0o600);
    this.voiceEnrollmentError = null;
  }

  clearEnrolledVoiceRecord(): void {
    const filePath = this.getEnrolledVoiceFilePath();
    try {
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
    } catch {
      // Ignore unlink race
    }
    this.voiceEnrollmentError = null;
  }

  getVoiceEnrollmentError(): string | null {
    return this.voiceEnrollmentError;
  }

  setVoiceEnrollmentError(message: string | null): void {
    this.voiceEnrollmentError = message ? message.trim() || null : null;
  }

  getCachedConsentSignature(): string | null {
    const active = this.getActiveConsentClip();
    if (!active || !this.cachedConsentSignature) return null;
    try {
      const currentKey = this.fileFingerprint(active.filePath);
      if (currentKey === this.cachedConsentSignature.key) {
        return this.cachedConsentSignature.signature;
      }
    } catch {
      // Fall through and clear stale cache
    }
    this.cachedConsentSignature = null;
    return null;
  }

  setCachedConsentSignature(signature: string): void {
    const clean = signature.trim();
    const active = this.getActiveConsentClip();
    if (!clean || !active) return;
    try {
      this.cachedConsentSignature = {
        key: this.fileFingerprint(active.filePath),
        signature: clean,
      };
    } catch {
      this.cachedConsentSignature = null;
    }
  }

  clearCachedConsentSignature(): void {
    this.cachedConsentSignature = null;
  }
}
