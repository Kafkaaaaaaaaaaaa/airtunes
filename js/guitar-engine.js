(function (global) {
  'use strict';

  const { midiToFreq } = global.AirGuitar.Theory;

  const VOICE_PRESETS = {
    acoustic: {
      name: 'Acoustic Steel',
      decayBase: 4.3,
      decaySlope: 1.5,
      brightness: 0.44,
      pickHardness: 0.88,
      bodyLowFreq: 105,
      bodyLowGain: 4.8,
      bodyMidFreq: 215,
      bodyMidGain: 3.0,
      scoopFreq: 490,
      scoopGain: -2.6,
      airFreq: 2650,
      airGain: 3.4,
      highShelfFreq: 5600,
      highShelfGain: 2.2,
      lowpassFreq: 9500,
      drive: 0,
      chorusMix: 0,
      gain: 0.92
    },
    nylon: {
      name: 'Warm Nylon',
      decayBase: 3.6,
      decaySlope: 1.25,
      brightness: 0.25,
      pickHardness: 0.48,
      bodyLowFreq: 96,
      bodyLowGain: 4.0,
      bodyMidFreq: 196,
      bodyMidGain: 3.6,
      scoopFreq: 540,
      scoopGain: -1.8,
      airFreq: 1850,
      airGain: 1.4,
      highShelfFreq: 3800,
      highShelfGain: -4.5,
      lowpassFreq: 4600,
      drive: 0,
      chorusMix: 0,
      gain: 1.05
    },
    clean: {
      name: 'Clean Electric',
      decayBase: 5.2,
      decaySlope: 1.7,
      brightness: 0.56,
      pickHardness: 0.72,
      bodyLowFreq: 120,
      bodyLowGain: 1.4,
      bodyMidFreq: 340,
      bodyMidGain: 1.8,
      scoopFreq: 750,
      scoopGain: -1.5,
      airFreq: 3100,
      airGain: 4.0,
      highShelfFreq: 5200,
      highShelfGain: 1.5,
      lowpassFreq: 6800,
      drive: 0.12,
      chorusMix: 0.28,
      gain: 0.85
    },
    lead: {
      name: 'Overdrive Lead',
      decayBase: 6.4,
      decaySlope: 2.0,
      brightness: 0.64,
      pickHardness: 0.95,
      bodyLowFreq: 130,
      bodyLowGain: 1.2,
      bodyMidFreq: 950,
      bodyMidGain: 4.2,
      scoopFreq: 360,
      scoopGain: -1.2,
      airFreq: 2150,
      airGain: 3.2,
      highShelfFreq: 4200,
      highShelfGain: -3.0,
      lowpassFreq: 3700,
      drive: 0.85,
      chorusMix: 0.14,
      gain: 0.62
    }
  };

  // Extended Karplus-Strong AudioWorkletProcessor source (inlined as Blob URL)
  const WORKLET_CODE = `
    class KarplusGuitarProcessor extends AudioWorkletProcessor {
      constructor() {
        super();
        this.maxVoices = 16;
        this.maxDelay = Math.ceil(sampleRate / 32) + 8;
        this.voices = [];
        for (let i = 0; i < this.maxVoices; i++) {
          this.voices.push({
            id: null,
            active: false,
            buf: new Float32Array(this.maxDelay),
            writeIdx: 0,
            currentFreq: 220,
            targetFreq: 220,
            baseFreq: 220,
            delaySamples: 200,
            damping: 0.996,
            alpha: 0.35, // 1-pole loop lowpass coefficient (higher = warmer)
            prevLP: 0,
            dcX: 0,
            dcY: 0,
            amp: 0,
            envAge: 0,
            age: 0,
            fadeIn: 0,
            glideRate: 0.0005,
            bendEnv: 0,
            panL: 0.707,
            panR: 0.707,
            energy: 0
          });
        }
        this.nextAge = 1;
        this.port.onmessage = (e) => {
          const msg = e.data;
          if (!msg) return;
          if (msg.type === 'pluck') this.triggerPluck(msg);
          else if (msg.type === 'bend') this.setBend(msg.stringId, msg.semitones, msg.freq);
          else if (msg.type === 'damp') this.dampString(msg.stringId, msg.amount);
          else if (msg.type === 'stopAll') this.stopAll();
        };
      }

      allocVoice(stringId) {
        // Prefer stealing a finished voice, otherwise reuse the same stringId if very quiet, else oldest quietest
        let best = null;
        let bestScore = Infinity;
        for (const v of this.voices) {
          if (!v.active) return v;
          let score = v.energy * 10000 - v.age * 0.0001;
          if (v.id === stringId && v.envAge > 256) score -= 500;
          if (score < bestScore) {
            bestScore = score;
            best = v;
          }
        }
        return best || this.voices[0];
      }

      triggerPluck(p) {
        const v = this.allocVoice(p.stringId);
        const startFreq = Math.max(40, Math.min(2200, p.startFreq || p.freq));
        const baseFreq = Math.max(40, Math.min(2200, p.freq));
        const brightness = Math.max(0.08, Math.min(0.95, p.brightness ?? 0.45));
        const alpha = 0.62 - brightness * 0.48; // loop filter warmth
        const t60 = Math.max(0.7, Math.min(10.0, p.decaySec ?? 3.6));
        const gainPerSample = Math.pow(0.001, 1 / (baseFreq * t60));
        const damping = Math.min(0.9992, Math.max(0.96, gainPerSample));

        const delayLen = Math.max(8, Math.min(this.maxDelay - 4, Math.floor(sampleRate / startFreq)));
        const pickPos = Math.max(0.05, Math.min(0.47, p.pickPos ?? 0.22));
        const combLag = Math.max(1, Math.floor(delayLen * pickPos));
        const hardness = Math.max(0.1, Math.min(1.0, p.pickHardness ?? 0.8));
        const vel = Math.max(0.08, Math.min(1.25, p.velocity ?? 0.75));

        // Generate pick excitation with position comb filter + gentle pre-smoothing
        const raw = new Float32Array(delayLen);
        let lpState = 0;
        const lpCoeff = 0.12 + (1 - hardness) * 0.62 + (1 - vel) * 0.16;
        for (let i = 0; i < delayLen; i++) {
          const white = Math.random() * 2 - 1;
          const phase = i / delayLen;
          // Slight pluck ramp + triangular body impulse mixed with filtered noise
          const tri = phase < pickPos ? phase / pickPos : (1 - phase) / Math.max(0.01, 1 - pickPos);
          const mixed = white * (0.72 + 0.28 * hardness) + (tri * 2 - 1) * 0.34;
          lpState = lpState + (1 - lpCoeff) * (mixed - lpState);
          raw[i] = lpState;
        }

        // Remove mean to prevent initial click/DC
        let mean = 0;
        for (let i = 0; i < delayLen; i++) mean += raw[i];
        mean /= delayLen;

        // Fill ring buffer backward from writeIdx = 0 with comb-filtered pick position excitation
        v.buf.fill(0);
        for (let i = 0; i < delayLen; i++) {
          const c = i >= combLag ? raw[i - combLag] - mean : 0;
          const s = (raw[i] - mean) - 0.86 * c;
          // Smooth very start & end of burst to eliminate transient pop
          const env = i < 6 ? i / 6 : (i > delayLen - 6 ? (delayLen - i) / 6 : 1);
          v.buf[i] = s * env * 0.68;
        }

        v.id = p.stringId;
        v.active = true;
        v.writeIdx = delayLen % this.maxDelay;
        v.currentFreq = startFreq;
        v.targetFreq = baseFreq;
        v.baseFreq = baseFreq;
        v.delaySamples = Math.max(6, Math.min(this.maxDelay - 4, sampleRate / startFreq - alpha));
        v.damping = damping;
        v.alpha = alpha;
        v.prevLP = 0;
        v.dcX = 0;
        v.dcY = 0;
        v.amp = vel;
        v.envAge = 0;
        v.age = this.nextAge++;
        v.fadeIn = 0;
        v.energy = vel;
        v.glideRate = p.glideRate ?? 0.00055; // release bend glide speed

        // Subtle stereo panning matching screen X coordinate
        const pan = Math.max(-0.62, Math.min(0.62, p.pan ?? 0));
        const angle = (pan + 1) * 0.25 * Math.PI;
        v.panL = Math.cos(angle);
        v.panR = Math.sin(angle);
      }

      setBend(stringId, semitones, overrideBaseFreq) {
        const ratio = Math.pow(2, semitones / 12);
        for (const v of this.voices) {
          if (v.active && v.id === stringId) {
            if (overrideBaseFreq) v.baseFreq = overrideBaseFreq;
            v.targetFreq = Math.max(40, Math.min(2200, v.baseFreq * ratio));
            v.glideRate = 0.0032; // responsive finger vibrato / bending
          }
        }
      }

      dampString(stringId, amount) {
        const factor = Math.max(0.1, Math.min(0.999, amount ?? 0.96));
        for (const v of this.voices) {
          if (v.active && v.id === stringId) {
            v.damping = Math.min(v.damping, factor);
          }
        }
      }

      stopAll() {
        for (const v of this.voices) {
          v.damping = 0.94;
        }
      }

      process(inputs, outputs) {
        const out = outputs[0];
        if (!out || out.length === 0) return true;
        const left = out[0];
        const right = out.length > 1 ? out[1] : left;
        const len = left.length;
        const maxD = this.maxDelay;

        left.fill(0);
        if (right !== left) right.fill(0);

        for (let vi = 0; vi < this.maxVoices; vi++) {
          const v = this.voices[vi];
          if (!v.active) continue;

          const buf = v.buf;
          let writeIdx = v.writeIdx;
          let curF = v.currentFreq;
          const tgtF = v.targetFreq;
          const glide = v.glideRate;
          const alpha = v.alpha;
          const oneMinusAlpha = 1 - alpha;
          const damp = v.damping;
          let prevLP = v.prevLP;
          let dcX = v.dcX;
          let dcY = v.dcY;
          const amp = v.amp;
          const panL = v.panL;
          const panR = v.panR;
          let blockPeak = 0;

          for (let i = 0; i < len; i++) {
            // Smooth pitch bend / release twang glide
            if (Math.abs(tgtF - curF) > 0.02) {
              curF += (tgtF - curF) * glide;
            } else {
              curF = tgtF;
            }

            // Phase-delay compensated fractional delay length
            let d = sampleRate / curF - alpha;
            if (d < 4) d = 4;
            if (d > maxD - 3) d = maxD - 3;

            // Linear interpolation read
            let readPos = writeIdx - d;
            if (readPos < 0) readPos += maxD;
            const i0 = Math.floor(readPos);
            const i1 = (i0 + 1) % maxD;
            const frac = readPos - i0;
            const delayed = buf[i0] + frac * (buf[i1] - buf[i0]);

            // Weighted one-pole lowpass + damping feedback
            const lp = oneMinusAlpha * delayed + alpha * prevLP;
            prevLP = lp;
            buf[writeIdx] = lp * damp;

            writeIdx++;
            if (writeIdx >= maxD) writeIdx = 0;

            // DC blocker per voice
            const dcOut = delayed - dcX + 0.995 * dcY;
            dcX = delayed;
            dcY = dcOut;

            // Gentle anti-click start ramp
            let gain = amp;
            if (v.envAge < 48) {
              gain *= v.envAge / 48;
            }
            v.envAge++;

            const s = dcOut * gain;
            const absS = s < 0 ? -s : s;
            if (absS > blockPeak) blockPeak = absS;

            left[i] += s * panL;
            if (right !== left) right[i] += s * panR;
          }

          v.writeIdx = writeIdx;
          v.currentFreq = curF;
          v.prevLP = prevLP;
          v.dcX = dcX;
          v.dcY = dcY;
          v.energy = v.energy * 0.72 + blockPeak * 0.28;

          if (v.envAge > 2048 && v.energy < 0.00018) {
            v.active = false;
            v.energy = 0;
          }
        }

        return true;
      }
    }
    registerProcessor('karplus-guitar-processor', KarplusGuitarProcessor);
  `;

  function makeTubeCurve(driveAmount) {
    const n = 2048;
    const curve = new Float32Array(n);
    const k = 1 + driveAmount * 14;
    for (let i = 0; i < n; i++) {
      const x = (i * 2) / n - 1;
      // Asymmetric soft-clip warmth reminiscent of a tube preamp
      const asym = x + 0.08 * driveAmount * x * x;
      curve[i] = Math.tanh(asym * k) / Math.tanh(k);
    }
    return curve;
  }

  function createReverbImpulse(ctx, seconds = 2.4, decay = 2.8) {
    const sr = ctx.sampleRate;
    const length = Math.floor(sr * seconds);
    const impulse = ctx.createBuffer(2, length, sr);

    // Subtle wooden room early reflections
    const earlyMs = [11, 17, 23, 31, 43, 57];

    for (let ch = 0; ch < 2; ch++) {
      const data = impulse.getChannelData(ch);
      for (let i = 0; i < length; i++) {
        const t = i / length;
        const env = Math.pow(1 - t, decay) * (1 - Math.exp(-i / (sr * 0.012)));
        data[i] = (Math.random() * 2 - 1) * env * 0.42;
      }
      for (let e = 0; e < earlyMs.length; e++) {
        const idx = Math.floor(((earlyMs[e] + ch * 3.1) / 1000) * sr);
        if (idx < length) {
          data[idx] += (e % 2 === 0 ? 0.55 : -0.45) * (1 - e / (earlyMs.length + 1));
        }
      }
    }
    return impulse;
  }

  class GuitarEngine {
    constructor() {
      this.ctx = null;
      this.workletNode = null;
      this.useWorklet = false;
      this.initialized = false;
      this.muted = false;
      this.voiceKey = 'acoustic';
      this.masterVolume = 0.82;
      this.reverbMix = 0.34;
      this.delayMix = 0.16;
      this.sustainScale = 1.08;

      // Tension preview oscillator for pulling/bending strings
      this.tensionOsc = null;
      this.tensionGain = null;
      this.tensionFilter = null;
      this.activeTensionActive = false;

      // Signal metrics
      this.analyser = null;
      this.analyserData = null;
      this.fallbackBuffers = new Map();
    }

    async init() {
      if (this.initialized) {
        if (this.ctx && this.ctx.state === 'suspended') {
          await this.ctx.resume().catch(() => {});
        }
        return;
      }

      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) {
        throw new Error('Web Audio API is not supported in this browser.');
      }

      this.ctx = new AudioCtx({ latencyHint: 'interactive' });

      // Input bus for guitar voices
      this.inputBus = this.ctx.createGain();
      this.inputBus.gain.value = 1.0;

      // Body / Amp EQ chain
      this.hpFilter = this.ctx.createBiquadFilter();
      this.hpFilter.type = 'highpass';
      this.hpFilter.frequency.value = 65;

      this.bodyLow = this.ctx.createBiquadFilter();
      this.bodyLow.type = 'peaking';
      this.bodyLow.Q.value = 2.1;

      this.bodyMid = this.ctx.createBiquadFilter();
      this.bodyMid.type = 'peaking';
      this.bodyMid.Q.value = 2.5;

      this.scoop = this.ctx.createBiquadFilter();
      this.scoop.type = 'peaking';
      this.scoop.Q.value = 1.6;

      this.driveNode = this.ctx.createWaveShaper();
      this.driveNode.oversample = '4x';
      this.drivePreGain = this.ctx.createGain();
      this.drivePreGain.gain.value = 1.0;

      this.airEQ = this.ctx.createBiquadFilter();
      this.airEQ.type = 'peaking';
      this.airEQ.Q.value = 1.2;

      this.highShelf = this.ctx.createBiquadFilter();
      this.highShelf.type = 'highshelf';

      this.lowpass = this.ctx.createBiquadFilter();
      this.lowpass.type = 'lowpass';
      this.lowpass.Q.value = 0.7;

      // Subtle stereo chorus for clean/lead electric voices
      this.chorusDelayL = this.ctx.createDelay(0.08);
      this.chorusDelayR = this.ctx.createDelay(0.08);
      this.chorusDelayL.delayTime.value = 0.017;
      this.chorusDelayR.delayTime.value = 0.024;
      this.chorusGain = this.ctx.createGain();
      this.chorusGain.gain.value = 0;
      const chorusLfo = this.ctx.createOscillator();
      const chorusDepthL = this.ctx.createGain();
      const chorusDepthR = this.ctx.createGain();
      chorusLfo.frequency.value = 0.68;
      chorusDepthL.gain.value = 0.0028;
      chorusDepthR.gain.value = -0.0028;
      chorusLfo.connect(chorusDepthL);
      chorusLfo.connect(chorusDepthR);
      chorusDepthL.connect(this.chorusDelayL.delayTime);
      chorusDepthR.connect(this.chorusDelayR.delayTime);
      chorusLfo.start();
      const chorusMerger = this.ctx.createChannelMerger(2);
      this.chorusDelayL.connect(chorusMerger, 0, 0);
      this.chorusDelayR.connect(chorusMerger, 0, 1);

      // Voice output gain before FX sends
      this.voiceGain = this.ctx.createGain();

      // Tape echo delay send
      this.delayNode = this.ctx.createDelay(1.0);
      this.delayNode.delayTime.value = 0.34;
      this.delayFeedback = this.ctx.createGain();
      this.delayFeedback.gain.value = 0.34;
      this.delayFilter = this.ctx.createBiquadFilter();
      this.delayFilter.type = 'lowpass';
      this.delayFilter.frequency.value = 2400;
      this.delaySend = this.ctx.createGain();
      this.delaySend.gain.value = this.delayMix;

      this.delayNode.connect(this.delayFilter);
      this.delayFilter.connect(this.delayFeedback);
      this.delayFeedback.connect(this.delayNode);
      this.delayFilter.connect(this.delaySend);

      // Convolution reverb send
      this.reverbNode = this.ctx.createConvolver();
      this.reverbNode.buffer = createReverbImpulse(this.ctx, 2.35, 2.75);
      this.reverbSend = this.ctx.createGain();
      this.reverbSend.gain.value = this.reverbMix;
      this.reverbNode.connect(this.reverbSend);

      // Master compressor + ceiling gain + analyser
      this.compressor = this.ctx.createDynamicsCompressor();
      this.compressor.threshold.value = -13;
      this.compressor.knee.value = 18;
      this.compressor.ratio.value = 4.5;
      this.compressor.attack.value = 0.004;
      this.compressor.release.value = 0.16;

      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = this.muted ? 0 : this.masterVolume;

      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 256;
      this.analyserData = new Uint8Array(this.analyser.frequencyBinCount);

      // Wire main chain
      this.inputBus.connect(this.hpFilter);
      this.hpFilter.connect(this.bodyLow);
      this.bodyLow.connect(this.bodyMid);
      this.bodyMid.connect(this.scoop);
      this.scoop.connect(this.drivePreGain);
      this.drivePreGain.connect(this.driveNode);
      this.driveNode.connect(this.airEQ);
      this.airEQ.connect(this.highShelf);
      this.highShelf.connect(this.lowpass);

      this.lowpass.connect(this.voiceGain);
      this.lowpass.connect(this.chorusDelayL);
      this.lowpass.connect(this.chorusDelayR);
      chorusMerger.connect(this.chorusGain);
      this.chorusGain.connect(this.voiceGain);

      this.voiceGain.connect(this.compressor);
      this.voiceGain.connect(this.delayNode);
      this.voiceGain.connect(this.reverbNode);
      this.delaySend.connect(this.compressor);
      this.reverbSend.connect(this.compressor);

      this.compressor.connect(this.masterGain);
      this.masterGain.connect(this.analyser);
      this.analyser.connect(this.ctx.destination);

      // Soft bowed tension harmonic preview (used when pulling a new string out of air or bending)
      this.tensionOsc = this.ctx.createOscillator();
      this.tensionOsc.type = 'triangle';
      this.tensionOsc.frequency.value = 220;
      this.tensionFilter = this.ctx.createBiquadFilter();
      this.tensionFilter.type = 'lowpass';
      this.tensionFilter.frequency.value = 680;
      this.tensionGain = this.ctx.createGain();
      this.tensionGain.gain.value = 0;
      this.tensionOsc.connect(this.tensionFilter);
      this.tensionFilter.connect(this.tensionGain);
      this.tensionGain.connect(this.voiceGain);
      this.tensionOsc.start();

      // Load AudioWorklet for real-time fractional-delay bending & zero-latency synthesis
      try {
        if (this.ctx.audioWorklet && typeof Blob !== 'undefined') {
          const blob = new Blob([WORKLET_CODE], { type: 'application/javascript' });
          const url = URL.createObjectURL(blob);
          await this.ctx.audioWorklet.addModule(url);
          URL.revokeObjectURL(url);
          this.workletNode = new AudioWorkletNode(this.ctx, 'karplus-guitar-processor', {
            numberOfInputs: 0,
            numberOfOutputs: 1,
            outputChannelCount: [2]
          });
          this.workletNode.connect(this.inputBus);
          this.useWorklet = true;
        }
      } catch (err) {
        console.warn('AudioWorklet unavailable, falling back to AudioBuffer Karplus-Strong:', err);
        this.useWorklet = false;
      }

      this.setVoice(this.voiceKey);
      this.initialized = true;

      if (this.ctx.state === 'suspended') {
        await this.ctx.resume().catch(() => {});
      }
    }

    ensureReady() {
      if (this.ctx && this.ctx.state === 'suspended') {
        this.ctx.resume().catch(() => {});
      }
    }

    setVoice(voiceKey) {
      this.voiceKey = VOICE_PRESETS[voiceKey] ? voiceKey : 'acoustic';
      if (!this.ctx) return;
      const p = VOICE_PRESETS[this.voiceKey];
      const now = this.ctx.currentTime;

      this.bodyLow.frequency.setTargetAtTime(p.bodyLowFreq, now, 0.04);
      this.bodyLow.gain.setTargetAtTime(p.bodyLowGain, now, 0.04);
      this.bodyMid.frequency.setTargetAtTime(p.bodyMidFreq, now, 0.04);
      this.bodyMid.gain.setTargetAtTime(p.bodyMidGain, now, 0.04);
      this.scoop.frequency.setTargetAtTime(p.scoopFreq, now, 0.04);
      this.scoop.gain.setTargetAtTime(p.scoopGain, now, 0.04);
      this.airEQ.frequency.setTargetAtTime(p.airFreq, now, 0.04);
      this.airEQ.gain.setTargetAtTime(p.airGain, now, 0.04);
      this.highShelf.frequency.setTargetAtTime(p.highShelfFreq, now, 0.04);
      this.highShelf.gain.setTargetAtTime(p.highShelfGain, now, 0.04);
      this.lowpass.frequency.setTargetAtTime(p.lowpassFreq, now, 0.04);

      if (p.drive > 0.01) {
        this.driveNode.curve = makeTubeCurve(p.drive);
        this.drivePreGain.gain.setTargetAtTime(1 + p.drive * 1.4, now, 0.04);
      } else {
        this.driveNode.curve = null;
        this.drivePreGain.gain.setTargetAtTime(1.0, now, 0.04);
      }

      this.chorusGain.gain.setTargetAtTime(p.chorusMix, now, 0.04);
      this.voiceGain.gain.setTargetAtTime(p.gain, now, 0.04);
    }

    setMasterVolume(val) {
      this.masterVolume = Math.max(0, Math.min(1, val));
      if (this.ctx && !this.muted) {
        this.masterGain.gain.setTargetAtTime(this.masterVolume, this.ctx.currentTime, 0.025);
      }
    }

    setMuted(flag) {
      this.muted = !!flag;
      if (this.ctx) {
        this.masterGain.gain.setTargetAtTime(this.muted ? 0 : this.masterVolume, this.ctx.currentTime, 0.025);
      }
    }

    setReverb(val) {
      this.reverbMix = Math.max(0, Math.min(1, val));
      if (this.ctx) {
        this.reverbSend.gain.setTargetAtTime(this.reverbMix * 0.9, this.ctx.currentTime, 0.03);
      }
    }

    setDelay(val) {
      this.delayMix = Math.max(0, Math.min(0.85, val));
      if (this.ctx) {
        this.delaySend.gain.setTargetAtTime(this.delayMix * 0.85, this.ctx.currentTime, 0.03);
      }
    }

    setSustain(val) {
      this.sustainScale = Math.max(0.5, Math.min(2.0, val));
    }

    getDecaySeconds(midi) {
      const p = VOICE_PRESETS[this.voiceKey];
      // Lower notes ring significantly longer than high treble strings
      const bassFactor = Math.max(0.52, 1.38 - (midi - 40) * 0.022);
      return p.decayBase * bassFactor * this.sustainScale;
    }

    pluck(stringId, midi, options = {}) {
      if (!this.initialized) return 3.0;
      this.ensureReady();

      const p = VOICE_PRESETS[this.voiceKey];
      const baseFreq = midiToFreq(midi);
      const bendStartSt = options.bendStartSt ?? 0;
      const startFreq = baseFreq * Math.pow(2, bendStartSt / 12);
      const velocity = Math.max(0.14, Math.min(1.18, options.velocity ?? 0.78));
      const pickPos = Math.max(0.06, Math.min(0.45, options.pickPos ?? 0.23));
      const pan = Math.max(-0.62, Math.min(0.62, options.pan ?? 0));
      const decaySec = this.getDecaySeconds(midi);

      if (this.useWorklet && this.workletNode) {
        this.workletNode.port.postMessage({
          type: 'pluck',
          stringId,
          freq: baseFreq,
          startFreq,
          velocity,
          pickPos,
          pan,
          decaySec,
          brightness: Math.min(0.95, p.brightness * (0.72 + velocity * 0.36) + (0.28 - Math.min(0.28, pickPos)) * 0.45),
          pickHardness: Math.min(1.0, p.pickHardness * (0.78 + velocity * 0.28)),
          glideRate: bendStartSt > 0.2 ? 0.00048 : 0.001
        });
      } else {
        this.playFallbackPluck(baseFreq, startFreq, velocity, pickPos, pan, decaySec, p);
      }

      return decaySec;
    }

    setBend(stringId, semitones, overrideBaseMidi) {
      if (!this.initialized || !this.useWorklet || !this.workletNode) return;
      const overrideFreq = overrideBaseMidi !== undefined ? midiToFreq(overrideBaseMidi) : undefined;
      this.workletNode.port.postMessage({
        type: 'bend',
        stringId,
        semitones: Math.max(-2, Math.min(7, semitones)),
        freq: overrideFreq
      });
    }

    dampString(stringId, amount = 0.96) {
      if (this.useWorklet && this.workletNode) {
        this.workletNode.port.postMessage({ type: 'damp', stringId, amount });
      }
    }

    // Subtle resonant hum when pulling out a new string or holding a string taut
    updateTensionTone(active, midi = 55, intensity = 0.2) {
      if (!this.ctx || !this.tensionGain || !this.tensionOsc) return;
      const now = this.ctx.currentTime;
      if (!active) {
        if (this.activeTensionActive) {
          this.tensionGain.gain.setTargetAtTime(0, now, 0.035);
          this.activeTensionActive = false;
        }
        return;
      }
      this.ensureReady();
      this.activeTensionActive = true;
      const freq = midiToFreq(midi);
      this.tensionOsc.frequency.setTargetAtTime(freq, now, 0.03);
      this.tensionFilter.frequency.setTargetAtTime(Math.min(1800, 320 + intensity * 1200), now, 0.04);
      this.tensionGain.gain.setTargetAtTime(Math.min(0.065, 0.014 + intensity * 0.045), now, 0.04);
    }

    // Crisp crystalline lock chime when a newly pulled string snaps into place in air
    playLockChime(midi) {
      if (!this.ctx) return;
      this.ensureReady();
      const now = this.ctx.currentTime;
      const freq = midiToFreq(midi);
      const osc = this.ctx.createOscillator();
      const g = this.ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq * 2, now);
      osc.frequency.exponentialRampToValueAtTime(freq, now + 0.09);
      g.gain.setValueAtTime(0.0001, now);
      g.gain.linearRampToValueAtTime(0.11, now + 0.008);
      g.gain.exponentialRampToValueAtTime(0.0001, now + 0.38);
      osc.connect(g);
      g.connect(this.voiceGain);
      osc.start(now);
      osc.stop(now + 0.42);
    }

    // Soft snap when cutting a string in Erase mode
    playCutSnap(midi) {
      if (!this.ctx) return;
      this.ensureReady();
      const now = this.ctx.currentTime;
      const osc = this.ctx.createOscillator();
      const g = this.ctx.createGain();
      osc.type = 'triangle';
      const f = midiToFreq(midi);
      osc.frequency.setValueAtTime(f * 1.15, now);
      osc.frequency.exponentialRampToValueAtTime(Math.max(55, f * 0.45), now + 0.12);
      g.gain.setValueAtTime(0.12, now);
      g.gain.exponentialRampToValueAtTime(0.0001, now + 0.14);
      osc.connect(g);
      g.connect(this.voiceGain);
      osc.start(now);
      osc.stop(now + 0.15);
    }

    stopAll() {
      if (this.useWorklet && this.workletNode) {
        this.workletNode.port.postMessage({ type: 'stopAll' });
      }
    }

    // Soft airy percussive chord whoosh when clapping hands together to clear the screen
    playClapClear() {
      if (!this.ctx) return;
      this.ensureReady();
      const now = this.ctx.currentTime;

      // Soft wooden body thump
      const osc = this.ctx.createOscillator();
      const og = this.ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(165, now);
      osc.frequency.exponentialRampToValueAtTime(58, now + 0.16);
      og.gain.setValueAtTime(0.0001, now);
      og.gain.linearRampToValueAtTime(0.22, now + 0.006);
      og.gain.exponentialRampToValueAtTime(0.0001, now + 0.24);
      osc.connect(og);
      og.connect(this.voiceGain);
      osc.start(now);
      osc.stop(now + 0.26);

      // Filtered airy shimmer sweep
      const len = Math.floor(this.ctx.sampleRate * 0.22);
      const buf = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
      const data = buf.getChannelData(0);
      for (let i = 0; i < len; i++) {
        data[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 2.1);
      }
      const noise = this.ctx.createBufferSource();
      noise.buffer = buf;
      const bp = this.ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.setValueAtTime(1400, now);
      bp.frequency.exponentialRampToValueAtTime(340, now + 0.2);
      bp.Q.value = 1.2;
      const ng = this.ctx.createGain();
      ng.gain.setValueAtTime(0.24, now);
      ng.gain.exponentialRampToValueAtTime(0.0001, now + 0.22);
      noise.connect(bp);
      bp.connect(ng);
      ng.connect(this.voiceGain);
      noise.start(now);
    }

    playFallbackPluck(baseFreq, startFreq, velocity, pickPos, pan, decaySec, preset) {
      const sr = this.ctx.sampleRate;
      const dur = Math.min(3.5, decaySec);
      const total = Math.floor(sr * dur);
      const buf = this.ctx.createBuffer(1, total, sr);
      const out = buf.getChannelData(0);

      const alpha = 0.62 - preset.brightness * 0.48;
      const delayLen = Math.max(8, Math.floor(sr / baseFreq));
      const ring = new Float32Array(delayLen);
      const combLag = Math.max(1, Math.floor(delayLen * pickPos));
      const raw = new Float32Array(delayLen);
      for (let i = 0; i < delayLen; i++) raw[i] = Math.random() * 2 - 1;
      for (let i = 0; i < delayLen; i++) {
        ring[i] = (raw[i] - 0.8 * (i >= combLag ? raw[i - combLag] : 0)) * 0.55;
      }

      const damp = Math.min(0.999, Math.pow(0.001, 1 / (baseFreq * dur)));
      let idx = 0;
      let prev = 0;
      for (let i = 0; i < total; i++) {
        const cur = ring[idx];
        const lp = (1 - alpha) * cur + alpha * prev;
        prev = lp;
        ring[idx] = lp * damp;
        idx = (idx + 1) % delayLen;
        out[i] = cur * velocity;
      }

      const src = this.ctx.createBufferSource();
      src.buffer = buf;
      if (Math.abs(startFreq - baseFreq) > 1) {
        src.playbackRate.setValueAtTime(startFreq / baseFreq, this.ctx.currentTime);
        src.playbackRate.exponentialRampToValueAtTime(1.0, this.ctx.currentTime + 0.14);
      }

      const panner = this.ctx.createStereoPanner ? this.ctx.createStereoPanner() : null;
      if (panner) {
        panner.pan.value = pan;
        src.connect(panner);
        panner.connect(this.inputBus);
      } else {
        src.connect(this.inputBus);
      }
      src.start();
    }

    getOutputLevel() {
      if (!this.analyser || !this.analyserData) return 0;
      this.analyser.getByteTimeDomainData(this.analyserData);
      let sum = 0;
      for (let i = 0; i < this.analyserData.length; i++) {
        const v = (this.analyserData[i] - 128) / 128;
        sum += v * v;
      }
      return Math.min(1, Math.sqrt(sum / this.analyserData.length) * 3.8);
    }
  }

  global.AirGuitar = global.AirGuitar || {};
  global.AirGuitar.GuitarEngine = GuitarEngine;
  global.AirGuitar.VOICE_PRESETS = VOICE_PRESETS;
})(window);
