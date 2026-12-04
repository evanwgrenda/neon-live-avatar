import fs from 'node:fs';
import {
  VOICE_CLONE_BITS_PER_SAMPLE,
  VOICE_CLONE_CHANNELS,
  VOICE_CLONE_SAMPLE_RATE,
  type WavFormatInfo,
} from '../../shared/protocol.js';

const WAV_HEADER_PROBE_BYTES = 4096;

/**
 * Parses a RIFF/WAVE binary buffer by walking sub-chunks (`fmt `, `data`, etc.).
 * Accepts an optional `totalFileLength` when parsing a prefix slice read from disk
 * so `durationSec` accurately reflects the full payload without loading multi-MB audio.
 * Returns null if the buffer is not a structurally valid WAVE file.
 */
export function parseWavHeader(buffer: Buffer, totalFileLength?: number): WavFormatInfo | null {
  if (buffer.length < 44) return null;
  if (buffer.subarray(0, 4).toString('ascii') !== 'RIFF') return null;
  if (buffer.subarray(8, 12).toString('ascii') !== 'WAVE') return null;

  const effectiveLength = totalFileLength ?? buffer.length;

  let offset = 12;
  let audioFormat: number | null = null;
  let channels: number | null = null;
  let sampleRate: number | null = null;
  let byteRate: number | null = null;
  let bitsPerSample: number | null = null;
  let dataSize: number | null = null;

  while (offset + 8 <= buffer.length) {
    const chunkId = buffer.subarray(offset, offset + 4).toString('ascii');
    const chunkSize = buffer.readUInt32LE(offset + 4);
    const dataStart = offset + 8;

    if (chunkId === 'fmt ') {
      if (chunkSize < 16 || dataStart + 16 > buffer.length) return null;
      audioFormat = buffer.readUInt16LE(dataStart);
      channels = buffer.readUInt16LE(dataStart + 2);
      sampleRate = buffer.readUInt32LE(dataStart + 4);
      byteRate = buffer.readUInt32LE(dataStart + 8);
      bitsPerSample = buffer.readUInt16LE(dataStart + 14);
      if (dataSize !== null) break;
    } else if (chunkId === 'data') {
      dataSize = Math.min(chunkSize, Math.max(0, effectiveLength - dataStart));
      if (audioFormat !== null) break;
    }

    // RIFF chunks are word-aligned (padded by 1 byte if chunkSize is odd)
    const nextOffset = dataStart + chunkSize + (chunkSize % 2);
    if (nextOffset <= offset) break;
    offset = nextOffset;
  }

  if (
    audioFormat === null ||
    channels === null ||
    sampleRate === null ||
    bitsPerSample === null
  ) {
    return null;
  }

  // If parsing a truncated header slice and we never reached the `data` chunk, signal caller to fallback
  if (totalFileLength !== undefined && totalFileLength > buffer.length && dataSize === null) {
    return null;
  }

  const effectiveByteRate =
    byteRate && byteRate > 0 ? byteRate : sampleRate * channels * (bitsPerSample / 8);
  const actualDataBytes = dataSize ?? Math.max(0, effectiveLength - 44);
  const durationSec =
    effectiveByteRate > 0 ? Number((actualDataBytes / effectiveByteRate).toFixed(2)) : 0;

  const isGeminiVoiceCloneCompatible =
    audioFormat === 1 &&
    channels === VOICE_CLONE_CHANNELS &&
    sampleRate === VOICE_CLONE_SAMPLE_RATE &&
    bitsPerSample === VOICE_CLONE_BITS_PER_SAMPLE &&
    actualDataBytes > 0;

  return {
    audioFormat,
    channels,
    sampleRate,
    bitsPerSample,
    durationSec,
    isGeminiVoiceCloneCompatible,
  };
}

/**
 * Fast WAV header parser that reads only the leading 4KB header slice from disk
 * instead of slurping multi-MB audio payloads. Falls back to full-file read only
 * when leading metadata chunks push `fmt `/`data` past 4KB.
 */
export function parseWavHeaderFromFile(filePath: string, knownSize?: number): WavFormatInfo | null {
  const totalSize = knownSize ?? fs.statSync(filePath).size;
  if (totalSize < 44) return null;

  const probeLen = Math.min(totalSize, WAV_HEADER_PROBE_BYTES);
  const slice = Buffer.allocUnsafe(probeLen);
  const fd = fs.openSync(filePath, 'r');
  let bytesRead = 0;
  try {
    bytesRead = fs.readSync(fd, slice, 0, probeLen, 0);
  } finally {
    fs.closeSync(fd);
  }

  const headerSlice = bytesRead === probeLen ? slice : slice.subarray(0, bytesRead);
  const parsed = parseWavHeader(headerSlice, totalSize);
  if (parsed !== null || totalSize <= WAV_HEADER_PROBE_BYTES) {
    return parsed;
  }

  // Rare case: oversized metadata chunks before `fmt `/`data` — fallback to full file
  return parseWavHeader(fs.readFileSync(filePath));
}

export function describeWavMismatch(info: WavFormatInfo | null, label: string): string {
  if (!info) {
    return `${label} must be a valid 24kHz 16-bit signed LE mono PCM WAV file.`;
  }
  const issues: string[] = [];
  if (info.audioFormat !== 1) issues.push(`encoding=${info.audioFormat} (expected PCM=1)`);
  if (info.sampleRate !== VOICE_CLONE_SAMPLE_RATE) {
    issues.push(`sampleRate=${info.sampleRate}Hz (expected ${VOICE_CLONE_SAMPLE_RATE}Hz)`);
  }
  if (info.channels !== VOICE_CLONE_CHANNELS) {
    issues.push(`channels=${info.channels} (expected ${VOICE_CLONE_CHANNELS} mono)`);
  }
  if (info.bitsPerSample !== VOICE_CLONE_BITS_PER_SAMPLE) {
    issues.push(`bitsPerSample=${info.bitsPerSample} (expected ${VOICE_CLONE_BITS_PER_SAMPLE}-bit)`);
  }
  if (info.durationSec <= 0) {
    issues.push('audio data payload is empty');
  }
  return `${label} does not match Gemini Live's required 24kHz 16-bit signed LE mono PCM WAV format: ${issues.join(', ')}.`;
}
