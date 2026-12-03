import { describe, expect, it } from 'vitest';
import { FormantAnalyzer } from './formantAnalyzer';

function makeSineTimeDomain(amplitude: number, length = 1024): Float32Array {
  const buf = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    buf[i] = Math.sin((i / length) * Math.PI * 16) * amplitude;
  }
  return buf;
}

function makeFreqDb(
  sampleRate: number,
  fftSize: number,
  peaks: Array<{ minHz: number; maxHz: number; db: number }>,
): Float32Array {
  const bins = fftSize / 2;
  const freq = new Float32Array(bins).fill(-95);
  const binHz = sampleRate / fftSize;
  for (const peak of peaks) {
    const start = Math.max(0, Math.floor(peak.minHz / binHz));
    const end = Math.min(bins - 1, Math.ceil(peak.maxHz / binHz));
    for (let i = start; i <= end; i++) {
      freq[i] = peak.db;
    }
  }
  return freq;
}

describe('FormantAnalyzer (strict real-audio lip-sync)', () => {
  it('produces exact zero jaw movement on silence (no synthetic talking)', () => {
    const analyzer = new FormantAnalyzer();
    const silenceTime = new Float32Array(1024);
    const silenceFreq = new Float32Array(512).fill(-100);

    for (let frame = 0; frame < 60; frame++) {
      const m = analyzer.stepFromBuffers(silenceTime, silenceFreq, 48000, 1024, 1 / 60, 18);
      expect(m.isAudioActive).toBe(false);
      expect(m.jawOpen).toBe(0);
      expect(m.lipStretch).toBe(0);
      expect(m.lipRound).toBe(0);
      expect(m.sibilance).toBe(0);
      expect(m.syncLatencyMs).toBe(0);
    }
  });

  it('opens jaw quickly (<50ms) on low-mid vowel band energy', () => {
    const analyzer = new FormantAnalyzer();
    const vowelTime = makeSineTimeDomain(0.18);
    const vowelFreq = makeFreqDb(48000, 1024, [{ minHz: 220, maxHz: 780, db: -24 }]);

    // 3 frames @ 60Hz = 50ms
    let latest = analyzer.stepFromBuffers(vowelTime, vowelFreq, 48000, 1024, 1 / 60, 21);
    for (let i = 0; i < 2; i++) {
      latest = analyzer.stepFromBuffers(vowelTime, vowelFreq, 48000, 1024, 1 / 60, 21);
    }

    expect(latest.isAudioActive).toBe(true);
    expect(latest.jawOpen).toBeGreaterThan(0.55);
    expect(latest.syncLatencyMs).toBe(21);
  });

  it('distinguishes spread mid-formant vowels and high-frequency sibilants', () => {
    const spreadAnalyzer = new FormantAnalyzer();
    const sibAnalyzer = new FormantAnalyzer();
    const time = makeSineTimeDomain(0.16);

    const spreadFreq = makeFreqDb(48000, 1024, [
      { minHz: 250, maxHz: 500, db: -44 },
      { minHz: 1400, maxHz: 2300, db: -22 },
    ]);
    const sibFreq = makeFreqDb(48000, 1024, [
      { minHz: 250, maxHz: 500, db: -58 },
      { minHz: 4200, maxHz: 6800, db: -20 },
    ]);

    let spread = spreadAnalyzer.stepFromBuffers(time, spreadFreq, 48000, 1024, 0.016, 18);
    let sib = sibAnalyzer.stepFromBuffers(time, sibFreq, 48000, 1024, 0.016, 18);
    for (let i = 0; i < 8; i++) {
      spread = spreadAnalyzer.stepFromBuffers(time, spreadFreq, 48000, 1024, 0.016, 18);
      sib = sibAnalyzer.stepFromBuffers(time, sibFreq, 48000, 1024, 0.016, 18);
    }

    expect(spread.lipStretch).toBeGreaterThan(0.35);
    expect(sib.sibilance).toBeGreaterThan(0.45);
    expect(sib.jawOpen).toBeLessThan(0.5);
  });

  it('closes mouth smoothly back to 0 immediately after audio stops (barge-in flush)', () => {
    const analyzer = new FormantAnalyzer();
    const vowelTime = makeSineTimeDomain(0.2);
    const vowelFreq = makeFreqDb(48000, 1024, [{ minHz: 200, maxHz: 800, db: -22 }]);
    for (let i = 0; i < 10; i++) {
      analyzer.stepFromBuffers(vowelTime, vowelFreq, 48000, 1024, 0.016, 18);
    }

    const silenceTime = new Float32Array(1024);
    const silenceFreq = new Float32Array(512).fill(-100);
    let latest = analyzer.stepFromBuffers(silenceTime, silenceFreq, 48000, 1024, 0.016, 0);
    for (let i = 0; i < 25; i++) {
      latest = analyzer.stepFromBuffers(silenceTime, silenceFreq, 48000, 1024, 0.016, 0);
    }

    expect(latest.isAudioActive).toBe(false);
    expect(latest.jawOpen).toBeLessThan(0.01);
  });
});
