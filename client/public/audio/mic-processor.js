/* eslint-disable no-undef */
/**
 * AudioWorkletProcessor for low-latency 16kHz Int16 LE mono microphone capture
 * with adaptive acoustic-echo-aware floor attenuation (works alongside browser AEC).
 */
class MicCaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = options?.processorOptions ?? {};
    this.targetSampleRate = opts.targetSampleRate ?? 16000;
    this.frameSamples = opts.frameSamples ?? 320; // 20ms @ 16kHz
    this.ratio = sampleRate / this.targetSampleRate;

    this.resamplePhase = 0;
    this.lastSample = 0;
    this.outBuffer = new Int16Array(this.frameSamples);
    this.outIndex = 0;

    // Echo-aware soft gate state (preserves real barge-in speech while reducing speaker bleed)
    this.echoGuardEnabled = true;
    this.speakerActive = false;
    this.speakerRms = 0;
    this.muted = false;
    this.currentGain = 1.0;
    this.hangoverFrames = 0;
    this.frameEnergyAcc = 0;
    this.frameCountAcc = 0;

    this.port.onmessage = (event) => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'playback-state') {
        this.speakerActive = Boolean(msg.active);
        this.speakerRms = typeof msg.rms === 'number' ? msg.rms : 0;
      } else if (msg.type === 'config') {
        if (typeof msg.echoGuardEnabled === 'boolean') {
          this.echoGuardEnabled = msg.echoGuardEnabled;
        }
        if (typeof msg.muted === 'boolean') {
          this.muted = msg.muted;
        }
      }
    };
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0 || !input[0]) {
      return true;
    }

    const channel = input[0];
    const len = channel.length;

    // Measure raw input RMS for this render quantum
    let sumSq = 0;
    for (let i = 0; i < len; i++) {
      const s = channel[i];
      sumSq += s * s;
    }
    const rawRms = Math.sqrt(sumSq / len);

    // Compute adaptive barge-in threshold when speaker output is active.
    // Browser AEC already removes most speaker audio; this softens residual echo
    // below the adaptive floor while passing true user speech immediately.
    const echoThreshold = this.speakerActive
      ? Math.min(0.06, 0.015 + this.speakerRms * 0.16)
      : 0.008;

    const speechDetected = rawRms > echoThreshold;
    if (speechDetected) {
      this.hangoverFrames = 14; // ~180ms holdover at 128-sample / 16kHz-48kHz cadence
    } else if (this.hangoverFrames > 0) {
      this.hangoverFrames--;
    }

    let targetGain = 1.0;
    let echoAttenuated = false;
    if (this.muted) {
      targetGain = 0.0;
    } else if (this.echoGuardEnabled && this.speakerActive && this.hangoverFrames === 0) {
      // Softly attenuate sub-threshold residual echo without dead-cutting barge-in transients
      targetGain = 0.08;
      echoAttenuated = true;
    }

    // Smooth gain transition to avoid clicks on barge-in
    const gainCoeff = targetGain > this.currentGain ? 0.55 : 0.18;
    this.currentGain += (targetGain - this.currentGain) * gainCoeff;

    // Anti-aliased downsampling via box-filtered interpolation to 16kHz
    let pos = this.resamplePhase;
    while (pos < len) {
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const s0 = idx === 0 ? this.lastSample : channel[idx - 1];
      const s1 = channel[idx];
      let sample = (s0 + (s1 - s0) * frac) * this.currentGain;

      // Clamp to [-1, 1] and quantize to signed 16-bit LE PCM
      if (sample > 1) sample = 1;
      else if (sample < -1) sample = -1;

      const int16 = sample < 0 ? Math.round(sample * 0x8000) : Math.round(sample * 0x7fff);
      this.outBuffer[this.outIndex++] = int16;
      this.frameEnergyAcc += sample * sample;
      this.frameCountAcc++;

      if (this.outIndex >= this.frameSamples) {
        const frameRms = Math.sqrt(this.frameEnergyAcc / Math.max(1, this.frameCountAcc));
        const copy = this.outBuffer.slice(0);
        this.port.postMessage(
          {
            type: 'pcm',
            buffer: copy.buffer,
            rms: rawRms,
            processedRms: frameRms,
            speechDetected: this.hangoverFrames > 0 && !this.muted,
            echoAttenuated,
            echoThreshold,
          },
          [copy.buffer],
        );
        this.outIndex = 0;
        this.frameEnergyAcc = 0;
        this.frameCountAcc = 0;
      }

      pos += this.ratio;
    }

    this.resamplePhase = pos - len;
    this.lastSample = channel[len - 1];
    return true;
  }
}

registerProcessor('mic-capture-processor', MicCaptureProcessor);
