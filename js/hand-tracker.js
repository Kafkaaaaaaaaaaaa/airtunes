(function (global) {
  'use strict';

  // Pinned version matching WASM path for rock-solid runtime compatibility
  const MP_VERSION = '0.10.21';
  const MP_CDN_BUNDLE = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MP_VERSION}/vision_bundle.mjs`;
  const MP_CDN_WASM = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MP_VERSION}/wasm`;
  const MP_MODEL_URL =
    'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';

  // One-Euro Filter: rock-steady when holding a pinch, zero-lag on fast air strums
  class LowPass {
    constructor() {
      this.initialized = false;
      this.y = 0;
    }
    filter(val, alpha) {
      if (!this.initialized) {
        this.y = val;
        this.initialized = true;
        return val;
      }
      this.y = alpha * val + (1 - alpha) * this.y;
      return this.y;
    }
    reset() {
      this.initialized = false;
    }
  }

  class OneEuroFilter {
    constructor(minCutoff = 1.4, beta = 0.045, dCutoff = 1.0) {
      this.minCutoff = minCutoff;
      this.beta = beta;
      this.dCutoff = dCutoff;
      this.xFilter = new LowPass();
      this.dxFilter = new LowPass();
      this.lastTime = null;
      this.lastRaw = null;
    }
    alpha(cutoff, dt) {
      const tau = 1.0 / (2 * Math.PI * Math.max(cutoff, 0.001));
      return 1.0 / (1.0 + tau / Math.max(dt, 0.001));
    }
    filter(val, timeSec) {
      if (this.lastTime === null) {
        this.lastTime = timeSec;
        this.lastRaw = val;
        this.dxFilter.filter(0, 1);
        return this.xFilter.filter(val, 1);
      }
      const dt = Math.max(0.004, Math.min(0.2, timeSec - this.lastTime));
      this.lastTime = timeSec;
      const dx = (val - this.lastRaw) / dt;
      this.lastRaw = val;
      const edx = this.dxFilter.filter(dx, this.alpha(this.dCutoff, dt));
      const cutoff = this.minCutoff + this.beta * Math.abs(edx);
      return this.xFilter.filter(val, this.alpha(cutoff, dt));
    }
    reset() {
      this.xFilter.reset();
      this.dxFilter.reset();
      this.lastTime = null;
      this.lastRaw = null;
    }
  }

  const HAND_CONNECTIONS = [
    [0, 1], [1, 2], [2, 3], [3, 4],       // Thumb
    [0, 5], [5, 6], [6, 7], [7, 8],       // Index
    [5, 9], [9, 10], [10, 11], [11, 12],  // Middle
    [9, 13], [13, 14], [14, 15], [15, 16],// Ring
    [13, 17], [17, 18], [18, 19], [19, 20], // Pinky
    [0, 17]                               // Palm base
  ];

  const FINGERTIP_INDICES = [4, 8, 12, 16, 20];
  const STRUM_TIPS = [8, 12, 16, 20]; // Index, middle, ring, pinky

  class HandSlot {
    constructor(slotId) {
      this.slotId = slotId;
      this.active = false;
      this.lastSeen = 0;
      this.handedness = 'Right';
      this.filters = Array.from({ length: 21 }, () => ({
        x: new OneEuroFilter(1.6, 0.055, 1.0),
        y: new OneEuroFilter(1.6, 0.055, 1.0)
      }));
      this.landmarks = [];
      this.prevLandmarks = [];
      this.pinchRatioFilter = new OneEuroFilter(2.4, 0.02, 1.0);
      this.pinchRatio = 1.0;
      this.isPinching = false;
      this.pinchFrames = 0;
      this.releaseFrames = 0;
      this.pinchPos = { x: 0, y: 0 };
      this.prevPinchPos = { x: 0, y: 0 };
      this.pinchJustStarted = false;
      this.pinchJustEnded = false;
      this.centroid = { x: 0.5, y: 0.5 };
    }

    reset() {
      this.active = false;
      this.isPinching = false;
      this.pinchFrames = 0;
      this.releaseFrames = 0;
      this.pinchJustStarted = false;
      this.pinchJustEnded = false;
      this.landmarks = [];
      this.prevLandmarks = [];
      this.pinchRatioFilter.reset();
      for (const f of this.filters) {
        f.x.reset();
        f.y.reset();
      }
    }
  }

  class HandTracker {
    constructor(videoEl) {
      this.video = videoEl;
      this.stream = null;
      this.landmarker = null;
      this.running = false;
      this.loading = false;
      this.mirror = true;
      this.lastVideoTime = -1;
      this.slots = [new HandSlot(0), new HandSlot(1)];
      this.onStatus = () => {};
      this.hasCamera = false;
    }

    async start(canvasWidth, canvasHeight) {
      if (this.running || this.loading) return true;
      this.loading = true;
      this.onStatus('loading', 'Starting Camera…');

      try {
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
          throw new Error('Webcam unavailable (requires HTTPS or localhost).');
        }

        const stream = await navigator.mediaDevices.getUserMedia({
          video: {
            width: { ideal: 1280 },
            height: { ideal: 720 },
            facingMode: 'user'
          },
          audio: false
        });
        this.stream = stream;
        this.video.srcObject = stream;
        await this.video.play();
        this.hasCamera = true;

        this.onStatus('loading', 'Loading Hand Model…');

        if (!this.landmarker) {
          const visionMod = await import(MP_CDN_BUNDLE);
          const { FilesetResolver, HandLandmarker } = visionMod;
          const vision = await FilesetResolver.forVisionTasks(MP_CDN_WASM);

          try {
            this.landmarker = await HandLandmarker.createFromOptions(vision, {
              baseOptions: {
                modelAssetPath: MP_MODEL_URL,
                delegate: 'GPU'
              },
              runningMode: 'VIDEO',
              numHands: 2,
              minHandDetectionConfidence: 0.52,
              minHandPresenceConfidence: 0.5,
              minTrackingConfidence: 0.48
            });
          } catch (gpuErr) {
            console.warn('GPU delegate failed, falling back to CPU delegate:', gpuErr);
            this.landmarker = await HandLandmarker.createFromOptions(vision, {
              baseOptions: {
                modelAssetPath: MP_MODEL_URL,
                delegate: 'CPU'
              },
              runningMode: 'VIDEO',
              numHands: 2,
              minHandDetectionConfidence: 0.52,
              minHandPresenceConfidence: 0.5,
              minTrackingConfidence: 0.48
            });
          }
        }

        this.running = true;
        this.loading = false;
        this.lastVideoTime = -1;
        this.onStatus('live', 'Hand Tracking Live');
        return true;
      } catch (err) {
        const hadCamera = this.hasCamera;
        this.loading = false;
        this.stop();
        const isPerm = err && (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError');
        const isNoCam = err && (err.name === 'NotFoundError' || err.name === 'DevicesNotFoundError');
        const isModel = hadCamera || (err && /mediapipe|wasm|fetch|network|import/i.test(String(err.message || '')));
        const msg = isPerm
          ? 'Camera blocked — allow in browser'
          : isNoCam
            ? 'No webcam detected'
            : isModel
              ? 'Hand model failed to load'
              : 'Camera error — try Chrome/Edge';
        console.warn('HandTracker start failed:', err);
        this.onStatus('error', msg);
        return false;
      }
    }

    stop() {
      this.running = false;
      this.hasCamera = false;
      if (this.stream) {
        for (const track of this.stream.getTracks()) track.stop();
        this.stream = null;
      }
      if (this.video) {
        this.video.srcObject = null;
      }
      for (const s of this.slots) s.reset();
      this.onStatus('off', 'Enable Camera');
    }

    // Exact object-fit: cover projection from normalized [0..1] camera space -> canvas CSS pixels
    projectPoint(nx, ny, canvasW, canvasH) {
      const vw = this.video.videoWidth || 1280;
      const vh = this.video.videoHeight || 720;
      const videoAspect = vw / vh;
      const canvasAspect = canvasW / Math.max(1, canvasH);

      let drawW, drawH, offsetX, offsetY;
      if (canvasAspect > videoAspect) {
        drawW = canvasW;
        drawH = canvasW / videoAspect;
        offsetX = 0;
        offsetY = (canvasH - drawH) * 0.5;
      } else {
        drawH = canvasH;
        drawW = canvasH * videoAspect;
        offsetX = (canvasW - drawW) * 0.5;
        offsetY = 0;
      }

      const mx = this.mirror ? 1 - nx : nx;
      return {
        x: offsetX + mx * drawW,
        y: offsetY + ny * drawH
      };
    }

    detect(nowMs, canvasW, canvasH) {
      if (!this.running || !this.landmarker || !this.video || this.video.readyState < 2) {
        return this.getActiveHands();
      }

      const timeSec = nowMs / 1000;
      const isNewFrame = this.video.currentTime !== this.lastVideoTime;

      // Clear one-shot pinch flags before evaluating
      for (const s of this.slots) {
        s.pinchJustStarted = false;
        s.pinchJustEnded = false;
      }

      if (isNewFrame) {
        this.lastVideoTime = this.video.currentTime;
        let result;
        try {
          result = this.landmarker.detectForVideo(this.video, nowMs);
        } catch (err) {
          console.warn('detectForVideo error:', err);
          return this.getActiveHands();
        }

        const detections = result && result.landmarks ? result.landmarks : [];
        const handednesses = result && result.handednesses ? result.handednesses : [];

        // Build candidate list with normalized centroids
        const candidates = detections.map((lms, idx) => {
          const wrist = lms[0];
          const mcp = lms[9];
          const rawLabel =
            handednesses[idx] && handednesses[idx][0]
              ? handednesses[idx][0].categoryName
              : 'Right';
          // In mirrored selfie view, MediaPipe's label matches the mirror's visual side inversely
          const visualLabel = this.mirror
            ? (rawLabel === 'Left' ? 'Right' : 'Left')
            : rawLabel;
          return {
            lms,
            handedness: visualLabel,
            centroid: { x: (wrist.x + mcp.x) * 0.5, y: (wrist.y + mcp.y) * 0.5 }
          };
        });

        // Match detections to existing active slots by nearest palm centroid to avoid slot swapping
        const matchedSlot = new Set();
        const matchedCand = new Set();
        const pairs = [];
        for (let si = 0; si < this.slots.length; si++) {
          if (!this.slots[si].active) continue;
          for (let ci = 0; ci < candidates.length; ci++) {
            const dx = candidates[ci].centroid.x - this.slots[si].centroid.x;
            const dy = candidates[ci].centroid.y - this.slots[si].centroid.y;
            pairs.push({ si, ci, dist: dx * dx + dy * dy });
          }
        }
        pairs.sort((a, b) => a.dist - b.dist);

        const assign = new Map();
        for (const p of pairs) {
          if (matchedSlot.has(p.si) || matchedCand.has(p.ci)) continue;
          if (p.dist < 0.14) {
            matchedSlot.add(p.si);
            matchedCand.add(p.ci);
            assign.set(p.si, candidates[p.ci]);
          }
        }

        // Assign unmatched candidates to free slots
        for (let ci = 0; ci < candidates.length; ci++) {
          if (matchedCand.has(ci)) continue;
          for (let si = 0; si < this.slots.length; si++) {
            if (!matchedSlot.has(si)) {
              matchedSlot.add(si);
              assign.set(si, candidates[ci]);
              break;
            }
          }
        }

        // Update slots
        for (let si = 0; si < this.slots.length; si++) {
          const slot = this.slots[si];
          const cand = assign.get(si);
          if (!cand) {
            if (slot.active && nowMs - slot.lastSeen > 180) {
              if (slot.isPinching) {
                slot.pinchJustEnded = true;
              }
              slot.active = false;
              slot.reset();
            }
            continue;
          }

          const wasActive = slot.active;
          slot.active = true;
          slot.lastSeen = nowMs;
          slot.handedness = cand.handedness;
          slot.centroid = cand.centroid;
          slot.prevLandmarks = wasActive ? slot.landmarks.map((p) => ({ x: p.x, y: p.y })) : [];

          const projected = new Array(21);
          for (let i = 0; i < 21; i++) {
            const p = this.projectPoint(cand.lms[i].x, cand.lms[i].y, canvasW, canvasH);
            const sx = wasActive ? slot.filters[i].x.filter(p.x, timeSec) : slot.filters[i].x.filter(p.x, timeSec);
            const sy = wasActive ? slot.filters[i].y.filter(p.y, timeSec) : slot.filters[i].y.filter(p.y, timeSec);
            projected[i] = { x: sx, y: sy, z: cand.lms[i].z || 0 };
          }
          slot.landmarks = projected;
          if (!wasActive) {
            slot.prevLandmarks = projected.map((p) => ({ x: p.x, y: p.y }));
          }

          // Normalized pinch distance (distance between thumb tip #4 and index tip #8 / palm size)
          const wrist = projected[0];
          const middleMcp = projected[9];
          const thumbTip = projected[4];
          const indexTip = projected[8];
          const palmSize = Math.max(24, Math.hypot(wrist.x - middleMcp.x, wrist.y - middleMcp.y));
          const rawPinch = Math.hypot(thumbTip.x - indexTip.x, thumbTip.y - indexTip.y) / palmSize;
          slot.pinchRatio = slot.pinchRatioFilter.filter(rawPinch, timeSec);

          slot.prevPinchPos = wasActive
            ? { x: slot.pinchPos.x, y: slot.pinchPos.y }
            : { x: (thumbTip.x + indexTip.x) * 0.5, y: (thumbTip.y + indexTip.y) * 0.5 };
          slot.pinchPos = {
            x: (thumbTip.x + indexTip.x) * 0.5,
            y: (thumbTip.y + indexTip.y) * 0.5
          };

          // Hysteresis + 2-frame debounce for rock-solid pinch without flicker
          if (!slot.isPinching) {
            if (slot.pinchRatio < 0.36) {
              slot.pinchFrames++;
              slot.releaseFrames = 0;
              if (slot.pinchFrames >= 2) {
                slot.isPinching = true;
                slot.pinchJustStarted = true;
                slot.pinchFrames = 0;
              }
            } else {
              slot.pinchFrames = 0;
            }
          } else {
            if (slot.pinchRatio > 0.5) {
              slot.releaseFrames++;
              slot.pinchFrames = 0;
              if (slot.releaseFrames >= 2) {
                slot.isPinching = false;
                slot.pinchJustEnded = true;
                slot.releaseFrames = 0;
              }
            } else {
              slot.releaseFrames = 0;
            }
          }
        }
      }

      return this.getActiveHands();
    }

    getActiveHands() {
      return this.slots.filter((s) => s.active && s.landmarks.length === 21);
    }
  }

  global.AirGuitar = global.AirGuitar || {};
  global.AirGuitar.HandTracker = HandTracker;
  global.AirGuitar.HAND_CONNECTIONS = HAND_CONNECTIONS;
  global.AirGuitar.FINGERTIP_INDICES = FINGERTIP_INDICES;
  global.AirGuitar.STRUM_TIPS = STRUM_TIPS;
})(window);
