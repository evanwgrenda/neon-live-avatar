/* eslint-disable no-undef */
/**
 * AudioWorkletProcessor for seamless 24kHz Int16 LE PCM playback with linear resampling,
 * clickless fade envelopes, and sub-5ms immediate flush on barge-in interruption.
 */
class PcmPlaybackProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = options?.processorOptions ?? {};
    this.inputSampleRate = opts.inputSampleRate ?? 24000;
    this.ratio = this.inputSampleRate / sampleRate;

    // 20-second ring buffer at 24kHz (480,000 float samples)
    this.capacity = 480000;
    this.ring = new Float32Array(this.capacity);
    this.readIndex = 0;
    this.writeIndex = 0;
    this.available = 0;

    this.fracPhase = 0;
    this.lastOutSample = 0;
    this.envelope = 0;
    this.playing = false;
    this.flushing = false;
    this.lastChunkReceivedAtMs = 0;
    this.telemetryTick = 0;

    this.port.onmessage = (event) => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'chunk' && msg.buffer) {
        this.flushing = false;
        this.enqueueInt16(new Int16Array(msg.buffer));
        if (typeof msg.receivedAtMs === 'number') {
          this.lastChunkReceivedAtMs = msg.receivedAtMs;
        }
      } else if (msg.type === 'flush') {
        this.flushImmediate();
      } else if (msg.type === 'config' && typeof msg.inputSampleRate === 'number') {
        this.inputSampleRate = msg.inputSampleRate;
        this.ratio = this.inputSampleRate / sampleRate;
      }
    };
  }

  enqueueInt16(int16) {
    const len = int16.length;
    for (let i = 0; i < len; i++) {
      if (this.available >= this.capacity - 1) {
        // Advance read pointer if buffer somehow overflows (protects real-time latency)
        this.readIndex = (this.readIndex + 1) % this.capacity;
        this.available--;
      }
      this.ring[this.writeIndex] = int16[i] / 32768.0;
      this.writeIndex = (this.writeIndex + 1) % this.capacity;
      this.available++;
    }
  }

  flushImmediate() {
    this.readIndex = 0;
    this.writeIndex = 0;
    this.available = 0;
    this.fracPhase = 0;
    this.flushing = true;
    this.playing = false;
    this.port.postMessage({
      type: 'flushed',
      bufferedMs: 0,
    });
  }

  process(_inputs, outputs) {
    const output = outputs[0];
    if (!output || output.length === 0) return true;
    const channel = output[0];
    const len = channel.length;

    let sumSq = 0;
    const fadeStep = 1 / Math.max(16, Math.round(sampleRate * 0.0025)); // 2.5ms anti-click ramp

    if (this.flushing || this.available < 2) {
      // Smooth ramp down to zero to eliminate any pop on stop or barge-in
      for (let i = 0; i < len; i++) {
        this.lastOutSample *= 0.85;
        if (Math.abs(this.lastOutSample) < 1e-5) {
          this.lastOutSample = 0;
        }
        channel[i] = this.lastOutSample;
        sumSq += this.lastOutSample * this.lastOutSample;
      }
      this.envelope = 0;
      if (this.playing && this.available < 2) {
        this.playing = false;
        this.port.postMessage({
          type: 'drained',
          bufferedMs: 0,
        });
      }
      if (this.flushing && this.lastOutSample === 0) {
        this.flushing = false;
      }
    } else {
      this.playing = true;
      for (let i = 0; i < len; i++) {
        if (this.available < 2) {
          this.lastOutSample *= 0.85;
          channel[i] = this.lastOutSample;
          sumSq += this.lastOutSample * this.lastOutSample;
          continue;
        }

        const i0 = this.readIndex;
        const i1 = (this.readIndex + 1) % this.capacity;
        const sample = this.ring[i0] + (this.ring[i1] - this.ring[i0]) * this.fracPhase;

        if (this.envelope < 1) {
          this.envelope = Math.min(1, this.envelope + fadeStep);
        }

        const outSample = sample * this.envelope;
        channel[i] = outSample;
        this.lastOutSample = outSample;
        sumSq += outSample * outSample;

        this.fracPhase += this.ratio;
        const advance = Math.floor(this.fracPhase);
        if (advance > 0) {
          this.fracPhase -= advance;
          const step = Math.min(advance, this.available);
          this.readIndex = (this.readIndex + step) % this.capacity;
          this.available -= step;
        }
      }
    }

    // Mirror mono to additional channels if present
    for (let ch = 1; ch < output.length; ch++) {
      output[ch].set(channel);
    }

    this.telemetryTick++;
    if (this.telemetryTick >= 6) {
      this.telemetryTick = 0;
      const rms = Math.sqrt(sumSq / len);
      const bufferedMs = Math.round((this.available / this.inputSampleRate) * 1000);
      this.port.postMessage({
        type: 'telemetry',
        playing: this.playing && bufferedMs > 0,
        bufferedMs,
        rms,
        lastChunkReceivedAtMs: this.lastChunkReceivedAtMs,
      });
    }

    return true;
  }
}

registerProcessor('pcm-playback-processor', PcmPlaybackProcessor);
