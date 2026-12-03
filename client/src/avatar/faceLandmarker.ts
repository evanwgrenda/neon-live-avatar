import { FaceLandmarker, FilesetResolver } from '@mediapipe/tasks-vision';

export interface Point2D {
  x: number;
  y: number;
}

export interface RGBColor {
  r: number;
  g: number;
  b: number;
}

export interface FacialRig {
  source: 'mediapipe-478' | 'calibrated-fallback';
  landmarkCount: number;
  detectionMs: number;
  imageWidth: number;
  imageHeight: number;
  upperOuterLip: Point2D[];
  lowerOuterLip: Point2D[];
  upperInnerLip: Point2D[];
  lowerInnerLip: Point2D[];
  leftEyeUpper: Point2D[];
  leftEyeLower: Point2D[];
  rightEyeUpper: Point2D[];
  rightEyeLower: Point2D[];
  leftBrow: Point2D[];
  rightBrow: Point2D[];
  noseBridge: Point2D[];
  noseWings: Point2D[];
  jawContour: Point2D[];
  foreheadArc: Point2D[];
  cheeks: Point2D[];
  faceCenter: Point2D;
  faceWidth: number;
  faceHeight: number;
  mouthCenter: Point2D;
  mouthWidth: number;
  neckPivot: Point2D;
  skinTone: RGBColor;
  allLandmarks: Point2D[];
}

// Canonical MediaPipe 478 Face Mesh landmark indices
const IDX_UPPER_OUTER_LIP = [61, 185, 40, 39, 37, 0, 267, 269, 270, 409, 291];
const IDX_LOWER_OUTER_LIP = [61, 146, 91, 181, 84, 17, 314, 405, 321, 375, 291];
const IDX_UPPER_INNER_LIP = [78, 191, 80, 81, 82, 13, 312, 311, 310, 415, 308];
const IDX_LOWER_INNER_LIP = [78, 95, 88, 178, 87, 14, 317, 402, 318, 324, 308];

const IDX_LEFT_EYE_UPPER = [33, 246, 161, 160, 159, 158, 157, 173, 133];
const IDX_LEFT_EYE_LOWER = [33, 7, 163, 144, 145, 153, 154, 155, 133];
const IDX_RIGHT_EYE_UPPER = [362, 398, 384, 385, 386, 387, 388, 466, 263];
const IDX_RIGHT_EYE_LOWER = [362, 382, 381, 380, 374, 373, 390, 249, 263];

const IDX_LEFT_BROW = [46, 53, 52, 65, 55];
const IDX_RIGHT_BROW = [285, 295, 282, 283, 276];

const IDX_NOSE_BRIDGE = [168, 6, 197, 195, 5, 4, 1, 2];
const IDX_NOSE_WINGS = [98, 327];

const IDX_JAW_CONTOUR = [
  234, 93, 132, 58, 172, 136, 150, 149, 176, 148, 152, 377, 400, 378, 379, 365, 397, 288, 361, 323,
  454,
];

const IDX_FOREHEAD_ARC = [
  127, 162, 21, 54, 103, 67, 109, 10, 338, 297, 332, 284, 251, 389, 356,
];

const IDX_CHEEKS = [205, 50, 123, 187, 207, 425, 280, 352, 411, 427];

const MODEL_URLS = [
  'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task',
];

const WASM_PATHS = [
  '/mediapipe/wasm',
  'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.35/wasm',
];

let landmarkerPromise: Promise<FaceLandmarker | null> | null = null;

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error(`Timed out after ${ms}ms`)), ms);
    promise
      .then((val) => {
        window.clearTimeout(timer);
        resolve(val);
      })
      .catch((err) => {
        window.clearTimeout(timer);
        reject(err);
      });
  });
}

async function getLandmarker(): Promise<FaceLandmarker | null> {
  if (!landmarkerPromise) {
    landmarkerPromise = (async () => {
      for (const wasmRoot of WASM_PATHS) {
        try {
          const fileset = await withTimeout(FilesetResolver.forVisionTasks(wasmRoot), 5000);
          for (const modelUrl of MODEL_URLS) {
            for (const delegate of ['GPU', 'CPU'] as const) {
              try {
                const instance = await withTimeout(
                  FaceLandmarker.createFromOptions(fileset, {
                    baseOptions: {
                      modelAssetPath: modelUrl,
                      delegate,
                    },
                    runningMode: 'IMAGE',
                    numFaces: 1,
                    minFaceDetectionConfidence: 0.35,
                    minFacePresenceConfidence: 0.35,
                    outputFaceBlendshapes: false,
                    outputFacialTransformationMatrixes: false,
                  }),
                  7000,
                );
                return instance;
              } catch {
                // Try CPU delegate or next source
              }
            }
          }
        } catch {
          // Try next WASM path
        }
      }
      return null;
    })();
  }
  return landmarkerPromise;
}

function pickPoints(landmarks: Point2D[], indices: number[]): Point2D[] {
  return indices.map((idx) => {
    const p = landmarks[idx];
    return p ? { x: p.x, y: p.y } : { x: 0.5, y: 0.5 };
  });
}

function avgPoint(points: Point2D[]): Point2D {
  if (points.length === 0) return { x: 0.5, y: 0.5 };
  let x = 0;
  let y = 0;
  for (const p of points) {
    x += p.x;
    y += p.y;
  }
  return { x: x / points.length, y: y / points.length };
}

function sampleCheekSkinTone(
  image: HTMLImageElement,
  cheekPoints: Point2D[],
): RGBColor {
  const fallback: RGBColor = { r: 214, g: 162, b: 136 };
  try {
    const canvas = document.createElement('canvas');
    const size = 128;
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return fallback;
    ctx.drawImage(image, 0, 0, size, size);

    let r = 0;
    let g = 0;
    let b = 0;
    let count = 0;
    for (const pt of cheekPoints) {
      const px = Math.min(size - 2, Math.max(1, Math.round(pt.x * size)));
      const py = Math.min(size - 2, Math.max(1, Math.round(pt.y * size)));
      const data = ctx.getImageData(px - 1, py - 1, 3, 3).data;
      for (let i = 0; i < data.length; i += 4) {
        r += data[i];
        g += data[i + 1];
        b += data[i + 2];
        count++;
      }
    }
    if (count === 0) return fallback;
    return {
      r: Math.round(r / count),
      g: Math.round(g / count),
      b: Math.round(b / count),
    };
  } catch {
    return fallback;
  }
}

function buildRigFromPoints(
  landmarks: Point2D[],
  image: HTMLImageElement,
  source: 'mediapipe-478' | 'calibrated-fallback',
  detectionMs: number,
): FacialRig {
  const upperOuterLip = pickPoints(landmarks, IDX_UPPER_OUTER_LIP);
  const lowerOuterLip = pickPoints(landmarks, IDX_LOWER_OUTER_LIP);
  const upperInnerLip = pickPoints(landmarks, IDX_UPPER_INNER_LIP);
  const lowerInnerLip = pickPoints(landmarks, IDX_LOWER_INNER_LIP);

  const leftEyeUpper = pickPoints(landmarks, IDX_LEFT_EYE_UPPER);
  const leftEyeLower = pickPoints(landmarks, IDX_LEFT_EYE_LOWER);
  const rightEyeUpper = pickPoints(landmarks, IDX_RIGHT_EYE_UPPER);
  const rightEyeLower = pickPoints(landmarks, IDX_RIGHT_EYE_LOWER);

  const leftBrow = pickPoints(landmarks, IDX_LEFT_BROW);
  const rightBrow = pickPoints(landmarks, IDX_RIGHT_BROW);

  const noseBridge = pickPoints(landmarks, IDX_NOSE_BRIDGE);
  const noseWings = pickPoints(landmarks, IDX_NOSE_WINGS);
  const jawContour = pickPoints(landmarks, IDX_JAW_CONTOUR);
  const foreheadArc = pickPoints(landmarks, IDX_FOREHEAD_ARC);
  const cheeks = pickPoints(landmarks, IDX_CHEEKS);

  const leftEar = jawContour[0];
  const rightEar = jawContour[jawContour.length - 1];
  const chin = jawContour[Math.floor(jawContour.length / 2)];
  const topForehead = foreheadArc[Math.floor(foreheadArc.length / 2)];

  const faceWidth = Math.max(0.14, Math.hypot(rightEar.x - leftEar.x, rightEar.y - leftEar.y));
  const faceHeight = Math.max(0.18, Math.hypot(chin.x - topForehead.x, chin.y - topForehead.y));
  const faceCenter = avgPoint([leftEar, rightEar, topForehead, chin]);

  const mouthLeft = upperOuterLip[0];
  const mouthRight = upperOuterLip[upperOuterLip.length - 1];
  const mouthWidth = Math.max(0.06, Math.hypot(mouthRight.x - mouthLeft.x, mouthRight.y - mouthLeft.y));
  const mouthCenter = avgPoint([...upperInnerLip, ...lowerInnerLip]);

  const neckPivot: Point2D = {
    x: chin.x,
    y: Math.min(0.95, chin.y + faceHeight * 0.24),
  };

  const skinTone = sampleCheekSkinTone(image, cheeks);

  return {
    source,
    landmarkCount: landmarks.length,
    detectionMs: Math.round(detectionMs),
    imageWidth: image.naturalWidth || image.width || 765,
    imageHeight: image.naturalHeight || image.height || 765,
    upperOuterLip,
    lowerOuterLip,
    upperInnerLip,
    lowerInnerLip,
    leftEyeUpper,
    leftEyeLower,
    rightEyeUpper,
    rightEyeLower,
    leftBrow,
    rightBrow,
    noseBridge,
    noseWings,
    jawContour,
    foreheadArc,
    cheeks,
    faceCenter,
    faceWidth,
    faceHeight,
    mouthCenter,
    mouthWidth,
    neckPivot,
    skinTone,
    allLandmarks: landmarks,
  };
}

/**
 * Generates an anatomically proportioned fallback rig calibrated to centered studio portraits
 * (including Evan's default 765x765 headshot) when MediaPipe WASM/CDN is unavailable offline.
 */
export function buildCalibratedFallbackRig(
  image: HTMLImageElement,
  detectionMs = 0,
): FacialRig {
  const mkArc = (
    cx: number,
    cy: number,
    rx: number,
    ry: number,
    count: number,
    startAngle: number,
    endAngle: number,
  ): Point2D[] => {
    const pts: Point2D[] = [];
    for (let i = 0; i < count; i++) {
      const t = count === 1 ? 0.5 : i / (count - 1);
      const a = startAngle + (endAngle - startAngle) * t;
      pts.push({
        x: cx + Math.cos(a) * rx,
        y: cy + Math.sin(a) * ry,
      });
    }
    return pts;
  };

  const makeLip = (
    cx: number,
    cy: number,
    halfW: number,
    archH: number,
    count: number,
    cupidsBow = false,
  ): Point2D[] => {
    const pts: Point2D[] = [];
    for (let i = 0; i < count; i++) {
      const t = i / (count - 1);
      const u = t * 2 - 1; // -1..1
      const env = Math.cos((u * Math.PI) / 2);
      let yOffset = archH * Math.pow(Math.max(0, env), 0.85);
      if (cupidsBow) {
        yOffset += Math.abs(u) < 0.25 ? -archH * 0.16 * (1 - Math.abs(u) / 0.25) : 0;
      }
      pts.push({
        x: cx + u * halfW,
        y: cy + yOffset,
      });
    }
    return pts;
  };

  // Portrait geometry calibrated for centered headshots
  const mouthCx = 0.506;
  const mouthCy = 0.514;
  const mouthHalfW = 0.064;

  const upperOuterLip = makeLip(mouthCx, mouthCy, mouthHalfW, -0.015, 11, true);
  const lowerOuterLip = makeLip(mouthCx, mouthCy, mouthHalfW, 0.020, 11, false);
  const upperInnerLip = makeLip(mouthCx, mouthCy, mouthHalfW * 0.88, -0.002, 11, false);
  const lowerInnerLip = makeLip(mouthCx, mouthCy, mouthHalfW * 0.88, 0.003, 11, false);

  const leftEyeUpper = mkArc(0.432, 0.358, 0.036, 0.014, 9, Math.PI, 2 * Math.PI);
  const leftEyeLower = mkArc(0.432, 0.358, 0.036, 0.011, 9, Math.PI, 0);
  const rightEyeUpper = mkArc(0.568, 0.356, 0.036, 0.014, 9, Math.PI, 2 * Math.PI);
  const rightEyeLower = mkArc(0.568, 0.356, 0.036, 0.011, 9, Math.PI, 0);

  const leftBrow = mkArc(0.430, 0.326, 0.044, 0.010, 5, Math.PI * 1.1, Math.PI * 1.9);
  const rightBrow = mkArc(0.570, 0.324, 0.044, 0.010, 5, Math.PI * 1.1, Math.PI * 1.9);

  const noseBridge: Point2D[] = [
    { x: 0.500, y: 0.348 },
    { x: 0.500, y: 0.365 },
    { x: 0.501, y: 0.384 },
    { x: 0.501, y: 0.402 },
    { x: 0.502, y: 0.420 },
    { x: 0.502, y: 0.438 },
    { x: 0.502, y: 0.452 },
    { x: 0.503, y: 0.464 },
  ];
  const noseWings: Point2D[] = [
    { x: 0.468, y: 0.448 },
    { x: 0.538, y: 0.446 },
  ];

  const jawContour = mkArc(0.506, 0.435, 0.162, 0.210, 21, Math.PI, 0);
  const foreheadArc = mkArc(0.504, 0.355, 0.160, 0.175, 15, Math.PI, 2 * Math.PI);
  const cheeks: Point2D[] = [
    { x: 0.422, y: 0.448 },
    { x: 0.398, y: 0.432 },
    { x: 0.378, y: 0.428 },
    { x: 0.402, y: 0.492 },
    { x: 0.428, y: 0.520 },
    { x: 0.588, y: 0.446 },
    { x: 0.610, y: 0.430 },
    { x: 0.630, y: 0.426 },
    { x: 0.606, y: 0.490 },
    { x: 0.582, y: 0.518 },
  ];

  const allLandmarks = [
    ...upperOuterLip,
    ...lowerOuterLip,
    ...upperInnerLip,
    ...lowerInnerLip,
    ...leftEyeUpper,
    ...leftEyeLower,
    ...rightEyeUpper,
    ...rightEyeLower,
    ...leftBrow,
    ...rightBrow,
    ...noseBridge,
    ...noseWings,
    ...jawContour,
    ...foreheadArc,
    ...cheeks,
  ];

  const skinTone = sampleCheekSkinTone(image, cheeks);

  return {
    source: 'calibrated-fallback',
    landmarkCount: allLandmarks.length,
    detectionMs: Math.round(detectionMs),
    imageWidth: image.naturalWidth || image.width || 765,
    imageHeight: image.naturalHeight || image.height || 765,
    upperOuterLip,
    lowerOuterLip,
    upperInnerLip,
    lowerInnerLip,
    leftEyeUpper,
    leftEyeLower,
    rightEyeUpper,
    rightEyeLower,
    leftBrow,
    rightBrow,
    noseBridge,
    noseWings,
    jawContour,
    foreheadArc,
    cheeks,
    faceCenter: { x: 0.505, y: 0.412 },
    faceWidth: 0.324,
    faceHeight: 0.462,
    mouthCenter: { x: mouthCx, y: mouthCy },
    mouthWidth: mouthHalfW * 2,
    neckPivot: { x: 0.510, y: 0.72 },
    skinTone,
    allLandmarks,
  };
}

/**
 * Runs MediaPipe Face Landmarker on a loaded portrait image, with graceful
 * calibrated fallback if WASM/model download fails offline or no face is detected.
 */
export async function detectFacialRig(image: HTMLImageElement): Promise<FacialRig> {
  const t0 = performance.now();
  try {
    const landmarker = await getLandmarker();
    if (landmarker) {
      const result = landmarker.detect(image);
      const face = result.faceLandmarks?.[0];
      if (face && face.length >= 468) {
        const pts: Point2D[] = face.map((lm) => ({ x: lm.x, y: lm.y }));
        return buildRigFromPoints(pts, image, 'mediapipe-478', performance.now() - t0);
      }
    }
  } catch (err) {
    console.warn('[FaceLandmarker] Falling back to calibrated portrait rig:', err);
  }
  return buildCalibratedFallbackRig(image, performance.now() - t0);
}
