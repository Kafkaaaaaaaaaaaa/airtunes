# Air Luthier — Finger-Tracked String Synthesizer

A real-time webcam air-guitar & spatial string synthesizer with **Extended Karplus-Strong physical modeling**. Pull thin glowing strings right out of empty air, bend them like a bowstring, and strum them with your bare hands.

## Quick Start

Double-click `start.bat` (or run `start-server.ps1` in PowerShell):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\start-server.ps1
```

This starts a zero-dependency local server at `http://localhost:8765` (required by browsers for webcam hand tracking and `AudioWorklet`).

> No Python or Node.js required — uses the built-in Windows PowerShell HTTP listener. All webcam processing runs 100% locally in your browser via MediaPipe HandLandmarker.

## Air Gestures (Webcam Hand Tracking)

| Gesture | What It Does |
| --- | --- |
| **Pinch empty air & pull** (thumb + index) | Pulls out a brand-new thin guitar string anywhere in space. Shorter strings ring higher, longer strings ring deeper (snapped to your chosen scale). Release to lock it into air! |
| **Two-hand pinch & pull apart** | Stretch a single glistening string right between both hands in mid-air; release either hand to lock it in place. |
| **Swipe open fingertips across strings** | Velocity- and position-sensitive pluck/strum (near bridge peg = bright & twangy, center = warm & woody). |
| **Pinch an existing string & pull back** | Draws the string taut like a bowstring with rising pitch bend (`+st`), then releases with a realistic **TWANG** glide! |
| **Pinch an anchor peg** | Drag either endpoint to reposition and retune any string live. |
| **Air-Fret Hand** (toggle in Studio) | Hover your left hand along the left half of the strings to fret notes up the neck while your right hand strums. |

## Mouse / Touch / Keyboard Controls

- **Hybrid mode (default)**: Drag empty space to pull a new thin string • Click any string to pluck • Drag a string sideways to pull/bend & release to twang • Drag a bridge peg to retune • `Shift` + Drag (or right-drag) to strum across strings.
- **Pluck (`2`)**: Drag freely across strings to strum.
- **Pull New (`3`)**: Pull out fresh thin strings anywhere.
- **Cut (`4`)**: Click or swipe across strings to cut them.
- **Keyboard**: `Space` strums all strings • `A`–`L` plucks individual strings • `M` mute • `F` fullscreen • `Ctrl+Z` undo.

## Audio Engine & Voices

- **Acoustic Steel** — crisp shimmering body resonance
- **Warm Nylon** — rounded classical tone
- **Clean Electric** — bell-like strat neck EQ with subtle stereo chorus
- **Overdrive Lead** — soft-clipped asymmetric tube crunch & long sustain
- Built-in **Stereo Convolution Reverb**, **Tape Echo Delay**, and **Master Dynamics Compressor**.
