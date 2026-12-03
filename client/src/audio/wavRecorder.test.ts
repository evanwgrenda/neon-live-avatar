import { describe, expect, it } from 'vitest';
import {
  encodeFloat32ToWav24kMono,
  encodePcm16ToWav,
  float32ToPcm16,
  mixDownToMono,
  parseWavHeader,
  resampleFloat32Linear,
  resamplePcm16Linear,
  VOICE_CLONE_BITS_PER_SAMPLE,
  VOICE_CLONE_CHANNELS,
  VOICE_CLONE_SAMPLE_RATE,
} from './wavRecorder';

describe('wavRecorder (24kHz 16-bit LE mono WAV encoder & PCM resampler)', () => {
  it('writes canonical RIFF/WAVE headers for exact 24kHz 16-bit signed LE mono PCM', () => {
    const sampleCount = 24000; // 1.0s at 24kHz
    const pcm = new Int16Array(sampleCount);
    for (let i = 0; i < sampleCount; i++) {
      pcm[i] = Math.round(Math.sin((2 * Math.PI * 440 * i) / VOICE_CLONE_SAMPLE_RATE) * 16000);
    }

    const wav = encodePcm16ToWav(pcm, VOICE_CLONE_SAMPLE_RATE, VOICE_CLONE_CHANNELS);
    expect(wav.byteLength).toBe(44 + sampleCount * 2);

    const view = new DataView(wav);
    const riff = String.fromCharCode(
      view.getUint8(0),
      view.getUint8(1),
      view.getUint8(2),
      view.getUint8(3),
    );
    const wave = String.fromCharCode(
      view.getUint8(8),
      view.getUint8(9),
      view.getUint8(10),
      view.getUint8(11),
    );
    const fmt = String.fromCharCode(
      view.getUint8(12),
      view.getUint8(13),
      view.getUint8(14),
      view.getUint8(15),
    );
    const data = String.fromCharCode(
      view.getUint8(36),
      view.getUint8(37),
      view.getUint8(38),
      view.getUint8(39),
    );

    expect(riff).toBe('RIFF');
    expect(wave).toBe('WAVE');
    expect(fmt).toBe('fmt ');
    expect(data).toBe('data');

    const header = parseWavHeader(wav);
    expect(header.audioFormat).toBe(1); // PCM
    expect(header.numChannels).toBe(1);
    expect(header.sampleRate).toBe(24000);
    expect(header.bitsPerSample).toBe(VOICE_CLONE_BITS_PER_SAMPLE);
    expect(header.blockAlign).toBe(2);
    expect(header.byteRate).toBe(48000);
    expect(header.dataByteLength).toBe(sampleCount * 2);
    expect(header.durationSec).toBeCloseTo(1.0, 5);

    // Spot-check sample roundtrip in little-endian Int16
    expect(view.getInt16(44, true)).toBe(pcm[0]);
    expect(view.getInt16(44 + 20, true)).toBe(pcm[10]);
  });

  it('downsamples 48kHz Float32 microphone audio cleanly to 24kHz 16-bit LE mono WAV', () => {
    const durationSec = 0.5;
    const srcRate = 48000;
    const srcSamples = new Float32Array(srcRate * durationSec);
    for (let i = 0; i < srcSamples.length; i++) {
      srcSamples[i] = Math.sin((2 * Math.PI * 300 * i) / srcRate) * 0.5;
    }

    const wav = encodeFloat32ToWav24kMono(srcSamples, srcRate);
    const header = parseWavHeader(wav);

    expect(header.audioFormat).toBe(1);
    expect(header.sampleRate).toBe(24000);
    expect(header.numChannels).toBe(1);
    expect(header.bitsPerSample).toBe(16);
    expect(header.dataByteLength).toBe(12000 * 2);
    expect(header.durationSec).toBeCloseTo(0.5, 4);
  });

  it('clamps Float32 peaks cleanly and mixes stereo to mono without overflow', () => {
    const left = new Float32Array([1.0, -1.0, 0.5, 0.0]);
    const right = new Float32Array([1.0, -1.0, -0.5, 0.2]);
    const mono = mixDownToMono([left, right]);

    expect(Array.from(mono).map((v) => Number(v.toFixed(3)))).toEqual([1, -1, 0, 0.1]);

    const pcm = float32ToPcm16(new Float32Array([-1.5, -1.0, 0, 1.0, 1.5]));
    expect(Array.from(pcm)).toEqual([-32768, -32768, 0, 32767, 32767]);
  });

  it('resamples 24kHz Int16 PCM accurately to 16kHz and preserves duration and tone', () => {
    const src24k = new Int16Array(2400); // 100ms @ 24kHz
    for (let i = 0; i < src24k.length; i++) {
      src24k[i] = Math.round(Math.sin((2 * Math.PI * 250 * i) / 24000) * 18000);
    }

    const dst16k = resamplePcm16Linear(src24k, 24000, 16000);
    expect(dst16k.length).toBe(1600); // 100ms @ 16kHz

    // Verify energy preserved within tight tolerance
    const rms = (arr: Int16Array) => {
      let sum = 0;
      for (let i = 0; i < arr.length; i++) sum += arr[i] * arr[i];
      return Math.sqrt(sum / arr.length);
    };
    expect(Math.abs(rms(dst16k) - rms(src24k)) / rms(src24k)).toBeLessThan(0.03);

    // Identity resample returns equivalent length & samples
    const same = resampleFloat32Linear(new Float32Array([0.1, 0.2, 0.3]), 24000, 24000);
    expect(Array.from(same).map((v) => Number(v.toFixed(3)))).toEqual([0.1, 0.2, 0.3]);
  });
});
