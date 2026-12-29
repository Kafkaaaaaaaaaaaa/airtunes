(function (global) {
  'use strict';

  const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

  const SCALES = {
    minorPentatonicE: { name: 'E Minor Pentatonic', root: 4, intervals: [0, 3, 5, 7, 10] },
    eMinor:           { name: 'E Minor',            root: 4, intervals: [0, 2, 3, 5, 7, 8, 10] },
    gMajor:           { name: 'G Major',            root: 7, intervals: [0, 2, 4, 5, 7, 9, 11] },
    cMajor:           { name: 'C Major',            root: 0, intervals: [0, 2, 4, 5, 7, 9, 11] },
    dDorian:          { name: 'D Dorian',           root: 2, intervals: [0, 2, 3, 5, 7, 9, 10] },
    aMinor:           { name: 'A Minor',            root: 9, intervals: [0, 2, 3, 5, 7, 8, 10] },
    chromatic:        { name: 'Chromatic',          root: 0, intervals: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] }
  };

  const CHORD_TEMPLATES = [
    { name: '',      intervals: [0, 4, 7] },
    { name: 'm',     intervals: [0, 3, 7] },
    { name: '5',     intervals: [0, 7] },
    { name: 'sus2',  intervals: [0, 2, 7] },
    { name: 'sus4',  intervals: [0, 5, 7] },
    { name: 'dim',   intervals: [0, 3, 6] },
    { name: 'aug',   intervals: [0, 4, 8] },
    { name: 'maj7',  intervals: [0, 4, 7, 11] },
    { name: '7',     intervals: [0, 4, 7, 10] },
    { name: 'm7',    intervals: [0, 3, 7, 10] },
    { name: 'add9',  intervals: [0, 2, 4, 7] },
    { name: 'madd9', intervals: [0, 2, 3, 7] },
    { name: '6',     intervals: [0, 4, 7, 9] },
    { name: 'm6',    intervals: [0, 3, 7, 9] }
  ];

  function midiToFreq(midi) {
    return 440 * Math.pow(2, (midi - 69) / 12);
  }

  function freqToMidi(freq) {
    return 69 + 12 * Math.log2(Math.max(freq, 20) / 440);
  }

  function midiToName(midi) {
    const rounded = Math.round(midi);
    const octave = Math.floor(rounded / 12) - 1;
    const note = NOTE_NAMES[((rounded % 12) + 12) % 12];
    return `${note}${octave}`;
  }

  function noteColor(midi) {
    // Cohesive metallic-luthier palette: warm bronze-gold bass -> champagne mid -> steel-pearl treble
    const t = Math.max(0, Math.min(1, (midi - 40) / 36));
    const core = lerpRGB([242, 198, 128], [220, 236, 255], t);
    const glow = lerpRGB([236, 162, 74], [140, 196, 255], t);
    const coreHex = `rgb(${core[0]}, ${core[1]}, ${core[2]})`;
    const glowRgb = `${glow[0]}, ${glow[1]}, ${glow[2]}`;
    return { coreHex, glowRgb, gauge: 1.95 - t * 1.1 };
  }

  function lerpRGB(a, b, t) {
    return [
      Math.round(a[0] + (b[0] - a[0]) * t),
      Math.round(a[1] + (b[1] - a[1]) * t),
      Math.round(a[2] + (b[2] - a[2]) * t)
    ];
  }

  function buildScaleMidiList(scaleKey, minMidi = 40, maxMidi = 84) {
    const scale = SCALES[scaleKey] || SCALES.minorPentatonicE;
    const list = [];
    for (let m = minMidi; m <= maxMidi; m++) {
      const pc = ((m - scale.root) % 12 + 12) % 12;
      if (scale.intervals.includes(pc)) list.push(m);
    }
    return list;
  }

  function snapMidiToScale(targetMidi, scaleKey) {
    if (scaleKey === 'chromatic') return Math.round(targetMidi);
    const notes = buildScaleMidiList(scaleKey, 36, 88);
    let best = notes[0];
    let bestDist = Infinity;
    for (const m of notes) {
      const d = Math.abs(m - targetMidi);
      if (d < bestDist) {
        bestDist = d;
        best = m;
      }
    }
    return best;
  }

  // Acoustic physics: shorter string -> higher pitch, longer string -> lower pitch
  function lengthToMidi(lengthPx, viewportDiag, scaleKey) {
    const norm = Math.max(0.06, Math.min(0.95, lengthPx / Math.max(viewportDiag * 0.72, 420)));
    // Log-inverse mapping mimics real vibrating string length ratios (f ~ 1/L)
    const rawMidi = 76 - Math.log2(norm / 0.14) * 11.2;
    const clamped = Math.max(40, Math.min(82, rawMidi));
    return snapMidiToScale(clamped, scaleKey);
  }

  function detectChord(activeMidis) {
    if (!activeMidis || activeMidis.length < 3) return null;
    const pitchClasses = [...new Set(activeMidis.map((m) => ((Math.round(m) % 12) + 12) % 12))];
    if (pitchClasses.length < 2) return null;

    let bestMatch = null;
    let bestScore = -Infinity;

    for (const root of pitchClasses) {
      const rel = pitchClasses.map((pc) => (pc - root + 12) % 12);
      for (const tpl of CHORD_TEMPLATES) {
        const matched = tpl.intervals.filter((iv) => rel.includes(iv)).length;
        if (matched < Math.min(3, tpl.intervals.length)) continue;
        if (tpl.intervals.length === 2 && pitchClasses.length > 2) continue;
        const extras = rel.filter((iv) => !tpl.intervals.includes(iv)).length;
        const score = matched * 3 - extras * 2.2 - (tpl.intervals.length - matched) * 1.4;
        if (score > bestScore && extras <= 1) {
          bestScore = score;
          bestMatch = NOTE_NAMES[root] + tpl.name;
        }
      }
    }
    return bestMatch;
  }

  function buildPresetStrings(presetKey, width, height) {
    if (presetKey === 'clear') return [];

    const padX = Math.max(76, Math.min(width * 0.13, 180));
    const leftX = padX;
    const rightX = width - padX;
    const centerY = height * 0.49;

    if (presetKey === 'standard') {
      // Classic 6-string guitar tuning E2 A2 D3 G3 B3 E4 (low E slightly lower, slight diagonal luthiery fan)
      const midis = [40, 45, 50, 55, 59, 64];
      const spanY = Math.min(height * 0.44, 340);
      const tilt = Math.min(height * 0.032, 26);
      return midis.map((midi, i) => {
        const frac = i / (midis.length - 1);
        const y = centerY + (0.5 - frac) * spanY;
        const bassOffset = (0.5 - frac) * tilt;
        return {
          a: { x: leftX, y: y + bassOffset * 0.5 },
          b: { x: rightX, y: y - bassOffset * 0.5 },
          baseMidi: midi,
          label: `S${6 - i}`
        };
      });
    }

    if (presetKey === 'openG') {
      // Resonant Open G tuning: D2 G2 D3 G3 B3 D4
      const midis = [38, 43, 50, 55, 59, 62];
      const spanY = Math.min(height * 0.46, 350);
      const tilt = Math.min(height * 0.03, 24);
      return midis.map((midi, i) => {
        const frac = i / (midis.length - 1);
        const y = centerY + (0.5 - frac) * spanY;
        return {
          a: { x: leftX, y: y + (0.5 - frac) * tilt * 0.5 },
          b: { x: rightX, y: y - (0.5 - frac) * tilt * 0.5 },
          baseMidi: midi,
          label: `G${6 - i}`
        };
      });
    }

    if (presetKey === 'harp') {
      // Luminous fanned E-minor pentatonic vertical air-harp strings (easy sweeping strums!)
      const midis = [40, 43, 47, 50, 52, 55, 59, 62, 64];
      const usableW = Math.min(width * 0.68, 860);
      const startX = (width - usableW) * 0.5;
      const bottomY = Math.min(height * 0.78, height - 110);
      return midis.map((midi, i) => {
        const frac = i / (midis.length - 1);
        const x = startX + frac * usableW;
        // Shorter top height for higher pitch = authentic harp contour
        const len = height * (0.58 - frac * 0.25);
        return {
          a: { x: x - (frac - 0.5) * 18, y: bottomY },
          b: { x: x + (frac - 0.5) * 26, y: bottomY - len },
          baseMidi: midi,
          label: `H${i + 1}`
        };
      });
    }

    return buildPresetStrings('standard', width, height);
  }

  global.AirGuitar = global.AirGuitar || {};
  global.AirGuitar.Theory = {
    NOTE_NAMES,
    SCALES,
    midiToFreq,
    freqToMidi,
    midiToName,
    noteColor,
    buildScaleMidiList,
    snapMidiToScale,
    lengthToMidi,
    detectChord,
    buildPresetStrings
  };
})(window);
