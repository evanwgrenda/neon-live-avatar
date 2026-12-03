import { describe, expect, it } from 'vitest';
import { SILENT_LIP_SYNC, type AudioLipSyncMetrics } from '../audio/formantAnalyzer';
import { buildCalibratedFallbackRig } from './faceLandmarker';
import { buildAvatarMesh } from './meshBuilder';
import { AvatarMotionController, computeDeformedPositions, NEUTRAL_POSE } from './motionController';

function fakePortraitImage(): HTMLImageElement {
  return {
    naturalWidth: 765,
    naturalHeight: 765,
    width: 765,
    height: 765,
  } as unknown as HTMLImageElement;
}

describe('AvatarMesh & MotionController (AC3 likeness & audio-driven deformation)', () => {
  it('builds a watertight triangulated mesh with a clean lip-seam split', () => {
    const rig = buildCalibratedFallbackRig(fakePortraitImage());
    const mesh = buildAvatarMesh(rig);

    expect(mesh.vertices.length).toBeGreaterThan(120);
    expect(mesh.skinIndices.length % 3).toBe(0);
    expect(mesh.skinIndices.length / 3).toBeGreaterThan(200);

    // Verify no skin triangle directly connects upper-inner-lip interior to lower-inner-lip interior
    const upperOnly = new Set(mesh.upperInnerLipIndices.slice(1, -1));
    const lowerOnly = new Set(mesh.lowerInnerLipIndices.slice(1, -1));
    for (let i = 0; i < mesh.skinIndices.length; i += 3) {
      const tri = [mesh.skinIndices[i], mesh.skinIndices[i + 1], mesh.skinIndices[i + 2]];
      const hasUpper = tri.some((v) => upperOnly.has(v));
      const hasLower = tri.some((v) => lowerOnly.has(v));
      expect(hasUpper && hasLower).toBe(false);
    }
  });

  it('exhibits natural blinking and breathing when silent, with zero lip movement', () => {
    const controller = new AvatarMotionController();
    let maxBlink = 0;
    let minBreath = 1;
    let maxBreath = -1;

    // Step 8 seconds at 60fps with strictly silent audio
    for (let frame = 0; frame < 480; frame++) {
      const pose = controller.step(1 / 60, 'idle', SILENT_LIP_SYNC, false);
      expect(pose.jawOpen).toBe(0);
      expect(pose.lipStretch).toBe(0);
      expect(pose.lipRound).toBe(0);
      expect(pose.sibilance).toBe(0);
      if (pose.blink > maxBlink) maxBlink = pose.blink;
      if (pose.breath < minBreath) minBreath = pose.breath;
      if (pose.breath > maxBreath) maxBreath = pose.breath;
    }

    expect(maxBlink).toBeGreaterThan(0.8);
    expect(maxBreath - minBreath).toBeGreaterThan(1.4);
  });

  it('parts upper and lower inner lips cleanly when real audio jawOpen increases', () => {
    const rig = buildCalibratedFallbackRig(fakePortraitImage());
    const mesh = buildAvatarMesh(rig);

    const restPos = new Float32Array(mesh.vertices.length * 2);
    const speakPos = new Float32Array(mesh.vertices.length * 2);

    computeDeformedPositions(mesh, NEUTRAL_POSE, restPos);

    const speakingAudio: AudioLipSyncMetrics = {
      rms: 0.16,
      jawOpen: 0.75,
      lipStretch: 0.25,
      lipRound: 0.1,
      sibilance: 0,
      vocalEmphasis: 0.5,
      isAudioActive: true,
      syncLatencyMs: 18,
      bands: { vowelLow: 0.8, formantMid: 0.4, sibilantHigh: 0.1 },
    };

    const controller = new AvatarMotionController();
    const speakPose = controller.step(0.016, 'speaking', speakingAudio, false);
    computeDeformedPositions(mesh, speakPose, speakPos);

    const midUpperIdx = mesh.upperInnerLipIndices[Math.floor(mesh.upperInnerLipIndices.length / 2)];
    const midLowerIdx = mesh.lowerInnerLipIndices[Math.floor(mesh.lowerInnerLipIndices.length / 2)];

    const restGap = restPos[midLowerIdx * 2 + 1] - restPos[midUpperIdx * 2 + 1];
    const speakGap = speakPos[midLowerIdx * 2 + 1] - speakPos[midUpperIdx * 2 + 1];

    expect(speakGap - restGap).toBeGreaterThan(0.035);
  });
});
