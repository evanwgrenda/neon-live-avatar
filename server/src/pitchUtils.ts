import { OUTPUT_SAMPLE_RATE, type VoiceMode } from '../../shared/protocol.js';
import { parseWavHeader } from './wavUtils.js';

const MALE_PRESET_VOICES = new Set(['charon', 'orus', 'fenrir', 'puck']);

/**
 * Extracts raw 16-bit PCM bytes + sample rate from a RIFF/WAVE buffer.
 */
export function extractPcm16FromWav(
  wavBuffer: Buffer
): { sampleRate: number; channels: number; pcm: Buffer } | null {
  const info = parseWavHeader(wavBuffer);
  if (!info || info.audioFormat !== 1 || info.bitsPerSample !== 16) {
    return null;
  }

  let offset = 12;
  while (offset + 8 <= wavBuffer.length) {
    const chunkId = wavBuffer.subarray(offset, offset + 4).toString('ascii');
    const chunkSize = wavBuffer.readUInt32LE(offset + 4);
    const dataStart = offset + 8;

    if (chunkId === 'data') {
      const actualLen = Math.min(chunkSize, Math.max(0, wavBuffer.length - dataStart));
      const alignedLen = actualLen - (actualLen % 2);
      if (alignedLen <= 0) return null;
      return {
        sampleRate: info.sampleRate,
        channels: info.channels,
        pcm: wavBuffer.subarray(dataStart, dataStart + alignedLen),
      };
    }

    const nextOffset = dataStart + chunkSize + (chunkSize % 2);
    if (nextOffset <= offset) break;
    offset = nextOffset;
  }

  return null;
}

/**
 * Wraps raw 16-bit signed LE PCM mono/stereo bytes in a canonical 44-byte RIFF/WAVE header.
 */
export function encodePcm16AsWav(
  pcm: Buffer,
  sampleRate = OUTPUT_SAMPLE_RATE,
  channels = 1
): Buffer {
  const bitsPerSample = 16;
  const blockAlign = channels * (bitsPerSample / 8);
  const byteRate = sampleRate * blockAlign;
  const alignedLen = pcm.length - (pcm.length % blockAlign);
  const payload = alignedLen === pcm.length ? pcm : pcm.subarray(0, alignedLen);

  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + payload.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(payload.length, 40);

  return Buffer.concat([header, payload]);
}

/**
 * Pure TypeScript normalized-autocorrelation fundamental pitch (F0) estimator on voiced frames.
 * Returns the median F0 in Hz (65–330 Hz speech band), or `null` if no voiced speech is detected.
 */
export function estimateMedianF0Hz(
  pcm: Buffer,
  sampleRate = OUTPUT_SAMPLE_RATE,
  channels = 1
): number | null {
  const bytesPerFrame = 2 * Math.max(1, channels);
  const totalFrames = Math.floor(pcm.length / bytesPerFrame);
  if (sampleRate <= 0 || totalFrames < Math.floor(sampleRate * 0.08)) {
    return null;
  }

  // Downsample to ~6 kHz (Nyquist 3 kHz -> covers 65–330 Hz F0 accurately & runs in <5 ms)
  const stride = Math.max(1, Math.floor(sampleRate / 6000));
  const srDown = sampleRate / stride;
  const downLen = Math.floor(totalFrames / stride);
  const samples = new Float64Array(downLen);

  for (let i = 0; i < downLen; i++) {
    const byteOffset = i * stride * bytesPerFrame;
    samples[i] = pcm.readInt16LE(byteOffset) / 32768;
  }

  const frameLen = Math.max(64, Math.floor(srDown * 0.045)); // 45 ms
  const hop = Math.max(32, Math.floor(srDown * 0.025)); // 25 ms
  const minLag = Math.max(2, Math.floor(srDown / 330));
  const maxLag = Math.min(frameLen - 4, Math.ceil(srDown / 65));
  if (maxLag <= minLag || downLen < frameLen) {
    return null;
  }

  const f0Values: number[] = [];
  const frameBuf = new Float64Array(frameLen);
  const corrs = new Float64Array(maxLag - minLag + 1);

  for (let start = 0; start <= downLen - frameLen; start += hop) {
    let sum = 0;
    for (let i = 0; i < frameLen; i++) {
      sum += samples[start + i]!;
    }
    const mean = sum / frameLen;

    let energy = 0;
    for (let i = 0; i < frameLen; i++) {
      const centered = samples[start + i]! - mean;
      frameBuf[i] = centered;
      energy += centered * centered;
    }

    const rms = Math.sqrt(energy / frameLen);
    if (rms < 0.015 || energy <= 1e-9) {
      continue;
    }

    let bestIdx = 0;
    let bestR = -1;
    for (let lag = minLag; lag <= maxLag; lag++) {
      const m = frameLen - lag;
      let num = 0;
      let e1 = 0;
      let e2 = 0;
      for (let i = 0; i < m; i++) {
        const a = frameBuf[i]!;
        const b = frameBuf[i + lag]!;
        num += a * b;
        e1 += a * a;
        e2 += b * b;
      }
      const denom = Math.sqrt(e1 * e2);
      const r = denom > 1e-12 ? num / denom : 0;
      const idx = lag - minLag;
      corrs[idx] = r;
      if (r > bestR) {
        bestR = r;
        bestIdx = idx;
      }
    }

    // Require strong harmonic periodicity for clean voiced frames
    if (bestR < 0.6) {
      continue;
    }

    // Choose the first strong local peak (>= 92% of global max) to avoid octave-down halving
    let chosenIdx = bestIdx;
    for (let i = 1; i < corrs.length - 1; i++) {
      const r = corrs[i]!;
      if (r >= 0.92 * bestR && r >= corrs[i - 1]! && r >= corrs[i + 1]!) {
        chosenIdx = i;
        break;
      }
    }

    // Parabolic refinement around peak lag for sub-Hz accuracy
    let refinedLag = minLag + chosenIdx;
    if (chosenIdx > 0 && chosenIdx < corrs.length - 1) {
      const yPrev = corrs[chosenIdx - 1]!;
      const yCurr = corrs[chosenIdx]!;
      const yNext = corrs[chosenIdx + 1]!;
      const denom = yPrev - 2 * yCurr + yNext;
      if (Math.abs(denom) > 1e-12) {
        const delta = 0.5 * ((yPrev - yNext) / denom);
        if (Math.abs(delta) <= 0.5) {
          refinedLag += delta;
        }
      }
    }

    const f0 = srDown / refinedLag;
    if (f0 >= 65 && f0 <= 330) {
      f0Values.push(f0);
    }
  }

  if (f0Values.length === 0) {
    return null;
  }

  f0Values.sort((a, b) => a - b);
  const mid = Math.floor(f0Values.length / 2);
  const median =
    f0Values.length % 2 === 1
      ? f0Values[mid]!
      : (f0Values[mid - 1]! + f0Values[mid]!) / 2;

  return Number(median.toFixed(1));
}

export function estimateWavMedianF0Hz(wavBuffer: Buffer): number | null {
  const extracted = extractPcm16FromWav(wavBuffer);
  if (!extracted) return null;
  return estimateMedianF0Hz(extracted.pcm, extracted.sampleRate, extracted.channels);
}

export function evaluateVoicePitchMatch(params: {
  voiceMode: VoiceMode;
  voiceId: string;
  sampleF0Hz: number | null;
  outputF0Hz: number | null;
}): { pitchMatch: boolean; warning: string | null } {
  const { voiceMode, voiceId, sampleF0Hz, outputF0Hz } = params;

  if (outputF0Hz === null) {
    return {
      pitchMatch: false,
      warning: 'No voiced speech detected in the Gemini 4 Live test output.',
    };
  }

  if (voiceMode === 'voice-sample') {
    if (sampleF0Hz !== null) {
      const diff = Math.abs(outputF0Hz - sampleF0Hz);
      if (sampleF0Hz < 160 && outputF0Hz >= 175) {
        return {
          pitchMatch: false,
          warning: `Pitch mismatch detected: Gemini 4 Live output (~${outputF0Hz} Hz) drifted into the ~200 Hz default female voice range instead of matching your voice (~${sampleF0Hz} Hz).`,
        };
      }
      if (diff > 45) {
        return {
          pitchMatch: false,
          warning: `Pitch drifted by ${diff.toFixed(1)} Hz (your voice ~${sampleF0Hz} Hz vs Gemini 4 Live output ~${outputF0Hz} Hz). Try re-recording in a quiet room or verifying your voice ID.`,
        };
      }
      return { pitchMatch: true, warning: null };
    }

    if (outputF0Hz >= 175) {
      return {
        pitchMatch: false,
        warning: `Gemini 4 Live output measured ~${outputF0Hz} Hz (possible ~200 Hz female default fallback).`,
      };
    }
    return { pitchMatch: true, warning: null };
  }

  // Preset voice mode (e.g. Charon male baritone ~139 Hz)
  if (MALE_PRESET_VOICES.has(voiceId.trim().toLowerCase())) {
    if (outputF0Hz >= 175) {
      return {
        pitchMatch: false,
        warning: `Preset voice "${voiceId}" produced ~${outputF0Hz} Hz output, which is unexpectedly high and may indicate a fallback to the ~200 Hz default female voice.`,
      };
    }
    return { pitchMatch: outputF0Hz < 165, warning: null };
  }

  return { pitchMatch: true, warning: null };
}
