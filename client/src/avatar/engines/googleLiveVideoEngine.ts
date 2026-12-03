import { classifyVideoChunkMime, decodeBase64ToBytes } from './engineState';

export interface GoogleLiveVideoTelemetry {
  hasVideo: boolean;
  mode: 'canvas-frame' | 'mse-video' | 'standby';
  framesRendered: number;
  lastMimeType: string | null;
  error: string | null;
}

/**
 * Renders incoming native Gemini Live Avatar `video.chunk` frames cleanly inside
 * the warm-amber portrait aperture:
 * - Supports frame-by-frame `image/jpeg`, `image/png`, `image/webp` rendered cover-cropped on `<canvas>`
 * - Supports MSE container streams (`video/mp4`, `video/webm`) appended smoothly to `<video>`
 * - Surfaces unsupported codecs transparently without mocking or crashing
 */
export class GoogleLiveVideoEngine {
  private canvas: HTMLCanvasElement | null = null;
  private videoEl: HTMLVideoElement | null = null;
  private readonly onTelemetry?: (info: GoogleLiveVideoTelemetry) => void;

  private mediaSource: MediaSource | null = null;
  private mediaSourceUrl: string | null = null;
  private sourceBuffer: SourceBuffer | null = null;
  private mseMimeType: string | null = null;
  private mseQueue: Uint8Array[] = [];

  private pendingFrameQueue: Array<{ mimeType: string; bytes: Uint8Array }> = [];
  private decodingFrame = false;
  private framesRendered = 0;
  private lastMimeType: string | null = null;
  private activeMode: 'canvas-frame' | 'mse-video' | 'standby' = 'standby';
  private lastError: string | null = null;
  private disposed = false;

  constructor(onTelemetry?: (info: GoogleLiveVideoTelemetry) => void) {
    this.onTelemetry = onTelemetry;
  }

  public attach(canvas: HTMLCanvasElement | null, videoEl: HTMLVideoElement | null): void {
    this.canvas = canvas;
    this.videoEl = videoEl;
  }

  public pushVideoChunk(mimeType: string, base64Data: string): void {
    if (this.disposed || !base64Data) return;

    const bytes = decodeBase64ToBytes(base64Data);
    if (bytes.byteLength === 0) return;

    this.lastMimeType = mimeType;
    const kind = classifyVideoChunkMime(mimeType);

    if (kind === 'image') {
      // Keep only the freshest frame if decoding falls behind so latency stays crisp
      if (this.pendingFrameQueue.length >= 2) {
        this.pendingFrameQueue.shift();
      }
      this.pendingFrameQueue.push({ mimeType, bytes });
      void this.drainImageFrameQueue();
      return;
    }

    if (kind === 'mse-video') {
      this.appendMseChunk(mimeType, bytes);
      return;
    }

    this.lastError = `Received unsupported native video stream format (${mimeType}).`;
    this.emitTelemetry();
  }

  private async drainImageFrameQueue(): Promise<void> {
    if (this.decodingFrame || this.disposed) return;
    this.decodingFrame = true;

    try {
      while (this.pendingFrameQueue.length > 0 && !this.disposed) {
        const next = this.pendingFrameQueue.shift();
        if (!next) continue;
        await this.renderImageBytes(next.mimeType, next.bytes);
      }
    } finally {
      this.decodingFrame = false;
    }
  }

  private async renderImageBytes(mimeType: string, bytes: Uint8Array): Promise<void> {
    const canvas = this.canvas;
    if (!canvas) return;

    const safeCopy = new Uint8Array(bytes.byteLength);
    safeCopy.set(bytes);
    const blob = new Blob([safeCopy], { type: mimeType });

    try {
      if (typeof createImageBitmap === 'function') {
        const bitmap = await createImageBitmap(blob);
        try {
          this.drawCoverFrame(canvas, bitmap, bitmap.width, bitmap.height);
        } finally {
          bitmap.close();
        }
      } else {
        const url = URL.createObjectURL(blob);
        try {
          const img = await new Promise<HTMLImageElement>((resolve, reject) => {
            const el = new Image();
            el.onload = () => resolve(el);
            el.onerror = () => reject(new Error('Failed to decode native video image frame.'));
            el.src = url;
          });
          this.drawCoverFrame(canvas, img, img.naturalWidth, img.naturalHeight);
        } finally {
          URL.revokeObjectURL(url);
        }
      }

      this.activeMode = 'canvas-frame';
      this.framesRendered += 1;
      this.lastError = null;
      this.emitTelemetry();
    } catch (err) {
      this.lastError =
        err instanceof Error ? err.message : 'Unable to decode native video frame.';
      this.emitTelemetry();
    }
  }

  private drawCoverFrame(
    canvas: HTMLCanvasElement,
    source: CanvasImageSource,
    srcW: number,
    srcH: number,
  ): void {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const displayW = Math.max(1, Math.round((canvas.clientWidth || 360) * dpr));
    const displayH = Math.max(1, Math.round((canvas.clientHeight || 410) * dpr));
    if (canvas.width !== displayW || canvas.height !== displayH) {
      canvas.width = displayW;
      canvas.height = displayH;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx || srcW <= 0 || srcH <= 0) return;

    const canvasAspect = displayW / displayH;
    const srcAspect = srcW / srcH;

    let sx = 0;
    let sy = 0;
    let sw = srcW;
    let sh = srcH;

    if (srcAspect > canvasAspect) {
      sw = srcH * canvasAspect;
      sx = (srcW - sw) * 0.5;
    } else {
      sh = srcW / canvasAspect;
      // Keep top-biased framing for portrait headshots
      sy = (srcH - sh) * 0.25;
    }

    ctx.clearRect(0, 0, displayW, displayH);
    ctx.drawImage(source, sx, sy, sw, sh, 0, 0, displayW, displayH);
  }

  private appendMseChunk(mimeType: string, bytes: Uint8Array): void {
    const videoEl = this.videoEl;
    if (!videoEl || typeof MediaSource === 'undefined' || !MediaSource.isTypeSupported(mimeType)) {
      this.lastError = `Browser MediaSource does not support "${mimeType}".`;
      this.emitTelemetry();
      return;
    }

    if (!this.mediaSource || this.mseMimeType !== mimeType) {
      this.teardownMse();
      this.mseMimeType = mimeType;
      const ms = new MediaSource();
      this.mediaSource = ms;
      this.mediaSourceUrl = URL.createObjectURL(ms);
      videoEl.src = this.mediaSourceUrl;
      void videoEl.play().catch(() => undefined);

      ms.addEventListener(
        'sourceopen',
        () => {
          if (this.mediaSource !== ms || this.disposed) return;
          try {
            const sb = ms.addSourceBuffer(mimeType);
            sb.mode = 'sequence';
            sb.addEventListener('updateend', () => {
              this.flushMseQueue();
            });
            this.sourceBuffer = sb;
            this.flushMseQueue();
          } catch (err) {
            this.lastError =
              err instanceof Error ? err.message : 'Unable to attach MediaSource buffer.';
            this.emitTelemetry();
          }
        },
        { once: true },
      );
    }

    this.mseQueue.push(bytes);
    this.flushMseQueue();
  }

  private flushMseQueue(): void {
    const sb = this.sourceBuffer;
    if (!sb || sb.updating || this.mseQueue.length === 0) return;
    const chunk = this.mseQueue.shift();
    if (!chunk) return;

    try {
      const copy = new Uint8Array(chunk.byteLength);
      copy.set(chunk);
      sb.appendBuffer(copy);
      this.activeMode = 'mse-video';
      this.framesRendered += 1;
      this.lastError = null;
      this.emitTelemetry();
    } catch (err) {
      this.lastError =
        err instanceof Error ? err.message : 'Failed to append native video chunk.';
      this.emitTelemetry();
    }
  }

  private teardownMse(): void {
    this.mseQueue = [];
    this.sourceBuffer = null;
    this.mseMimeType = null;

    if (this.mediaSource && this.mediaSource.readyState === 'open') {
      try {
        this.mediaSource.endOfStream();
      } catch {
        // Ignore endOfStream errors
      }
    }
    this.mediaSource = null;

    if (this.videoEl) {
      this.videoEl.removeAttribute('src');
      this.videoEl.load();
    }

    if (this.mediaSourceUrl) {
      URL.revokeObjectURL(this.mediaSourceUrl);
      this.mediaSourceUrl = null;
    }
  }

  public reset(): void {
    this.pendingFrameQueue = [];
    this.teardownMse();
    if (this.canvas) {
      const ctx = this.canvas.getContext('2d');
      ctx?.clearRect(0, 0, this.canvas.width, this.canvas.height);
    }
    this.framesRendered = 0;
    this.lastMimeType = null;
    this.activeMode = 'standby';
    this.lastError = null;
    this.emitTelemetry();
  }

  public dispose(): void {
    this.disposed = true;
    this.reset();
    this.canvas = null;
    this.videoEl = null;
  }

  private emitTelemetry(): void {
    this.onTelemetry?.({
      hasVideo: this.framesRendered > 0,
      mode: this.activeMode,
      framesRendered: this.framesRendered,
      lastMimeType: this.lastMimeType,
      error: this.lastError,
    });
  }
}
