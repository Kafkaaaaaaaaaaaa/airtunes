(function (global) {
  'use strict';

  const { midiToFreq, buildScaleMidiList } = global.AirGuitar.Theory;

  function createHallImpulse(ctx, seconds = 3.1, decay = 2.4) {
    const sr = ctx.sampleRate;
    const len = Math.floor(sr * seconds);
    const buf = ctx.createBuffer(2, len, sr);
    const early = [19, 29, 41, 53, 67, 83];
    for (let ch = 0; ch < 2; ch++) {
      const data = buf.getChannelData(ch);
      for (let i = 0; i < len; i++) {
        const t = i / len;
        const env = Math.pow(1 - t, decay) * (1 - Math.exp(-i / (sr * 0.025)));
        data[i] = (Math.random() * 2 - 1) * env * 0.34;
      }
      for (let e = 0; e < early.length; e++) {
        const idx = Math.floor(((early[e] + ch * 5.2) / 1000) * sr);
        if (idx < len) data[idx] += (e % 2 === 0 ? 0.38 : -0.32) * (1 - e / (early.length + 1));
      }
    }
    return buf;
  }

  class OrchestraEngine {
    constructor() {
      this.ctx = null;
      this.initialized = false;
      this.muted = false;
      this.masterVolume = 0.82;
      this.reverbMix = 0.45;
      this.scaleKey = 'minorPentatonicE';
      this.active = false;

      // Live orchestral section levels (0..1) for visual stage arcs
      this.levels = {
        strings: 0,
        brass: 0,
        cello: 0,
        harp: 0,
        timpani: 0
      };
      this.currentChordIdx = 0;
      this.lastTimpaniAt = 0;
    }

    async init(existingCtx) {
      if (this.initialized) {
        if (this.ctx && this.ctx.state === 'suspended') {
          await this.ctx.resume().catch(() => {});
        }
        return;
      }

      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      this.ctx = existingCtx || new AudioCtx({ latencyHint: 'interactive' });

      // Dedicated concert hall bus
      this.hallInput = this.ctx.createGain();
      this.hallInput.gain.value = 1.0;

      this.reverb = this.ctx.createConvolver();
      this.reverb.buffer = createHallImpulse(this.ctx, 3.1, 2.35);
      this.reverbGain = this.ctx.createGain();
      this.reverbGain.gain.value = this.reverbMix * 0.85;

      this.dryGain = this.ctx.createGain();
      this.dryGain.gain.value = 0.72;

      this.compressor = this.ctx.createDynamicsCompressor();
      this.compressor.threshold.value = -14;
      this.compressor.knee.value = 20;
      this.compressor.ratio.value = 4.0;
      this.compressor.attack.value = 0.012;
      this.compressor.release.value = 0.22;

      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = this.muted ? 0 : this.masterVolume;

      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 256;
      this.analyserData = new Uint8Array(this.analyser.frequencyBinCount);

      this.hallInput.connect(this.dryGain);
      this.hallInput.connect(this.reverb);
      this.reverb.connect(this.reverbGain);
      this.dryGain.connect(this.compressor);
      this.reverbGain.connect(this.compressor);
      this.compressor.connect(this.masterGain);
      this.masterGain.connect(this.analyser);
      this.analyser.connect(this.ctx.destination);

      // Shared vibrato LFO for expressive bowed strings
      this.vibratoLfo = this.ctx.createOscillator();
      this.vibratoLfo.frequency.value = 5.3;
      this.vibratoLfo.start();

      // ── 1. High Violin Ensemble (3 detuned warm voices) ──
      this.violinFilter = this.ctx.createBiquadFilter();
      this.violinFilter.type = 'lowpass';
      this.violinFilter.frequency.value = 950;
      this.violinFilter.Q.value = 1.0;
      this.violinGain = this.ctx.createGain();
      this.violinGain.gain.value = 0.0001;
      this.violinPan = this.ctx.createStereoPanner();
      this.violinPan.pan.value = 0.16;

      this.violinVibDepth = this.ctx.createGain();
      this.violinVibDepth.gain.value = 2.6;
      this.vibratoLfo.connect(this.violinVibDepth);

      this.violinOscs = [-7.5, 0, 8.2].map((detune, idx) => {
        const osc = this.ctx.createOscillator();
        osc.type = idx === 1 ? 'triangle' : 'sawtooth';
        osc.frequency.value = 330;
        osc.detune.value = detune;
        this.violinVibDepth.connect(osc.detune);
        const g = this.ctx.createGain();
        g.gain.value = idx === 1 ? 0.36 : 0.21;
        osc.connect(g);
        g.connect(this.violinFilter);
        osc.start();
        return osc;
      });

      this.violinFilter.connect(this.violinGain);
      this.violinGain.connect(this.violinPan);
      this.violinPan.connect(this.hallInput);

      // ── 2. French Horn / Warm Brass Swell (fundamental + warm fifth) ──
      this.brassFilter = this.ctx.createBiquadFilter();
      this.brassFilter.type = 'lowpass';
      this.brassFilter.frequency.value = 520;
      this.brassFilter.Q.value = 1.4;
      this.brassGain = this.ctx.createGain();
      this.brassGain.gain.value = 0.0001;
      this.brassOscs = [1, 1.498].map((ratio, idx) => {
        const osc = this.ctx.createOscillator();
        osc.type = 'sawtooth';
        osc.frequency.value = 165 * ratio;
        osc.detune.value = idx === 0 ? -3 : 3;
        const g = this.ctx.createGain();
        g.gain.value = idx === 0 ? 0.26 : 0.14;
        osc.connect(g);
        g.connect(this.brassFilter);
        osc.start();
        return { osc, ratio };
      });
      this.brassFilter.connect(this.brassGain);
      this.brassGain.connect(this.hallInput);

      // ── 3. Warm Cello / Double Bass Harmonic Bed (root + fifth + octave) ──
      this.celloFilter = this.ctx.createBiquadFilter();
      this.celloFilter.type = 'lowpass';
      this.celloFilter.frequency.value = 420;
      this.celloFilter.Q.value = 0.9;
      this.celloGain = this.ctx.createGain();
      this.celloGain.gain.value = 0.0001;
      this.celloPan = this.ctx.createStereoPanner();
      this.celloPan.pan.value = -0.22;

      this.celloOscs = [0.5, 1, 1.498, 2].map((mult, idx) => {
        const osc = this.ctx.createOscillator();
        osc.type = idx % 2 === 0 ? 'sawtooth' : 'triangle';
        osc.frequency.value = 82.4 * mult;
        osc.detune.value = (idx - 1.5) * 4;
        const g = this.ctx.createGain();
        g.gain.value = idx === 0 ? 0.24 : (idx === 1 ? 0.28 : 0.15);
        osc.connect(g);
        g.connect(this.celloFilter);
        osc.start();
        return { osc, mult };
      });
      this.celloFilter.connect(this.celloGain);
      this.celloGain.connect(this.celloPan);
      this.celloPan.connect(this.hallInput);

      this.initialized = true;
    }

    setScale(scaleKey) {
      this.scaleKey = scaleKey || 'minorPentatonicE';
    }

    setMasterVolume(val) {
      this.masterVolume = Math.max(0, Math.min(1, val));
      if (this.ctx && !this.muted) {
        this.masterGain.gain.setTargetAtTime(this.masterVolume, this.ctx.currentTime, 0.04);
      }
    }

    setMuted(flag) {
      this.muted = !!flag;
      if (this.ctx) {
        this.masterGain.gain.setTargetAtTime(this.muted ? 0 : this.masterVolume, this.ctx.currentTime, 0.04);
      }
    }

    setReverb(val) {
      this.reverbMix = Math.max(0, Math.min(1, val));
      if (this.ctx) {
        this.reverbGain.gain.setTargetAtTime(this.reverbMix * 0.9, this.ctx.currentTime, 0.05);
      }
    }

    // Continuous conductor update for bowed Strings + French Horns + Cellos
    updateConductor({ active, leadMidi, leadEnergy, leadPan, bassMidi, bassEnergy, brassEnergy, openFactor }) {
      if (!this.initialized || !this.ctx) return;
      const now = this.ctx.currentTime;
      this.active = active;

      if (!active) {
        this.violinGain.gain.setTargetAtTime(0.0001, now, 0.22);
        this.brassGain.gain.setTargetAtTime(0.0001, now, 0.26);
        this.celloGain.gain.setTargetAtTime(0.0001, now, 0.28);
        this.levels.strings *= 0.88;
        this.levels.brass *= 0.86;
        this.levels.cello *= 0.88;
        this.levels.harp *= 0.9;
        this.levels.timpani *= 0.88;
        return;
      }

      if (this.ctx.state === 'suspended') {
        this.ctx.resume().catch(() => {});
      }

      // Violin soaring lead
      const vFreq = midiToFreq(leadMidi);
      for (const osc of this.violinOscs) {
        osc.frequency.setTargetAtTime(vFreq, now, 0.065);
      }
      const vTargetGain = Math.max(0.0001, Math.min(0.42, leadEnergy * 0.36));
      const vCutoff = 560 + Math.pow(leadEnergy, 0.85) * 2400 + openFactor * 650;
      this.violinGain.gain.setTargetAtTime(vTargetGain, now, 0.09);
      this.violinFilter.frequency.setTargetAtTime(Math.min(4400, vCutoff), now, 0.08);
      this.violinPan.pan.setTargetAtTime(Math.max(-0.65, Math.min(0.65, leadPan || 0)), now, 0.08);
      this.violinVibDepth.gain.setTargetAtTime(1.8 + leadEnergy * 5.2, now, 0.12);

      // Cello / Bass lush harmonic bed
      const cFreq = midiToFreq(bassMidi);
      for (const item of this.celloOscs) {
        item.osc.frequency.setTargetAtTime(cFreq * item.mult, now, 0.14);
      }
      const cTargetGain = Math.max(0.0001, Math.min(0.46, bassEnergy * 0.42));
      this.celloGain.gain.setTargetAtTime(cTargetGain, now, 0.14);
      this.celloFilter.frequency.setTargetAtTime(260 + bassEnergy * 620, now, 0.14);

      // French Horn / Brass crescendo swell
      const bFreq = midiToFreq(bassMidi + 12);
      for (const item of this.brassOscs) {
        item.osc.frequency.setTargetAtTime(bFreq * item.ratio, now, 0.12);
      }
      const brTarget = Math.max(0.0001, Math.min(0.32, brassEnergy * 0.28));
      this.brassGain.gain.setTargetAtTime(brTarget, now, 0.14);
      this.brassFilter.frequency.setTargetAtTime(380 + brassEnergy * 1550, now, 0.12);

      // Smooth visual levels
      this.levels.strings = this.levels.strings * 0.72 + leadEnergy * 0.28;
      this.levels.cello = this.levels.cello * 0.76 + bassEnergy * 0.24;
      this.levels.brass = this.levels.brass * 0.78 + brassEnergy * 0.22;
      this.levels.harp *= 0.91;
      this.levels.timpani *= 0.9;
    }

    // Individual shimmering concert harp / celeste pluck triggered by fluttering fingers!
    triggerHarp(midi, velocity = 0.65, pan = 0) {
      if (!this.initialized || !this.ctx) return;
      if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
      const now = this.ctx.currentTime;
      const freq = midiToFreq(midi);
      const vel = Math.max(0.15, Math.min(1.0, velocity));

      const osc1 = this.ctx.createOscillator();
      const osc2 = this.ctx.createOscillator();
      osc1.type = 'triangle';
      osc2.type = 'sine';
      osc1.frequency.value = freq;
      osc2.frequency.value = freq * 2; // sparkling celeste overtone

      const filter = this.ctx.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.setValueAtTime(Math.min(6800, freq * (4 + vel * 5)), now);
      filter.frequency.exponentialRampToValueAtTime(Math.max(420, freq * 1.4), now + 1.3);

      const g = this.ctx.createGain();
      g.gain.setValueAtTime(0.0001, now);
      g.gain.linearRampToValueAtTime(0.18 * vel, now + 0.012);
      g.gain.exponentialRampToValueAtTime(0.0001, now + 1.65 + (1 - Math.min(1, (midi - 48) / 36)) * 0.8);

      const g2 = this.ctx.createGain();
      g2.gain.value = 0.34;

      const panner = this.ctx.createStereoPanner();
      panner.pan.value = Math.max(-0.7, Math.min(0.7, pan));

      osc1.connect(filter);
      osc2.connect(g2);
      g2.connect(filter);
      filter.connect(g);
      g.connect(panner);
      panner.connect(this.hallInput);

      osc1.start(now);
      osc2.start(now);
      osc1.stop(now + 2.6);
      osc2.stop(now + 2.6);

      this.levels.harp = Math.min(1, Math.max(this.levels.harp, 0.35 + vel * 0.65));
    }

    // Resonant orchestral kettle-drum accent on sharp downward baton flick!
    triggerTimpani(bassMidi, velocity = 0.7) {
      if (!this.initialized || !this.ctx) return;
      const nowMs = performance.now();
      if (nowMs - this.lastTimpaniAt < 420) return;
      this.lastTimpaniAt = nowMs;

      if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
      const now = this.ctx.currentTime;
      const targetFreq = Math.max(55, Math.min(130, midiToFreq(bassMidi)));
      const vel = Math.max(0.25, Math.min(1.0, velocity));

      const osc = this.ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(targetFreq * 1.38, now);
      osc.frequency.exponentialRampToValueAtTime(targetFreq, now + 0.14);

      const g = this.ctx.createGain();
      g.gain.setValueAtTime(0.0001, now);
      g.gain.linearRampToValueAtTime(0.32 * vel, now + 0.015);
      g.gain.exponentialRampToValueAtTime(0.0001, now + 1.35);

      osc.connect(g);
      g.connect(this.hallInput);
      osc.start(now);
      osc.stop(now + 1.45);

      this.levels.timpani = Math.min(1, 0.5 + vel * 0.5);
    }

    // Silky hush / fade when leaving Orchestra mode or clapping to clear
    silence() {
      if (!this.initialized || !this.ctx) return;
      const now = this.ctx.currentTime;
      this.violinGain.gain.setTargetAtTime(0.0001, now, 0.14);
      this.brassGain.gain.setTargetAtTime(0.0001, now, 0.16);
      this.celloGain.gain.setTargetAtTime(0.0001, now, 0.18);
      this.active = false;
    }

    // Choose musical scale lists for upper melody & lower bass accompaniment
    getScaleVoices() {
      const treble = buildScaleMidiList(this.scaleKey, 55, 84);
      const bass = buildScaleMidiList(this.scaleKey, 36, 52);
      return { treble, bass };
    }

    getOutputLevel() {
      if (!this.analyser || !this.analyserData) return 0;
      this.analyser.getByteTimeDomainData(this.analyserData);
      let sum = 0;
      for (let i = 0; i < this.analyserData.length; i++) {
        const v = (this.analyserData[i] - 128) / 128;
        sum += v * v;
      }
      return Math.min(1, Math.sqrt(sum / this.analyserData.length) * 3.2);
    }
  }

  global.AirGuitar = global.AirGuitar || {};
  global.AirGuitar.OrchestraEngine = OrchestraEngine;
})(window);
