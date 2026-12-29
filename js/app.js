(function () {
  'use strict';

  const { Theory, GuitarEngine, OrchestraEngine, HandTracker, StageRenderer, STRUM_TIPS } = window.AirGuitar;
  const { midiToName, lengthToMidi, buildScaleMidiList, buildPresetStrings, detectChord, noteColor } = Theory;

  // ── Geometry helpers ────────────────────────────────────────────────────────
  function dist(a, b) {
    return Math.hypot(b.x - a.x, b.y - a.y);
  }

  function pointToSegment(p, a, b) {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const lenSq = dx * dx + dy * dy;
    if (lenSq < 1e-4) return { dist: dist(p, a), t: 0.5, closest: { x: a.x, y: a.y } };
    const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
    const cx = a.x + t * dx;
    const cy = a.y + t * dy;
    return { dist: Math.hypot(p.x - cx, p.y - cy), t, closest: { x: cx, y: cy } };
  }

  // Exact 2D swept segment intersection so fast finger strums never miss a thin string
  function segmentsIntersect(p1, p2, a, b) {
    const rX = p2.x - p1.x;
    const rY = p2.y - p1.y;
    const sX = b.x - a.x;
    const sY = b.y - a.y;
    const denom = rX * sY - rY * sX;
    if (Math.abs(denom) < 1e-6) return null;
    const qpx = a.x - p1.x;
    const qpy = a.y - p1.y;
    const u = (qpx * rY - qpy * rX) / denom;
    const t = (qpx * sY - qpy * sX) / denom;
    if (t >= 0 && t <= 1 && u >= 0 && u <= 1) {
      return {
        t: u, // ratio along string A -> B
        x: a.x + u * sX,
        y: a.y + u * sY
      };
    }
    return null;
  }

  // ── DOM References ──────────────────────────────────────────────────────────
  const stageEl = document.getElementById('stage');
  const canvas = document.getElementById('canvas');
  const video = document.getElementById('webcam');
  const welcomeEl = document.getElementById('welcome');
  const btnStartCam = document.getElementById('btn-start-camera');
  const btnStartMouse = document.getElementById('btn-start-mouse');
  const btnCamera = document.getElementById('btn-camera');
  const btnCameraSwitch = document.getElementById('btn-camera-switch');
  const cameraDot = document.getElementById('camera-dot');
  const cameraLabel = document.getElementById('camera-label');
  const btnStrumAll = document.getElementById('btn-strum-all');
  const btnUndo = document.getElementById('btn-undo');
  const btnMute = document.getElementById('btn-mute');
  const iconVolOn = document.getElementById('icon-vol-on');
  const iconVolOff = document.getElementById('icon-vol-off');
  const btnFullscreen = document.getElementById('btn-fullscreen');
  const btnStudio = document.getElementById('btn-studio');
  const btnCloseDrawer = document.getElementById('btn-close-drawer');
  const studioDrawer = document.getElementById('studio-drawer');
  const chordReadout = document.getElementById('chord-readout');
  const noteReadout = document.getElementById('note-readout');
  const stringCountEl = document.getElementById('string-count');
  const hintBanner = document.getElementById('hint-banner');

  const selectCamera = document.getElementById('select-camera');
  const selectScale = document.getElementById('select-scale');
  const rangeVolume = document.getElementById('range-volume');
  const outVolume = document.getElementById('out-volume');
  const rangeReverb = document.getElementById('range-reverb');
  const outReverb = document.getElementById('out-reverb');
  const rangeDelay = document.getElementById('range-delay');
  const outDelay = document.getElementById('out-delay');
  const rangeSustain = document.getElementById('range-sustain');
  const outSustain = document.getElementById('out-sustain');
  const rangeCamOpacity = document.getElementById('range-cam-opacity');
  const outCamOpacity = document.getElementById('out-cam-opacity');
  const toggleMirror = document.getElementById('toggle-mirror');
  const toggleLabels = document.getElementById('toggle-labels');
  const toggleHands = document.getElementById('toggle-hands');
  const toggleAirFret = document.getElementById('toggle-air-fret');

  // ── Core Subsystems ─────────────────────────────────────────────────────────
  const audio = new GuitarEngine();
  const orchestra = new OrchestraEngine();
  const tracker = new HandTracker(video);
  const renderer = new StageRenderer(canvas, video);

  // ── Application State ───────────────────────────────────────────────────────
  let nextStringId = 1;
  let strings = [];
  let undoStack = [];
  let viewportW = window.innerWidth;
  let viewportH = window.innerHeight;

  let mode = 'hybrid'; // hybrid | pluck | pull | erase
  let presetKey = 'clear';
  let scaleKey = 'minorPentatonicE';
  let airFretEnabled = false;

  // VFX
  const particles = [];
  const ripples = [];
  const floatLabels = [];
  const fingerTrails = new Map();
  const waveTrails = new Map();
  const waveStates = new Map(); // actorId -> { lastPos, lastTime, lastMidi, lastNoteAt, distSinceNote }
  const ghostFilaments = [];
  let strumTrail = [];

  // Clap-to-clear detector state (works in ANY mode when both hands are tracked)
  const clapState = {
    prevRatio: 2.5,
    maxRecentRatio: 0,
    maxRecentAt: 0,
    lastClapAt: 0
  };
  let clapCue = null;
  let lastWaveChordMidis = [];
  const harpCooldowns = new Map();
  let lastMouseOrch = { pos: null, time: 0, speed: 0 };

  // Interaction state
  const fingerLastPos = new Map(); // key: `${slotId}:${tipIdx}` -> {x,y}
  const strumCooldowns = new Map(); // key: `${actor}:${stringId}` -> lastMs
  const handActions = new Map(); // slotId -> { type: 'pull'|'grab'|'peg', ... }
  let dualPull = null; // { slots: [0,1], midi }
  let pendingAnchor = null; // { x, y } for pinch point A -> pinch point B string creation
  let lastPointerPos = null;
  let mouseAction = null; // { type: 'pull'|'grab'|'peg'|'strum'|'erase', ... }
  let hoveredStringId = null;
  let hoveredPeg = null;
  let hintTimer = null;
  let lastNoteText = 'Ready';
  let lastNoteAt = 0;

  // ── String Management & Undo ────────────────────────────────────────────────
  function createString(a, b, baseMidi, label) {
    return {
      id: nextStringId++,
      a: { x: a.x, y: a.y },
      b: { x: b.x, y: b.y },
      baseMidi,
      fretOffset: 0,
      bendSt: 0,
      energy: 0,
      decaySec: 3.5,
      phase: Math.random() * Math.PI * 2,
      lastPluckAt: 0,
      grab: null,
      label: label || ''
    };
  }

  function snapshotUndo() {
    undoStack.push(
      strings.map((s) => ({
        id: s.id,
        a: { x: s.a.x, y: s.a.y },
        b: { x: s.b.x, y: s.b.y },
        baseMidi: s.baseMidi,
        label: s.label
      }))
    );
    if (undoStack.length > 30) undoStack.shift();
    btnUndo.disabled = undoStack.length === 0;
  }

  function restoreUndo() {
    if (undoStack.length === 0) return;
    const snap = undoStack.pop();
    strings = snap.map((s) => ({
      id: s.id,
      a: { x: s.a.x, y: s.a.y },
      b: { x: s.b.x, y: s.b.y },
      baseMidi: s.baseMidi,
      fretOffset: 0,
      bendSt: 0,
      energy: 0,
      decaySec: 3.2,
      phase: Math.random() * Math.PI * 2,
      lastPluckAt: 0,
      grab: null,
      label: s.label
    }));
    btnUndo.disabled = undoStack.length === 0;
    updateStringCount();
    showHint('Undid last string change');
  }

  function loadPreset(key, saveUndo = true) {
    if (saveUndo && strings.length > 0) snapshotUndo();
    presetKey = key;
    const defs = buildPresetStrings(key, viewportW, viewportH);
    strings = defs.map((d) => createString(d.a, d.b, d.baseMidi, d.label));
    handActions.clear();
    dualPull = null;
    pendingAnchor = null;
    mouseAction = null;
    updateStringCount();

    document.querySelectorAll('[data-preset]').forEach((el) => {
      el.classList.toggle('active', el.dataset.preset === key);
    });

    if (key === 'clear') {
      showHint('Empty air — pinch two points in air to pull out a thin string', 3400);
    } else if (key === 'harp') {
      showHint('Pentatonic Air-Harp ready — sweep fingertips across!');
    } else if (key === 'openG') {
      showHint('Open G tuning (D-G-D-G-B-D) — press Space to strum a huge chord!');
    } else {
      showHint('6-String Standard (E-A-D-G-B-E) ready');
    }
  }

  function updateStringCount() {
    const n = strings.length;
    stringCountEl.textContent = n === 1 ? '1 string' : `${n} strings`;
  }

  function showHint(text, ms = 2600) {
    hintBanner.textContent = text;
    hintBanner.classList.add('show');
    clearTimeout(hintTimer);
    hintTimer = setTimeout(() => hintBanner.classList.remove('show'), ms);
  }

  function setMode(nextMode) {
    mode = nextMode;
    stageEl.dataset.mode = nextMode;
    document.querySelectorAll('[data-mode]').forEach((el) => {
      el.classList.toggle('active', el.dataset.mode === nextMode);
    });
    const labels = {
      hybrid: 'Hybrid — open hand plucks · pinch two points to pull strings · clap to clear',
      orchestra: 'Orchestra — wave fingers to play violins, harp, brass & cellos · fist to hush',
      wave: 'Wave mode — wave hands in air to weave melodies · clap hands to clear screen',
      pluck: 'Pluck mode — swipe or drag freely across strings to strum',
      pull: 'Pull New — pinch two points in air to stretch thin new strings',
      erase: 'Cut mode — swipe or click any string to snap & remove it'
    };
    if (nextMode !== 'wave' && nextMode !== 'orchestra') {
      waveTrails.clear();
      waveStates.clear();
    }
    if (nextMode === 'orchestra') {
      audio.init().then(() => orchestra.init(audio.ctx)).catch(() => {});
    } else {
      orchestra.silence();
    }
    showHint(labels[nextMode] || nextMode, 3400);
  }

  // ── Visual FX Emitters ──────────────────────────────────────────────────────
  function emitPluckFX(x, y, midi, velocity, nx, ny) {
    const { glowRgb } = noteColor(midi);
    const count = Math.round(7 + velocity * 14);
    for (let i = 0; i < count; i++) {
      const spread = (Math.random() - 0.5) * 1.4;
      const sign = Math.random() < 0.5 ? -1 : 1;
      const speed = (38 + Math.random() * 145) * (0.55 + velocity * 0.7);
      const vx = (nx * sign + -ny * spread) * speed;
      const vy = (ny * sign + nx * spread) * speed;
      particles.push({
        x,
        y,
        vx,
        vy,
        size: 1.2 + Math.random() * 2.2,
        life: 0.35 + Math.random() * 0.38,
        age: 0,
        alpha: 0.75 + Math.random() * 0.25,
        rgb: i % 3 === 0 ? '255, 248, 228' : glowRgb
      });
    }
    ripples.push({
      x,
      y,
      r0: 4,
      dr: 34 + velocity * 42,
      life: 0.48 + velocity * 0.2,
      age: 0,
      alpha: 0.42 + velocity * 0.25,
      rgb: glowRgb
    });
    floatLabels.push({
      x,
      y: y - 14,
      vy: -30,
      text: midiToName(midi),
      life: 0.75,
      age: 0,
      rgb: glowRgb
    });
  }

  function emitCutFX(s) {
    const { glowRgb } = noteColor(s.baseMidi);
    for (let i = 0; i < 24; i++) {
      const t = i / 23;
      const x = s.a.x + (s.b.x - s.a.x) * t;
      const y = s.a.y + (s.b.y - s.a.y) * t;
      const ang = Math.random() * Math.PI * 2;
      const spd = 25 + Math.random() * 90;
      particles.push({
        x,
        y,
        vx: Math.cos(ang) * spd,
        vy: Math.sin(ang) * spd,
        size: 1.4 + Math.random() * 1.8,
        life: 0.45 + Math.random() * 0.3,
        age: 0,
        alpha: 0.85,
        rgb: i % 4 === 0 ? '252, 165, 165' : glowRgb
      });
    }
  }

  function emitLockFX(a, b, midi) {
    const { glowRgb } = noteColor(midi);
    for (const pt of [a, b]) {
      ripples.push({ x: pt.x, y: pt.y, r0: 4, dr: 42, life: 0.55, age: 0, alpha: 0.7, rgb: glowRgb });
    }
    for (let i = 0; i < 16; i++) {
      const t = i / 15;
      particles.push({
        x: a.x + (b.x - a.x) * t,
        y: a.y + (b.y - a.y) * t,
        vx: (Math.random() - 0.5) * 40,
        vy: (Math.random() - 0.5) * 40,
        size: 1.5 + Math.random() * 1.5,
        life: 0.4 + Math.random() * 0.25,
        age: 0,
        alpha: 0.85,
        rgb: '255, 246, 218'
      });
    }
  }

  // ── Pluck & Cut Actions ─────────────────────────────────────────────────────
  function triggerPluck(s, pickPos, hitX, hitY, velocity = 0.8, bendStartSt = 0) {
    const now = performance.now();
    const midi = s.baseMidi + (s.fretOffset || 0);
    const pan = (hitX / Math.max(1, viewportW) - 0.5) * 1.15;
    const clampedPick = Math.max(0.06, Math.min(0.45, pickPos <= 0.5 ? pickPos : 1 - pickPos));

    const decaySec = audio.pluck(s.id, midi, {
      velocity,
      pickPos: clampedPick,
      pan,
      bendStartSt
    });

    s.energy = Math.max(s.energy, Math.min(1.25, 0.35 + velocity * 0.82));
    s.decaySec = Math.max(0.9, decaySec);
    s.lastPluckAt = now;

    const dx = s.b.x - s.a.x;
    const dy = s.b.y - s.a.y;
    const len = Math.max(1, Math.hypot(dx, dy));
    emitPluckFX(hitX, hitY, midi + bendStartSt, velocity, -dy / len, dx / len);

    lastNoteText = midiToName(midi);
    lastNoteAt = now;
    noteReadout.textContent = lastNoteText;
  }

  function cutString(s) {
    snapshotUndo();
    audio.playCutSnap(s.baseMidi);
    audio.dampString(s.id, 0.88);
    emitCutFX(s);
    strings = strings.filter((item) => item.id !== s.id);
    updateStringCount();
  }

  function strumAllStrings() {
    audio.ensureReady();
    if (strings.length === 0) {
      showHint('No strings yet — pull one out of thin air first!');
      return;
    }
    // Order strings from bass/low to treble/high for a realistic downstrum sweep
    const ordered = [...strings].sort((a, b) => a.baseMidi - b.baseMidi);
    ordered.forEach((s, idx) => {
      setTimeout(() => {
        if (!strings.includes(s)) return;
        const t = 0.62 + (Math.random() - 0.5) * 0.06;
        const hx = s.a.x + (s.b.x - s.a.x) * t;
        const hy = s.a.y + (s.b.y - s.a.y) * t;
        triggerPluck(s, t, hx, hy, 0.72 + Math.random() * 0.2);
      }, idx * 28);
    });
  }

  function finalizeNewString(a, b, midi) {
    const length = dist(a, b);
    if (length < 78) return null;
    snapshotUndo();
    const s = createString(a, b, midi);
    strings.push(s);
    updateStringCount();
    audio.playLockChime(midi);
    emitLockFX(a, b, midi);
    // Give the freshly pulled string a soft welcoming shimmer pluck!
    const mx = (a.x + b.x) * 0.5;
    const my = (a.y + b.y) * 0.5;
    triggerPluck(s, 0.34, mx, my, 0.56);
    showHint(`String created: ${midiToName(midi)} — swipe to play or pinch to bend!`);
    return s;
  }

  function computeBend(s, pullPt) {
    const dx = s.b.x - s.a.x;
    const dy = s.b.y - s.a.y;
    const len = Math.max(1, Math.hypot(dx, dy));
    const nx = -dy / len;
    const ny = dx / len;
    const rawPerp = (pullPt.x - s.a.x) * nx + (pullPt.y - s.a.y) * ny;
    // Elastic bowstring resistance curve so string stays taut & controlled
    const maxVisualPull = Math.min(135, len * 0.38);
    const sign = rawPerp >= 0 ? 1 : -1;
    const clampedPull = sign * Math.min(maxVisualPull, Math.abs(rawPerp) * 0.88);
    const mid = {
      x: s.a.x + dx * Math.max(0.18, Math.min(0.82, ((pullPt.x - s.a.x) * dx + (pullPt.y - s.a.y) * dy) / (len * len))),
      y: s.a.y + dy * Math.max(0.18, Math.min(0.82, ((pullPt.x - s.a.x) * dx + (pullPt.y - s.a.y) * dy) / (len * len)))
    };
    const visualPt = { x: mid.x + nx * clampedPull, y: mid.y + ny * clampedPull };
    const absPull = Math.abs(clampedPull);
    const bendSt = Math.min(5.5, (absPull / Math.max(70, maxVisualPull)) * 4.2);
    return { visualPt, pullDist: absPull, bendSt, nx, ny };
  }

  function findNearestPeg(pt, maxDist = 24) {
    let best = null;
    let bestD = maxDist;
    for (const s of strings) {
      for (const end of ['a', 'b']) {
        const d = dist(pt, s[end]);
        if (d < bestD) {
          bestD = d;
          best = { stringId: s.id, string: s, end, dist: d };
        }
      }
    }
    return best;
  }

  function findNearestString(pt, maxDist = 30) {
    let best = null;
    let bestD = maxDist;
    for (const s of strings) {
      const info = pointToSegment(pt, s.a, s.b);
      if (info.dist < bestD) {
        bestD = info.dist;
        best = { string: s, dist: info.dist, t: info.t, closest: info.closest };
      }
    }
    return best;
  }

  // ── Wave Melody Mode + Clap-to-Clear ────────────────────────────────────────
  function clearScreenFromClap(cx, cy) {
    if (strings.length > 0) snapshotUndo();
    strings = [];
    handActions.clear();
    dualPull = null;
    pendingAnchor = null;
    mouseAction = null;
    fingerTrails.clear();
    waveTrails.clear();
    waveStates.clear();
    ghostFilaments.length = 0;
    particles.length = 0;
    floatLabels.length = 0;
    ripples.length = 0;
    strumTrail = [];
    lastWaveChordMidis = [];
    updateStringCount();

    audio.stopAll();
    orchestra.silence();
    audio.playClapClear();

    // Clean single expanding shockwave ring right between your clapped hands
    ripples.push({
      x: cx,
      y: cy,
      r0: 12,
      dr: Math.max(viewportW, viewportH) * 0.42,
      life: 0.65,
      age: 0,
      alpha: 0.72,
      rgb: '255, 232, 178'
    });
    for (let i = 0; i < 20; i++) {
      const ang = (i / 20) * Math.PI * 2;
      const spd = 90 + Math.random() * 140;
      particles.push({
        x: cx,
        y: cy,
        vx: Math.cos(ang) * spd,
        vy: Math.sin(ang) * spd,
        size: 1.8 + Math.random() * 1.8,
        life: 0.45 + Math.random() * 0.2,
        age: 0,
        alpha: 0.9,
        rgb: i % 2 === 0 ? '255, 248, 224' : '240, 201, 135'
      });
    }

    noteReadout.textContent = 'Ready';
    chordReadout.hidden = true;
    document.querySelectorAll('[data-preset]').forEach((el) => {
      el.classList.toggle('active', el.dataset.preset === 'clear');
    });
    showHint('Clap! Screen cleared', 2200);
  }

  function detectClap(hands, nowMs) {
    clapCue = null;
    if (hands.length < 2) {
      clapState.prevRatio = 2.5;
      return false;
    }

    const h0 = hands[0];
    const h1 = hands[1];
    const palm0 = {
      x: (h0.landmarks[0].x + h0.landmarks[9].x) * 0.5,
      y: (h0.landmarks[0].y + h0.landmarks[9].y) * 0.5
    };
    const palm1 = {
      x: (h1.landmarks[0].x + h1.landmarks[9].x) * 0.5,
      y: (h1.landmarks[0].y + h1.landmarks[9].y) * 0.5
    };
    const scale0 = Math.max(22, dist(h0.landmarks[0], h0.landmarks[9]));
    const scale1 = Math.max(22, dist(h1.landmarks[0], h1.landmarks[9]));
    const avgScale = (scale0 + scale1) * 0.5;
    const ratio = dist(palm0, palm1) / avgScale;
    const midX = (palm0.x + palm1.x) * 0.5;
    const midY = (palm0.y + palm1.y) * 0.5;

    if (ratio >= 1.45) {
      clapState.maxRecentRatio = Math.max(ratio, clapState.maxRecentRatio);
      clapState.maxRecentAt = nowMs;
    }

    const deltaRatio = ratio - clapState.prevRatio;
    clapState.prevRatio = ratio;

    // Don't mistake clenched fists or dual-pinch string pulling for a clap!
    const bothPinching = h0.isPinching && h1.isPinching;
    const bothFists = h0.pose === 'FIST' && h1.pose === 'FIST';
    const wasWideRecently = nowMs - clapState.maxRecentAt < 950 && clapState.maxRecentRatio >= 1.5;
    const closingFast = deltaRatio < -0.12;
    const cooldownOk = nowMs - clapState.lastClapAt > 1200;

    if (!dualPull && !bothPinching && !bothFists && ratio < 1.32 && ratio > 0.78 && wasWideRecently) {
      clapCue = {
        x: midX,
        y: midY,
        strength: Math.max(0, Math.min(1, (1.32 - ratio) / 0.54))
      };
    }

    if (!dualPull && !bothPinching && !bothFists && cooldownOk && (ratio < 0.82 || (ratio < 1.02 && closingFast)) && wasWideRecently) {
      clapState.lastClapAt = nowMs;
      clapState.maxRecentRatio = 0;
      clapCue = null;
      clearScreenFromClap(midX, midY);
      return true;
    }
    return false;
  }

  function processWaveActor(actorId, pos, nowMs) {
    const scaleNotes = buildScaleMidiList(scaleKey, 43, 81);
    const normY = Math.max(0, Math.min(1, 1 - (pos.y - viewportH * 0.11) / Math.max(120, viewportH * 0.76)));
    const noteIdx = Math.max(0, Math.min(scaleNotes.length - 1, Math.round(normY * (scaleNotes.length - 1))));
    const midi = scaleNotes[noteIdx];
    const { glowRgb } = noteColor(midi);

    let ws = waveStates.get(actorId);
    if (!ws) {
      ws = { lastPos: { x: pos.x, y: pos.y }, lastTime: nowMs, lastMidi: midi, lastNoteAt: 0, distSinceNote: 0 };
      waveStates.set(actorId, ws);
      waveTrails.set(actorId, [{ x: pos.x, y: pos.y, rgb: glowRgb }]);
      return;
    }

    const dtSec = Math.max(0.008, (nowMs - ws.lastTime) / 1000);
    const step = dist(pos, ws.lastPos);
    const speed = step / dtSec;
    ws.distSinceNote += step;
    ws.lastPos = { x: pos.x, y: pos.y };
    ws.lastTime = nowMs;

    let trail = waveTrails.get(actorId);
    if (!trail) {
      trail = [];
      waveTrails.set(actorId, trail);
    }
    trail.push({ x: pos.x, y: pos.y, rgb: glowRgb });
    if (trail.length > 22) trail.shift();

    const elapsed = nowMs - ws.lastNoteAt;
    const noteChanged = midi !== ws.lastMidi && speed > 115 && elapsed >= 95;
    const rhythmicPulse = ws.distSinceNote >= 112 && speed > 155 && elapsed >= 175;

    if (noteChanged || rhythmicPulse) {
      audio.ensureReady();
      if (!audio.initialized) audio.init().catch(() => {});
      const normX = Math.max(0, Math.min(1, pos.x / Math.max(1, viewportW)));
      const pan = (normX - 0.5) * 1.24;
      const pickPos = 0.38 - normX * 0.28; // warm woody left -> crisp bright right
      const velocity = Math.max(0.28, Math.min(1.02, 0.26 + speed / 1200));

      audio.pluck(`wave-${actorId}-${noteIdx}`, midi, { velocity, pickPos, pan });

      ws.lastMidi = midi;
      ws.lastNoteAt = nowMs;
      ws.distSinceNote = 0;

      // Delicate phantom guitar filament flash + ripple + sparks
      ghostFilaments.push({
        x: pos.x,
        y: pos.y,
        rgb: glowRgb,
        life: 0.44,
        age: 0,
        phase: Math.random() * Math.PI * 2,
        scale: 0.75 + velocity * 0.65
      });
      ripples.push({
        x: pos.x,
        y: pos.y,
        r0: 5,
        dr: 26 + velocity * 34,
        life: 0.46,
        age: 0,
        alpha: 0.42,
        rgb: glowRgb
      });
      floatLabels.push({
        x: pos.x,
        y: pos.y - 16,
        vy: -26,
        text: midiToName(midi),
        life: 0.68,
        age: 0,
        rgb: glowRgb
      });
      for (let i = 0; i < 6; i++) {
        const ang = Math.random() * Math.PI * 2;
        const spd = 25 + Math.random() * 65;
        particles.push({
          x: pos.x,
          y: pos.y,
          vx: Math.cos(ang) * spd,
          vy: Math.sin(ang) * spd,
          size: 1.4 + Math.random() * 1.6,
          life: 0.38 + Math.random() * 0.24,
          age: 0,
          alpha: 0.85,
          rgb: i % 2 === 0 ? '255, 248, 228' : glowRgb
        });
      }

      lastNoteText = midiToName(midi);
      lastNoteAt = nowMs;
      noteReadout.textContent = lastNoteText;
      lastWaveChordMidis.push({ midi, at: nowMs });
    }
  }

  // ── Hand Tracking Gesture Engine ────────────────────────────────────────────
  function processHands(hands, nowMs) {
    const diag = Math.hypot(viewportW, viewportH);
    let tensionActive = false;
    let tensionMidi = 55;
    let tensionIntensity = 0;
    const pullPreviews = [];

    // Clap both hands together in ANY mode to clear the screen!
    if (detectClap(hands, nowMs)) {
      return { tensionActive, tensionMidi, tensionIntensity, pullPreviews };
    }

    // Orchestra Conductor Mode: wave fingers to play Violins, Harp, French Horns, Cellos & Timpani!
    if (mode === 'orchestra') {
      if (!orchestra.initialized) {
        orchestra.updateConductor({ active: false });
        return { tensionActive, tensionMidi, tensionIntensity, pullPreviews };
      }

      const { treble, bass } = orchestra.getScaleVoices();
      const mapYToNote = (y, list) => {
        const norm = Math.max(0, Math.min(1, 1 - (y - viewportH * 0.1) / Math.max(120, viewportH * 0.78)));
        return list[Math.max(0, Math.min(list.length - 1, Math.round(norm * (list.length - 1))))];
      };

      const seenActors = new Set();
      if (hands.length === 0) {
        // Allow mouse conducting if no hands visible
        const recentMouse = lastMouseOrch.pos && nowMs - lastMouseOrch.time < 420;
        if (recentMouse) {
          const p = lastMouseOrch.pos;
          const leadMidi = mapYToNote(p.y, treble);
          const bassIdx = Math.floor((p.x / Math.max(1, viewportW)) * bass.length);
          const bassMidi = bass[Math.max(0, Math.min(bass.length - 1, bassIdx))];
          const energy = Math.max(0.18, Math.min(0.95, 0.25 + lastMouseOrch.speed / 950));
          orchestra.updateConductor({
            active: true,
            leadMidi,
            leadEnergy: energy,
            leadPan: (p.x / Math.max(1, viewportW) - 0.5) * 1.1,
            bassMidi,
            bassEnergy: energy * 0.78,
            brassEnergy: Math.max(0, energy - 0.42) * 1.2,
            openFactor: 0.7
          });
          noteReadout.textContent = midiToName(leadMidi);
          lastNoteAt = nowMs;
        } else {
          orchestra.updateConductor({ active: false });
        }
        return { tensionActive, tensionMidi, tensionIntensity, pullPreviews };
      }

      // Highest hand leads Violins; lowest/second hand steers Cellos & Bass
      const sorted = [...hands].sort((a, b) => a.palmCenter.y - b.palmCenter.y);
      const leadHand = sorted[0];
      const bassHand = sorted.length > 1 ? sorted[1] : null;

      const leadHushed = leadHand.pose === 'FIST';
      const leadSpeed = leadHand.palmVelocity.speed;
      const leadMidi = mapYToNote(leadHand.landmarks[8].y, treble);
      const bassMidi = bassHand
        ? mapYToNote(bassHand.palmCenter.y, bass)
        : bass[Math.max(0, Math.min(bass.length - 1, Math.floor((leadHand.palmCenter.x / Math.max(1, viewportW)) * bass.length)))];

      const leadEnergy = leadHushed
        ? 0
        : Math.max(0.12, Math.min(1.0, leadHand.openFactor * 0.62 + Math.min(0.45, leadSpeed / 820)));
      const bassHushed = bassHand ? bassHand.pose === 'FIST' : leadHushed;
      const bassEnergy = bassHushed
        ? 0
        : Math.max(0.15, Math.min(0.95, 0.22 + (bassHand ? bassHand.openFactor * 0.55 + Math.min(0.32, bassHand.palmVelocity.speed / 900) : leadEnergy * 0.62)));
      const brassEnergy = leadHushed
        ? 0
        : Math.max(0, Math.min(1, (leadHand.openFactor - 0.48) * 1.25 + (leadSpeed > 320 ? (leadSpeed - 320) / 900 : 0)));

      orchestra.updateConductor({
        active: true,
        leadMidi,
        leadEnergy,
        leadPan: (leadHand.palmCenter.x / Math.max(1, viewportW) - 0.5) * 1.2,
        bassMidi,
        bassEnergy,
        brassEnergy,
        openFactor: leadHand.openFactor
      });

      if (!leadHushed) {
        noteReadout.textContent = midiToName(leadMidi);
        lastNoteAt = nowMs;
      }

      // Per-finger fluttering -> Concert Harp / Celeste sparkles + flowing baton ribbons!
      for (const hand of hands) {
        const actorId = `h${hand.slotId}`;
        seenActors.add(actorId);
        const leadPt = hand.landmarks[8];
        const { glowRgb } = noteColor(mapYToNote(leadPt.y, treble));
        let trail = waveTrails.get(actorId);
        if (!trail) {
          trail = [];
          waveTrails.set(actorId, trail);
        }
        trail.push({ x: leadPt.x, y: leadPt.y, rgb: glowRgb });
        if (trail.length > 26) trail.shift();

        if (hand.pose === 'FIST') continue;

        // Individual finger waves ripple crystalline harp arpeggios!
        for (let fi = 0; fi < STRUM_TIPS.length; fi++) {
          const tipIdx = STRUM_TIPS[fi];
          const spd = hand.tipSpeeds[tipIdx] || 0;
          if (spd > 210) {
            const key = `harp:${hand.slotId}:${tipIdx}`;
            const lastAt = harpCooldowns.get(key) || 0;
            if (nowMs - lastAt > 175) {
              harpCooldowns.set(key, nowMs);
              const tip = hand.landmarks[tipIdx];
              const hMidi = mapYToNote(tip.y, treble);
              const vel = Math.max(0.28, Math.min(0.95, spd / 850));
              const pan = (tip.x / Math.max(1, viewportW) - 0.5) * 1.3;
              orchestra.triggerHarp(hMidi, vel, pan);

              const col = noteColor(hMidi).glowRgb;
              ripples.push({ x: tip.x, y: tip.y, r0: 4, dr: 24 + vel * 26, life: 0.48, age: 0, alpha: 0.42, rgb: col });
              for (let p = 0; p < 3; p++) {
                particles.push({
                  x: tip.x,
                  y: tip.y,
                  vx: (Math.random() - 0.5) * 55,
                  vy: -18 - Math.random() * 35,
                  size: 1.5 + Math.random() * 1.4,
                  life: 0.55,
                  age: 0,
                  alpha: 0.85,
                  rgb: p === 0 ? '255, 250, 232' : col
                });
              }
            }
          }
        }

        // Sharp downward conducting flick triggers deep resonant Timpani accent!
        if (hand.palmVelocity.y > 700) {
          orchestra.triggerTimpani(bassMidi, Math.min(1, hand.palmVelocity.y / 1150));
          ripples.push({
            x: hand.palmCenter.x,
            y: hand.palmCenter.y,
            r0: 10,
            dr: 90,
            life: 0.72,
            age: 0,
            alpha: 0.5,
            rgb: '245, 166, 91'
          });
        }
      }

      for (const key of [...waveTrails.keys()]) {
        if (key.startsWith('h') && !seenActors.has(key)) waveTrails.delete(key);
      }

      return { tensionActive, tensionMidi, tensionIntensity, pullPreviews };
    }

    // Wave Melody Mode: simply wave open hands in air to create lush melodies!
    if (mode === 'wave') {
      const seenActors = new Set();
      for (const hand of hands) {
        const actorId = `h${hand.slotId}`;
        seenActors.add(actorId);
        // Use index fingertip (slightly smoothed) for airy melody control
        const tip = hand.landmarks[8];
        processWaveActor(actorId, tip, nowMs);
      }
      for (const key of [...waveTrails.keys()]) {
        if (key.startsWith('h') && !seenActors.has(key)) {
          waveTrails.delete(key);
          waveStates.delete(key);
        }
      }
      return { tensionActive, tensionMidi, tensionIntensity, pullPreviews };
    }

    // Update trails
    for (const hand of hands) {
      const tip = hand.landmarks[8];
      const key = `${hand.slotId}:8`;
      let trail = fingerTrails.get(key);
      if (!trail) {
        trail = [];
        fingerTrails.set(key, trail);
      }
      trail.push({ x: tip.x, y: tip.y });
      if (trail.length > 10) trail.shift();
    }
    // Clear trails for absent hands
    for (const key of [...fingerTrails.keys()]) {
      const slotId = Number(key.split(':')[0]);
      if (!hands.some((h) => h.slotId === slotId)) {
        fingerTrails.delete(key);
      }
    }

    // Optional Air-Fret: left-most non-pinching hand sets fret offsets on nearby strings
    if (airFretEnabled && hands.length >= 1) {
      const fretHand = hands.find((h) => !h.isPinching && h.landmarks[8].x < viewportW * 0.54);
      for (const s of strings) {
        let newFret = 0;
        if (fretHand) {
          const tip = fretHand.landmarks[8];
          const info = pointToSegment(tip, s.a, s.b);
          if (info.dist < 34 && info.t >= 0.04 && info.t <= 0.46) {
            newFret = Math.max(0, Math.min(8, Math.round(((info.t - 0.04) / 0.42) * 8)));
          }
        }
        if (newFret !== s.fretOffset) {
          s.fretOffset = newFret;
          if (s.energy > 0.05) {
            audio.setBend(s.id, s.bendSt || 0, s.baseMidi + newFret);
          }
        }
      }
    } else {
      for (const s of strings) {
        if (s.fretOffset !== 0) s.fretOffset = 0;
      }
    }

    // Check Two-Hand Simultaneous Pinch Pull! (Stretch a thin string right between both hands!)
    if (
      (mode === 'hybrid' || mode === 'pull') &&
      hands.length === 2 &&
      hands[0].isPinching &&
      hands[1].isPinching &&
      !dualPull
    ) {
      const a0 = handActions.get(hands[0].slotId);
      const a1 = handActions.get(hands[1].slotId);
      const canPromote =
        (!a0 || a0.type === 'pull') &&
        (!a1 || a1.type === 'pull') &&
        (hands[0].pinchJustStarted || hands[1].pinchJustStarted || (a0 && a1));

      if (canPromote) {
        // Only activate if neither hand grabbed an existing string/peg
        pendingAnchor = null;
        handActions.delete(hands[0].slotId);
        handActions.delete(hands[1].slotId);
        dualPull = {
          slots: [hands[0].slotId, hands[1].slotId],
          midi: lengthToMidi(dist(hands[0].pinchPos, hands[1].pinchPos), diag, scaleKey),
          lastA: { x: hands[0].pinchPos.x, y: hands[0].pinchPos.y },
          lastB: { x: hands[1].pinchPos.x, y: hands[1].pinchPos.y }
        };
      }
    }

    if (dualPull) {
      const h0 = hands.find((h) => h.slotId === dualPull.slots[0]);
      const h1 = hands.find((h) => h.slotId === dualPull.slots[1]);
      if (!h0 || !h1 || !h0.isPinching || !h1.isPinching) {
        const p0 = h0 ? h0.pinchPos : dualPull.lastA;
        const p1 = h1 ? h1.pinchPos : dualPull.lastB;
        if (p0 && p1) {
          finalizeNewString(p0, p1, dualPull.midi);
        }
        dualPull = null;
      } else {
        const a = h0.pinchPos;
        const b = h1.pinchPos;
        dualPull.lastA = { x: a.x, y: a.y };
        dualPull.lastB = { x: b.x, y: b.y };
        const l = dist(a, b);
        dualPull.midi = lengthToMidi(l, diag, scaleKey);
        const valid = l >= 78;
        pullPreviews.push({ a, b, midi: dualPull.midi, valid, dual: true });
        if (valid) {
          tensionActive = true;
          tensionMidi = dualPull.midi;
          tensionIntensity = Math.min(1, l / 520);
        }
        // Skip per-hand actions while dual-pulling
        return { tensionActive, tensionMidi, tensionIntensity, pullPreviews };
      }
    }

    // Per-hand pinch actions (pull new string, grab & bend string, retune peg) + open-finger strums
    for (const hand of hands) {
      const slotId = hand.slotId;
      const pinchPos = hand.pinchPos;

      // 1. Pinch Start
      if (hand.pinchJustStarted) {
        if (mode === 'erase') {
          pendingAnchor = null;
          const hit = findNearestString(pinchPos, 32);
          if (hit) cutString(hit.string);
        } else if (pendingAnchor && (mode === 'pull' || mode === 'hybrid')) {
          const span = dist(pendingAnchor, pinchPos);
          if (span < 48) {
            pendingAnchor = null;
            showHint('Anchor cleared');
          } else if (span >= 78) {
            const midi = lengthToMidi(span, diag, scaleKey);
            finalizeNewString(pendingAnchor, pinchPos, midi);
            pendingAnchor = null;
          } else {
            showHint('Move farther from Point A before pinching Point B');
          }
          // Skip starting another action on this same completion pinch
          continue;
        } else if (mode === 'pull') {
          handActions.set(slotId, {
            type: 'pull',
            start: { x: pinchPos.x, y: pinchPos.y },
            midi: 55
          });
        } else if (mode === 'hybrid') {
          const pegHit = findNearestPeg(pinchPos, 28);
          if (pegHit) {
            snapshotUndo();
            handActions.set(slotId, { type: 'peg', stringId: pegHit.stringId, end: pegHit.end });
          } else {
            const strHit = findNearestString(pinchPos, 32);
            if (strHit) {
              handActions.set(slotId, { type: 'grab', stringId: strHit.string.id });
            } else {
              // Empty air -> PULL OUT A NEW THIN STRING!
              handActions.set(slotId, {
                type: 'pull',
                start: { x: pinchPos.x, y: pinchPos.y },
                midi: 55
              });
            }
          }
        }
      }

      // 2. Pinch Held
      const act = handActions.get(slotId);
      if (hand.isPinching && act) {
        if (act.type === 'pull') {
          const l = dist(act.start, pinchPos);
          act.midi = lengthToMidi(l, diag, scaleKey);
          const valid = l >= 78;
          pullPreviews.push({ a: act.start, b: pinchPos, midi: act.midi, valid, dual: false });
          if (valid) {
            tensionActive = true;
            tensionMidi = act.midi;
            tensionIntensity = Math.min(1, l / 480);
          }
        } else if (act.type === 'grab') {
          const s = strings.find((item) => item.id === act.stringId);
          if (s) {
            const bInfo = computeBend(s, pinchPos);
            s.bendSt = bInfo.bendSt;
            s.grab = { x: bInfo.visualPt.x, y: bInfo.visualPt.y, pullDist: bInfo.pullDist };
            audio.setBend(s.id, bInfo.bendSt);
            tensionActive = true;
            tensionMidi = s.baseMidi + (s.fretOffset || 0) + bInfo.bendSt;
            tensionIntensity = Math.min(1, bInfo.pullDist / 110);
          }
        } else if (act.type === 'peg') {
          const s = strings.find((item) => item.id === act.stringId);
          if (s) {
            s[act.end] = { x: pinchPos.x, y: pinchPos.y };
            s.baseMidi = lengthToMidi(dist(s.a, s.b), diag, scaleKey);
            tensionActive = true;
            tensionMidi = s.baseMidi;
            tensionIntensity = 0.45;
          }
        }
      }

      // 3. Pinch Released
      if (hand.pinchJustEnded && act) {
        if (act.type === 'pull') {
          const span = dist(act.start, pinchPos);
          if (span >= 78) {
            finalizeNewString(act.start, pinchPos, act.midi);
          } else {
            // Quick pinch at Point A -> drop floating anchor, wait for Point B pinch!
            pendingAnchor = { x: act.start.x, y: act.start.y };
            audio.playLockChime(67);
            showHint('Point A set — pinch a second point in air to stretch the string!', 3200);
          }
        } else if (act.type === 'grab') {
          const s = strings.find((item) => item.id === act.stringId);
          if (s && s.grab) {
            const vel = Math.max(0.48, Math.min(1.15, 0.48 + (s.grab.pullDist / 90) * 0.65));
            const bendStart = s.bendSt || 0;
            const gx = s.grab.x;
            const gy = s.grab.y;
            s.grab = null;
            s.bendSt = 0;
            // Real bowstring TWANG release!
            triggerPluck(s, 0.28, gx, gy, vel, bendStart);
          }
        }
        handActions.delete(slotId);
      }

      // 4. Open fingertip sweeping (Air Strum / Pluck / Erase!)
      if (!hand.isPinching && !act && (mode === 'hybrid' || mode === 'pluck' || mode === 'erase')) {
        for (const tipIdx of STRUM_TIPS) {
          const curr = hand.landmarks[tipIdx];
          const key = `${slotId}:${tipIdx}`;
          const prev = fingerLastPos.get(key);
          if (prev) {
            const speed = Math.hypot(curr.x - prev.x, curr.y - prev.y);
            // Ignore tiny jitter movements below 3.5px
            if (speed > 3.5) {
              for (const s of [...strings]) {
                const hit = segmentsIntersect(prev, curr, s.a, s.b);
                if (!hit) continue;
                const coolKey = `h${slotId}:${tipIdx}:${s.id}`;
                const lastHit = strumCooldowns.get(coolKey) || 0;
                if (nowMs - lastHit < 105) continue;
                strumCooldowns.set(coolKey, nowMs);

                if (mode === 'erase') {
                  cutString(s);
                } else {
                  const vel = Math.max(0.26, Math.min(1.12, speed / 34 + 0.18));
                  triggerPluck(s, hit.t, hit.x, hit.y, vel);
                }
              }
            }
          }
          fingerLastPos.set(key, { x: curr.x, y: curr.y });
        }
      } else {
        // Keep last pos synced so exiting a pinch doesn't cause a false teleport strum!
        for (const tipIdx of STRUM_TIPS) {
          fingerLastPos.set(`${slotId}:${tipIdx}`, {
            x: hand.landmarks[tipIdx].x,
            y: hand.landmarks[tipIdx].y
          });
        }
      }
    }

    // Cleanup orphaned hand actions if a hand disappeared
    for (const [slotId, act] of [...handActions.entries()]) {
      if (!hands.some((h) => h.slotId === slotId)) {
        if (act.type === 'grab') {
          const s = strings.find((item) => item.id === act.stringId);
          if (s) {
            s.grab = null;
            s.bendSt = 0;
          }
        }
        handActions.delete(slotId);
      }
    }

    return { tensionActive, tensionMidi, tensionIntensity, pullPreviews };
  }

  // ── Pointer (Mouse / Touch) Parity ──────────────────────────────────────────
  function getCanvasPos(e) {
    const rect = canvas.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }

  canvas.addEventListener('pointerdown', (e) => {
    if (e.button === 2) e.preventDefault();
    audio.ensureReady();
    if (!audio.initialized) {
      audio.init().catch(() => {});
    }
    canvas.setPointerCapture(e.pointerId);
    const pt = getCanvasPos(e);
    const diag = Math.hypot(viewportW, viewportH);

    // Orchestra mode: clicking triggers a resonant timpani swell + conducts smoothly
    if (mode === 'orchestra') {
      if (!orchestra.initialized) orchestra.init(audio.ctx).catch(() => {});
      const { bass } = orchestra.getScaleVoices();
      const bassIdx = Math.floor((pt.x / Math.max(1, viewportW)) * bass.length);
      const bassMidi = bass[Math.max(0, Math.min(bass.length - 1, bassIdx))];
      orchestra.triggerTimpani(bassMidi, 0.72);
      ripples.push({ x: pt.x, y: pt.y, r0: 10, dr: 88, life: 0.7, age: 0, alpha: 0.55, rgb: '245, 166, 91' });
      mouseAction = { type: 'orchestra' };
      lastMouseOrch = { pos: pt, time: performance.now(), speed: 400 };
      return;
    }

    // Wave mode: click/drag to weave melodies with mouse/touch
    if (mode === 'wave') {
      mouseAction = { type: 'wave' };
      processWaveActor('mouse', pt, performance.now());
      return;
    }

    // Shift+Drag or Right-Click = instant Strum sweep in ANY mode
    if (e.shiftKey || e.button === 2 || mode === 'pluck') {
      mouseAction = { type: 'strum', prev: pt };
      strumTrail = [pt];
      return;
    }

    if (mode === 'erase') {
      pendingAnchor = null;
      mouseAction = { type: 'erase', prev: pt };
      const hit = findNearestString(pt, 26);
      if (hit) cutString(hit.string);
      return;
    }

    if (pendingAnchor && (mode === 'pull' || mode === 'hybrid')) {
      const span = dist(pendingAnchor, pt);
      if (span < 42) {
        pendingAnchor = null;
        showHint('Anchor cleared');
      } else if (span >= 78) {
        finalizeNewString(pendingAnchor, pt, lengthToMidi(span, diag, scaleKey));
        pendingAnchor = null;
      } else {
        showHint('Click farther from Point A to stretch the string');
      }
      return;
    }

    if (mode === 'pull') {
      mouseAction = { type: 'pull', start: pt, curr: pt, midi: 55 };
      return;
    }

    // Hybrid mode: peg -> bend string -> empty air pulls out a new thin string!
    const pegHit = findNearestPeg(pt, 22);
    if (pegHit) {
      snapshotUndo();
      mouseAction = { type: 'peg', stringId: pegHit.stringId, end: pegHit.end, curr: pt };
      return;
    }

    const strHit = findNearestString(pt, 22);
    if (strHit) {
      mouseAction = {
        type: 'grab',
        stringId: strHit.string.id,
        start: pt,
        curr: pt,
        t: strHit.t,
        moved: 0
      };
      return;
    }

    // Dragging in empty air pulls out a fresh thin string!
    mouseAction = {
      type: 'pull',
      start: pt,
      curr: pt,
      midi: lengthToMidi(0, diag, scaleKey)
    };
  });

  canvas.addEventListener('pointermove', (e) => {
    const pt = getCanvasPos(e);
    lastPointerPos = pt;
    const diag = Math.hypot(viewportW, viewportH);

    // Update hover state when idle (or dragging in Orchestra/Wave mode)
    if (mode === 'orchestra' && (!mouseAction || mouseAction.type === 'orchestra')) {
      const nowMs = performance.now();
      if (!audio.initialized) audio.init().then(() => orchestra.init(audio.ctx)).catch(() => {});
      else if (!orchestra.initialized) orchestra.init(audio.ctx).catch(() => {});
      const prev = lastMouseOrch.pos;
      const dtSec = Math.max(0.01, (nowMs - lastMouseOrch.time) / 1000);
      const spd = prev ? dist(pt, prev) / dtSec : 0;
      lastMouseOrch = { pos: pt, time: nowMs, speed: spd * 0.4 + lastMouseOrch.speed * 0.6 };

      const { treble } = orchestra.getScaleVoices();
      const norm = Math.max(0, Math.min(1, 1 - (pt.y - viewportH * 0.1) / Math.max(120, viewportH * 0.78)));
      const hMidi = treble[Math.max(0, Math.min(treble.length - 1, Math.round(norm * (treble.length - 1))))];
      const col = noteColor(hMidi).glowRgb;
      let trail = waveTrails.get('mouse');
      if (!trail) { trail = []; waveTrails.set('mouse', trail); }
      trail.push({ x: pt.x, y: pt.y, rgb: col });
      if (trail.length > 26) trail.shift();

      if (spd > 210 && nowMs - (harpCooldowns.get('m') || 0) > 150) {
        harpCooldowns.set('m', nowMs);
        orchestra.triggerHarp(hMidi, Math.min(0.85, spd / 950), (pt.x / Math.max(1, viewportW) - 0.5) * 1.2);
        ripples.push({ x: pt.x, y: pt.y, r0: 4, dr: 24, life: 0.44, age: 0, alpha: 0.4, rgb: col });
      }
      return;
    }

    if (!mouseAction) {
      if (mode === 'wave') {
        // Gentle air-wave melodies just by moving pointer inside stage
        processWaveActor('mouse', pt, performance.now());
        return;
      }
      const peg = findNearestPeg(pt, 22);
      hoveredPeg = peg ? { stringId: peg.stringId, end: peg.end } : null;
      const str = findNearestString(pt, 20);
      hoveredStringId = str ? str.string.id : null;
      return;
    }

    if (mouseAction.type === 'wave') {
      processWaveActor('mouse', pt, performance.now());
      return;
    }

    if (mouseAction.type === 'strum') {
      const prev = mouseAction.prev;
      const speed = Math.hypot(pt.x - prev.x, pt.y - prev.y);
      strumTrail.push(pt);
      if (strumTrail.length > 14) strumTrail.shift();
      const nowMs = performance.now();
      for (const s of strings) {
        const hit = segmentsIntersect(prev, pt, s.a, s.b);
        if (!hit) continue;
        const coolKey = `m:${s.id}`;
        if (nowMs - (strumCooldowns.get(coolKey) || 0) < 85) continue;
        strumCooldowns.set(coolKey, nowMs);
        const vel = Math.max(0.32, Math.min(1.12, speed / 26 + 0.24));
        triggerPluck(s, hit.t, hit.x, hit.y, vel);
      }
      mouseAction.prev = pt;
    } else if (mouseAction.type === 'erase') {
      const prev = mouseAction.prev;
      for (const s of [...strings]) {
        if (segmentsIntersect(prev, pt, s.a, s.b)) {
          cutString(s);
        }
      }
      mouseAction.prev = pt;
    } else if (mouseAction.type === 'pull') {
      mouseAction.curr = pt;
      mouseAction.midi = lengthToMidi(dist(mouseAction.start, pt), diag, scaleKey);
    } else if (mouseAction.type === 'grab') {
      mouseAction.curr = pt;
      mouseAction.moved = Math.max(mouseAction.moved, dist(mouseAction.start, pt));
      const s = strings.find((item) => item.id === mouseAction.stringId);
      if (s && mouseAction.moved > 5) {
        const bInfo = computeBend(s, pt);
        s.bendSt = bInfo.bendSt;
        s.grab = { x: bInfo.visualPt.x, y: bInfo.visualPt.y, pullDist: bInfo.pullDist };
        audio.setBend(s.id, bInfo.bendSt);
      }
    } else if (mouseAction.type === 'peg') {
      mouseAction.curr = pt;
      const s = strings.find((item) => item.id === mouseAction.stringId);
      if (s) {
        s[mouseAction.end] = { x: pt.x, y: pt.y };
        s.baseMidi = lengthToMidi(dist(s.a, s.b), diag, scaleKey);
      }
    }
  });

  function endMouseAction(e) {
    if (!mouseAction) return;
    const pt = getCanvasPos(e);
    if (mouseAction.type === 'pull') {
      const span = dist(mouseAction.start, pt);
      if (span >= 78) {
        finalizeNewString(mouseAction.start, pt, mouseAction.midi);
      } else {
        pendingAnchor = { x: mouseAction.start.x, y: mouseAction.start.y };
        audio.playLockChime(67);
        showHint('Point A set — click a second point to pull the string!', 3000);
      }
    } else if (mouseAction.type === 'grab') {
      const s = strings.find((item) => item.id === mouseAction.stringId);
      if (s) {
        if (s.grab && s.grab.pullDist > 8) {
          const vel = Math.max(0.55, Math.min(1.15, 0.5 + (s.grab.pullDist / 90) * 0.62));
          const gx = s.grab.x;
          const gy = s.grab.y;
          const bendStart = s.bendSt || 0;
          s.grab = null;
          s.bendSt = 0;
          triggerPluck(s, mouseAction.t, gx, gy, vel, bendStart);
        } else {
          // Simple click/tap on string -> crisp pluck!
          s.grab = null;
          s.bendSt = 0;
          triggerPluck(s, mouseAction.t, pt.x, pt.y, 0.78);
        }
      }
    }
    mouseAction = null;
    strumTrail = [];
    audio.updateTensionTone(false);
  }

  canvas.addEventListener('pointerup', endMouseAction);
  canvas.addEventListener('pointercancel', endMouseAction);
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());

  // ── Keyboard Controls ───────────────────────────────────────────────────────
  const KEY_PLUCK_MAP = ['a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l'];

  window.addEventListener('keydown', (e) => {
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
    const k = e.key.toLowerCase();

    if ((e.ctrlKey || e.metaKey) && k === 'z') {
      e.preventDefault();
      restoreUndo();
      return;
    }

    if (k === 'escape' && pendingAnchor) {
      pendingAnchor = null;
      showHint('Anchor cleared');
      return;
    }
    if (k === ' ') {
      e.preventDefault();
      strumAllStrings();
      return;
    }
    if (k === '1') { setMode('hybrid'); return; }
    if (k === '2') { setMode('pluck'); return; }
    if (k === '3') { setMode('pull'); return; }
    if (k === '4') { setMode('erase'); return; }
    if (k === '5') { setMode('wave'); return; }
    if (k === '6') { setMode('orchestra'); return; }
    if (k === 'm') { toggleMute(); return; }
    if (k === 'f') { toggleFullscreen(); return; }

    const idx = KEY_PLUCK_MAP.indexOf(k);
    if (idx !== -1 && idx < strings.length) {
      audio.ensureReady();
      const s = strings[idx];
      const t = 0.28 + Math.random() * 0.14;
      const hx = s.a.x + (s.b.x - s.a.x) * t;
      const hy = s.a.y + (s.b.y - s.a.y) * t;
      triggerPluck(s, t, hx, hy, 0.8);
    }
  });

  // ── UI Wiring ───────────────────────────────────────────────────────────────
  function updateCameraStatus(status, text, deviceLabel) {
    cameraDot.className = 'status-dot';
    if (status === 'loading') cameraDot.classList.add('loading');
    else if (status === 'live') cameraDot.classList.add('live');
    else if (status === 'error') cameraDot.classList.add('error');
    btnCamera.classList.toggle('active', status === 'live');
    cameraLabel.textContent = text;
    if (deviceLabel) {
      btnCamera.title = `Active camera: ${deviceLabel} (click to stop)`;
    } else {
      btnCamera.title = 'Toggle PC webcam hand tracking';
    }
  }

  function populateCameraDropdown(devices, activeDeviceId) {
    selectCamera.innerHTML = '';
    const autoOpt = document.createElement('option');
    autoOpt.value = '';
    autoOpt.textContent = 'Auto (Prefer PC Webcam)';
    selectCamera.appendChild(autoOpt);

    devices.forEach((dev, idx) => {
      const opt = document.createElement('option');
      opt.value = dev.deviceId;
      opt.textContent = dev.label || `Camera ${idx + 1}`;
      selectCamera.appendChild(opt);
    });

    if (activeDeviceId && devices.some((d) => d.deviceId === activeDeviceId)) {
      selectCamera.value = activeDeviceId;
    } else if (tracker.preferredDeviceId && devices.some((d) => d.deviceId === tracker.preferredDeviceId)) {
      selectCamera.value = tracker.preferredDeviceId;
    } else {
      selectCamera.value = '';
    }

    btnCameraSwitch.hidden = devices.length < 2;
  }

  tracker.onStatus = updateCameraStatus;
  tracker.onDevicesChanged = populateCameraDropdown;

  async function startExperience(useCamera) {
    welcomeEl.classList.add('hidden');
    try {
      await audio.init();
    } catch (err) {
      showHint('Audio initialization failed — check browser permissions');
      console.error(err);
    }
    if (useCamera) {
      const ok = await tracker.start(viewportW, viewportH);
      if (ok) {
        const camName = tracker.currentLabel ? ` (${tracker.currentLabel})` : '';
        showHint(`Live${camName} · Open hand plucks · Pinch air to pull strings`, 3600);
      } else {
        showHint('Mouse / Touch ready — drag empty air to pull strings, Shift+drag to strum');
      }
    } else {
      showHint('Mouse / Touch ready — drag empty air to pull strings, Shift+drag to strum');
    }
  }

  btnStartCam.addEventListener('click', () => startExperience(true));
  btnStartMouse.addEventListener('click', () => startExperience(false));

  btnCamera.addEventListener('click', async () => {
    await audio.init().catch(() => {});
    if (tracker.running || tracker.loading) {
      tracker.stop();
      showHint('Camera stopped — mouse / touch active');
    } else {
      const ok = await tracker.start(viewportW, viewportH);
      if (ok && tracker.currentLabel) {
        showHint(`Using camera: ${tracker.currentLabel}`, 3200);
      }
    }
  });

  btnCameraSwitch.addEventListener('click', async () => {
    await audio.init().catch(() => {});
    const devices = await tracker.listVideoDevices();
    if (devices.length < 2) {
      showHint('Only one camera detected');
      return;
    }
    const curIdx = devices.findIndex((d) => d.deviceId === tracker.currentDeviceId);
    const nextDev = devices[(curIdx + 1) % devices.length];
    const ok = await tracker.switchCamera(nextDev.deviceId, viewportW, viewportH);
    if (ok) {
      showHint(`Switched camera to: ${nextDev.label || tracker.currentLabel || 'Camera'}`, 3400);
    }
  });

  selectCamera.addEventListener('change', async () => {
    await audio.init().catch(() => {});
    const chosenId = selectCamera.value;
    const ok = await tracker.switchCamera(chosenId, viewportW, viewportH);
    if (ok && tracker.currentLabel) {
      showHint(`Using camera: ${tracker.currentLabel}`, 3200);
    }
  });

  btnStrumAll.addEventListener('click', () => {
    audio.init().then(strumAllStrings).catch(() => {});
  });

  btnUndo.addEventListener('click', restoreUndo);

  function toggleMute() {
    const next = !audio.muted;
    audio.setMuted(next);
    orchestra.setMuted(next);
    iconVolOn.hidden = next;
    iconVolOff.hidden = !next;
    showHint(next ? 'Audio muted' : 'Audio unmuted');
  }
  btnMute.addEventListener('click', toggleMute);

  function toggleFullscreen() {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen().catch(() => {});
    } else {
      document.exitFullscreen().catch(() => {});
    }
  }
  btnFullscreen.addEventListener('click', toggleFullscreen);

  document.querySelectorAll('[data-mode]').forEach((btn) => {
    btn.addEventListener('click', () => setMode(btn.dataset.mode));
  });

  document.querySelectorAll('[data-preset]').forEach((btn) => {
    btn.addEventListener('click', () => loadPreset(btn.dataset.preset));
  });

  document.querySelectorAll('[data-voice]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const v = btn.dataset.voice;
      audio.setVoice(v);
      document.querySelectorAll('[data-voice]').forEach((el) => {
        el.classList.toggle('active', el.dataset.voice === v);
      });
      showHint(`Voice: ${btn.textContent}`);
    });
  });

  function setDrawerOpen(open) {
    studioDrawer.hidden = !open;
    btnStudio.classList.toggle('active', open);
    btnStudio.setAttribute('aria-expanded', String(open));
    if (open) tracker.listVideoDevices().catch(() => {});
  }
  btnStudio.addEventListener('click', () => setDrawerOpen(studioDrawer.hidden));
  btnCloseDrawer.addEventListener('click', () => setDrawerOpen(false));

  selectScale.addEventListener('change', () => {
    scaleKey = selectScale.value;
    orchestra.setScale(scaleKey);
    showHint(`Scale snap: ${selectScale.options[selectScale.selectedIndex].text}`);
  });

  rangeVolume.addEventListener('input', () => {
    const v = Number(rangeVolume.value);
    audio.setMasterVolume(v);
    orchestra.setMasterVolume(v);
    outVolume.textContent = `${Math.round(v * 100)}%`;
  });

  rangeReverb.addEventListener('input', () => {
    const v = Number(rangeReverb.value);
    audio.setReverb(v);
    orchestra.setReverb(v);
    outReverb.textContent = `${Math.round(v * 100)}%`;
  });

  rangeDelay.addEventListener('input', () => {
    const v = Number(rangeDelay.value);
    audio.setDelay(v);
    outDelay.textContent = `${Math.round(v * 100)}%`;
  });

  rangeSustain.addEventListener('input', () => {
    const v = Number(rangeSustain.value);
    audio.setSustain(v);
    outSustain.textContent = `${v.toFixed(2)}×`;
  });

  rangeCamOpacity.addEventListener('input', () => {
    const v = Number(rangeCamOpacity.value);
    renderer.cameraOpacity = v;
    outCamOpacity.textContent = `${Math.round(v * 100)}%`;
  });

  toggleMirror.addEventListener('change', () => {
    tracker.mirror = toggleMirror.checked;
    renderer.mirror = toggleMirror.checked;
  });

  toggleLabels.addEventListener('change', () => {
    renderer.showLabels = toggleLabels.checked;
  });

  toggleHands.addEventListener('change', () => {
    renderer.showHands = toggleHands.checked;
  });

  toggleAirFret.addEventListener('change', () => {
    airFretEnabled = toggleAirFret.checked;
    renderer.airFret = airFretEnabled;
    showHint(airFretEnabled ? 'Air-Fret neck ON — hover left hand along left half of strings' : 'Air-Fret neck OFF');
  });

  // ── Resize preserving string proportions ────────────────────────────────────
  function handleResize() {
    const prevW = viewportW;
    const prevH = viewportH;
    const size = renderer.resize();
    viewportW = size.width;
    viewportH = size.height;
    if (prevW > 0 && prevH > 0 && strings.length > 0) {
      const sx = viewportW / prevW;
      const sy = viewportH / prevH;
      for (const s of strings) {
        s.a.x *= sx;
        s.a.y *= sy;
        s.b.x *= sx;
        s.b.y *= sy;
      }
    }
  }
  window.addEventListener('resize', handleResize);

  // ── Main 60fps Loop ─────────────────────────────────────────────────────────
  let lastFrameMs = performance.now();
  let lastChordUpdate = 0;

  function tick(nowMs) {
    const dt = Math.min(0.05, Math.max(0.001, (nowMs - lastFrameMs) / 1000));
    lastFrameMs = nowMs;
    const nowSec = nowMs / 1000;

    // 1. Hand tracking detection & gesture interaction
    const hands = tracker.detect(nowMs, viewportW, viewportH);
    const gestureOut = processHands(hands, nowMs);

    // 2. Include mouse pull preview & tension sound
    const pullPreviews = gestureOut.pullPreviews;
    let tensionActive = gestureOut.tensionActive;
    let tensionMidi = gestureOut.tensionMidi;
    let tensionIntensity = gestureOut.tensionIntensity;

    if (mouseAction) {
      if (mouseAction.type === 'pull') {
        const l = dist(mouseAction.start, mouseAction.curr);
        const valid = l >= 78;
        pullPreviews.push({
          a: mouseAction.start,
          b: mouseAction.curr,
          midi: mouseAction.midi,
          valid,
          dual: false
        });
        if (valid) {
          tensionActive = true;
          tensionMidi = mouseAction.midi;
          tensionIntensity = Math.min(1, l / 480);
        }
      } else if (mouseAction.type === 'grab') {
        const s = strings.find((item) => item.id === mouseAction.stringId);
        if (s && s.grab) {
          tensionActive = true;
          tensionMidi = s.baseMidi + s.bendSt;
          tensionIntensity = Math.min(1, s.grab.pullDist / 110);
        }
      } else if (mouseAction.type === 'peg') {
        const s = strings.find((item) => item.id === mouseAction.stringId);
        if (s) {
          tensionActive = true;
          tensionMidi = s.baseMidi;
          tensionIntensity = 0.45;
        }
      }
    }

    audio.updateTensionTone(tensionActive, tensionMidi, tensionIntensity);

    // 3. String vibration energy decay
    for (const s of strings) {
      if (s.energy > 0.001) {
        const decayRate = Math.pow(0.012, dt / Math.max(0.7, s.decaySec));
        s.energy *= decayRate;
        if (s.energy < 0.002) s.energy = 0;
      }
    }

    // 4. Particles, ripples & floating labels physics
    for (let i = particles.length - 1; i >= 0; i--) {
      const pt = particles[i];
      pt.age += dt;
      if (pt.age >= pt.life) {
        particles.splice(i, 1);
        continue;
      }
      pt.x += pt.vx * dt;
      pt.y += pt.vy * dt;
      pt.vx *= 0.94;
      pt.vy = pt.vy * 0.94 + 28 * dt; // subtle gravity drift
    }

    for (let i = ripples.length - 1; i >= 0; i--) {
      const r = ripples[i];
      r.age += dt;
      if (r.age >= r.life) ripples.splice(i, 1);
    }

    for (let i = floatLabels.length - 1; i >= 0; i--) {
      const l = floatLabels[i];
      l.age += dt;
      if (l.age >= l.life) floatLabels.splice(i, 1);
      else l.y += l.vy * dt;
    }

    for (let i = ghostFilaments.length - 1; i >= 0; i--) {
      const g = ghostFilaments[i];
      g.age += dt;
      if (g.age >= g.life) ghostFilaments.splice(i, 1);
    }

    // Prune wave chord history older than 1.6s
    if (lastWaveChordMidis.length > 0) {
      lastWaveChordMidis = lastWaveChordMidis.filter((item) => nowMs - item.at < 1600);
    }

    // 5. Chord recognition readout
    if (nowMs - lastChordUpdate > 140) {
      lastChordUpdate = nowMs;
      const ringingMidis = mode === 'wave'
        ? lastWaveChordMidis.map((item) => item.midi)
        : strings.filter((s) => s.energy > 0.14).map((s) => s.baseMidi + (s.fretOffset || 0));
      const chord = detectChord(ringingMidis);
      if (chord) {
        chordReadout.textContent = chord;
        chordReadout.hidden = false;
      } else {
        chordReadout.hidden = true;
      }
      if (nowMs - lastNoteAt > 3600 && ringingMidis.length === 0) {
        noteReadout.textContent = 'Ready';
      }
    }

    // 6. Build live pendingAnchor preview object for rendering
    let pendingAnchorRender = null;
    if (pendingAnchor) {
      const target = hands.length > 0 ? hands[0].pinchPos : lastPointerPos;
      if (target) {
        const span = dist(pendingAnchor, target);
        pendingAnchorRender = {
          a: pendingAnchor,
          target,
          midi: lengthToMidi(span, Math.hypot(viewportW, viewportH), scaleKey),
          valid: span >= 78
        };
      } else {
        pendingAnchorRender = { a: pendingAnchor, target: null, midi: 55, valid: false };
      }
    }

    // 7. Render stage frame
    renderer.render(
      {
        strings,
        hands,
        pullPreviews,
        pendingAnchor: pendingAnchorRender,
        waveTrails,
        ghostFilaments,
        orchestraLevels: orchestra.levels,
        clapCue,
        ripples,
        particles,
        floatLabels,
        fingerTrails,
        strumTrail,
        hoveredStringId,
        hoveredPeg,
        mode,
        cameraLive: tracker.running && tracker.hasCamera,
        audioLevel: Math.max(audio.getOutputLevel(), orchestra.getOutputLevel())
      },
      nowSec,
      dt
    );

    requestAnimationFrame(tick);
  }

  // ── Bootstrap ───────────────────────────────────────────────────────────────
  const initSize = renderer.resize();
  viewportW = initSize.width;
  viewportH = initSize.height;
  stageEl.dataset.mode = mode;
  loadPreset('clear', false);
  requestAnimationFrame(tick);
})();
