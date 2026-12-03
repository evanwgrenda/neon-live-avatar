import {
  classifyVideoChunkMime,
  computeMseEvictionRange,
  computeMseLiveEdgeSeek,
  decodeBase64ToBytes,
  DEFAULT_GOOGLE_LIVE_MP4_MIME,
  resolveMseMimeType,
} from './engineState';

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
 * - Supports live interleaved DASH fMP4 streams (`video/mp4; codecs="avc1.42C01F, mp4a.40.2"`)
 *   via MediaSource Extensions in `segments` mode (preserving `tfdt` A/V sync for muxed 24kHz AAC-LC)
 *   with rolling buffer eviction and gentle live-edge catch-up
 * - Supports frame-by-frame `image/jpeg`, `image/png`, `image/webp` rendered cover-cropped on `<canvas>`
 * - Safe across React 19 `<StrictMode>` simulated unmount/remount cycles (`dispose()` -> `attach()`/`reset()`)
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
  private videoDecodedReady = false;

  private pendingFrameQueue: Array<{ mimeType: string; bytes: Uint8Array }> = [];
  private decodingFrame = false;
  private framesRendered = 0;
  private lastMimeType: string | null = null;
  private activeMode: 'canvas-frame' | 'mse-video' | 'standby' = 'standby';
  private lastError: string | null = null;
  private disposed = false;
  private lastTelemetryEmitMs = 0;
  private lastEmittedHasVideo = false;
  private lastEmittedMode: 'canvas-frame' | 'mse-video' | 'standby' = 'standby';
  private lastEmittedError: string | null = null;

  private readonly handleVideoReady = () => {
    if (this.disposed) return;
    if (!this.videoDecodedReady) {
      this.videoDecodedReady = true;
      this.emitTelemetry(true);
    }
    if (this.videoEl && this.videoEl.paused) {
      void this.videoEl.play().catch(() => undefined);
    }
  };

  constructor(onTelemetry?: (info: GoogleLiveVideoTelemetry) => void) {
    this.onTelemetry = onTelemetry;
  }

  public attach(canvas: HTMLCanvasElement | null, videoEl: HTMLVideoElement | null): void {
    if (this.videoEl && this.videoEl !== videoEl) {
      this.videoEl.removeEventListener('loadeddata', this.handleVideoReady);
      this.videoEl.removeEventListener('playing', this.handleVideoReady);
    }

    this.canvas = canvas;
    this.videoEl = videoEl;

    // Re-arm engine when re-attached (essential for React 19 StrictMode remounts)
    if (canvas || videoEl) {
      this.disposed = false;
    }

    if (videoEl) {
      videoEl.muted = false;
      videoEl.addEventListener('loadeddata', this.handleVideoReady);
      videoEl.addEventListener('playing', this.handleVideoReady);
    }
  }

  /**
   * Called directly inside the "Start Conversation" user gesture so Chrome permits
   * unmuted playback of the muxed 24kHz AAC-LC audio track inside `<video>`.
   */
  public prepareForPlayback(): void {
    this.disposed = false;
    const videoEl = this.videoEl;
    if (!videoEl) return;
    videoEl.muted = false;
    videoEl.volume = 1.0;
    if (videoEl.readyState >= 2 && videoEl.paused) {
      void videoEl.play().catch(() => undefined);
    }
  }

  /**
   * Skips buffered pre-interrupt frames and jumps straight to the live edge on barge-in
   * without tearing down the MSE MediaSource (which holds the fMP4 init segment).
   */
  public jumpToLiveEdge(): void {
    const sb = this.sourceBuffer;
    const videoEl = this.videoEl;
    if (!sb || !videoEl || sb.buffered.length === 0) return;

    try {
      const start = sb.buffered.start(0);
      const end = sb.buffered.end(sb.buffered.length - 1);
      if (end - videoEl.currentTime > 0.18) {
        videoEl.currentTime = Math.max(start, end - 0.08);
      }
    } catch {
      // Ignore transient buffered range exceptions during active update
    }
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
    this.emitTelemetry(true);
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
      this.emitTelemetry(true);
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

  private pickSupportedMseMime(rawMimeType: string): string | null {
    if (typeof MediaSource === 'undefined') return null;

    const resolved = resolveMseMimeType(rawMimeType);
    const candidates = [
      resolved,
      DEFAULT_GOOGLE_LIVE_MP4_MIME,
      'video/mp4; codecs="avc1.42E01E, mp4a.40.2"',
      'video/mp4; codecs="avc1.42C01F"',
    ];

    for (const candidate of candidates) {
      if (MediaSource.isTypeSupported(candidate)) {
        return candidate;
      }
    }
    return null;
  }

  private appendMseChunk(rawMimeType: string, bytes: Uint8Array): void {
    const videoEl = this.videoEl;
    const supportedMime = this.pickSupportedMseMime(rawMimeType);
    if (!videoEl || !supportedMime) {
      this.lastError = `Browser MediaSource does not support "${resolveMseMimeType(rawMimeType)}".`;
      this.emitTelemetry(true);
      return;
    }

    if (!this.mediaSource || this.mseMimeType !== supportedMime) {
      this.teardownMse();
      this.mseMimeType = supportedMime;
      this.videoDecodedReady = false;

      const ms = new MediaSource();
      this.mediaSource = ms;
      this.mediaSourceUrl = URL.createObjectURL(ms);
      videoEl.muted = false;
      videoEl.volume = 1.0;
      videoEl.src = this.mediaSourceUrl;
      void videoEl.play().catch(() => undefined);

      ms.addEventListener(
        'sourceopen',
        () => {
          if (this.mediaSource !== ms || this.disposed) return;
          try {
            const sb = ms.addSourceBuffer(supportedMime);
            // Interleaved video (avc1) + audio (mp4a) fMP4 fragments carry real tfdt timestamps
            sb.mode = 'segments';
            sb.addEventListener('updateend', () => {
              this.syncLiveEdge();
              this.flushMseQueue();
            });
            this.sourceBuffer = sb;
            this.flushMseQueue();
          } catch (err) {
            this.lastError =
              err instanceof Error ? err.message : 'Unable to attach MediaSource buffer.';
            this.emitTelemetry(true);
          }
        },
        { once: true },
      );
    }

    this.mseQueue.push(bytes);
    this.flushMseQueue();
  }

  private syncLiveEdge(): void {
    const sb = this.sourceBuffer;
    const videoEl = this.videoEl;
    if (!sb || !videoEl || sb.updating || sb.buffered.length === 0) return;

    try {
      const start = sb.buffered.start(0);
      const end = sb.buffered.end(sb.buffered.length - 1);
      const targetTime = computeMseLiveEdgeSeek(start, end, videoEl.currentTime);
      if (targetTime !== null) {
        videoEl.currentTime = targetTime;
      }
      if (videoEl.paused && videoEl.readyState >= 2) {
        void videoEl.play().catch(() => undefined);
      }
    } catch {
      // Ignore transient seek/range errors while MediaSource updates
    }
  }

  private flushMseQueue(): void {
    const sb = this.sourceBuffer;
    const ms = this.mediaSource;
    const videoEl = this.videoEl;
    if (!sb || sb.updating || !ms || ms.readyState !== 'open') return;

    // Rolling buffer eviction prevents continuous ~730 KB/s fMP4 streams from hitting QuotaExceededError
    if (videoEl && sb.buffered.length > 0) {
      try {
        const start = sb.buffered.start(0);
        const end = sb.buffered.end(sb.buffered.length - 1);
        const evict = computeMseEvictionRange(start, end, videoEl.currentTime);
        if (evict) {
          sb.remove(evict.start, evict.end);
          return;
        }
      } catch {
        // Proceed with append if buffered inspection throws
      }
    }

    if (this.mseQueue.length === 0) return;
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
      // Recover gracefully from QuotaExceededError by evicting older media and retrying the chunk
      if (
        err instanceof DOMException &&
        err.name === 'QuotaExceededError' &&
        videoEl &&
        sb.buffered.length > 0
      ) {
        this.mseQueue.unshift(chunk);
        try {
          const start = sb.buffered.start(0);
          const removeEnd = Math.max(start + 1, videoEl.currentTime - 1);
          if (removeEnd > start) {
            sb.remove(start, removeEnd);
            return;
          }
        } catch {
          // Fall through to surface error
        }
      }

      this.lastError =
        err instanceof Error ? err.message : 'Failed to append native video chunk.';
      this.emitTelemetry(true);
    }
  }

  private teardownMse(): void {
    this.mseQueue = [];
    this.sourceBuffer = null;
    this.mseMimeType = null;
    this.videoDecodedReady = false;

    if (this.mediaSource && this.mediaSource.readyState === 'open') {
      try {
        this.mediaSource.endOfStream();
      } catch {
        // Ignore endOfStream errors
      }
    }
    this.mediaSource = null;

    if (this.videoEl && (this.videoEl.getAttribute?.('src') || this.videoEl.src)) {
      this.videoEl.pause();
      this.videoEl.removeAttribute('src');
      this.videoEl.load();
    }

    if (this.mediaSourceUrl) {
      URL.revokeObjectURL(this.mediaSourceUrl);
      this.mediaSourceUrl = null;
    }
  }

  private clearState(): void {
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
  }

  public reset(): void {
    this.disposed = false;
    this.clearState();
    this.emitTelemetry(true);
  }

  public dispose(): void {
    this.disposed = true;
    if (this.videoEl) {
      this.videoEl.removeEventListener('loadeddata', this.handleVideoReady);
      this.videoEl.removeEventListener('playing', this.handleVideoReady);
    }
    this.clearState();
    this.canvas = null;
    this.videoEl = null;
  }

  private emitTelemetry(force = false): void {
    const hasMseVideo =
      this.activeMode === 'mse-video' &&
      (this.videoDecodedReady || (this.videoEl?.readyState ?? 0) >= 2 || this.framesRendered >= 3);
    const hasCanvasVideo = this.activeMode === 'canvas-frame' && this.framesRendered > 0;
    const hasVideo = hasMseVideo || hasCanvasVideo;

    const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const stateChanged =
      hasVideo !== this.lastEmittedHasVideo ||
      this.activeMode !== this.lastEmittedMode ||
      this.lastError !== this.lastEmittedError;

    if (!force && !stateChanged && nowMs - this.lastTelemetryEmitMs < 250) {
      return;
    }

    this.lastTelemetryEmitMs = nowMs;
    this.lastEmittedHasVideo = hasVideo;
    this.lastEmittedMode = this.activeMode;
    this.lastEmittedError = this.lastError;

    this.onTelemetry?.({
      hasVideo,
      mode: this.activeMode,
      framesRendered: this.framesRendered,
      lastMimeType: this.lastMimeType,
      error: this.lastError,
    });
  }
}
