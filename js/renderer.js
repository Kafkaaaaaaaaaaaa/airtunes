(function (global) {
  'use strict';

  const { midiToName, midiToFreq, noteColor } = global.AirGuitar.Theory;
  const { HAND_CONNECTIONS, FINGERTIP_INDICES } = global.AirGuitar;

  class StageRenderer {
    constructor(canvas, video) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d', { alpha: false });
      this.video = video;
      this.width = 1280;
      this.height = 720;
      this.dpr = 1;
      this.cameraOpacity = 0.58;
      this.mirror = true;
      this.showLabels = true;
      this.showHands = true;
      this.airFret = false;

      // Ambient subtle background dust motes for stage depth
      this.motes = Array.from({ length: 34 }, () => ({
        x: Math.random(),
        y: Math.random(),
        r: 0.6 + Math.random() * 1.4,
        vx: (Math.random() - 0.5) * 0.008,
        vy: -0.004 - Math.random() * 0.008,
        a: 0.08 + Math.random() * 0.16
      }));
    }

    resize() {
      const rect = this.canvas.getBoundingClientRect();
      this.width = Math.max(320, rect.width || window.innerWidth);
      this.height = Math.max(240, rect.height || window.innerHeight);
      this.dpr = Math.min(window.devicePixelRatio || 1, 2);
      this.canvas.width = Math.round(this.width * this.dpr);
      this.canvas.height = Math.round(this.height * this.dpr);
      this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      return { width: this.width, height: this.height };
    }

    render(state, nowSec, dt) {
      const ctx = this.ctx;
      const w = this.width;
      const h = this.height;

      // 1. Deep Obsidian Stage base
      const bg = ctx.createRadialGradient(w * 0.5, h * 0.48, 20, w * 0.5, h * 0.5, Math.max(w, h) * 0.72);
      bg.addColorStop(0, '#101622');
      bg.addColorStop(0.58, '#090c13');
      bg.addColorStop(1, '#05070b');
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, w, h);

      // 2. Subtle dimmed mirrored webcam backdrop (object-fit: cover matching HandTracker)
      if (state.cameraLive && this.cameraOpacity > 0.005 && this.video && this.video.readyState >= 2) {
        this.drawWebcamBackdrop(ctx, w, h);
      }

      // 3. Subtle audio-reactive golden ambient bloom
      const audioLvl = state.audioLevel || 0;
      if (audioLvl > 0.015) {
        const halo = ctx.createRadialGradient(w * 0.5, h * 0.5, 10, w * 0.5, h * 0.5, Math.min(w, h) * 0.52);
        halo.addColorStop(0, `rgba(240, 201, 135, ${(audioLvl * 0.14).toFixed(3)})`);
        halo.addColorStop(0.5, `rgba(147, 197, 253, ${(audioLvl * 0.05).toFixed(3)})`);
        halo.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.fillStyle = halo;
        ctx.fillRect(0, 0, w, h);
      }

      // 4. Delicate floating stage dust motes
      this.drawMotes(ctx, w, h, dt, audioLvl);

      // 5. Fine horizontal air-grid ticks (ultra faint reference so pulling strings feels spatial)
      this.drawStageGuides(ctx, w, h, state);

      // 6. Empty canvas gentle guidance when all strings are cleared & no anchor placed yet
      if (
        state.mode === 'orchestra' &&
        state.strings.length === 0 &&
        (!state.waveTrails || state.waveTrails.size === 0)
      ) {
        this.drawOrchestraHint(ctx, w, h, nowSec, state.cameraLive);
      } else if (
        state.mode === 'wave' &&
        state.strings.length === 0 &&
        (!state.waveTrails || state.waveTrails.size === 0)
      ) {
        this.drawWaveHint(ctx, w, h, nowSec, state.cameraLive);
      } else if (
        state.strings.length === 0 &&
        !state.pendingAnchor &&
        (!state.pullPreviews || state.pullPreviews.length === 0)
      ) {
        this.drawEmptyHint(ctx, w, h, nowSec, state.cameraLive);
      }

      // 6b. Floating Anchor Point #1 when placing a two-point string in air
      if (state.pendingAnchor) {
        this.drawPendingAnchor(ctx, state.pendingAnchor, nowSec);
      }

      // 6c. Wave melody mode ghost filaments & silky ribbons
      if (state.ghostFilaments && state.ghostFilaments.length > 0) {
        this.drawGhostFilaments(ctx, state.ghostFilaments, nowSec);
      }
      if (state.waveTrails && state.waveTrails.size > 0) {
        this.drawWaveRibbons(ctx, state.waveTrails);
      }

      // 6d. Orchestra conducting arcs & live section bloom
      if (state.mode === 'orchestra') {
        this.drawOrchestraStage(ctx, w, h, nowSec, state.orchestraLevels, state.hands);
      }

      // 6e. Clap-to-clear magnetic convergence indicator when hands come close
      if (state.clapCue) {
        this.drawClapCue(ctx, state.clapCue);
      }

      // 7. Harmonic ripples (behind strings)
      this.drawRipples(ctx, state.ripples);

      // 8. Existing luminous thin strings
      for (const s of state.strings) {
        this.drawString(ctx, s, nowSec, state);
      }

      // 9. Active pull-out previews (new thin strings being stretched in air!)
      if (state.pullPreviews && state.pullPreviews.length > 0) {
        for (const preview of state.pullPreviews) {
          this.drawPullPreview(ctx, preview, nowSec);
        }
      }

      // 10. Pointer strum trail (Shift+drag or Pluck mode drag)
      if (state.strumTrail && state.strumTrail.length > 1) {
        this.drawTrail(ctx, state.strumTrail, 'rgba(219, 234, 255, 0.55)', 2.1);
      }

      // 11. Articulated hands + dynamic pinch gauges + fingertip trails
      if (this.showHands && state.hands && state.hands.length > 0) {
        for (const hand of state.hands) {
          this.drawHand(ctx, hand, state, nowSec);
        }
      }

      // 12. Sparks & floating musical wisps
      this.drawParticles(ctx, state.particles);
      this.drawFloatLabels(ctx, state.floatLabels);
    }

    drawWebcamBackdrop(ctx, w, h) {
      const vw = this.video.videoWidth || 1280;
      const vh = this.video.videoHeight || 720;
      const videoAspect = vw / vh;
      const canvasAspect = w / Math.max(1, h);

      let drawW, drawH, offsetX, offsetY;
      if (canvasAspect > videoAspect) {
        drawW = w;
        drawH = w / videoAspect;
        offsetX = 0;
        offsetY = (h - drawH) * 0.5;
      } else {
        drawH = h;
        drawW = h * videoAspect;
        offsetX = (w - drawW) * 0.5;
        offsetY = 0;
      }

      ctx.save();
      ctx.globalAlpha = this.cameraOpacity;
      ctx.filter = 'contrast(1.12) saturate(0.58) brightness(0.86)';
      if (this.mirror) {
        ctx.translate(w, 0);
        ctx.scale(-1, 1);
        ctx.drawImage(this.video, w - offsetX - drawW, offsetY, drawW, drawH);
      } else {
        ctx.drawImage(this.video, offsetX, offsetY, drawW, drawH);
      }
      ctx.restore();

      // Atmospheric dark slate veil so thin filament strings always stay crisp & legible
      ctx.fillStyle = 'rgba(7, 10, 16, 0.16)';
      ctx.fillRect(0, 0, w, h);
    }

    drawMotes(ctx, w, h, dt, audioLvl) {
      ctx.save();
      for (const m of this.motes) {
        m.x += m.vx * dt;
        m.y += m.vy * dt * (1 + audioLvl * 2.2);
        if (m.y < -0.02) {
          m.y = 1.02;
          m.x = Math.random();
        }
        if (m.x < -0.02) m.x = 1.02;
        if (m.x > 1.02) m.x = -0.02;

        const alpha = m.a * (0.65 + audioLvl * 0.75);
        ctx.fillStyle = `rgba(240, 224, 194, ${alpha.toFixed(3)})`;
        ctx.beginPath();
        ctx.arc(m.x * w, m.y * h, m.r, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }

    drawStageGuides(ctx, w, h, state) {
      // Subtle center horizon hairline + fine dot matrix at edges
      ctx.save();
      ctx.strokeStyle = 'rgba(226, 232, 240, 0.032)';
      ctx.lineWidth = 1;
      const step = Math.max(88, Math.round(w / 14));
      for (let x = step; x < w; x += step) {
        ctx.beginPath();
        ctx.moveTo(x, 86);
        ctx.lineTo(x, h - 86);
        ctx.stroke();
      }
      if (state.mode === 'pull') {
        ctx.fillStyle = 'rgba(240, 201, 135, 0.14)';
        for (let x = step; x < w; x += step) {
          for (let y = 120; y < h - 100; y += step) {
            ctx.beginPath();
            ctx.arc(x, y, 1.0, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      }
      ctx.restore();
    }

    drawEmptyHint(ctx, w, h, nowSec, cameraLive) {
      const pulse = 0.5 + 0.5 * Math.sin(nowSec * 2.1);
      const cx = w * 0.5;
      const cy = h * 0.49;
      const halfSpan = Math.min(180, w * 0.24) * (0.86 + 0.14 * pulse);

      ctx.save();
      ctx.setLineDash([4, 7]);
      ctx.strokeStyle = `rgba(240, 201, 135, ${(0.22 + 0.22 * pulse).toFixed(3)})`;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(cx - halfSpan, cy);
      ctx.lineTo(cx + halfSpan, cy);
      ctx.stroke();
      ctx.setLineDash([]);

      for (const px of [cx - halfSpan, cx + halfSpan]) {
        ctx.beginPath();
        ctx.arc(px, cy, 4.5, 0, Math.PI * 2);
        ctx.strokeStyle = `rgba(240, 201, 135, ${(0.35 + 0.25 * pulse).toFixed(3)})`;
        ctx.stroke();
      }

      ctx.textAlign = 'center';
      ctx.fillStyle = 'rgba(226, 232, 240, 0.78)';
      ctx.font = '500 15px "Space Grotesk", sans-serif';
      ctx.fillText(
        cameraLive
          ? 'Pinch two points in air to pull out a thin string'
          : 'Click two points (or drag) to pull out a thin string',
        cx,
        cy + 34
      );
      ctx.font = '400 11.5px "JetBrains Mono", monospace';
      ctx.fillStyle = 'rgba(226, 232, 240, 0.45)';
      ctx.fillText(
        cameraLive
          ? 'Both hands together · pinch & drag · or pinch point A → point B'
          : 'Shorter strings ring higher · Longer strings ring deeper',
        cx,
        cy + 56
      );
      ctx.restore();
    }

    drawPendingAnchor(ctx, pending, nowSec) {
      const { a, target, midi, valid } = pending;
      const pulse = 0.5 + 0.5 * Math.sin(nowSec * 5.2);
      const { glowRgb } = noteColor(midi || 55);

      ctx.save();
      if (target) {
        ctx.setLineDash([4, 6]);
        ctx.strokeStyle = valid ? `rgba(${glowRgb}, 0.62)` : 'rgba(226, 232, 240, 0.28)';
        ctx.lineWidth = valid ? 1.4 : 1.0;
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(target.x, target.y);
        ctx.stroke();
        ctx.setLineDash([]);

        if (valid) {
          const mx = (a.x + target.x) * 0.5;
          const my = (a.y + target.y) * 0.5;
          this.drawPill(
            ctx,
            mx,
            my - 22,
            `${midiToName(midi)} · ${Math.round(midiToFreq(midi))} Hz · pinch to lock`,
            `rgba(${glowRgb}, 0.9)`
          );
        }
      }

      // Pulsing golden Anchor Pin #1
      ctx.beginPath();
      ctx.arc(a.x, a.y, 12 + pulse * 6, 0, Math.PI * 2);
      ctx.strokeStyle = `rgba(240, 201, 135, ${(0.28 + 0.3 * (1 - pulse)).toFixed(3)})`;
      ctx.lineWidth = 1.4;
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(a.x, a.y, 6.5, 0, Math.PI * 2);
      ctx.fillStyle = '#0c1018';
      ctx.fill();
      ctx.strokeStyle = '#f5d79b';
      ctx.lineWidth = 1.8;
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(a.x, a.y, 2.5, 0, Math.PI * 2);
      ctx.fillStyle = '#fff9ed';
      ctx.fill();

      if (!target || !valid) {
        this.drawPill(ctx, a.x, a.y - 24, 'Point A set · pinch Point B', 'rgba(240, 201, 135, 0.85)');
      }
      ctx.restore();
    }

    drawString(ctx, s, nowSec, state) {
      const { a, b } = s;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const len = Math.max(1, Math.hypot(dx, dy));
      const nx = -dy / len;
      const ny = dx / len;

      const effectiveMidi = s.baseMidi + (s.fretOffset || 0) + (s.bendSt || 0);
      const { coreHex, glowRgb, gauge } = noteColor(effectiveMidi);
      const energy = s.energy || 0;
      const isHovered = state.hoveredStringId === s.id;
      const isGrabbed = !!s.grab;
      const isErase = state.mode === 'erase';

      // Tension color shift when bending like a bowstring
      const tensionRatio = isGrabbed ? Math.min(1, s.grab.pullDist / 120) : 0;
      const activeGlowRgb = isErase && isHovered
        ? '248, 113, 113'
        : (isGrabbed ? `${Math.round(240 + 15 * tensionRatio)}, ${Math.round(198 - 60 * tensionRatio)}, ${Math.round(128 - 40 * tensionRatio)}` : glowRgb);

      ctx.save();

      // Optional Air-Fret marker ticks along neck half of string
      if (this.airFret) {
        for (let f = 1; f <= 8; f++) {
          // Exponential fret placement along left 45% of string
          const t = 0.04 + (f / 8) * 0.42;
          const fx = a.x + dx * t;
          const fy = a.y + dy * t;
          const isCurrentFret = s.fretOffset === f;
          ctx.beginPath();
          ctx.moveTo(fx - nx * (isCurrentFret ? 7 : 3.5), fy - ny * (isCurrentFret ? 7 : 3.5));
          ctx.lineTo(fx + nx * (isCurrentFret ? 7 : 3.5), fy + ny * (isCurrentFret ? 7 : 3.5));
          ctx.strokeStyle = isCurrentFret ? 'rgba(240, 201, 135, 0.78)' : 'rgba(226, 232, 240, 0.14)';
          ctx.lineWidth = isCurrentFret ? 1.8 : 1;
          ctx.stroke();
        }
      }

      if (isGrabbed) {
        // Bowstring / slingshot physical pull curve: crisp taut V anchored at both bridge pegs
        const gx = s.grab.x;
        const gy = s.grab.y;
        const microVib = Math.sin(nowSec * 90) * tensionRatio * 0.7;

        // Soft outer tension bloom
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(gx + nx * microVib, gy + ny * microVib);
        ctx.lineTo(b.x, b.y);
        ctx.strokeStyle = `rgba(${activeGlowRgb}, ${(0.22 + 0.35 * tensionRatio).toFixed(3)})`;
        ctx.lineWidth = 6 + tensionRatio * 6;
        ctx.lineJoin = 'round';
        ctx.stroke();

        // Razor-thin stretched core filament
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(gx + nx * microVib, gy + ny * microVib);
        ctx.lineTo(b.x, b.y);
        ctx.strokeStyle = '#fff9ef';
        ctx.lineWidth = Math.max(0.8, gauge * (1 - tensionRatio * 0.18));
        ctx.stroke();

        // Tension anchor crosshair & pitch-bend badge
        ctx.beginPath();
        ctx.arc(gx, gy, 7 + tensionRatio * 4, 0, Math.PI * 2);
        ctx.strokeStyle = `rgba(${activeGlowRgb}, 0.85)`;
        ctx.lineWidth = 1.4;
        ctx.stroke();

        // Dashed rest-position ghost line showing how far you pulled it!
        ctx.save();
        ctx.setLineDash([3, 6]);
        ctx.strokeStyle = 'rgba(226, 232, 240, 0.16)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
        ctx.restore();

        // Floating bend readout pill
        const bendText = `${midiToName(effectiveMidi)}${s.bendSt > 0.08 ? `  +${s.bendSt.toFixed(1)} st` : ''}`;
        this.drawPill(ctx, gx, gy - 24, bendText, `rgba(${activeGlowRgb}, 0.9)`);
      } else {
        // Real standing-wave harmonic physics when vibrating!
        const freq = midiToFreq(s.baseMidi + (s.fretOffset || 0));
        // Visualized oscillation frequency scaled cleanly for 60fps high-speed-camera feel
        const visOmega = 19 + Math.sqrt(freq) * 2.15;
        const maxAmp = Math.min(24, energy * (13 + 7 * (1 - Math.min(1, (s.baseMidi - 40) / 36))));
        const segments = 56;

        // Pass 1: Overtone ghost shimmer filaments (only visible while vibrating)
        if (energy > 0.03) {
          for (const harm of [
            { sign: 1, alpha: 0.24, width: 2.2 },
            { sign: -1, alpha: 0.18, width: 1.6 }
          ]) {
            ctx.beginPath();
            for (let i = 0; i <= segments; i++) {
              const t = i / segments;
              const env = Math.sin(Math.PI * t);
              const env2 = Math.sin(2 * Math.PI * t);
              const disp =
                harm.sign * maxAmp * 0.85 * env * Math.sin(nowSec * visOmega + s.phase) +
                harm.sign * maxAmp * 0.24 * env2 * Math.cos(nowSec * visOmega * 1.9 + s.phase);
              const x = a.x + dx * t + nx * disp;
              const y = a.y + dy * t + ny * disp;
              if (i === 0) ctx.moveTo(x, y);
              else ctx.lineTo(x, y);
            }
            ctx.strokeStyle = `rgba(${activeGlowRgb}, ${(energy * harm.alpha).toFixed(3)})`;
            ctx.lineWidth = harm.width;
            ctx.stroke();
          }
        }

        // Pass 2: Soft outer halo glow
        const haloAlpha = 0.09 + energy * 0.42 + (isHovered ? 0.2 : 0);
        const haloWidth = gauge * 2.8 + energy * 7.5 + (isHovered ? 2.6 : 0);
        ctx.beginPath();
        for (let i = 0; i <= segments; i++) {
          const t = i / segments;
          const disp = energy > 0.004
            ? maxAmp * (
                Math.sin(Math.PI * t) * Math.cos(nowSec * visOmega + s.phase) +
                0.32 * Math.sin(2 * Math.PI * t) * Math.sin(nowSec * visOmega * 2.02 + s.phase)
              )
            : 0;
          const x = a.x + dx * t + nx * disp;
          const y = a.y + dy * t + ny * disp;
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.strokeStyle = `rgba(${activeGlowRgb}, ${haloAlpha.toFixed(3)})`;
        ctx.lineWidth = haloWidth;
        ctx.lineCap = 'round';
        ctx.stroke();

        // Pass 3: Razor-crisp metallic thin core string
        ctx.strokeStyle = energy > 0.28 ? '#fffdf8' : (isErase && isHovered ? '#fca5a5' : coreHex);
        ctx.lineWidth = gauge + energy * 0.45 + (isHovered ? 0.35 : 0);
        ctx.stroke();
      }

      // Bridge / anchor pegs at both endpoints
      for (const [endName, pt] of [['a', a], ['b', b]]) {
        const pegHovered =
          state.hoveredPeg &&
          state.hoveredPeg.stringId === s.id &&
          state.hoveredPeg.end === endName;
        const pegR = pegHovered ? 6.5 : 3.8 + energy * 1.4;

        // Subtle brass ring
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, pegR + 2.4, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(${activeGlowRgb}, ${(0.12 + energy * 0.28 + (pegHovered ? 0.3 : 0)).toFixed(3)})`;
        ctx.fill();

        ctx.beginPath();
        ctx.arc(pt.x, pt.y, pegR, 0, Math.PI * 2);
        ctx.fillStyle = '#0c1018';
        ctx.fill();
        ctx.strokeStyle = pegHovered || energy > 0.3 ? '#fff3d6' : coreHex;
        ctx.lineWidth = pegHovered ? 1.8 : 1.25;
        ctx.stroke();
      }

      // Subtle floating note label near Peg A
      if (this.showLabels) {
        const offsetX = Math.abs(dx) >= Math.abs(dy) ? -14 : 0;
        const offsetY = Math.abs(dx) >= Math.abs(dy) ? 0 : 18;
        const noteText = midiToName(s.baseMidi + (s.fretOffset || 0));
        ctx.textAlign = Math.abs(dx) >= Math.abs(dy) ? 'right' : 'center';
        ctx.textBaseline = 'middle';
        ctx.font = `${energy > 0.2 || isHovered ? 600 : 500} 11px "JetBrains Mono", monospace`;
        ctx.fillStyle =
          energy > 0.16 || isHovered || isGrabbed
            ? `rgba(255, 248, 232, ${(0.72 + energy * 0.28).toFixed(3)})`
            : 'rgba(226, 232, 240, 0.38)';
        ctx.fillText(noteText, a.x + offsetX, a.y + offsetY);
      }

      ctx.restore();
    }

    drawPullPreview(ctx, preview, nowSec) {
      const { a, b, midi, valid, dual } = preview;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const len = Math.hypot(dx, dy);
      const nx = len > 0.1 ? -dy / len : 0;
      const ny = len > 0.1 ? dx / len : 1;
      const { glowRgb, gauge } = noteColor(midi);
      const mx = (a.x + b.x) * 0.5;
      const my = (a.y + b.y) * 0.5;
      const freq = midiToFreq(midi);

      ctx.save();

      // Delicate harmonic shimmer pulse while stretching out of air
      const shimmer = valid ? Math.sin(nowSec * 36) * 0.9 : 0;

      // Outer luminous pull aura
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.quadraticCurveTo(mx + nx * shimmer, my + ny * shimmer, b.x, b.y);
      ctx.strokeStyle = valid
        ? `rgba(${glowRgb}, 0.34)`
        : 'rgba(226, 232, 240, 0.16)';
      ctx.lineWidth = valid ? 8 : 4;
      ctx.stroke();

      // Crisp thin wire preview
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.quadraticCurveTo(mx + nx * shimmer, my + ny * shimmer, b.x, b.y);
      if (!valid) ctx.setLineDash([4, 6]);
      ctx.strokeStyle = valid ? '#fff9ed' : 'rgba(226, 232, 240, 0.52)';
      ctx.lineWidth = valid ? gauge : 1.1;
      ctx.stroke();
      ctx.setLineDash([]);

      // Delicate pitch tick marks along the stretched string
      if (valid && len > 110) {
        const ticks = Math.min(8, Math.floor(len / 55));
        for (let i = 1; i < ticks; i++) {
          const t = i / ticks;
          const tx = a.x + dx * t;
          const ty = a.y + dy * t;
          ctx.beginPath();
          ctx.moveTo(tx - nx * 4, ty - ny * 4);
          ctx.lineTo(tx + nx * 4, ty + ny * 4);
          ctx.strokeStyle = `rgba(${glowRgb}, 0.42)`;
          ctx.lineWidth = 1;
          ctx.stroke();
        }
      }

      // Anchor nodes
      for (const pt of [a, b]) {
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, valid ? 8 : 5, 0, Math.PI * 2);
        ctx.strokeStyle = valid ? `rgba(${glowRgb}, 0.8)` : 'rgba(226, 232, 240, 0.35)';
        ctx.lineWidth = 1.4;
        ctx.stroke();

        ctx.beginPath();
        ctx.arc(pt.x, pt.y, 2.8, 0, Math.PI * 2);
        ctx.fillStyle = '#fff9ed';
        ctx.fill();
      }

      // Floating note + length badge
      if (valid) {
        const label = dual
          ? `${midiToName(midi)} · ${Math.round(freq)} Hz  (2-hand pull)`
          : `${midiToName(midi)} · ${Math.round(freq)} Hz`;
        this.drawPill(ctx, mx + nx * 24, my + ny * 24 - 8, label, `rgba(${glowRgb}, 0.92)`);
      } else {
        this.drawPill(ctx, mx, my - 20, 'Pull wider…', 'rgba(226, 232, 240, 0.45)');
      }

      ctx.restore();
    }

    drawHand(ctx, hand, state, nowSec) {
      const lms = hand.landmarks;
      if (!lms || lms.length < 21) return;

      ctx.save();

      // Subtle motion trail on index fingertip for kinetic strum clarity
      const trail = state.fingerTrails.get(`${hand.slotId}:8`);
      if (trail && trail.length > 1) {
        this.drawTrail(
          ctx,
          trail,
          hand.isPinching ? 'rgba(240, 201, 135, 0.52)' : 'rgba(219, 234, 255, 0.42)',
          hand.isPinching ? 2.2 : 1.7
        );
      }

      // Hairline articulated skeleton
      ctx.beginPath();
      for (const [i, j] of HAND_CONNECTIONS) {
        ctx.moveTo(lms[i].x, lms[i].y);
        ctx.lineTo(lms[j].x, lms[j].y);
      }
      ctx.strokeStyle = hand.isPinching
        ? 'rgba(240, 201, 135, 0.36)'
        : 'rgba(219, 234, 255, 0.22)';
      ctx.lineWidth = 1.15;
      ctx.stroke();

      // Delicate joints
      ctx.fillStyle = 'rgba(226, 232, 240, 0.28)';
      for (let i = 0; i < 21; i++) {
        if (FINGERTIP_INDICES.includes(i)) continue;
        ctx.beginPath();
        ctx.arc(lms[i].x, lms[i].y, 1.8, 0, Math.PI * 2);
        ctx.fill();
      }

      // Luminous fingertip pearls
      for (const idx of FINGERTIP_INDICES) {
        const pt = lms[idx];
        const isPrimary = idx === 8 || idx === 4;
        const glowR = isPrimary ? 10 : 7;
        const g = ctx.createRadialGradient(pt.x, pt.y, 0.5, pt.x, pt.y, glowR);
        if (hand.isPinching && isPrimary) {
          g.addColorStop(0, 'rgba(255, 248, 224, 0.95)');
          g.addColorStop(0.45, 'rgba(240, 201, 135, 0.55)');
          g.addColorStop(1, 'rgba(240, 201, 135, 0)');
        } else {
          g.addColorStop(0, 'rgba(235, 245, 255, 0.85)');
          g.addColorStop(0.45, 'rgba(147, 197, 253, 0.28)');
          g.addColorStop(1, 'rgba(147, 197, 253, 0)');
        }
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, glowR, 0, Math.PI * 2);
        ctx.fill();

        ctx.beginPath();
        ctx.arc(pt.x, pt.y, isPrimary ? 3 : 2.2, 0, Math.PI * 2);
        ctx.fillStyle = hand.isPinching && isPrimary ? '#fff3cf' : '#eaf3ff';
        ctx.fill();
      }

      // Dynamic pinch proximity gauge between thumb & index
      const p = hand.pinchPos;
      const ratioNorm = Math.max(0, Math.min(1, (hand.pinchRatio - 0.24) / 0.58));
      if (hand.isPinching || ratioNorm < 0.72) {
        const r = hand.isPinching ? 9.5 + Math.sin(nowSec * 9) * 1.1 : 9 + ratioNorm * 14;
        ctx.beginPath();
        ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
        ctx.strokeStyle = hand.isPinching
          ? 'rgba(240, 201, 135, 0.92)'
          : `rgba(219, 234, 255, ${(0.18 + (1 - ratioNorm) * 0.45).toFixed(3)})`;
        ctx.lineWidth = hand.isPinching ? 1.8 : 1.1;
        ctx.stroke();

        if (hand.isPinching) {
          ctx.beginPath();
          ctx.arc(p.x, p.y, 2.8, 0, Math.PI * 2);
          ctx.fillStyle = '#fffdf8';
          ctx.fill();
        }
      }

      // Clean live gesture pose badge beneath wrist (helps confirm camera reads you cleanly!)
      if (hand.pose && hand.pose !== 'RELAXED') {
        const wrist = lms[0];
        const badgeColor =
          hand.pose === 'PINCH'
            ? 'rgba(240, 201, 135, 0.88)'
            : hand.pose === 'FIST'
              ? 'rgba(248, 113, 113, 0.72)'
              : hand.pose === 'OPEN'
                ? 'rgba(91, 228, 168, 0.65)'
                : 'rgba(147, 197, 253, 0.68)';
        this.drawPill(ctx, wrist.x, wrist.y + 24, hand.pose, badgeColor);
      }

      ctx.restore();
    }

    drawTrail(ctx, points, color, maxWidth) {
      ctx.save();
      ctx.lineCap = 'round';
      for (let i = 1; i < points.length; i++) {
        const alpha = i / points.length;
        ctx.globalAlpha = alpha * 0.65;
        ctx.strokeStyle = color;
        ctx.lineWidth = Math.max(0.6, maxWidth * alpha);
        ctx.beginPath();
        ctx.moveTo(points[i - 1].x, points[i - 1].y);
        ctx.lineTo(points[i].x, points[i].y);
        ctx.stroke();
      }
      ctx.restore();
    }

    drawRipples(ctx, ripples) {
      ctx.save();
      for (const r of ripples) {
        const p = r.age / r.life;
        const radius = r.r0 + p * r.dr;
        const alpha = (1 - p) * (1 - p) * r.alpha;
        ctx.beginPath();
        ctx.arc(r.x, r.y, radius, 0, Math.PI * 2);
        ctx.strokeStyle = `rgba(${r.rgb}, ${alpha.toFixed(3)})`;
        ctx.lineWidth = Math.max(0.7, (1 - p) * 2.0);
        ctx.stroke();
      }
      ctx.restore();
    }

    drawParticles(ctx, particles) {
      ctx.save();
      for (const pt of particles) {
        const alpha = Math.max(0, 1 - pt.age / pt.life);
        ctx.fillStyle = `rgba(${pt.rgb}, ${(alpha * pt.alpha).toFixed(3)})`;
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, pt.size * (0.4 + 0.6 * alpha), 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }

    drawFloatLabels(ctx, labels) {
      ctx.save();
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = '500 11.5px "JetBrains Mono", monospace';
      for (const l of labels) {
        const p = l.age / l.life;
        const alpha = Math.sin(Math.min(1, p * 4) * Math.PI * 0.5) * (1 - p);
        ctx.fillStyle = `rgba(${l.rgb}, ${(alpha * 0.92).toFixed(3)})`;
        ctx.fillText(l.text, l.x, l.y);
      }
      ctx.restore();
    }

    drawPill(ctx, x, y, text, borderColor) {
      ctx.save();
      ctx.font = '500 11px "JetBrains Mono", monospace';
      const tw = ctx.measureText(text).width;
      const pw = tw + 16;
      const ph = 22;
      const px = Math.max(pw * 0.5 + 8, Math.min(this.width - pw * 0.5 - 8, x));
      const py = Math.max(ph * 0.5 + 8, Math.min(this.height - ph * 0.5 - 8, y));
      const rx = px - pw * 0.5;
      const ry = py - ph * 0.5;
      const rad = ph * 0.5;

      ctx.beginPath();
      ctx.moveTo(rx + rad, ry);
      ctx.arcTo(rx + pw, ry, rx + pw, ry + ph, rad);
      ctx.arcTo(rx + pw, ry + ph, rx, ry + ph, rad);
      ctx.arcTo(rx, ry + ph, rx, ry, rad);
      ctx.arcTo(rx, ry, rx + pw, ry, rad);
      ctx.closePath();

      ctx.fillStyle = 'rgba(10, 14, 22, 0.86)';
      ctx.fill();
      ctx.strokeStyle = borderColor;
      ctx.lineWidth = 1;
      ctx.stroke();

      ctx.fillStyle = '#fff9ed';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(text, px, py + 0.5);
      ctx.restore();
    }

    drawWaveHint(ctx, w, h, nowSec, cameraLive) {
      const cx = w * 0.5;
      const cy = h * 0.49;
      const span = Math.min(260, w * 0.34);

      ctx.save();
      ctx.beginPath();
      for (let i = 0; i <= 64; i++) {
        const t = i / 64;
        const x = cx - span + t * span * 2;
        const env = Math.sin(Math.PI * t);
        const y = cy + Math.sin(t * Math.PI * 3.5 + nowSec * 2.8) * 18 * env;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = 'rgba(240, 201, 135, 0.36)';
      ctx.lineWidth = 1.6;
      ctx.stroke();

      ctx.textAlign = 'center';
      ctx.fillStyle = 'rgba(226, 232, 240, 0.8)';
      ctx.font = '500 15px "Space Grotesk", sans-serif';
      ctx.fillText(
        cameraLive
          ? 'Wave your hands in air to weave melodies'
          : 'Move or drag across the canvas to weave melodies',
        cx,
        cy + 42
      );
      ctx.font = '400 11.5px "JetBrains Mono", monospace';
      ctx.fillStyle = 'rgba(226, 232, 240, 0.46)';
      ctx.fillText('Higher = brighter notes · Left/Right = tone & pan · Clap hands to clear', cx, cy + 64);
      ctx.restore();
    }

    drawWaveRibbons(ctx, waveTrails) {
      ctx.save();
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      for (const trail of waveTrails.values()) {
        if (!trail || trail.length < 2) continue;
        for (let i = 1; i < trail.length; i++) {
          const p0 = trail[i - 1];
          const p1 = trail[i];
          const frac = i / trail.length;
          ctx.beginPath();
          ctx.moveTo(p0.x, p0.y);
          ctx.lineTo(p1.x, p1.y);
          ctx.strokeStyle = `rgba(${p1.rgb}, ${(frac * 0.52).toFixed(3)})`;
          ctx.lineWidth = Math.max(0.8, frac * 6.5);
          ctx.stroke();

          ctx.strokeStyle = `rgba(255, 250, 238, ${(frac * 0.42).toFixed(3)})`;
          ctx.lineWidth = Math.max(0.4, frac * 1.4);
          ctx.stroke();
        }
        const head = trail[trail.length - 1];
        ctx.beginPath();
        ctx.arc(head.x, head.y, 4.2, 0, Math.PI * 2);
        ctx.fillStyle = '#fff9ed';
        ctx.fill();
      }
      ctx.restore();
    }

    drawGhostFilaments(ctx, ghostFilaments, nowSec) {
      ctx.save();
      for (const g of ghostFilaments) {
        const p = g.age / g.life;
        const alpha = (1 - p) * (1 - p);
        const halfLen = (48 + (1 - p) * 26) * (g.scale || 1);
        const vib = Math.sin(nowSec * 52 + g.phase) * 7 * (1 - p);

        ctx.beginPath();
        ctx.moveTo(g.x - halfLen, g.y);
        ctx.quadraticCurveTo(g.x, g.y + vib, g.x + halfLen, g.y);
        ctx.strokeStyle = `rgba(${g.rgb}, ${(alpha * 0.48).toFixed(3)})`;
        ctx.lineWidth = 3.2 * (1 - p * 0.5);
        ctx.stroke();

        ctx.beginPath();
        ctx.moveTo(g.x - halfLen, g.y);
        ctx.quadraticCurveTo(g.x, g.y + vib, g.x + halfLen, g.y);
        ctx.strokeStyle = `rgba(255, 250, 238, ${(alpha * 0.85).toFixed(3)})`;
        ctx.lineWidth = 1.05;
        ctx.stroke();
      }
      ctx.restore();
    }

    drawClapCue(ctx, cue) {
      const { x, y, strength } = cue;
      const r = 14 + (1 - strength) * 34;
      ctx.save();
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.strokeStyle = `rgba(255, 236, 190, ${(strength * 0.72).toFixed(3)})`;
      ctx.lineWidth = 1.5 + strength * 1.5;
      ctx.stroke();
      ctx.restore();
    }

    drawOrchestraHint(ctx, w, h, nowSec, cameraLive) {
      const cx = w * 0.5;
      const baseY = h - 76;
      const maxR = Math.min(w * 0.46, h * 0.78);
      const cy = Math.min(h * 0.73, baseY - maxR * 0.22);
      ctx.save();
      ctx.textAlign = 'center';
      ctx.fillStyle = 'rgba(243, 245, 248, 0.86)';
      ctx.font = '500 14.5px "Space Grotesk", sans-serif';
      ctx.fillText(
        cameraLive
          ? 'Wave your fingers to conduct the orchestra'
          : 'Move your cursor to conduct violins, harp & cellos',
        cx,
        cy
      );
      ctx.font = '400 11px "JetBrains Mono", monospace';
      ctx.fillStyle = 'rgba(226, 232, 240, 0.5)';
      ctx.fillText('Flutter fingers = harp · Open wide = brass swell · Fist = hush · Clap = clear', cx, cy + 22);
      ctx.restore();
    }

    drawOrchestraStage(ctx, w, h, nowSec, levels, hands) {
      const lv = levels || { strings: 0, brass: 0, cello: 0, harp: 0, timpani: 0 };
      const cx = w * 0.5;
      const baseY = h - 76;
      const maxR = Math.min(w * 0.46, h * 0.78);

      ctx.save();
      // Three delicate luminous amphitheatre arcs representing orchestra sections!
      const sections = [
        { label: 'VIOLINS', r: maxR * 0.92, val: lv.strings, rgb: '219, 234, 255' },
        { label: 'HARP & HORNS', r: maxR * 0.68, val: Math.max(lv.harp, lv.brass), rgb: '240, 201, 135' },
        { label: 'CELLOS & BASS', r: maxR * 0.44, val: Math.max(lv.cello, lv.timpani), rgb: '245, 166, 91' }
      ];

      for (const sec of sections) {
        const a = 0.08 + sec.val * 0.44;
        ctx.beginPath();
        ctx.arc(cx, baseY, sec.r, Math.PI * 1.12, Math.PI * 1.88);
        ctx.strokeStyle = `rgba(${sec.rgb}, ${a.toFixed(3)})`;
        ctx.lineWidth = 1.2 + sec.val * 4.5;
        ctx.stroke();

        ctx.textAlign = 'center';
        ctx.font = '500 9.5px "JetBrains Mono", monospace';
        ctx.fillStyle = `rgba(${sec.rgb}, ${(0.22 + sec.val * 0.55).toFixed(3)})`;
        ctx.fillText(sec.label, cx, baseY - sec.r - 8);
      }

      // Delicate conductor glow halo radiating from open fingertips
      if (hands && hands.length > 0) {
        for (const hand of hands) {
          const palm = hand.palmCenter || hand.landmarks[9];
          const rad = 32 + (hand.openFactor || 0.3) * 44;
          const g = ctx.createRadialGradient(palm.x, palm.y, 4, palm.x, palm.y, rad);
          if (hand.pose === 'FIST') {
            g.addColorStop(0, 'rgba(248, 113, 113, 0.14)');
            g.addColorStop(1, 'rgba(248, 113, 113, 0)');
          } else {
            g.addColorStop(0, `rgba(240, 201, 135, ${(0.12 + lv.strings * 0.2).toFixed(3)})`);
            g.addColorStop(1, 'rgba(240, 201, 135, 0)');
          }
          ctx.fillStyle = g;
          ctx.beginPath();
          ctx.arc(palm.x, palm.y, rad, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      ctx.restore();
    }
  }

  global.AirGuitar = global.AirGuitar || {};
  global.AirGuitar.StageRenderer = StageRenderer;
})(window);
