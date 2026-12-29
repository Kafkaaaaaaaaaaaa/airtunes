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
      this.palmCenter = { x: 0, y: 0 };
      this.prevPalmCenter = { x: 0, y: 0 };
      this.palmSize = 60;
      this.palmVelocity = { x: 0, y: 0, speed: 0 };
      this.tipSpeeds = { 4: 0, 8: 0, 12: 0, 16: 0, 20: 0 };
      this.extended = { thumb: false, index: false, middle: false, ring: false, pinky: false };
      this.extendedCount = 0;
      this.openFactor = 0;
      this.pose = 'RELAXED'; // OPEN | POINT | PEACE | PINCH | FIST | RELAXED
      this.candidatePose = 'RELAXED';
      this.candidatePoseFrames = 0;
      this.lastUpdateMs = 0;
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
      this.palmVelocity = { x: 0, y: 0, speed: 0 };
      this.tipSpeeds = { 4: 0, 8: 0, 12: 0, 16: 0, 20: 0 };
      this.extended = { thumb: false, index: false, middle: false, ring: false, pinky: false };
      this.extendedCount = 0;
      this.openFactor = 0;
      this.pose = 'RELAXED';
      this.candidatePose = 'RELAXED';
      this.candidatePoseFrames = 0;
      this.lastUpdateMs = 0;
      this.pinchRatioFilter.reset();
      for (const f of this.filters) {
        f.x.reset();
        f.y.reset();
      }
    }
  }

  const PHONE_OR_VIRTUAL_RE = /phone|link|droidcam|iriun|camo|epoccam|ivcam|continuity|android|iphone|ipad|mobile|pixel|samsung|galaxy|virtual|obs|snap camera|manycam|xsplit|vcam|ndi|teams|zoom|broadcast|elgato/i;
  const PC_WEBCAM_RE = /integrated|built-in|internal|laptop|webcam|hd camera|hd webcam|usb|facetime|brio|logitech|c920|c922|c930|lifecam|chicony|realtek|uvc|front|hp |lenovo|asus|dell|surface|acer|sunplus|azurewave|quanta|liteon|bison/i;
  const CAM_STORAGE_KEY = 'airLuthierCameraId';

  function scoreCameraDevice(device) {
    const label = (device && device.label ? device.label : '').trim();
    if (!label) return 0;
    let score = 0;
    if (PHONE_OR_VIRTUAL_RE.test(label)) score -= 100;
    if (PC_WEBCAM_RE.test(label)) score += 40;
    if (/hd|1080|720|wide/i.test(label)) score += 5;
    if (/ir camera|infrared|depth/i.test(label)) score -= 80;
    return score;
  }

  function isPhoneOrVirtual(label) {
    return PHONE_OR_VIRTUAL_RE.test(label || '');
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
      this.onDevicesChanged = () => {};
      this.hasCamera = false;
      this.devices = [];
      this.currentDeviceId = '';
      this.currentLabel = '';
      try {
        this.preferredDeviceId = localStorage.getItem(CAM_STORAGE_KEY) || '';
      } catch {
        this.preferredDeviceId = '';
      }
    }

    async listVideoDevices() {
      if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) {
        return [];
      }
      const all = await navigator.mediaDevices.enumerateDevices();
      this.devices = all.filter((d) => d.kind === 'videoinput');
      this.onDevicesChanged(this.devices, this.currentDeviceId);
      return this.devices;
    }

    pickBestPcCamera(devices, allowSaved = true) {
      if (!devices || devices.length === 0) return null;
      if (allowSaved && this.preferredDeviceId) {
        const saved = devices.find((d) => d.deviceId === this.preferredDeviceId);
        if (saved) return saved;
      }
      const hasLabels = devices.some((d) => d.label && d.label.trim().length > 0);
      if (!hasLabels) return null;

      let best = devices[0];
      let bestScore = scoreCameraDevice(best);
      for (let i = 1; i < devices.length; i++) {
        const sc = scoreCameraDevice(devices[i]);
        if (sc > bestScore) {
          bestScore = sc;
          best = devices[i];
        }
      }
      return best;
    }

    async openStream(deviceId) {
      const base = { width: { ideal: 1280 }, height: { ideal: 720 } };
      if (deviceId) {
        try {
          return await navigator.mediaDevices.getUserMedia({
            video: { ...base, deviceId: { exact: deviceId } },
            audio: false
          });
        } catch (exactErr) {
          console.warn('Exact deviceId failed, retrying with ideal:', exactErr);
          return await navigator.mediaDevices.getUserMedia({
            video: { ...base, deviceId: { ideal: deviceId } },
            audio: false
          });
        }
      }
      return await navigator.mediaDevices.getUserMedia({
        video: { ...base, facingMode: 'user' },
        audio: false
      });
    }

    stopStreamOnly() {
      if (this.stream) {
        for (const track of this.stream.getTracks()) track.stop();
        this.stream = null;
      }
      if (this.video) {
        this.video.srcObject = null;
      }
      this.hasCamera = false;
    }

    async acquirePcStream(explicitDeviceId) {
      // 1. Check devices first in case labels are already granted
      let devices = await this.listVideoDevices();
      let target = null;
      if (explicitDeviceId) {
        target = devices.find((d) => d.deviceId === explicitDeviceId) || { deviceId: explicitDeviceId, label: '' };
      } else {
        target = this.pickBestPcCamera(devices, true);
      }

      let stream = await this.openStream(target ? target.deviceId : '');

      // 2. Now that permission is granted, refresh labels to avoid Phone Link / virtual cameras
      devices = await this.listVideoDevices();
      const activeTrack = stream.getVideoTracks()[0];
      const activeSettings = activeTrack && activeTrack.getSettings ? activeTrack.getSettings() : {};
      let activeId = activeSettings.deviceId || (target ? target.deviceId : '');
      let activeLabel =
        (activeTrack && activeTrack.label) ||
        (devices.find((d) => d.deviceId === activeId) || {}).label ||
        '';

      if (!explicitDeviceId && isPhoneOrVirtual(activeLabel) && devices.length > 1) {
        const pcCam = this.pickBestPcCamera(devices, false);
        if (pcCam && pcCam.deviceId && pcCam.deviceId !== activeId && !isPhoneOrVirtual(pcCam.label)) {
          // Stop the phone/virtual camera immediately and switch to the real PC webcam!
          for (const t of stream.getTracks()) t.stop();
          stream = await this.openStream(pcCam.deviceId);
          const nextTrack = stream.getVideoTracks()[0];
          const nextSettings = nextTrack && nextTrack.getSettings ? nextTrack.getSettings() : {};
          activeId = nextSettings.deviceId || pcCam.deviceId;
          activeLabel = (nextTrack && nextTrack.label) || pcCam.label || '';
        }
      }

      this.currentDeviceId = activeId;
      this.currentLabel = activeLabel;
      this.onDevicesChanged(this.devices, this.currentDeviceId);
      return stream;
    }

    async start(canvasWidth, canvasHeight, explicitDeviceId) {
      if ((this.running && !explicitDeviceId) || this.loading) return true;
      this.loading = true;
      this.onStatus('loading', 'Starting PC Camera…');

      try {
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
          throw new Error('Webcam unavailable (requires HTTPS or localhost).');
        }

        this.stopStreamOnly();
        const stream = await this.acquirePcStream(explicitDeviceId);
        this.stream = stream;
        this.video.srcObject = stream;
        await this.video.play();
        this.hasCamera = true;

        if (explicitDeviceId) {
          this.preferredDeviceId = this.currentDeviceId;
          try { localStorage.setItem(CAM_STORAGE_KEY, this.currentDeviceId); } catch {}
        }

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
        this.onStatus('live', 'Hand Tracking Live', this.currentLabel);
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

    async switchCamera(deviceId, canvasWidth, canvasHeight) {
      this.preferredDeviceId = deviceId || '';
      try {
        if (deviceId) localStorage.setItem(CAM_STORAGE_KEY, deviceId);
        else localStorage.removeItem(CAM_STORAGE_KEY);
      } catch {}
      this.running = false;
      for (const s of this.slots) s.reset();
      return await this.start(canvasWidth, canvasHeight, deviceId);
    }

    stop() {
      this.running = false;
      this.stopStreamOnly();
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

          // Normalized pinch distance + rotation-invariant palm/finger geometry
          const wrist = projected[0];
          const indexMcp = projected[5];
          const middleMcp = projected[9];
          const thumbTip = projected[4];
          const indexTip = projected[8];
          const palmSize = Math.max(24, Math.hypot(wrist.x - middleMcp.x, wrist.y - middleMcp.y));
          slot.palmSize = palmSize;

          const dtFrame = slot.lastUpdateMs > 0 ? Math.max(0.012, Math.min(0.15, (nowMs - slot.lastUpdateMs) / 1000)) : 0.033;
          slot.lastUpdateMs = nowMs;

          const palmCx = (wrist.x + middleMcp.x) * 0.5;
          const palmCy = (wrist.y + middleMcp.y) * 0.5;
          if (wasActive) {
            slot.prevPalmCenter = { x: slot.palmCenter.x, y: slot.palmCenter.y };
            const vx = (palmCx - slot.prevPalmCenter.x) / dtFrame;
            const vy = (palmCy - slot.prevPalmCenter.y) / dtFrame;
            slot.palmVelocity.x = slot.palmVelocity.x * 0.55 + vx * 0.45;
            slot.palmVelocity.y = slot.palmVelocity.y * 0.55 + vy * 0.45;
            slot.palmVelocity.speed = Math.hypot(slot.palmVelocity.x, slot.palmVelocity.y);

            for (const tipIdx of FINGERTIP_INDICES) {
              const prevTip = slot.prevLandmarks[tipIdx];
              const curTip = projected[tipIdx];
              const spd = prevTip ? Math.hypot(curTip.x - prevTip.x, curTip.y - prevTip.y) / dtFrame : 0;
              slot.tipSpeeds[tipIdx] = slot.tipSpeeds[tipIdx] * 0.45 + spd * 0.55;
            }
          } else {
            slot.prevPalmCenter = { x: palmCx, y: palmCy };
            slot.palmVelocity = { x: 0, y: 0, speed: 0 };
            slot.tipSpeeds = { 4: 0, 8: 0, 12: 0, 16: 0, 20: 0 };
          }
          slot.palmCenter = { x: palmCx, y: palmCy };

          // Rotation-invariant finger extension checks (tip-to-wrist vs PIP-to-wrist)
          const wristDist = (idx) => Math.hypot(projected[idx].x - wrist.x, projected[idx].y - wrist.y);
          const thumbExt = Math.hypot(thumbTip.x - indexMcp.x, thumbTip.y - indexMcp.y) > palmSize * 0.56;
          const idxExt = wristDist(8) > wristDist(6) * 1.14;
          const midExt = wristDist(12) > wristDist(10) * 1.14;
          const ringExt = wristDist(16) > wristDist(14) * 1.12;
          const pnkExt = wristDist(20) > wristDist(18) * 1.12;
          slot.extended = { thumb: thumbExt, index: idxExt, middle: midExt, ring: ringExt, pinky: pnkExt };
          slot.extendedCount = (idxExt ? 1 : 0) + (midExt ? 1 : 0) + (ringExt ? 1 : 0) + (pnkExt ? 1 : 0);

          // Continuous hand openness [0 = tight fist .. 1 = wide splayed fingers]
          const avgTipDist = (wristDist(8) + wristDist(12) + wristDist(16) + wristDist(20)) * 0.25;
          slot.openFactor = Math.max(0, Math.min(1, (avgTipDist / palmSize - 0.95) / 0.95));

          const rawPinch = Math.hypot(thumbTip.x - indexTip.x, thumbTip.y - indexTip.y) / palmSize;
          slot.pinchRatio = slot.pinchRatioFilter.filter(rawPinch, timeSec);

          slot.prevPinchPos = wasActive
            ? { x: slot.pinchPos.x, y: slot.pinchPos.y }
            : { x: (thumbTip.x + indexTip.x) * 0.5, y: (thumbTip.y + indexTip.y) * 0.5 };
          slot.pinchPos = {
            x: (thumbTip.x + indexTip.x) * 0.5,
            y: (thumbTip.y + indexTip.y) * 0.5
          };

          // Suppress false pinches when hand is clearly clenched into a tight FIST!
          const looksLikeFist = slot.extendedCount === 0 && slot.openFactor < 0.24;

          // Hysteresis + 3-frame debounce for rock-solid pinch without accidental flicker
          if (!slot.isPinching) {
            if (!looksLikeFist && slot.pinchRatio < 0.34) {
              slot.pinchFrames++;
              slot.releaseFrames = 0;
              if (slot.pinchFrames >= 3) {
                slot.isPinching = true;
                slot.pinchJustStarted = true;
                slot.pinchFrames = 0;
              }
            } else {
              slot.pinchFrames = 0;
            }
          } else {
            if (slot.pinchRatio > 0.49 || looksLikeFist) {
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

          // Clean debounced semantic hand pose label (prevents flickering)
          let rawPose = 'RELAXED';
          if (slot.isPinching) rawPose = 'PINCH';
          else if (looksLikeFist || (slot.extendedCount === 0 && slot.openFactor < 0.34)) rawPose = 'FIST';
          else if (idxExt && !midExt && !ringExt && !pnkExt) rawPose = 'POINT';
          else if (idxExt && midExt && !ringExt && !pnkExt) rawPose = 'PEACE';
          else if (slot.extendedCount >= 3 || slot.openFactor > 0.65) rawPose = 'OPEN';

          if (rawPose === slot.candidatePose) {
            slot.candidatePoseFrames++;
            if (slot.candidatePoseFrames >= 2 && slot.pose !== rawPose) {
              slot.pose = rawPose;
            }
          } else {
            slot.candidatePose = rawPose;
            slot.candidatePoseFrames = 1;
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
