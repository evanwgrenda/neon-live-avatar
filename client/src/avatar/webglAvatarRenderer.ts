import type { AvatarMesh } from './meshBuilder';
import { computeDeformedPositions, type AvatarPose } from './motionController';

interface FrameTransform {
  scaleX: number;
  scaleY: number;
  offsetX: number;
  offsetY: number;
}

const PHOTO_VERT_SRC = `#version 300 es
precision highp float;

in vec2 aPos;
in vec2 aUv;

uniform vec2 uScale;
uniform vec2 uOffset;

out vec2 vUv;
out vec2 vScreen;

void main() {
  vec2 framed = (aPos - uOffset) * uScale + vec2(0.5, 0.5);
  vUv = aUv;
  vScreen = framed;
  vec2 clip = vec2(framed.x * 2.0 - 1.0, 1.0 - framed.y * 2.0);
  gl_Position = vec4(clip, 0.0, 1.0);
}
`;

const PHOTO_FRAG_SRC = `#version 300 es
precision highp float;

in vec2 vUv;
in vec2 vScreen;

uniform sampler2D uPhoto;
uniform float uHaloGlow;

out vec4 outColor;

void main() {
  vec4 tex = texture(uPhoto, vUv);
  vec3 color = tex.rgb;

  // Keep center portrait 100% true to the actual photograph; gently blend outer rim
  // into the warm pitch-black chamber so studio backgrounds integrate cleanly.
  vec2 delta = (vScreen - vec2(0.5, 0.48)) * vec2(1.06, 1.02);
  float dist = length(delta) * 2.0;

  float vignette = smoothstep(0.66, 1.12, dist);
  vec3 voidWarm = vec3(0.027, 0.012, 0.004);
  color = mix(color, voidWarm, vignette * 0.72);

  // Subtle incandescent amber rim kiss responding to live voice RMS
  float rim = smoothstep(0.76, 1.0, dist) * (1.0 - smoothstep(0.98, 1.16, dist));
  vec3 amberLight = vec3(1.0, 0.478, 0.102);
  color += amberLight * rim * uHaloGlow * 0.18;

  outColor = vec4(color, 1.0);
}
`;

const CAVITY_VERT_SRC = `#version 300 es
precision highp float;

in vec2 aPos;
in vec2 aLocal;

uniform vec2 uScale;
uniform vec2 uOffset;

out vec2 vLocal;

void main() {
  vec2 framed = (aPos - uOffset) * uScale + vec2(0.5, 0.5);
  vLocal = aLocal;
  vec2 clip = vec2(framed.x * 2.0 - 1.0, 1.0 - framed.y * 2.0);
  gl_Position = vec4(clip, 0.0, 1.0);
}
`;

const CAVITY_FRAG_SRC = `#version 300 es
precision highp float;

in vec2 vLocal;

uniform vec3 uSkinTone;
uniform float uJawOpen;

out vec4 outColor;

void main() {
  // vLocal.x in [0..1] left->right along mouth; vLocal.y in [0..1] upper lip -> lower lip
  float centerX = 1.0 - abs(vLocal.x * 2.0 - 1.0);
  float depth = smoothstep(0.0, 0.45, centerX);

  // Lighting-matched oral cavity base shadow derived from photo cheek luminance
  float skinLum = dot(uSkinTone, vec3(0.299, 0.587, 0.114));
  float lightScale = clamp(skinLum * 1.15, 0.45, 1.15);

  vec3 deepBack = vec3(0.09, 0.032, 0.028) * lightScale;
  vec3 innerWall = vec3(0.24, 0.088, 0.075) * lightScale;
  vec3 color = mix(deepBack, innerWall, depth * 0.42);

  // Subtle shadowed upper teeth hint calibrated to photo lighting (never bright white)
  float teethX = smoothstep(0.14, 0.34, vLocal.x) * (1.0 - smoothstep(0.66, 0.86, vLocal.x));
  float teethY = smoothstep(0.08, 0.22, vLocal.y) * (1.0 - smoothstep(0.36, 0.50, vLocal.y));
  float teethVis = teethX * teethY * smoothstep(0.14, 0.48, uJawOpen) * 0.58;
  vec3 warmIvory = mix(vec3(0.74, 0.67, 0.60), uSkinTone * 1.08, 0.28) * lightScale;
  color = mix(color, warmIvory, teethVis);

  // Subtle warm tongue shading near bottom of oral cavity
  float tongueX = smoothstep(0.18, 0.45, vLocal.x) * (1.0 - smoothstep(0.55, 0.82, vLocal.x));
  float tongueY = smoothstep(0.58, 0.94, vLocal.y);
  vec3 tongueTone = vec3(0.39, 0.15, 0.13) * lightScale;
  color = mix(color, tongueTone, tongueX * tongueY * smoothstep(0.22, 0.65, uJawOpen) * 0.65);

  // Soft cast shadow immediately under the upper lip edge for realistic depth
  float upperShadow = 1.0 - smoothstep(0.0, 0.26, vLocal.y);
  color *= (1.0 - upperShadow * 0.62);

  // Darken mouth corners naturally
  color *= (0.45 + 0.55 * depth);

  outColor = vec4(color, 1.0);
}
`;

function compileShader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error('Unable to create WebGL2 shader');
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(shader) || 'Unknown shader compile error';
    gl.deleteShader(shader);
    throw new Error(info);
  }
  return shader;
}

function createProgram(
  gl: WebGL2RenderingContext,
  vertSrc: string,
  fragSrc: string,
): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vertSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fragSrc);
  const program = gl.createProgram();
  if (!program) throw new Error('Unable to create WebGL2 program');
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const info = gl.getProgramInfoLog(program) || 'Unknown program link error';
    gl.deleteProgram(program);
    throw new Error(info);
  }
  return program;
}

/**
 * Computes aspect-safe, face-centered portrait framing so both default square headshots
 * and arbitrary uploaded aspect ratios look crisp and balanced inside the portrait aperture.
 */
function computeFrameTransform(
  imageWidth: number,
  imageHeight: number,
  canvasWidth: number,
  canvasHeight: number,
  faceCenter: { x: number; y: number },
): FrameTransform {
  const imgAspect = imageWidth / Math.max(1, imageHeight);
  const canvasAspect = canvasWidth / Math.max(1, canvasHeight);

  let scaleX = 1;
  let scaleY = 1;
  if (imgAspect > canvasAspect) {
    scaleX = imgAspect / canvasAspect;
  } else {
    scaleY = canvasAspect / imgAspect;
  }

  // Slight zoom (1.03) gives a clean edge cushion for subtle organic head sway
  const zoom = 1.03;
  scaleX *= zoom;
  scaleY *= zoom;

  // Gently center the detected face horizontally while clamping so image edges never expose
  const maxOffsetX = Math.max(0, 0.5 - 0.5 / scaleX);
  const maxOffsetY = Math.max(0, 0.5 - 0.5 / scaleY);
  const desiredOffsetX = faceCenter.x;
  const desiredOffsetY = faceCenter.y + 0.05;

  const offsetX = Math.min(0.5 + maxOffsetX, Math.max(0.5 - maxOffsetX, desiredOffsetX));
  const offsetY = Math.min(0.5 + maxOffsetY, Math.max(0.5 - maxOffsetY, desiredOffsetY));

  return { scaleX, scaleY, offsetX, offsetY };
}

export class TalkingHeadRenderer {
  private readonly canvas: HTMLCanvasElement;
  private readonly overlayCanvas: HTMLCanvasElement | null;
  private gl: WebGL2RenderingContext | null = null;
  private ctx2d: CanvasRenderingContext2D | null = null;
  private mode: 'webgl2' | 'canvas2d' = 'webgl2';

  private photoProgram: WebGLProgram | null = null;
  private cavityProgram: WebGLProgram | null = null;
  private photoTexture: WebGLTexture | null = null;

  private posBuffer: WebGLBuffer | null = null;
  private uvBuffer: WebGLBuffer | null = null;
  private indexBuffer: WebGLBuffer | null = null;
  private photoVao: WebGLVertexArrayObject | null = null;

  private cavityPosBuffer: WebGLBuffer | null = null;
  private cavityLocalBuffer: WebGLBuffer | null = null;
  private cavityVao: WebGLVertexArrayObject | null = null;

  private mesh: AvatarMesh | null = null;
  private image: HTMLImageElement | null = null;
  private deformedPositions = new Float32Array(0);
  private cavityPositions = new Float32Array(0);
  private cavityLocals = new Float32Array(0);
  private cavityVertexCount = 0;

  private photoUniforms: {
    uScale: WebGLUniformLocation | null;
    uOffset: WebGLUniformLocation | null;
    uPhoto: WebGLUniformLocation | null;
    uHaloGlow: WebGLUniformLocation | null;
  } | null = null;

  private cavityUniforms: {
    uScale: WebGLUniformLocation | null;
    uOffset: WebGLUniformLocation | null;
    uSkinTone: WebGLUniformLocation | null;
    uJawOpen: WebGLUniformLocation | null;
  } | null = null;

  constructor(canvas: HTMLCanvasElement, overlayCanvas: HTMLCanvasElement | null = null) {
    this.canvas = canvas;
    this.overlayCanvas = overlayCanvas;
    this.initContext();
  }

  public getRenderMode(): 'webgl2' | 'canvas2d' {
    return this.mode;
  }

  private initContext(): void {
    try {
      const gl = this.canvas.getContext('webgl2', {
        alpha: false,
        antialias: true,
        powerPreference: 'high-performance',
        preserveDrawingBuffer: true,
      });

      if (gl) {
        this.gl = gl;
        this.mode = 'webgl2';
        this.initWebGLResources(gl);
        return;
      }
    } catch (err) {
      console.warn('[TalkingHeadRenderer] WebGL2 unavailable, falling back to 2D Canvas:', err);
    }

    this.mode = 'canvas2d';
    this.ctx2d = this.canvas.getContext('2d');
  }

  private initWebGLResources(gl: WebGL2RenderingContext): void {
    this.photoProgram = createProgram(gl, PHOTO_VERT_SRC, PHOTO_FRAG_SRC);
    this.cavityProgram = createProgram(gl, CAVITY_VERT_SRC, CAVITY_FRAG_SRC);

    this.photoUniforms = {
      uScale: gl.getUniformLocation(this.photoProgram, 'uScale'),
      uOffset: gl.getUniformLocation(this.photoProgram, 'uOffset'),
      uPhoto: gl.getUniformLocation(this.photoProgram, 'uPhoto'),
      uHaloGlow: gl.getUniformLocation(this.photoProgram, 'uHaloGlow'),
    };

    this.cavityUniforms = {
      uScale: gl.getUniformLocation(this.cavityProgram, 'uScale'),
      uOffset: gl.getUniformLocation(this.cavityProgram, 'uOffset'),
      uSkinTone: gl.getUniformLocation(this.cavityProgram, 'uSkinTone'),
      uJawOpen: gl.getUniformLocation(this.cavityProgram, 'uJawOpen'),
    };

    this.photoVao = gl.createVertexArray();
    this.posBuffer = gl.createBuffer();
    this.uvBuffer = gl.createBuffer();
    this.indexBuffer = gl.createBuffer();

    gl.bindVertexArray(this.photoVao);

    const aPos = gl.getAttribLocation(this.photoProgram, 'aPos');
    gl.bindBuffer(gl.ARRAY_BUFFER, this.posBuffer);
    gl.enableVertexAttribArray(aPos);
    gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);

    const aUv = gl.getAttribLocation(this.photoProgram, 'aUv');
    gl.bindBuffer(gl.ARRAY_BUFFER, this.uvBuffer);
    gl.enableVertexAttribArray(aUv);
    gl.vertexAttribPointer(aUv, 2, gl.FLOAT, false, 0, 0);

    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.indexBuffer);
    gl.bindVertexArray(null);

    this.cavityVao = gl.createVertexArray();
    this.cavityPosBuffer = gl.createBuffer();
    this.cavityLocalBuffer = gl.createBuffer();

    gl.bindVertexArray(this.cavityVao);

    const cPos = gl.getAttribLocation(this.cavityProgram, 'aPos');
    gl.bindBuffer(gl.ARRAY_BUFFER, this.cavityPosBuffer);
    gl.enableVertexAttribArray(cPos);
    gl.vertexAttribPointer(cPos, 2, gl.FLOAT, false, 0, 0);

    const cLocal = gl.getAttribLocation(this.cavityProgram, 'aLocal');
    gl.bindBuffer(gl.ARRAY_BUFFER, this.cavityLocalBuffer);
    gl.enableVertexAttribArray(cLocal);
    gl.vertexAttribPointer(cLocal, 2, gl.FLOAT, false, 0, 0);

    gl.bindVertexArray(null);

    this.photoTexture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.photoTexture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  }

  public setAvatarAsset(image: HTMLImageElement, mesh: AvatarMesh): void {
    this.image = image;
    this.mesh = mesh;
    this.deformedPositions = new Float32Array(mesh.vertices.length * 2);

    const stripPairs = Math.min(
      mesh.upperInnerLipIndices.length,
      mesh.lowerInnerLipIndices.length,
    );
    this.cavityVertexCount = stripPairs * 2;
    this.cavityPositions = new Float32Array(this.cavityVertexCount * 2);
    this.cavityLocals = new Float32Array(this.cavityVertexCount * 2);

    for (let i = 0; i < stripPairs; i++) {
      const t = stripPairs === 1 ? 0.5 : i / (stripPairs - 1);
      // Upper vertex of strip
      this.cavityLocals[i * 4] = t;
      this.cavityLocals[i * 4 + 1] = 0;
      // Lower vertex of strip
      this.cavityLocals[i * 4 + 2] = t;
      this.cavityLocals[i * 4 + 3] = 1;
    }

    if (this.gl && this.photoTexture && this.uvBuffer && this.indexBuffer && this.cavityLocalBuffer) {
      const gl = this.gl;
      gl.bindTexture(gl.TEXTURE_2D, this.photoTexture);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);

      const uvs = new Float32Array(mesh.vertices.length * 2);
      for (let i = 0; i < mesh.vertices.length; i++) {
        uvs[i * 2] = mesh.vertices[i].u;
        uvs[i * 2 + 1] = mesh.vertices[i].v;
      }

      gl.bindBuffer(gl.ARRAY_BUFFER, this.uvBuffer);
      gl.bufferData(gl.ARRAY_BUFFER, uvs, gl.STATIC_DRAW);

      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.indexBuffer);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.skinIndices, gl.STATIC_DRAW);

      gl.bindBuffer(gl.ARRAY_BUFFER, this.cavityLocalBuffer);
      gl.bufferData(gl.ARRAY_BUFFER, this.cavityLocals, gl.STATIC_DRAW);
    }
  }

  public render(pose: AvatarPose, showDiagnostics = false): void {
    const mesh = this.mesh;
    const image = this.image;
    if (!mesh || !image) return;

    // Ensure backing store matches high-DPI display size
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const displayW = Math.max(1, Math.round(this.canvas.clientWidth * dpr));
    const displayH = Math.max(1, Math.round(this.canvas.clientHeight * dpr));
    if (this.canvas.width !== displayW || this.canvas.height !== displayH) {
      this.canvas.width = displayW;
      this.canvas.height = displayH;
    }
    if (
      this.overlayCanvas &&
      (this.overlayCanvas.width !== displayW || this.overlayCanvas.height !== displayH)
    ) {
      this.overlayCanvas.width = displayW;
      this.overlayCanvas.height = displayH;
    }

    computeDeformedPositions(mesh, pose, this.deformedPositions);

    const frame = computeFrameTransform(
      mesh.rig.imageWidth,
      mesh.rig.imageHeight,
      displayW,
      displayH,
      mesh.rig.faceCenter,
    );

    if (this.mode === 'webgl2' && this.gl) {
      this.renderWebGL2(mesh, pose, frame, displayW, displayH);
    } else if (this.ctx2d) {
      this.renderCanvas2D(image, mesh, pose, frame, displayW, displayH);
    }

    this.renderOverlay(mesh, pose, frame, displayW, displayH, showDiagnostics);
  }

  private buildCavityStrip(mesh: AvatarMesh): void {
    const upper = mesh.upperInnerLipIndices;
    const lower = mesh.lowerInnerLipIndices;
    const count = Math.min(upper.length, lower.length);
    // Slight 0.0035 tuck under the lip edge guarantees zero 1px seam gap
    const pad = Math.max(0.0025, mesh.rig.faceHeight * 0.008);

    for (let i = 0; i < count; i++) {
      const ui = upper[i];
      const li = lower[i];
      const ux = this.deformedPositions[ui * 2];
      const uy = this.deformedPositions[ui * 2 + 1];
      const lx = this.deformedPositions[li * 2];
      const ly = this.deformedPositions[li * 2 + 1];

      const isCorner = i === 0 || i === count - 1;
      const vertPad = isCorner ? 0 : pad;

      this.cavityPositions[i * 4] = ux;
      this.cavityPositions[i * 4 + 1] = uy - vertPad;
      this.cavityPositions[i * 4 + 2] = lx;
      this.cavityPositions[i * 4 + 3] = ly + vertPad;
    }
  }

  private renderWebGL2(
    mesh: AvatarMesh,
    pose: AvatarPose,
    frame: FrameTransform,
    width: number,
    height: number,
  ): void {
    const gl = this.gl;
    if (!gl || !this.photoProgram || !this.cavityProgram) return;

    gl.viewport(0, 0, width, height);
    gl.clearColor(0.027, 0.012, 0.004, 1.0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.disable(gl.DEPTH_TEST);

    // Pass 1: Recessed shaded inner mouth cavity behind parted lips
    if (pose.jawOpen > 0.008 && this.cavityVertexCount >= 4 && this.cavityUniforms) {
      this.buildCavityStrip(mesh);
      gl.useProgram(this.cavityProgram);
      gl.bindVertexArray(this.cavityVao);

      gl.bindBuffer(gl.ARRAY_BUFFER, this.cavityPosBuffer);
      gl.bufferData(gl.ARRAY_BUFFER, this.cavityPositions, gl.DYNAMIC_DRAW);

      gl.uniform2f(this.cavityUniforms.uScale, frame.scaleX, frame.scaleY);
      gl.uniform2f(this.cavityUniforms.uOffset, frame.offsetX, frame.offsetY);
      gl.uniform3f(
        this.cavityUniforms.uSkinTone,
        mesh.rig.skinTone.r / 255,
        mesh.rig.skinTone.g / 255,
        mesh.rig.skinTone.b / 255,
      );
      gl.uniform1f(this.cavityUniforms.uJawOpen, pose.jawOpen);

      gl.drawArrays(gl.TRIANGLE_STRIP, 0, this.cavityVertexCount);
    }

    // Pass 2: Warped high-DPI photo mesh
    if (this.photoUniforms) {
      gl.useProgram(this.photoProgram);
      gl.bindVertexArray(this.photoVao);

      gl.bindBuffer(gl.ARRAY_BUFFER, this.posBuffer);
      gl.bufferData(gl.ARRAY_BUFFER, this.deformedPositions, gl.DYNAMIC_DRAW);

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.photoTexture);
      gl.uniform1i(this.photoUniforms.uPhoto, 0);
      gl.uniform2f(this.photoUniforms.uScale, frame.scaleX, frame.scaleY);
      gl.uniform2f(this.photoUniforms.uOffset, frame.offsetX, frame.offsetY);
      gl.uniform1f(this.photoUniforms.uHaloGlow, pose.haloGlow);

      gl.drawElements(gl.TRIANGLES, mesh.skinIndices.length, gl.UNSIGNED_SHORT, 0);
    }

    gl.bindVertexArray(null);
  }

  private renderCanvas2D(
    image: HTMLImageElement,
    mesh: AvatarMesh,
    pose: AvatarPose,
    frame: FrameTransform,
    width: number,
    height: number,
  ): void {
    const ctx = this.ctx2d;
    if (!ctx) return;

    ctx.fillStyle = '#070301';
    ctx.fillRect(0, 0, width, height);

    const toPxX = (nx: number) => ((nx - frame.offsetX) * frame.scaleX + 0.5) * width;
    const toPxY = (ny: number) => ((ny - frame.offsetY) * frame.scaleY + 0.5) * height;

    // Pass 1: Inner mouth cavity behind open lips
    if (pose.jawOpen > 0.008) {
      const upper = mesh.upperInnerLipIndices;
      const lower = mesh.lowerInnerLipIndices;
      ctx.save();
      ctx.beginPath();
      for (let i = 0; i < upper.length; i++) {
        const idx = upper[i];
        const px = toPxX(this.deformedPositions[idx * 2]);
        const py = toPxY(this.deformedPositions[idx * 2 + 1]) - 2;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      for (let i = lower.length - 1; i >= 0; i--) {
        const idx = lower[i];
        const px = toPxX(this.deformedPositions[idx * 2]);
        const py = toPxY(this.deformedPositions[idx * 2 + 1]) + 2;
        ctx.lineTo(px, py);
      }
      ctx.closePath();

      const midUp = upper[Math.floor(upper.length / 2)];
      const midLo = lower[Math.floor(lower.length / 2)];
      const grad = ctx.createLinearGradient(
        0,
        toPxY(this.deformedPositions[midUp * 2 + 1]),
        0,
        toPxY(this.deformedPositions[midLo * 2 + 1]),
      );
      grad.addColorStop(0, '#130706');
      grad.addColorStop(0.28, pose.jawOpen > 0.25 ? '#9c8c7f' : '#26100d');
      grad.addColorStop(0.55, '#1e0b09');
      grad.addColorStop(1, '#3a1714');
      ctx.fillStyle = grad;
      ctx.fill();
      ctx.restore();
    }

    // Pass 2: Affine-textured triangles for the photo mesh
    const imgW = image.naturalWidth || image.width;
    const imgH = image.naturalHeight || image.height;
    const tris = mesh.skinIndices;
    const verts = mesh.vertices;

    for (let i = 0; i < tris.length; i += 3) {
      const i0 = tris[i];
      const i1 = tris[i + 1];
      const i2 = tris[i + 2];

      const x0 = toPxX(this.deformedPositions[i0 * 2]);
      const y0 = toPxY(this.deformedPositions[i0 * 2 + 1]);
      const x1 = toPxX(this.deformedPositions[i1 * 2]);
      const y1 = toPxY(this.deformedPositions[i1 * 2 + 1]);
      const x2 = toPxX(this.deformedPositions[i2 * 2]);
      const y2 = toPxY(this.deformedPositions[i2 * 2 + 1]);

      const u0 = verts[i0].u * imgW;
      const v0 = verts[i0].v * imgH;
      const u1 = verts[i1].u * imgW;
      const v1 = verts[i1].v * imgH;
      const u2 = verts[i2].u * imgW;
      const v2 = verts[i2].v * imgH;

      const denom = u0 * (v1 - v2) + u1 * (v2 - v0) + u2 * (v0 - v1);
      if (Math.abs(denom) < 1e-4) continue;

      const m11 = (x0 * (v1 - v2) + x1 * (v2 - v0) + x2 * (v0 - v1)) / denom;
      const m12 = (y0 * (v1 - v2) + y1 * (v2 - v0) + y2 * (v0 - v1)) / denom;
      const m21 = (x0 * (u2 - u1) + x1 * (u0 - u2) + x2 * (u1 - u0)) / denom;
      const m22 = (y0 * (u2 - u1) + y1 * (u0 - u2) + y2 * (u1 - u0)) / denom;
      const dx =
        (x0 * (u1 * v2 - u2 * v1) + x1 * (u2 * v0 - u0 * v2) + x2 * (u0 * v1 - u1 * v0)) / denom;
      const dy =
        (y0 * (u1 * v2 - u2 * v1) + y1 * (u2 * v0 - u0 * v2) + y2 * (u0 * v1 - u1 * v0)) / denom;

      // Expand clip path by ~0.5px around centroid to prevent subpixel triangle seams
      const cx = (x0 + x1 + x2) / 3;
      const cy = (y0 + y1 + y2) / 3;
      const expand = (px: number, py: number) => {
        const vx = px - cx;
        const vy = py - cy;
        const l = Math.hypot(vx, vy) || 1;
        return [px + (vx / l) * 0.55, py + (vy / l) * 0.55] as const;
      };
      const [e0x, e0y] = expand(x0, y0);
      const [e1x, e1y] = expand(x1, y1);
      const [e2x, e2y] = expand(x2, y2);

      ctx.save();
      ctx.beginPath();
      ctx.moveTo(e0x, e0y);
      ctx.lineTo(e1x, e1y);
      ctx.lineTo(e2x, e2y);
      ctx.closePath();
      ctx.clip();
      ctx.transform(m11, m12, m21, m22, dx, dy);
      ctx.drawImage(image, 0, 0);
      ctx.restore();
    }

    // Soft warm-ember vignette matching WebGL2 shader
    const rad = ctx.createRadialGradient(
      width * 0.5,
      height * 0.48,
      Math.min(width, height) * 0.34,
      width * 0.5,
      height * 0.48,
      Math.max(width, height) * 0.58,
    );
    rad.addColorStop(0, 'rgba(7, 3, 1, 0)');
    rad.addColorStop(1, 'rgba(7, 3, 1, 0.72)');
    ctx.fillStyle = rad;
    ctx.fillRect(0, 0, width, height);
  }

  private renderOverlay(
    mesh: AvatarMesh,
    pose: AvatarPose,
    frame: FrameTransform,
    width: number,
    height: number,
    showDiagnostics: boolean,
  ): void {
    const overlay = this.overlayCanvas;
    if (!overlay) return;
    const ctx = overlay.getContext('2d');
    if (!ctx) return;

    ctx.clearRect(0, 0, width, height);

    const toPxX = (nx: number) => ((nx - frame.offsetX) * frame.scaleX + 0.5) * width;
    const toPxY = (ny: number) => ((ny - frame.offsetY) * frame.scaleY + 0.5) * height;

    // Subtle soft lash-crease line when blinking so eyelid closure reads realistically
    if (pose.blink > 0.14) {
      const alpha = Math.min(0.55, (pose.blink - 0.14) * 0.65);
      ctx.save();
      ctx.strokeStyle = `rgba(38, 22, 16, ${alpha.toFixed(3)})`;
      ctx.lineWidth = Math.max(1.2, width * 0.0038);
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';

      const strokeCurve = (indices: number[]) => {
        if (indices.length < 2) return;
        ctx.beginPath();
        for (let i = 0; i < indices.length; i++) {
          const idx = indices[i];
          const px = toPxX(this.deformedPositions[idx * 2]);
          const py = toPxY(this.deformedPositions[idx * 2 + 1]);
          if (i === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
        ctx.stroke();
      };

      strokeCurve(mesh.leftUpperLidIndices);
      strokeCurve(mesh.rightUpperLidIndices);
      ctx.restore();
    }

    // Optional toggleable mesh & landmark diagnostic overlay
    if (showDiagnostics) {
      ctx.save();
      ctx.strokeStyle = 'rgba(255, 122, 26, 0.34)';
      ctx.lineWidth = 0.9;
      const tris = mesh.skinIndices;
      ctx.beginPath();
      for (let i = 0; i < tris.length; i += 3) {
        const i0 = tris[i];
        const i1 = tris[i + 1];
        const i2 = tris[i + 2];
        ctx.moveTo(toPxX(this.deformedPositions[i0 * 2]), toPxY(this.deformedPositions[i0 * 2 + 1]));
        ctx.lineTo(toPxX(this.deformedPositions[i1 * 2]), toPxY(this.deformedPositions[i1 * 2 + 1]));
        ctx.lineTo(toPxX(this.deformedPositions[i2 * 2]), toPxY(this.deformedPositions[i2 * 2 + 1]));
        ctx.closePath();
      }
      ctx.stroke();

      // Highlight active inner lip contour
      ctx.strokeStyle = 'rgba(255, 243, 214, 0.85)';
      ctx.lineWidth = 1.5;
      const drawContour = (indices: number[]) => {
        ctx.beginPath();
        indices.forEach((idx, j) => {
          const x = toPxX(this.deformedPositions[idx * 2]);
          const y = toPxY(this.deformedPositions[idx * 2 + 1]);
          if (j === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        });
        ctx.stroke();
      };
      drawContour(mesh.upperInnerLipIndices);
      drawContour(mesh.lowerInnerLipIndices);
      ctx.restore();
    }
  }

  public dispose(): void {
    const gl = this.gl;
    if (gl) {
      if (this.photoTexture) gl.deleteTexture(this.photoTexture);
      if (this.posBuffer) gl.deleteBuffer(this.posBuffer);
      if (this.uvBuffer) gl.deleteBuffer(this.uvBuffer);
      if (this.indexBuffer) gl.deleteBuffer(this.indexBuffer);
      if (this.cavityPosBuffer) gl.deleteBuffer(this.cavityPosBuffer);
      if (this.cavityLocalBuffer) gl.deleteBuffer(this.cavityLocalBuffer);
      if (this.photoVao) gl.deleteVertexArray(this.photoVao);
      if (this.cavityVao) gl.deleteVertexArray(this.cavityVao);
      if (this.photoProgram) gl.deleteProgram(this.photoProgram);
      if (this.cavityProgram) gl.deleteProgram(this.cavityProgram);
    }
    this.gl = null;
    this.ctx2d = null;
  }
}
