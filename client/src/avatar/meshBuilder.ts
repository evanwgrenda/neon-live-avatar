import Delaunator from 'delaunator';
import type { FacialRig, Point2D } from './faceLandmarker';

export interface RigVertex {
  /** Base texture U coordinate in [0..1] */
  u: number;
  /** Base texture V coordinate in [0..1] */
  v: number;
  /** Rigid head-sway influence (1 on head, smoothly 0 at collar/outer frame) */
  headWeight: number;
  /** Subtle breathing motion weight on torso/shoulders */
  breathWeight: number;
  /** Anatomical jaw + lower-lip downward coupling (0..1) */
  jawWeight: number;
  /** Lower lip pure opening weight for curved lip shaping */
  lowerLipWeight: number;
  /** Upper lip lift weight (0..1) */
  upperLipWeight: number;
  /** Signed horizontal mouth-side weight (-1 left corner .. +1 right corner) */
  mouthSideWeight: number;
  /** Vertical lip spread modulation weight */
  lipArchWeight: number;
  /** Left upper eyelid blink weight (0..1) + target closure delta */
  leftLidWeight: number;
  leftLidDx: number;
  leftLidDy: number;
  /** Right upper eyelid blink weight (0..1) + target closure delta */
  rightLidWeight: number;
  rightLidDx: number;
  rightLidDy: number;
  /** Eyebrow lift weight for vocal emphasis / attentive curiosity */
  browWeight: number;
  /** Cheek follow coupling during wide speech/smile */
  cheekWeight: number;
}

export interface AvatarMesh {
  vertices: RigVertex[];
  /** Triangle vertex indices for the photo skin mesh (with mouth interior split cleanly open) */
  skinIndices: Uint16Array;
  /** Ordered vertex indices for the upper inner lip edge (left -> right) */
  upperInnerLipIndices: number[];
  /** Ordered vertex indices for the lower inner lip edge (left -> right) */
  lowerInnerLipIndices: number[];
  /** Ordered vertex indices for upper eyelid lash-crease subtle shading */
  leftUpperLidIndices: number[];
  rightUpperLidIndices: number[];
  /** Reference rig */
  rig: FacialRig;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

function pointInPolygon(px: number, py: number, poly: Point2D[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x;
    const yi = poly[i].y;
    const xj = poly[j].x;
    const yj = poly[j].y;
    const intersect =
      yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

interface BuilderPoint {
  u: number;
  v: number;
  triX: number;
  triY: number;
  vertex: RigVertex;
}

function createEmptyVertex(u: number, v: number): RigVertex {
  return {
    u,
    v,
    headWeight: 0,
    breathWeight: 0,
    jawWeight: 0,
    lowerLipWeight: 0,
    upperLipWeight: 0,
    mouthSideWeight: 0,
    lipArchWeight: 0,
    leftLidWeight: 0,
    leftLidDx: 0,
    leftLidDy: 0,
    rightLidWeight: 0,
    rightLidDx: 0,
    rightLidDy: 0,
    browWeight: 0,
    cheekWeight: 0,
  };
}

/**
 * Computes organic head-sway and shoulder-breathing weights for any normalized point (u, v).
 */
function computeBodyWeights(u: number, v: number, rig: FacialRig): {
  headWeight: number;
  breathWeight: number;
} {
  const chinY = rig.jawContour[Math.floor(rig.jawContour.length / 2)].y;
  const dx = (u - rig.faceCenter.x) / (rig.faceWidth * 0.92);
  const dy = (v - (rig.faceCenter.y - rig.faceHeight * 0.08)) / (rig.faceHeight * 0.88);
  const headDist = Math.hypot(dx, dy);

  // Full rigid sway across face + hair, feathering cleanly to 0 at collar & frame border
  const borderFade =
    smoothstep(0.02, 0.14, u) *
    smoothstep(0.02, 0.14, 1 - u) *
    smoothstep(0.02, 0.14, v) *
    smoothstep(0.02, 0.18, 1 - v);

  const collarFade = 1 - smoothstep(chinY + rig.faceHeight * 0.04, chinY + rig.faceHeight * 0.34, v);
  const radialFade = 1 - smoothstep(0.75, 1.42, headDist);
  const headWeight = clamp01(radialFade * collarFade * borderFade);

  // Subtle torso breathing below the chin/neck, pinned at bottom/sides
  const belowNeck = smoothstep(chinY + rig.faceHeight * 0.08, chinY + rig.faceHeight * 0.38, v);
  const torsoHoriz = 1 - smoothstep(0.28, 0.5, Math.abs(u - rig.faceCenter.x));
  const breathWeight = clamp01(belowNeck * torsoHoriz * borderFade);

  return { headWeight, breathWeight };
}

/**
 * Builds a watertight 2D triangulated photo mesh aligned to detected facial features,
 * with a clean lip-seam split revealing a recessed inner mouth cavity when speaking.
 */
export function buildAvatarMesh(rig: FacialRig): AvatarMesh {
  const points: BuilderPoint[] = [];

  const addPoint = (
    u: number,
    v: number,
    overrides: Partial<RigVertex>,
    triOffsetX = 0,
    triOffsetY = 0,
  ): number => {
    const cu = clamp01(u);
    const cv = clamp01(v);
    const body = computeBodyWeights(cu, cv, rig);
    const vertex: RigVertex = {
      ...createEmptyVertex(cu, cv),
      headWeight: body.headWeight,
      breathWeight: body.breathWeight,
      ...overrides,
    };
    points.push({
      u: cu,
      v: cv,
      triX: clamp01(cu + triOffsetX),
      triY: clamp01(cv + triOffsetY),
      vertex,
    });
    return points.length - 1;
  };

  // 1. Mouth inner lip contour (split cleanly along seam in triangulation space)
  // Corners are shared between upper & lower inner lip.
  const seamGap = Math.max(0.0028, rig.faceHeight * 0.007);
  const upperInnerLipIndices: number[] = [];
  const lowerInnerLipIndices: number[] = [];

  const innerLen = rig.upperInnerLip.length;
  const leftInnerCorner = rig.upperInnerLip[0];
  const rightInnerCorner = rig.upperInnerLip[innerLen - 1];

  const leftInnerIdx = addPoint(leftInnerCorner.x, leftInnerCorner.y, {
    jawWeight: 0.08,
    lowerLipWeight: 0.05,
    upperLipWeight: 0.05,
    mouthSideWeight: -1.0,
    headWeight: 1.0,
  });

  const rightInnerIdx = addPoint(rightInnerCorner.x, rightInnerCorner.y, {
    jawWeight: 0.08,
    lowerLipWeight: 0.05,
    upperLipWeight: 0.05,
    mouthSideWeight: 1.0,
    headWeight: 1.0,
  });

  upperInnerLipIndices.push(leftInnerIdx);
  lowerInnerLipIndices.push(leftInnerIdx);

  for (let i = 1; i < innerLen - 1; i++) {
    const t = i / (innerLen - 1);
    const bell = Math.pow(Math.sin(t * Math.PI), 0.85);
    const side = t * 2 - 1;

    const up = rig.upperInnerLip[i];
    const lo = rig.lowerInnerLip[i];
    const midY = (up.y + lo.y) * 0.5;
    const upTriY = Math.min(up.y, midY - seamGap * bell);
    const loTriY = Math.max(lo.y, midY + seamGap * bell);

    const uIdx = addPoint(
      up.x,
      up.y,
      {
        upperLipWeight: bell,
        lipArchWeight: bell,
        mouthSideWeight: side * 0.85,
        headWeight: 1.0,
      },
      0,
      upTriY - up.y,
    );
    upperInnerLipIndices.push(uIdx);

    const lIdx = addPoint(
      lo.x,
      lo.y,
      {
        jawWeight: 0.92 * bell,
        lowerLipWeight: bell,
        lipArchWeight: -bell,
        mouthSideWeight: side * 0.85,
        headWeight: 1.0,
      },
      0,
      loTriY - lo.y,
    );
    lowerInnerLipIndices.push(lIdx);
  }

  upperInnerLipIndices.push(rightInnerIdx);
  lowerInnerLipIndices.push(rightInnerIdx);

  // 2. Mouth outer lip contour (corners shared between upper & lower outer lip)
  const outerLen = rig.upperOuterLip.length;
  const leftOuterCorner = rig.upperOuterLip[0];
  const rightOuterCorner = rig.upperOuterLip[outerLen - 1];

  addPoint(leftOuterCorner.x, leftOuterCorner.y, {
    jawWeight: 0.1,
    mouthSideWeight: -1.0,
    cheekWeight: 0.25,
    headWeight: 1.0,
  });
  addPoint(rightOuterCorner.x, rightOuterCorner.y, {
    jawWeight: 0.1,
    mouthSideWeight: 1.0,
    cheekWeight: 0.25,
    headWeight: 1.0,
  });

  for (let i = 1; i < outerLen - 1; i++) {
    const t = i / (outerLen - 1);
    const bell = Math.pow(Math.sin(t * Math.PI), 0.9);
    const side = t * 2 - 1;

    const uo = rig.upperOuterLip[i];
    const lo = rig.lowerOuterLip[i];

    // Push triangulation coordinates slightly clear of inner lip if photo lips are thin
    addPoint(
      uo.x,
      uo.y,
      {
        upperLipWeight: bell * 0.72,
        lipArchWeight: bell * 0.65,
        mouthSideWeight: side * 0.78,
        headWeight: 1.0,
      },
      0,
      -seamGap * 0.45 * bell,
    );

    addPoint(
      lo.x,
      lo.y,
      {
        jawWeight: 0.88 * bell,
        lowerLipWeight: bell * 0.78,
        lipArchWeight: -bell * 0.65,
        mouthSideWeight: side * 0.78,
        headWeight: 1.0,
      },
      0,
      seamGap * 0.45 * bell,
    );
  }

  // 3. Eyes (left & right upper/lower eyelids + lid-crease skin strip above each eye)
  const buildEye = (
    upper: Point2D[],
    lower: Point2D[],
    brow: Point2D[],
    isLeft: boolean,
  ): number[] => {
    const upperIndices: number[] = [];
    const len = Math.min(upper.length, lower.length);

    const outerCornerIdx = addPoint(upper[0].x, upper[0].y, { headWeight: 1.0 });
    const innerCornerIdx = addPoint(upper[len - 1].x, upper[len - 1].y, { headWeight: 1.0 });
    upperIndices.push(outerCornerIdx);

    for (let i = 1; i < len - 1; i++) {
      const up = upper[i];
      const lo = lower[i];
      const t = i / (len - 1);
      const bell = Math.sin(t * Math.PI);

      // Move upper eyelid vertex down toward lower eyelid on blink (96% max prevents triangle flip)
      const dx = (lo.x - up.x) * 0.94;
      const dy = (lo.y - up.y) * 0.94;

      const uIdx = addPoint(
        up.x,
        up.y,
        isLeft
          ? {
              leftLidWeight: 1.0,
              leftLidDx: dx,
              leftLidDy: dy,
              headWeight: 1.0,
            }
          : {
              rightLidWeight: 1.0,
              rightLidDx: dx,
              rightLidDy: dy,
              headWeight: 1.0,
            },
      );
      upperIndices.push(uIdx);

      // Lower eyelid stays anchored (very slight upward squint ~6% when blinking)
      addPoint(
        lo.x,
        lo.y,
        isLeft
          ? {
              leftLidWeight: 0.08,
              leftLidDx: -dx * 0.08,
              leftLidDy: -dy * 0.08,
              headWeight: 1.0,
            }
          : {
              rightLidWeight: 0.08,
              rightLidDx: -dx * 0.08,
              rightLidDy: -dy * 0.08,
              headWeight: 1.0,
            },
      );

      // Upper eyelid skin fold halfway to brow follows blink smoothly
      if (i % 2 === 0 && brow.length > 0) {
        const browIdx = Math.min(brow.length - 1, Math.round(t * (brow.length - 1)));
        const bp = brow[browIdx];
        const foldX = up.x * 0.58 + bp.x * 0.42;
        const foldY = up.y * 0.58 + bp.y * 0.42;
        addPoint(
          foldX,
          foldY,
          isLeft
            ? {
                leftLidWeight: 0.34 * bell,
                leftLidDx: dx,
                leftLidDy: dy,
                browWeight: 0.32 * bell,
                headWeight: 1.0,
              }
            : {
                rightLidWeight: 0.34 * bell,
                rightLidDx: dx,
                rightLidDy: dy,
                browWeight: 0.32 * bell,
                headWeight: 1.0,
              },
        );
      }
    }

    upperIndices.push(innerCornerIdx);
    return upperIndices;
  };

  const leftUpperLidIndices = buildEye(rig.leftEyeUpper, rig.leftEyeLower, rig.leftBrow, true);
  const rightUpperLidIndices = buildEye(rig.rightEyeUpper, rig.rightEyeLower, rig.rightBrow, false);

  // 4. Eyebrows
  const addBrow = (brow: Point2D[]) => {
    for (let i = 0; i < brow.length; i++) {
      const t = brow.length === 1 ? 0.5 : i / (brow.length - 1);
      const lift = 0.55 + 0.45 * Math.sin(t * Math.PI);
      addPoint(brow[i].x, brow[i].y, {
        browWeight: lift,
        headWeight: 1.0,
      });
    }
  };
  addBrow(rig.leftBrow);
  addBrow(rig.rightBrow);

  // 5. Nose bridge & wings (solid center anchor — prevents rubber-face distortion!)
  for (const pt of rig.noseBridge) {
    addPoint(pt.x, pt.y, { headWeight: 1.0 });
  }
  for (const pt of rig.noseWings) {
    addPoint(pt.x, pt.y, { headWeight: 1.0, upperLipWeight: 0.08 });
  }

  // 6. Jawline & chin contour + soft chin-to-neck transition ring
  const jawLen = rig.jawContour.length;
  for (let i = 0; i < jawLen; i++) {
    const pt = rig.jawContour[i];
    const t = i / (jawLen - 1);
    const centerBell = Math.pow(Math.sin(t * Math.PI), 1.35);
    addPoint(pt.x, pt.y, {
      jawWeight: centerBell * 0.72,
      headWeight: 0.94,
    });

    // Add a soft neck transition vertex below the lower jaw so neck skin stretches cleanly
    if (i >= 4 && i <= jawLen - 5 && i % 2 === 0) {
      const drop = rig.faceHeight * 0.14;
      addPoint(pt.x, Math.min(0.96, pt.y + drop), {
        jawWeight: centerBell * 0.22,
        headWeight: 0.32,
      });
    }
  }

  // 7. Cheeks & forehead arc
  for (const pt of rig.cheeks) {
    const side = pt.x < rig.mouthCenter.x ? -1 : 1;
    const lowerFactor = smoothstep(rig.faceCenter.y, rig.mouthCenter.y + rig.faceHeight * 0.15, pt.y);
    addPoint(pt.x, pt.y, {
      jawWeight: lowerFactor * 0.24,
      mouthSideWeight: side * lowerFactor * 0.18,
      cheekWeight: 0.65,
      headWeight: 1.0,
    });
  }

  for (const pt of rig.foreheadArc) {
    addPoint(pt.x, pt.y, {
      browWeight: 0.14,
      headWeight: 0.96,
    });
  }

  // 8. Surrounding portrait grid (outer frame pinned cleanly + smooth interpolation across hair/shoulders)
  const gridCols = 9;
  const gridRows = 9;
  const featureCount = points.length;
  const minClearance = Math.min(rig.faceWidth, rig.faceHeight) * 0.11;

  for (let gy = 0; gy <= gridRows; gy++) {
    for (let gx = 0; gx <= gridCols; gx++) {
      const u = gx / gridCols;
      const v = gy / gridRows;
      const isBorder = gx === 0 || gx === gridCols || gy === 0 || gy === gridRows;

      if (!isBorder) {
        let tooClose = false;
        for (let f = 0; f < featureCount; f++) {
          const d = Math.hypot(points[f].u - u, points[f].v - v);
          if (d < minClearance) {
            tooClose = true;
            break;
          }
        }
        if (tooClose) continue;
      }

      if (isBorder) {
        addPoint(u, v, { headWeight: 0, breathWeight: 0 });
      } else {
        addPoint(u, v, {});
      }
    }
  }

  // 9. Run Delaunay triangulation in the slightly-parted triangulation space
  const flatCoords = new Float64Array(points.length * 2);
  for (let i = 0; i < points.length; i++) {
    flatCoords[i * 2] = points[i].triX;
    flatCoords[i * 2 + 1] = points[i].triY;
  }

  const delaunay = new Delaunator(flatCoords);
  const rawTris = delaunay.triangles;

  // Build exact inner-mouth hole polygon in triangulation space
  const mouthHolePoly: Point2D[] = [];
  for (const idx of upperInnerLipIndices) {
    mouthHolePoly.push({ x: points[idx].triX, y: points[idx].triY });
  }
  for (let i = lowerInnerLipIndices.length - 2; i >= 1; i--) {
    const idx = lowerInnerLipIndices[i];
    mouthHolePoly.push({ x: points[idx].triX, y: points[idx].triY });
  }

  const innerLipSet = new Set<number>([...upperInnerLipIndices, ...lowerInnerLipIndices]);
  const upperOnlySet = new Set<number>(upperInnerLipIndices.slice(1, -1));
  const lowerOnlySet = new Set<number>(lowerInnerLipIndices.slice(1, -1));

  const keptTriangles: number[] = [];

  for (let i = 0; i < rawTris.length; i += 3) {
    const a = rawTris[i];
    const b = rawTris[i + 1];
    const c = rawTris[i + 2];

    // Drop any triangle bridging strictly from upper inner lip to lower inner lip across the seam
    const hasUpper = upperOnlySet.has(a) || upperOnlySet.has(b) || upperOnlySet.has(c);
    const hasLower = lowerOnlySet.has(a) || lowerOnlySet.has(b) || lowerOnlySet.has(c);
    if (hasUpper && hasLower) {
      continue;
    }

    // Drop any triangle whose centroid lies strictly inside the inner mouth cavity polygon
    const cx = (points[a].triX + points[b].triX + points[c].triX) / 3;
    const cy = (points[a].triY + points[b].triY + points[c].triY) / 3;
    if (pointInPolygon(cx, cy, mouthHolePoly)) {
      continue;
    }

    // Also drop degenerate all-inner-lip triangles inside the opening
    if (innerLipSet.has(a) && innerLipSet.has(b) && innerLipSet.has(c)) {
      continue;
    }

    keptTriangles.push(a, b, c);
  }

  return {
    vertices: points.map((p) => p.vertex),
    skinIndices: new Uint16Array(keptTriangles),
    upperInnerLipIndices,
    lowerInnerLipIndices,
    leftUpperLidIndices,
    rightUpperLidIndices,
    rig,
  };
}
