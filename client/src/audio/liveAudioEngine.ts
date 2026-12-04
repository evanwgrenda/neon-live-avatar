import { INPUT_SAMPLE_RATE, OUTPUT_SAMPLE_RATE } from '../../../shared/protocol';

export interface MicTelemetry {
  rms: number;
  speechDetected: boolean;
  echoAttenuated: boolean;
  echoThreshold: number;
  aecEnabled: boolean;
}

export interface PlaybackTelemetry {
  playing: boolean;
  bufferedMs: number;
  rms: number;
  lastChunkReceivedAtMs: number;
  lastFlushLatencyMs: number | null;
  engineMode: 'audio-worklet' | 'scheduled-buffer';
}

export interface LiveAudioCallbacks {
  onMicPcmFrame: (pcm16kInt16: ArrayBuffer) => void;
  onMicTelemetry?: (telemetry: MicTelemetry) => void;
  onPlaybackTelemetry?: (telemetry: PlaybackTelemetry) => void;
  onPlaybackDrained?: () => void;
}

interface MicWorkletMessage {
  type: 'pcm';
  buffer: ArrayBuffer;
  rms: number;
  processedRms: number;
  speechDetected: boolean;
  echoAttenuated: boolean;
  echoThreshold: number;
}

interface PlaybackWorkletMessage {
  type: 'telemetry' | 'drained' | 'flushed';
  playing?: boolean;
  bufferedMs?: number;
  rms?: number;
  lastChunkReceivedAtMs?: number;
}

/**
 * Low-latency bidirectional Web Audio engine:
 * - Captures mic with browser AEC/NS/AGC + AudioWorklet 16kHz Int16 LE downsampling
 * - Plays streaming 24kHz Int16 LE Gemini PCM chunks through an AudioWorklet ring buffer
 *   (or fallback scheduled AudioBufferSourceNode queue) -> AnalyserNode -> destination
 * - Supports instant (<20ms) playback flush on barge-in interruption
 */
export class LiveAudioEngine {
  private readonly callbacks: LiveAudioCallbacks;
  private audioContext: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private masterGain: GainNode | null = null;

  private micStream: MediaStream | null = null;
  private micSource: MediaStreamAudioSourceNode | null = null;
  private micWorklet: AudioWorkletNode | null = null;
  private micSilentSink: GainNode | null = null;

  private playbackWorklet: AudioWorkletNode | null = null;
  private fallbackSources = new Set<AudioBufferSourceNode>();
  private fallbackNextStartTime = 0;

  private outputSampleRate = OUTPUT_SAMPLE_RATE;
  private engineMode: 'audio-worklet' | 'scheduled-buffer' = 'audio-worklet';
  private echoGuardEnabled = true;
  private echoTailMs = 600;
  private micMuted = false;
  private speakerMuted = false;
  private aecEnabled = false;
  private micActive = false;

  private playbackState: PlaybackTelemetry = {
    playing: false,
    bufferedMs: 0,
    rms: 0,
    lastChunkReceivedAtMs: 0,
    lastFlushLatencyMs: null,
    engineMode: 'audio-worklet',
  };

  private lastPlaybackDrainNotified = false;
  private workletsLoaded = false;

  constructor(callbacks: LiveAudioCallbacks) {
    this.callbacks = callbacks;
  }

  public getAnalyser(): AnalyserNode | null {
    return this.analyser;
  }

  public getPlaybackTelemetry(): PlaybackTelemetry {
    return { ...this.playbackState };
  }

  public isMicActive(): boolean {
    return this.micActive;
  }

  /**
   * Computes current measured audio-to-frame sync latency in milliseconds.
   * Because the AnalyserNode taps the exact audio graph feeding the speakers,
   * frame-to-ear alignment equals Web Audio render quantum + hardware outputLatency.
   */
  public getSyncLatencyMs(): number {
    if (!this.audioContext) return 0;
    const ctx = this.audioContext as AudioContext & {
      outputLatency?: number;
      baseLatency?: number;
    };
    const baseMs = (ctx.baseLatency ?? 128 / ctx.sampleRate) * 1000;
    const outputMs = (ctx.outputLatency ?? 0.012) * 1000;
    // Frame presentation adds ~half a 60Hz frame (~8ms)
    return Math.round(Math.max(8, baseMs + outputMs + 8));
  }

  /**
   * Initializes the shared AudioContext, AnalyserNode, and playback pipeline.
   * Must be called inside a user gesture (e.g., clicking "Start Conversation").
   */
  public async ensureAudioGraph(): Promise<void> {
    if (!this.audioContext || this.audioContext.state === 'closed') {
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.audioContext = new AudioCtx({ latencyHint: 'interactive' });
      this.workletsLoaded = false;

      this.analyser = this.audioContext.createAnalyser();
      this.analyser.fftSize = 1024;
      this.analyser.smoothingTimeConstant = 0.22;
      this.analyser.minDecibels = -90;
      this.analyser.maxDecibels = -10;

      this.masterGain = this.audioContext.createGain();
      this.masterGain.gain.value = this.speakerMuted ? 0.0 : 1.0;

      this.analyser.connect(this.masterGain);
      this.masterGain.connect(this.audioContext.destination);
    }

    if (this.audioContext.state === 'suspended') {
      await this.audioContext.resume();
    }

    if (!this.workletsLoaded && this.audioContext.audioWorklet) {
      try {
        await Promise.all([
          this.audioContext.audioWorklet.addModule('/audio/mic-processor.js'),
          this.audioContext.audioWorklet.addModule('/audio/playback-processor.js'),
        ]);
        this.workletsLoaded = true;
      } catch (err) {
        console.warn('[LiveAudioEngine] AudioWorklet failed to load; using scheduled-buffer fallback:', err);
        this.engineMode = 'scheduled-buffer';
      }
    }

    if (this.workletsLoaded && !this.playbackWorklet && this.analyser) {
      this.playbackWorklet = new AudioWorkletNode(this.audioContext, 'pcm-playback-processor', {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        processorOptions: {
          inputSampleRate: this.outputSampleRate,
        },
      });
      this.playbackWorklet.connect(this.analyser);
      this.engineMode = 'audio-worklet';
      this.playbackState.engineMode = 'audio-worklet';

      this.playbackWorklet.port.onmessage = (event: MessageEvent<PlaybackWorkletMessage>) => {
        const msg = event.data;
        if (!msg) return;

        if (msg.type === 'telemetry') {
          const playing = Boolean(msg.playing);
          const rms = typeof msg.rms === 'number' ? msg.rms : 0;
          this.playbackState = {
            ...this.playbackState,
            playing,
            bufferedMs: msg.bufferedMs ?? 0,
            rms,
            lastChunkReceivedAtMs: msg.lastChunkReceivedAtMs ?? this.playbackState.lastChunkReceivedAtMs,
            engineMode: 'audio-worklet',
          };
          this.syncMicPlaybackState(playing, rms);
          this.callbacks.onPlaybackTelemetry?.(this.getPlaybackTelemetry());
        } else if (msg.type === 'drained') {
          this.playbackState = {
            ...this.playbackState,
            playing: false,
            bufferedMs: 0,
            rms: 0,
          };
          this.syncMicPlaybackState(false, 0);
          this.callbacks.onPlaybackTelemetry?.(this.getPlaybackTelemetry());
          if (!this.lastPlaybackDrainNotified) {
            this.lastPlaybackDrainNotified = true;
            this.callbacks.onPlaybackDrained?.();
          }
        }
      };
    }
  }

  public setOutputSampleRate(rate: number): void {
    if (!Number.isFinite(rate) || rate <= 0) return;
    this.outputSampleRate = rate;
    this.playbackWorklet?.port.postMessage({
      type: 'config',
      inputSampleRate: rate,
    });
  }

  /**
   * Starts microphone capture with browser AEC + NS + AGC and streams 16kHz Int16 LE PCM frames.
   */
  public async startMicrophone(): Promise<{ aecEnabled: boolean }> {
    await this.ensureAudioGraph();
    if (!this.audioContext) {
      throw new Error('AudioContext could not be initialized.');
    }

    if (this.micActive) {
      return { aecEnabled: this.aecEnabled };
    }

    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Microphone access is unavailable in this browser context.');
    }

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1,
        sampleRate: INPUT_SAMPLE_RATE,
      },
      video: false,
    });

    const track = stream.getAudioTracks()[0];
    const settings = track?.getSettings?.();
    this.aecEnabled = settings?.echoCancellation !== false;

    this.micStream = stream;
    this.micSource = this.audioContext.createMediaStreamSource(stream);

    if (this.workletsLoaded) {
      this.micWorklet = new AudioWorkletNode(this.audioContext, 'mic-capture-processor', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        channelCount: 1,
        processorOptions: {
          targetSampleRate: INPUT_SAMPLE_RATE,
          frameSamples: 320, // 20ms @ 16kHz
          echoTailMs: this.echoTailMs,
        },
      });

      this.micWorklet.port.postMessage({
        type: 'config',
        echoGuardEnabled: this.echoGuardEnabled,
        echoTailMs: this.echoTailMs,
        muted: this.micMuted,
      });

      this.micWorklet.port.onmessage = (event: MessageEvent<MicWorkletMessage>) => {
        const msg = event.data;
        if (!msg || msg.type !== 'pcm') return;
        this.callbacks.onMicTelemetry?.({
          rms: msg.rms,
          speechDetected: msg.speechDetected,
          echoAttenuated: msg.echoAttenuated,
          echoThreshold: msg.echoThreshold,
          aecEnabled: this.aecEnabled,
        });
        if (!this.micMuted) {
          this.callbacks.onMicPcmFrame(msg.buffer);
        }
      };

      // Connect to a muted sink so Chromium clocks the AudioWorklet without monitoring mic audio
      this.micSilentSink = this.audioContext.createGain();
      this.micSilentSink.gain.value = 0;

      this.micSource.connect(this.micWorklet);
      this.micWorklet.connect(this.micSilentSink);
      this.micSilentSink.connect(this.audioContext.destination);
    } else {
      throw new Error('AudioWorklet is required for low-latency 16kHz PCM microphone capture.');
    }

    this.micActive = true;
    return { aecEnabled: this.aecEnabled };
  }

  public stopMicrophone(): void {
    this.micActive = false;

    try {
      this.micWorklet?.port.close();
      this.micWorklet?.disconnect();
    } catch {
      // Ignore teardown errors
    }
    this.micWorklet = null;

    try {
      this.micSource?.disconnect();
    } catch {
      // Ignore
    }
    this.micSource = null;

    try {
      this.micSilentSink?.disconnect();
    } catch {
      // Ignore
    }
    this.micSilentSink = null;

    if (this.micStream) {
      for (const track of this.micStream.getTracks()) {
        track.stop();
      }
      this.micStream = null;
    }
  }

  public setMuted(muted: boolean): void {
    this.micMuted = muted;
    this.micWorklet?.port.postMessage({
      type: 'config',
      muted,
    });
  }

  public setEchoGuard(enabled: boolean): void {
    this.echoGuardEnabled = enabled;
    this.micWorklet?.port.postMessage({
      type: 'config',
      echoGuardEnabled: enabled,
    });
  }

  public setEchoTailMs(tailMs: number): void {
    const safeMs = Number.isFinite(tailMs) && tailMs >= 0 ? Math.round(tailMs) : 600;
    this.echoTailMs = safeMs;
    this.micWorklet?.port.postMessage({
      type: 'config',
      echoTailMs: safeMs,
    });
  }

  /**
   * Mutes or unmutes local Web Audio speaker output without disconnecting the AnalyserNode.
   * Used when an external WebRTC avatar engine (e.g. Anam.ai) renders speaker audio via `<video>`,
   * preventing double audio while preserving real-time amber halo & RMS metering.
   */
  public setSpeakerMuted(muted: boolean): void {
    this.speakerMuted = muted;
    if (this.masterGain && this.audioContext) {
      this.masterGain.gain.setValueAtTime(muted ? 0.0 : 1.0, this.audioContext.currentTime);
    }
  }

  public isSpeakerMuted(): boolean {
    return this.speakerMuted;
  }

  /**
   * Queues a raw 24kHz signed 16-bit LE PCM chunk for seamless low-latency playback.
   */
  public enqueuePcm24k(buffer: ArrayBuffer, receivedAtMs = performance.now()): void {
    if (!this.audioContext || !this.analyser || buffer.byteLength < 2) {
      return;
    }

    if (this.audioContext.state === 'suspended') {
      void this.audioContext.resume();
    }

    this.lastPlaybackDrainNotified = false;
    this.playbackState.lastChunkReceivedAtMs = receivedAtMs;

    if (this.playbackWorklet && this.engineMode === 'audio-worklet') {
      this.playbackWorklet.port.postMessage(
        {
          type: 'chunk',
          buffer,
          receivedAtMs,
        },
        [buffer],
      );
      return;
    }

    // Fallback scheduled AudioBufferSourceNode queue (routed through the same AnalyserNode)
    const int16 = new Int16Array(buffer);
    const audioBuffer = this.audioContext.createBuffer(1, int16.length, this.outputSampleRate);
    const channelData = audioBuffer.getChannelData(0);
    for (let i = 0; i < int16.length; i++) {
      channelData[i] = int16[i] / 32768.0;
    }

    const source = this.audioContext.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(this.analyser);

    const now = this.audioContext.currentTime;
    const startAt = Math.max(now + 0.008, this.fallbackNextStartTime);
    this.fallbackNextStartTime = startAt + audioBuffer.duration;
    this.fallbackSources.add(source);

    this.playbackState.playing = true;
    this.playbackState.engineMode = 'scheduled-buffer';
    this.syncMicPlaybackState(true, 0.08);

    source.onended = () => {
      this.fallbackSources.delete(source);
      if (this.fallbackSources.size === 0) {
        this.playbackState.playing = false;
        this.playbackState.bufferedMs = 0;
        this.playbackState.rms = 0;
        this.syncMicPlaybackState(false, 0);
        this.callbacks.onPlaybackTelemetry?.(this.getPlaybackTelemetry());
        if (!this.lastPlaybackDrainNotified) {
          this.lastPlaybackDrainNotified = true;
          this.callbacks.onPlaybackDrained?.();
        }
      }
    };

    source.start(startAt);
  }

  /**
   * Immediately flushes all queued and playing output audio (<20ms) on barge-in interruption.
   */
  public flushPlayback(): number {
    const startMs = performance.now();

    if (this.playbackWorklet) {
      this.playbackWorklet.port.postMessage({ type: 'flush' });
    }

    for (const source of this.fallbackSources) {
      try {
        source.onended = null;
        source.stop(0);
        source.disconnect();
      } catch {
        // Ignore already-stopped source
      }
    }
    this.fallbackSources.clear();
    if (this.audioContext) {
      this.fallbackNextStartTime = this.audioContext.currentTime;
    }

    const flushLatencyMs = Math.max(1, Math.round(performance.now() - startMs));
    this.playbackState = {
      ...this.playbackState,
      playing: false,
      bufferedMs: 0,
      rms: 0,
      lastFlushLatencyMs: flushLatencyMs,
    };
    this.syncMicPlaybackState(false, 0);
    this.callbacks.onPlaybackTelemetry?.(this.getPlaybackTelemetry());
    return flushLatencyMs;
  }

  private syncMicPlaybackState(active: boolean, rms: number): void {
    this.micWorklet?.port.postMessage({
      type: 'playback-state',
      active,
      rms,
    });
  }

  public async dispose(): Promise<void> {
    this.stopMicrophone();
    this.flushPlayback();

    try {
      this.playbackWorklet?.port.close();
      this.playbackWorklet?.disconnect();
    } catch {
      // Ignore
    }
    this.playbackWorklet = null;

    try {
      this.analyser?.disconnect();
      this.masterGain?.disconnect();
    } catch {
      // Ignore
    }
    this.analyser = null;
    this.masterGain = null;

    if (this.audioContext && this.audioContext.state !== 'closed') {
      try {
        await this.audioContext.close();
      } catch {
        // Ignore
      }
    }
    this.audioContext = null;
    this.workletsLoaded = false;
  }
}
