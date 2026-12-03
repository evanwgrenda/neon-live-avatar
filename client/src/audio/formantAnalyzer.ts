/**
 * Real-time spectral formant & amplitude analyzer driven strictly by live Web Audio
 * AnalyserNode buffers. Produces zero synthetic motion when no audio is present.
 */

export interface AudioLipSyncMetrics {
  /** True time-domain RMS amplitude (0..1) */
  rms: number;
  /** Jaw openness driven by fundamental + F1 low-mid vowel energy (0..1) */
  jawOpen: number;
  /** Horizontal lip spread driven by F2 mid-high formant energy (0..1) */
  lipStretch: number;
  /** Lip rounding / pucker for back vowels (oo/oh) (0..1) */
  lipRound: number;
  /** High-frequency fricative / sibilant closure (s/sh/f/th) (0..1) */
  sibilance: number;
  /** Transient speech emphasis for subtle brow lift & micro-nods (0..1) */
  vocalEmphasis: number;
  /** True ONLY when live audio energy exceeds the silence floor */
  isAudioActive: boolean;
  /** Measured latency in ms from audio stream timestamp to rendered frame */
  syncLatencyMs: number;
  /** Individual normalized formant band energies for transparent telemetry */
  bands: {
    vowelLow: number;
    formantMid: number;
    sibilantHigh: number;
  };
}

export const SILENT_LIP_SYNC: AudioLipSyncMetrics = {
  rms: 0,
  jawOpen: 0,
  lipStretch: 0,
  lipRound: 0,
  sibilance: 0,
  vocalEmphasis: 0,
  isAudioActive: false,
  syncLatencyMs: 0,
  bands: {
    vowelLow: 0,
    formantMid: 0,
    sibilantHigh: 0,
  },
};

const SILENCE_RMS_THRESHOLD = 0.0042;
const DB_FLOOR = -82;
const DB_CEIL = -18;

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function dbToNorm(db: number): number {
  if (!Number.isFinite(db) || db <= DB_FLOOR) return 0;
  if (db >= DB_CEIL) return 1;
  return (db - DB_FLOOR) / (DB_CEIL - DB_FLOOR);
}

/**
 * Computes average normalized spectral energy within a frequency range [minHz, maxHz].
 */
export function computeBandEnergy(
  freqDb: Float32Array,
  sampleRate: number,
  fftSize: number,
  minHz: number,
  maxHz: number,
): number {
  const binHz = sampleRate / fftSize;
  const startBin = Math.max(1, Math.floor(minHz / binHz));
  const endBin = Math.min(freqDb.length - 1, Math.ceil(maxHz / binHz));
  if (endBin < startBin) return 0;

  let sum = 0;
  let peak = 0;
  const count = endBin - startBin + 1;
  for (let i = startBin; i <= endBin; i++) {
    const val = dbToNorm(freqDb[i]);
    sum += val;
    if (val > peak) peak = val;
  }
  const avg = sum / count;
  // Blend mean and peak so resonant vocal formants stand out cleanly
  return clamp01(avg * 0.65 + peak * 0.35);
}

export class FormantAnalyzer {
  private jawOpen = 0;
  private lipStretch = 0;
  private lipRound = 0;
  private sibilance = 0;
  private vocalEmphasis = 0;
  private prevRms = 0;
  private smoothRms = 0;
  private timeBuf: Float32Array<ArrayBuffer> | null = null;
  private freqBuf: Float32Array<ArrayBuffer> | null = null;

  public reset(): void {
    this.jawOpen = 0;
    this.lipStretch = 0;
    this.lipRound = 0;
    this.sibilance = 0;
    this.vocalEmphasis = 0;
    this.prevRms = 0;
    this.smoothRms = 0;
  }

  /**
   * Reads directly from a live Web Audio AnalyserNode and returns smoothed lip-sync metrics.
   */
  public sampleFromAnalyser(
    analyser: AnalyserNode | null,
    dtSec: number,
    syncLatencyMs = 0,
  ): AudioLipSyncMetrics {
    if (!analyser) {
      return this.stepFromBuffers(null, null, 48000, 1024, dtSec, 0);
    }

    if (!this.timeBuf || this.timeBuf.length !== analyser.fftSize) {
      this.timeBuf = new Float32Array(new ArrayBuffer(analyser.fftSize * 4));
    }
    if (!this.freqBuf || this.freqBuf.length !== analyser.frequencyBinCount) {
      this.freqBuf = new Float32Array(new ArrayBuffer(analyser.frequencyBinCount * 4));
    }

    analyser.getFloatTimeDomainData(this.timeBuf);
    analyser.getFloatFrequencyData(this.freqBuf);

    return this.stepFromBuffers(
      this.timeBuf,
      this.freqBuf,
      analyser.context.sampleRate,
      analyser.fftSize,
      dtSec,
      syncLatencyMs,
    );
  }

  /**
   * Pure DSP step operating on raw time-domain and frequency-domain buffers.
   */
  public stepFromBuffers(
    timeDomain: Float32Array | null,
    freqDb: Float32Array | null,
    sampleRate: number,
    fftSize: number,
    dtSec: number,
    syncLatencyMs: number,
  ): AudioLipSyncMetrics {
    const dt = Math.min(Math.max(dtSec, 0.001), 0.1);

    let rawRms = 0;
    if (timeDomain && timeDomain.length > 0) {
      let sumSq = 0;
      for (let i = 0; i < timeDomain.length; i++) {
        const s = timeDomain[i];
        sumSq += s * s;
      }
      rawRms = Math.sqrt(sumSq / timeDomain.length);
    }

    const isAudioActive = rawRms >= SILENCE_RMS_THRESHOLD;

    let vowelLow = 0;
    let formantMid = 0;
    let sibilantHigh = 0;

    let targetJaw = 0;
    let targetStretch = 0;
    let targetRound = 0;
    let targetSibilance = 0;
    let targetEmphasis = 0;

    if (isAudioActive && freqDb && freqDb.length > 0) {
      // Vocal formant bands:
      // F0/F1 vowel jaw band: 150 - 900 Hz
      // F2 articulation band: 900 - 2600 Hz
      // Sibilance / fricatives: 3400 - 7600 Hz
      vowelLow = computeBandEnergy(freqDb, sampleRate, fftSize, 150, 900);
      formantMid = computeBandEnergy(freqDb, sampleRate, fftSize, 900, 2600);
      sibilantHigh = computeBandEnergy(freqDb, sampleRate, fftSize, 3400, 7600);

      // Perceptual loudness envelope (compresses natural speech RMS 0.01..0.28 into 0..1)
      const loud = clamp01(Math.pow((rawRms - SILENCE_RMS_THRESHOLD) / 0.19, 0.62));

      // Sibilant / fricative detection (high frequencies relative to vowel energy)
      const sibilantRatio = clamp01((sibilantHigh - vowelLow * 0.52) * 1.65);
      targetSibilance = clamp01(sibilantRatio * (0.45 + 0.55 * loud));

      // Jaw openness driven predominantly by F1 vowel energy + overall vocal loudness,
      // moderated cleanly during sibilants ("s/sh/f/th" narrow the jaw slightly)
      const rawJaw = (vowelLow * 0.62 + loud * 0.52) * (1 - targetSibilance * 0.48);
      targetJaw = clamp01(Math.pow(clamp01(rawJaw), 0.92));

      // Mid-formant ratio distinguishes spread ("ee/eh/ay") vs rounded ("oo/oh/aw") vowels
      const spreadSignal = clamp01((formantMid - vowelLow * 0.62) * 1.85);
      const roundSignal = clamp01((vowelLow - formantMid * 0.72) * 1.55);

      targetStretch = clamp01(spreadSignal * loud * 0.95 + targetSibilance * 0.25);
      targetRound = clamp01(roundSignal * loud * 0.9);

      // Emphasis tracks positive syllabic energy transients for natural subtle brow lift
      const onset = Math.max(0, rawRms - this.prevRms) * 12;
      targetEmphasis = clamp01(onset * 0.75 + Math.max(0, loud - 0.52) * 0.85);
    }

    this.prevRms = rawRms;

    // Fast attack (~22ms) for sub-50ms audio-to-mouth latency; organic anatomical release (~68ms)
    const smooth = (current: number, target: number, attackMs: number, releaseMs: number) => {
      const tauSec = (target > current ? attackMs : releaseMs) / 1000;
      const alpha = 1 - Math.exp(-dt / tauSec);
      const next = current + (target - current) * alpha;
      return next < 0.002 ? 0 : next;
    };

    this.smoothRms = smooth(this.smoothRms, rawRms, 18, 65);
    this.jawOpen = smooth(this.jawOpen, targetJaw, 20, 68);
    this.lipStretch = smooth(this.lipStretch, targetStretch, 28, 80);
    this.lipRound = smooth(this.lipRound, targetRound, 30, 85);
    this.sibilance = smooth(this.sibilance, targetSibilance, 18, 55);
    this.vocalEmphasis = smooth(this.vocalEmphasis, targetEmphasis, 45, 220);

    return {
      rms: this.smoothRms,
      jawOpen: this.jawOpen,
      lipStretch: this.lipStretch,
      lipRound: this.lipRound,
      sibilance: this.sibilance,
      vocalEmphasis: this.vocalEmphasis,
      isAudioActive,
      syncLatencyMs: isAudioActive ? Math.max(0, Math.round(syncLatencyMs)) : 0,
      bands: {
        vowelLow,
        formantMid,
        sibilantHigh,
      },
    };
  }
}
