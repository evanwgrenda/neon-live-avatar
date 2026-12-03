import {
  VOICE_CLONE_BITS_PER_SAMPLE,
  VOICE_CLONE_CHANNELS,
  VOICE_CLONE_SAMPLE_RATE,
} from '../../../shared/protocol';

export { VOICE_CLONE_BITS_PER_SAMPLE, VOICE_CLONE_CHANNELS, VOICE_CLONE_SAMPLE_RATE };

export interface WavHeaderInfo {
  audioFormat: number;
  numChannels: number;
  sampleRate: number;
  byteRate: number;
  blockAlign: number;
  bitsPerSample: number;
  dataByteLength: number;
  durationSec: number;
}

export interface EncodedWavClip {
  blob: Blob;
  file: File;
  buffer: ArrayBuffer;
  durationSec: number;
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
}

/**
 * Mixes one or more planar Float32 channels down to mono.
 */
export function mixDownToMono(channels: readonly Float32Array[]): Float32Array {
  if (channels.length === 0) return new Float32Array(0);
  if (channels.length === 1) return new Float32Array(channels[0]);

  const length = channels[0].length;
  const mono = new Float32Array(length);
  const inv = 1 / channels.length;
  for (let i = 0; i < length; i++) {
    let sum = 0;
    for (let ch = 0; ch < channels.length; ch++) {
      sum += channels[ch][i] ?? 0;
    }
    mono[i] = sum * inv;
  }
  return mono;
}

/**
 * Pure linear resampler for Float32 PCM (used as fallback outside OfflineAudioContext and in tests).
 */
export function resampleFloat32Linear(
  input: Float32Array,
  fromRate: number,
  toRate: number,
): Float32Array {
  if (input.length === 0 || fromRate <= 0 || toRate <= 0) {
    return new Float32Array(0);
  }
  if (fromRate === toRate) {
    return new Float32Array(input);
  }

  const ratio = fromRate / toRate;
  const outputLength = Math.max(1, Math.round(input.length / ratio));
  const output = new Float32Array(outputLength);

  for (let i = 0; i < outputLength; i++) {
    const srcPos = i * ratio;
    const idx0 = Math.floor(srcPos);
    const idx1 = Math.min(input.length - 1, idx0 + 1);
    const frac = srcPos - idx0;
    const s0 = input[Math.min(input.length - 1, idx0)] ?? 0;
    const s1 = input[idx1] ?? 0;
    output[i] = s0 + (s1 - s0) * frac;
  }

  return output;
}

/**
 * Pure linear resampler for signed 16-bit LE PCM chunks (e.g. 24kHz <-> 16kHz passthrough).
 */
export function resamplePcm16Linear(
  input: Int16Array,
  fromRate: number,
  toRate: number,
): Int16Array {
  if (input.length === 0 || fromRate <= 0 || toRate <= 0) {
    return new Int16Array(0);
  }
  if (fromRate === toRate) {
    return new Int16Array(input);
  }

  const ratio = fromRate / toRate;
  const outputLength = Math.max(1, Math.round(input.length / ratio));
  const output = new Int16Array(outputLength);

  for (let i = 0; i < outputLength; i++) {
    const srcPos = i * ratio;
    const idx0 = Math.floor(srcPos);
    const idx1 = Math.min(input.length - 1, idx0 + 1);
    const frac = srcPos - idx0;
    const s0 = input[Math.min(input.length - 1, idx0)] ?? 0;
    const s1 = input[idx1] ?? 0;
    const interpolated = Math.round(s0 + (s1 - s0) * frac);
    output[i] = Math.max(-32768, Math.min(32767, interpolated));
  }

  return output;
}

/**
 * Converts normalized Float32 audio samples [-1, 1] into signed 16-bit PCM.
 */
export function float32ToPcm16(samples: Float32Array): Int16Array {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i] ?? 0));
    out[i] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
  }
  return out;
}

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i++) {
    view.setUint8(offset + i, text.charCodeAt(i));
  }
}

/**
 * Encodes signed 16-bit little-endian PCM samples into a canonical RIFF/WAVE buffer.
 */
export function encodePcm16ToWav(
  pcm16: Int16Array,
  sampleRate = VOICE_CLONE_SAMPLE_RATE,
  numChannels = VOICE_CLONE_CHANNELS,
): ArrayBuffer {
  const bitsPerSample = VOICE_CLONE_BITS_PER_SAMPLE;
  const bytesPerSample = bitsPerSample / 8;
  const blockAlign = numChannels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;
  const dataByteLength = pcm16.length * bytesPerSample;
  const buffer = new ArrayBuffer(44 + dataByteLength);
  const view = new DataView(buffer);

  // RIFF chunk descriptor
  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataByteLength, true);
  writeAscii(view, 8, 'WAVE');

  // fmt subchunk (PCM = 1)
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);

  // data subchunk
  writeAscii(view, 36, 'data');
  view.setUint32(40, dataByteLength, true);

  let offset = 44;
  for (let i = 0; i < pcm16.length; i++) {
    view.setInt16(offset, pcm16[i] ?? 0, true);
    offset += 2;
  }

  return buffer;
}

/**
 * Resamples Float32 mono samples to 24kHz and encodes exact 24kHz 16-bit LE mono WAV.
 */
export function encodeFloat32ToWav24kMono(
  samples: Float32Array,
  sourceSampleRate: number,
): ArrayBuffer {
  const resampled = resampleFloat32Linear(samples, sourceSampleRate, VOICE_CLONE_SAMPLE_RATE);
  const pcm16 = float32ToPcm16(resampled);
  return encodePcm16ToWav(pcm16, VOICE_CLONE_SAMPLE_RATE, VOICE_CLONE_CHANNELS);
}

/**
 * Parses RIFF/WAVE fmt and data headers for client-side verification & tests.
 */
export function parseWavHeader(buffer: ArrayBuffer): WavHeaderInfo {
  if (buffer.byteLength < 44) {
    throw new Error('WAV buffer is shorter than 44 bytes.');
  }
  const view = new DataView(buffer);
  const readTag = (offset: number) =>
    String.fromCharCode(
      view.getUint8(offset),
      view.getUint8(offset + 1),
      view.getUint8(offset + 2),
      view.getUint8(offset + 3),
    );

  if (readTag(0) !== 'RIFF' || readTag(8) !== 'WAVE') {
    throw new Error('Invalid RIFF/WAVE header.');
  }

  let audioFormat = 0;
  let numChannels = 0;
  let sampleRate = 0;
  let byteRate = 0;
  let blockAlign = 0;
  let bitsPerSample = 0;
  let dataByteLength = 0;
  let foundFmt = false;
  let foundData = false;

  let offset = 12;
  while (offset + 8 <= buffer.byteLength) {
    const chunkId = readTag(offset);
    const chunkSize = view.getUint32(offset + 4, true);
    const chunkDataOffset = offset + 8;

    if (chunkId === 'fmt ' && chunkDataOffset + 16 <= buffer.byteLength) {
      audioFormat = view.getUint16(chunkDataOffset, true);
      numChannels = view.getUint16(chunkDataOffset + 2, true);
      sampleRate = view.getUint32(chunkDataOffset + 4, true);
      byteRate = view.getUint32(chunkDataOffset + 8, true);
      blockAlign = view.getUint16(chunkDataOffset + 12, true);
      bitsPerSample = view.getUint16(chunkDataOffset + 14, true);
      foundFmt = true;
    } else if (chunkId === 'data') {
      dataByteLength = Math.min(chunkSize, Math.max(0, buffer.byteLength - chunkDataOffset));
      foundData = true;
    }

    const paddedSize = chunkSize + (chunkSize % 2);
    offset = chunkDataOffset + paddedSize;
  }

  if (!foundFmt || !foundData) {
    throw new Error('WAV file is missing fmt or data chunk.');
  }

  const durationSec = byteRate > 0 ? dataByteLength / byteRate : 0;
  return {
    audioFormat,
    numChannels,
    sampleRate,
    byteRate,
    blockAlign,
    bitsPerSample,
    dataByteLength,
    durationSec,
  };
}

/**
 * Resamples an AudioBuffer to exact 24kHz mono Float32 using OfflineAudioContext when available.
 */
async function resampleAudioBufferTo24kMono(audioBuffer: AudioBuffer): Promise<Float32Array> {
  const targetLength = Math.max(
    1,
    Math.round((audioBuffer.length * VOICE_CLONE_SAMPLE_RATE) / audioBuffer.sampleRate),
  );

  if (typeof OfflineAudioContext !== 'undefined') {
    const offline = new OfflineAudioContext(
      VOICE_CLONE_CHANNELS,
      targetLength,
      VOICE_CLONE_SAMPLE_RATE,
    );
    const source = offline.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(offline.destination);
    source.start(0);
    const rendered = await offline.startRendering();
    return new Float32Array(rendered.getChannelData(0));
  }

  const channels: Float32Array[] = [];
  for (let ch = 0; ch < audioBuffer.numberOfChannels; ch++) {
    channels.push(audioBuffer.getChannelData(ch));
  }
  const mono = mixDownToMono(channels);
  return resampleFloat32Linear(mono, audioBuffer.sampleRate, VOICE_CLONE_SAMPLE_RATE);
}

function makeEncodedClip(wavBuffer: ArrayBuffer, filename: string): EncodedWavClip {
  const header = parseWavHeader(wavBuffer);
  const blob = new Blob([wavBuffer], { type: 'audio/wav' });
  const file = new File([blob], filename, { type: 'audio/wav' });
  return {
    blob,
    file,
    buffer: wavBuffer,
    durationSec: header.durationSec,
    sampleRate: header.sampleRate,
    channels: header.numChannels,
    bitsPerSample: header.bitsPerSample,
  };
}

/**
 * Decodes any browser-supported uploaded audio file (WAV/MP3/WebM/M4A/OGG) and
 * re-encodes it via OfflineAudioContext into exact 24kHz 16-bit LE mono WAV.
 */
export async function transcodeAudioFileToWav24k(
  file: File,
  outputFilename?: string,
): Promise<EncodedWavClip> {
  const rawBuffer = await file.arrayBuffer();
  const baseName = (outputFilename ?? file.name.replace(/\.[^.]+$/, '')).trim() || 'clip';
  const finalName = baseName.toLowerCase().endsWith('.wav') ? baseName : `${baseName}.wav`;

  // Fast path: if already a valid 24kHz 16-bit LE mono WAV, keep bytes untouched
  try {
    const info = parseWavHeader(rawBuffer);
    if (
      info.audioFormat === 1 &&
      info.sampleRate === VOICE_CLONE_SAMPLE_RATE &&
      info.numChannels === VOICE_CLONE_CHANNELS &&
      info.bitsPerSample === VOICE_CLONE_BITS_PER_SAMPLE &&
      info.dataByteLength > 0
    ) {
      return makeEncodedClip(rawBuffer, finalName);
    }
  } catch {
    // Non-WAV or custom container — decode with Web Audio below
  }

  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const ctx = new AudioCtx();
  try {
    const decoded = await ctx.decodeAudioData(rawBuffer.slice(0));
    const mono24k = await resampleAudioBufferTo24kMono(decoded);
    const pcm16 = float32ToPcm16(mono24k);
    const wavBuffer = encodePcm16ToWav(pcm16, VOICE_CLONE_SAMPLE_RATE, VOICE_CLONE_CHANNELS);
    return makeEncodedClip(wavBuffer, finalName);
  } finally {
    await ctx.close().catch(() => undefined);
  }
}

const RECORDER_WORKLET_CODE = `
class VoiceCloneCaptureProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const input = inputs[0];
    if (input && input[0] && input[0].length > 0) {
      const ch = input[0];
      const copy = new Float32Array(ch.length);
      let sumSq = 0;
      for (let i = 0; i < ch.length; i++) {
        const s = ch[i];
        copy[i] = s;
        sumSq += s * s;
      }
      const rms = Math.sqrt(sumSq / ch.length);
      this.port.postMessage({ samples: copy, rms }, [copy.buffer]);
    }
    return true;
  }
}
registerProcessor('voice-clone-capture-processor', VoiceCloneCaptureProcessor);
`;

export interface BrowserWavRecorderOptions {
  maxDurationSec?: number;
  onLevel?: (rms: number) => void;
  onTick?: (elapsedSec: number) => void;
  onAutoStop?: (clip: EncodedWavClip) => void;
}

/**
 * Studio-clean in-browser microphone recorder that outputs exact 24kHz 16-bit LE mono WAV
 * suitable for Gemini 4 Live native voice replication (`replicatedVoiceConfig`).
 */
export class BrowserWavRecorder {
  private readonly options: BrowserWavRecorderOptions;
  private audioContext: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private fallbackProcessor: ScriptProcessorNode | null = null;
  private silentSink: GainNode | null = null;
  private workletBlobUrl: string | null = null;

  private chunks: Float32Array[] = [];
  private totalSamples = 0;
  private sourceSampleRate = 48000;
  private startedAtMs = 0;
  private tickTimer: number | null = null;
  private recording = false;
  private targetFilename = 'voice-sample.wav';

  constructor(options: BrowserWavRecorderOptions = {}) {
    this.options = options;
  }

  public isRecording(): boolean {
    return this.recording;
  }

  public async start(filename = 'voice-sample.wav'): Promise<void> {
    if (this.recording) return;
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Microphone recording is unavailable in this browser context.');
    }

    this.targetFilename = filename.toLowerCase().endsWith('.wav') ? filename : `${filename}.wav`;
    this.chunks = [];
    this.totalSamples = 0;

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        sampleRate: VOICE_CLONE_SAMPLE_RATE,
        echoCancellation: false,
        noiseSuppression: true,
        autoGainControl: false,
      },
      video: false,
    });

    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new AudioCtx({ sampleRate: VOICE_CLONE_SAMPLE_RATE });
    if (ctx.state === 'suspended') {
      await ctx.resume();
    }

    this.stream = stream;
    this.audioContext = ctx;
    this.sourceSampleRate = ctx.sampleRate;
    this.sourceNode = ctx.createMediaStreamSource(stream);
    this.silentSink = ctx.createGain();
    this.silentSink.gain.value = 0;
    this.silentSink.connect(ctx.destination);

    let attachedWorklet = false;
    if (ctx.audioWorklet) {
      try {
        const blob = new Blob([RECORDER_WORKLET_CODE], { type: 'application/javascript' });
        this.workletBlobUrl = URL.createObjectURL(blob);
        await ctx.audioWorklet.addModule(this.workletBlobUrl);
        const node = new AudioWorkletNode(ctx, 'voice-clone-capture-processor', {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          channelCount: 1,
        });
        node.port.onmessage = (event: MessageEvent<{ samples: Float32Array; rms: number }>) => {
          if (!this.recording || !event.data?.samples) return;
          this.chunks.push(event.data.samples);
          this.totalSamples += event.data.samples.length;
          this.options.onLevel?.(event.data.rms);
        };
        this.sourceNode.connect(node);
        node.connect(this.silentSink);
        this.workletNode = node;
        attachedWorklet = true;
      } catch {
        attachedWorklet = false;
      }
    }

    if (!attachedWorklet) {
      // Fallback for environments where Blob AudioWorklet modules are restricted
      const processor = ctx.createScriptProcessor(4096, 1, 1);
      processor.onaudioprocess = (event: AudioProcessingEvent) => {
        if (!this.recording) return;
        const input = event.inputBuffer.getChannelData(0);
        const copy = new Float32Array(input.length);
        let sumSq = 0;
        for (let i = 0; i < input.length; i++) {
          const s = input[i] ?? 0;
          copy[i] = s;
          sumSq += s * s;
        }
        this.chunks.push(copy);
        this.totalSamples += copy.length;
        this.options.onLevel?.(Math.sqrt(sumSq / Math.max(1, copy.length)));
      };
      this.sourceNode.connect(processor);
      processor.connect(this.silentSink);
      this.fallbackProcessor = processor;
    }

    this.recording = true;
    this.startedAtMs = performance.now();

    const maxDurationSec = this.options.maxDurationSec ?? 45;
    this.tickTimer = window.setInterval(() => {
      if (!this.recording) return;
      const elapsedSec = (performance.now() - this.startedAtMs) / 1000;
      this.options.onTick?.(elapsedSec);
      if (elapsedSec >= maxDurationSec) {
        void this.stop().then((clip) => {
          if (clip) this.options.onAutoStop?.(clip);
        });
      }
    }, 100);
  }

  public async stop(): Promise<EncodedWavClip | null> {
    if (!this.recording) return null;
    this.recording = false;

    const capturedChunks = this.chunks;
    const total = this.totalSamples;
    const sourceRate = this.sourceSampleRate;
    const filename = this.targetFilename;

    await this.teardown();

    if (total === 0) {
      return null;
    }

    const merged = new Float32Array(total);
    let offset = 0;
    for (const chunk of capturedChunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }

    let finalMono24k: Float32Array;
    if (sourceRate === VOICE_CLONE_SAMPLE_RATE) {
      finalMono24k = merged;
    } else if (typeof OfflineAudioContext !== 'undefined') {
      const targetLen = Math.max(
        1,
        Math.round((merged.length * VOICE_CLONE_SAMPLE_RATE) / sourceRate),
      );
      const offline = new OfflineAudioContext(
        VOICE_CLONE_CHANNELS,
        targetLen,
        VOICE_CLONE_SAMPLE_RATE,
      );
      const srcBuf = offline.createBuffer(1, merged.length, sourceRate);
      srcBuf.copyToChannel(merged, 0);
      const srcNode = offline.createBufferSource();
      srcNode.buffer = srcBuf;
      srcNode.connect(offline.destination);
      srcNode.start(0);
      const rendered = await offline.startRendering();
      finalMono24k = new Float32Array(rendered.getChannelData(0));
    } else {
      finalMono24k = resampleFloat32Linear(merged, sourceRate, VOICE_CLONE_SAMPLE_RATE);
    }

    const pcm16 = float32ToPcm16(finalMono24k);
    const wavBuffer = encodePcm16ToWav(pcm16, VOICE_CLONE_SAMPLE_RATE, VOICE_CLONE_CHANNELS);
    return makeEncodedClip(wavBuffer, filename);
  }

  public async cancel(): Promise<void> {
    this.recording = false;
    await this.teardown();
  }

  private async teardown(): Promise<void> {
    if (this.tickTimer !== null) {
      window.clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    this.options.onLevel?.(0);

    try {
      this.workletNode?.port.close();
      this.workletNode?.disconnect();
    } catch {
      // Ignore teardown errors
    }
    this.workletNode = null;

    try {
      this.fallbackProcessor?.disconnect();
    } catch {
      // Ignore
    }
    this.fallbackProcessor = null;

    try {
      this.sourceNode?.disconnect();
      this.silentSink?.disconnect();
    } catch {
      // Ignore
    }
    this.sourceNode = null;
    this.silentSink = null;

    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        track.stop();
      }
      this.stream = null;
    }

    if (this.audioContext && this.audioContext.state !== 'closed') {
      await this.audioContext.close().catch(() => undefined);
    }
    this.audioContext = null;

    if (this.workletBlobUrl) {
      URL.revokeObjectURL(this.workletBlobUrl);
      this.workletBlobUrl = null;
    }

    this.chunks = [];
    this.totalSamples = 0;
  }
}
