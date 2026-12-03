import type { SessionState } from '../../../shared/protocol';
import type { AudioLipSyncMetrics } from '../audio/formantAnalyzer';
import type { AvatarMesh } from './meshBuilder';

export interface AvatarPose {
  /** Mouth jaw openness strictly from live audio (0..1) */
  jawOpen: number;
  /** Horizontal lip stretch strictly from live audio (0..1) */
  lipStretch: number;
  /** Lip rounding strictly from live audio (0..1) */
  lipRound: number;
  /** Fricative / sibilant mouth narrowing strictly from live audio (0..1) */
  sibilance: number;
  /** Autonomous eyelid blink factor (0 = open, 1 = closed) */
  blink: number;
  /** Subtle eyebrow lift on vocal emphasis or attentive listening (0..1) */
  browLift: number;
  /** Organic head roll angle in radians */
  headRollRad: number;
  /** Subtle horizontal head sway in normalized image units */
  headShiftX: number;
  /** Subtle vertical head sway / micro-nod in normalized image units */
  headShiftY: number;
  /** Continuous slow breathing phase (-1..1) */
  breath: number;
  /** Warm amber edge halo intensity driven by live output RMS (0..1) */
  haloGlow: number;
}

export const NEUTRAL_POSE: AvatarPose = {
  jawOpen: 0,
  lipStretch: 0,
  lipRound: 0,
  sibilance: 0,
  blink: 0,
  browLift: 0,
  headRollRad: 0,
  headShiftX: 0,
  headShiftY: 0,
  breath: 0,
  haloGlow: 0,
};

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function lerpExp(current: number, target: number, dtSec: number, tauSec: number): number {
  const alpha = 1 - Math.exp(-dtSec / Math.max(0.005, tauSec));
  return current + (target - current) * alpha;
}

/**
 * Computes natural idle motion (breathing, organic head sway, eye blinking, attentive listening tilt)
 * combined with audio-driven lip-sync pose. Never generates synthetic lip movement when audio is silent.
 */
export class AvatarMotionController {
  private elapsedSec = 0;
  private nextBlinkAtSec = 2.6;
  private blinkPhaseSec = -1;
  private pendingDoubleBlink = false;

  private headRollRad = 0;
  private headShiftX = 0;
  private headShiftY = 0;
  private browLift = 0;
  private haloGlow = 0;
  private listenNodPhase = 0;

  public reset(): void {
    this.elapsedSec = 0;
    this.nextBlinkAtSec = 2.4;
    this.blinkPhaseSec = -1;
    this.pendingDoubleBlink = false;
    this.headRollRad = 0;
    this.headShiftX = 0;
    this.headShiftY = 0;
    this.browLift = 0;
    this.haloGlow = 0;
    this.listenNodPhase = 0;
  }

  public step(
    dtSec: number,
    state: SessionState,
    lipSync: AudioLipSyncMetrics,
    userSpeaking: boolean,
  ): AvatarPose {
    const dt = Math.min(Math.max(dtSec, 0.001), 0.1);
    this.elapsedSec += dt;
    const t = this.elapsedSec;

    // 1. Natural eye blink scheduler (every 3.0s - 6.0s, occasional natural double-blink)
    let blink = 0;
    if (this.blinkPhaseSec >= 0) {
      this.blinkPhaseSec += dt;
      const closeDur = 0.055;
      const holdDur = 0.018;
      const openDur = 0.095;
      const totalDur = closeDur + holdDur + openDur;

      if (this.blinkPhaseSec < closeDur) {
        const u = this.blinkPhaseSec / closeDur;
        blink = u * u * (3 - 2 * u);
      } else if (this.blinkPhaseSec < closeDur + holdDur) {
        blink = 1;
      } else if (this.blinkPhaseSec < totalDur) {
        const u = (this.blinkPhaseSec - closeDur - holdDur) / openDur;
        blink = 1 - u * u * (3 - 2 * u);
      } else {
        this.blinkPhaseSec = -1;
        blink = 0;
        if (this.pendingDoubleBlink) {
          this.pendingDoubleBlink = false;
          this.nextBlinkAtSec = t + 0.22;
        } else {
          this.nextBlinkAtSec = t + 3.0 + Math.random() * 3.0;
        }
      }
    } else if (t >= this.nextBlinkAtSec) {
      this.blinkPhaseSec = 0;
      this.pendingDoubleBlink = Math.random() < 0.18;
    }

    // 2. Continuous subtle chest/shoulder breathing (~0.21 Hz)
    const breath = Math.sin(t * 1.32) * 0.78 + Math.sin(t * 2.64 + 0.6) * 0.22;

    // 3. Organic multi-harmonic head sway & conversational posture
    const baseSwayX = Math.sin(t * 0.43) * 0.0032 + Math.sin(t * 0.91 + 1.3) * 0.0015;
    const baseSwayY = Math.sin(t * 0.61 + 0.5) * 0.0022 + breath * 0.0018;
    const baseRoll = Math.sin(t * 0.37 + 0.4) * 0.013 + Math.sin(t * 0.79) * 0.005;

    let postureRoll = 0;
    let postureShiftX = 0;
    let postureShiftY = 0;
    let targetBrow = 0;

    if (state === 'listening') {
      // Attentive micro-tilt while listening to the user
      postureRoll = 0.022;
      postureShiftX = 0.0025;
      postureShiftY = -0.0015;
      targetBrow = userSpeaking ? 0.28 : 0.12;
      if (userSpeaking) {
        this.listenNodPhase += dt * 3.8;
        postureShiftY += Math.sin(this.listenNodPhase) * 0.0026;
      }
    } else if (state === 'thinking') {
      postureRoll = -0.018;
      postureShiftX = -0.002;
      postureShiftY = -0.002;
      targetBrow = 0.18;
    } else if (state === 'speaking' || lipSync.isAudioActive) {
      // Subtle expressive micro-nods & brow lift strictly coupled to vocal emphasis
      const em = lipSync.vocalEmphasis;
      postureRoll = Math.sin(t * 1.45) * 0.012 * (0.35 + em * 0.65);
      postureShiftY = em * 0.0055 - lipSync.jawOpen * 0.0018;
      targetBrow = clamp01(em * 0.72 + lipSync.jawOpen * 0.18);
    }

    this.headRollRad = lerpExp(this.headRollRad, baseRoll + postureRoll, dt, 0.38);
    this.headShiftX = lerpExp(this.headShiftX, baseSwayX + postureShiftX, dt, 0.35);
    this.headShiftY = lerpExp(this.headShiftY, baseSwayY + postureShiftY, dt, 0.24);
    this.browLift = lerpExp(this.browLift, targetBrow, dt, 0.14);

    // Warm amber halo driven cleanly by real audio output RMS
    const targetHalo = lipSync.isAudioActive
      ? clamp01(Math.pow(lipSync.rms / 0.14, 0.65))
      : state === 'listening'
        ? 0.18 + (userSpeaking ? 0.12 : 0)
        : state === 'thinking'
          ? 0.24 + Math.sin(t * 3.2) * 0.08
          : 0;
    this.haloGlow = lerpExp(this.haloGlow, targetHalo, dt, 0.09);

    return {
      // Strictly audio-driven mouth articulation (zero synthetic/timer talking)
      jawOpen: lipSync.jawOpen,
      lipStretch: lipSync.lipStretch,
      lipRound: lipSync.lipRound,
      sibilance: lipSync.sibilance,
      blink,
      browLift: this.browLift,
      headRollRad: this.headRollRad,
      headShiftX: this.headShiftX,
      headShiftY: this.headShiftY,
      breath,
      haloGlow: this.haloGlow,
    };
  }
}

/**
 * Evaluates deformed normalized [0..1] vertex positions for every vertex in `mesh`.
 * Writes interleaved (x, y) pairs into `outPositions` (length >= vertices.length * 2).
 */
export function computeDeformedPositions(
  mesh: AvatarMesh,
  pose: AvatarPose,
  outPositions: Float32Array,
): void {
  const { vertices, rig } = mesh;
  const fh = rig.faceHeight;
  const mw = rig.mouthWidth;
  const pivotX = rig.neckPivot.x;
  const pivotY = rig.neckPivot.y;

  const jaw = pose.jawOpen;
  const stretch = pose.lipStretch;
  const round = pose.lipRound;
  const sib = pose.sibilance;
  const blink = pose.blink;
  const brow = pose.browLift;
  const breath = pose.breath;

  // Anatomical maximum excursions proportional to face scale
  const maxLowerLipDrop = fh * 0.122;
  const maxJawDrop = fh * 0.088;
  const maxUpperLipLift = fh * 0.022;
  const maxMouthHoriz = mw * 0.12;
  const maxBrowLift = fh * 0.017;

  for (let i = 0; i < vertices.length; i++) {
    const v = vertices[i];
    let x = v.u;
    let y = v.v;

    // 1. Audio-synced mouth & jaw articulation
    if (jaw > 0 || stretch > 0 || round > 0 || sib > 0) {
      // Lower lip drops cleanly with jawOpen; chin & jawline track proportionally
      const lowerLipDelta = v.lowerLipWeight * jaw * maxLowerLipDrop;
      const jawTrackDelta =
        Math.max(0, v.jawWeight - v.lowerLipWeight * 0.65) * jaw * maxJawDrop;
      y += lowerLipDelta + jawTrackDelta;

      // Subtle upper lip lift on open vowels, gentle sibilant closure on fricatives
      y -= v.upperLipWeight * (jaw * maxUpperLipLift + stretch * fh * 0.006);
      y += v.lipArchWeight * sib * fh * 0.008;

      // Horizontal lip spread (ee/ay) vs rounding pucker (oo/oh)
      const horizFactor = stretch * 0.85 + sib * 0.35 - round * 0.95;
      x += v.mouthSideWeight * horizFactor * maxMouthHoriz;

      // Slight lip protrusion / compression on rounded vowels
      y += v.lipArchWeight * round * fh * 0.007;

      // Subtle cheek muscle lift during wide articulation
      if (v.cheekWeight > 0) {
        y -= v.cheekWeight * stretch * fh * 0.008;
      }
    }

    // 2. Natural eyelid blinking
    if (blink > 0.001) {
      if (v.leftLidWeight > 0) {
        x += v.leftLidDx * v.leftLidWeight * blink;
        y += v.leftLidDy * v.leftLidWeight * blink;
      }
      if (v.rightLidWeight > 0) {
        x += v.rightLidDx * v.rightLidWeight * blink;
        y += v.rightLidDy * v.rightLidWeight * blink;
      }
    }

    // 3. Subtle eyebrow emphasis
    if (v.browWeight > 0 && brow > 0.001) {
      y -= v.browWeight * brow * maxBrowLift;
    }

    // 4. Continuous organic breathing on shoulders / chest
    if (v.breathWeight > 0) {
      y -= v.breathWeight * breath * fh * 0.009;
      x += (v.u - rig.faceCenter.x) * v.breathWeight * breath * 0.012;
    }

    // 5. Gentle rigid-body head sway & attentive tilt around neck pivot
    if (v.headWeight > 0) {
      const angle = pose.headRollRad * v.headWeight;
      const cosA = Math.cos(angle);
      const sinA = Math.sin(angle);
      const rx = x - pivotX;
      const ry = y - pivotY;
      x = pivotX + rx * cosA - ry * sinA + pose.headShiftX * v.headWeight;
      y = pivotY + rx * sinA + ry * cosA + pose.headShiftY * v.headWeight;
    }

    outPositions[i * 2] = x;
    outPositions[i * 2 + 1] = y;
  }
}
