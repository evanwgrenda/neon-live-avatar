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
    this.lastSpeakerRms = 0;
    this.muted = false;
    this.currentGain = 1.0;
    // Compute speech hangover dynamically from actual hardware sampleRate (~220ms holdover)
    // so stop-consonants & inter-word pauses never chop barge-in speech at 44.1/48kHz.
    this.speechHangoverQuanta = Math.max(12, Math.round((0.22 * sampleRate) / 128));
    this.hangoverFrames = 0;
    // Decaying acoustic echo-tail window covers WebRTC / Anam playback latency & room reverb
    // after local PCM buffer drains, preventing the avatar from hearing its own closing words.
    this.echoTailMs = typeof opts.echoTailMs === 'number' ? opts.echoTailMs : 600;
    this.echoTailTotalQuanta = Math.max(1, Math.round(((this.echoTailMs / 1000) * sampleRate) / 128));
    this.echoTailQuanta = 0;
    this.frameEnergyAcc = 0;
    this.frameCountAcc = 0;

    this.port.onmessage = (event) => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'playback-state') {
        const nextActive = Boolean(msg.active);
        const nextRms = typeof msg.rms === 'number' ? msg.rms : 0;
        if (nextActive) {
          this.speakerActive = true;
          this.speakerRms = nextRms;
          this.lastSpeakerRms = Math.max(this.lastSpeakerRms * 0.75, nextRms, 0.04);
          this.echoTailQuanta = this.echoTailTotalQuanta;
        } else {
          if (this.speakerActive) {
            this.echoTailQuanta = this.echoTailTotalQuanta;
          }
          this.speakerActive = false;
          this.speakerRms = 0;
        }
      } else if (msg.type === 'config') {
        if (typeof msg.echoGuardEnabled === 'boolean') {
          this.echoGuardEnabled = msg.echoGuardEnabled;
        }
        if (typeof msg.muted === 'boolean') {
          this.muted = msg.muted;
        }
        if (typeof msg.echoTailMs === 'number' && Number.isFinite(msg.echoTailMs) && msg.echoTailMs >= 0) {
          this.echoTailMs = msg.echoTailMs;
          this.echoTailTotalQuanta = Math.max(
            1,
            Math.round(((this.echoTailMs / 1000) * sampleRate) / 128),
          );
          if (this.echoTailQuanta > this.echoTailTotalQuanta) {
            this.echoTailQuanta = this.echoTailTotalQuanta;
          }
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

    // Compute adaptive barge-in threshold during active speaker playback AND the decaying
    // post-playback acoustic tail (critical for Anam WebRTC audio buffered after local PCM drain).
    const inEchoTail = !this.speakerActive && this.echoTailQuanta > 0;
    const tailFraction = inEchoTail ? this.echoTailQuanta / this.echoTailTotalQuanta : 0;
    if (inEchoTail) {
      this.echoTailQuanta--;
    }

    let echoThreshold = 0.008;
    if (this.speakerActive) {
      echoThreshold = Math.min(0.06, 0.015 + this.speakerRms * 0.16);
    } else if (inEchoTail) {
      const decayingSpeakerRms = this.lastSpeakerRms * tailFraction;
      const tailFloor = 0.008 + 0.018 * Math.sqrt(tailFraction);
      echoThreshold = Math.min(0.055, tailFloor + decayingSpeakerRms * 0.14);
    }

    const speechDetected = rawRms > echoThreshold;
    if (speechDetected) {
      this.hangoverFrames = this.speechHangoverQuanta;
      if (inEchoTail) {
        // Real user speech takes the floor immediately out of the echo tail
        this.echoTailQuanta = 0;
      }
    } else if (this.hangoverFrames > 0) {
      this.hangoverFrames--;
    }

    let targetGain = 1.0;
    let echoAttenuated = false;
    if (this.muted) {
      targetGain = 0.0;
    } else if (
      this.echoGuardEnabled &&
      (this.speakerActive || inEchoTail) &&
      this.hangoverFrames === 0
    ) {
      // Softly attenuate sub-threshold residual echo without dead-cutting barge-in transients
      targetGain = this.speakerActive ? 0.08 : 0.08 + (1 - tailFraction) * 0.12;
      echoAttenuated = true;
    }

    // Fast clickless attack on barge-in (~5ms) and smooth release into echo guard
    const gainCoeff = targetGain > this.currentGain ? 0.72 : 0.18;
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
