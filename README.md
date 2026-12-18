# YATA-MIRROR

**Closed-door acoustic-visual presence & bearing checker powered by GPT-6.3 Astra**

[Open the live demo](https://yata-mirror.vercel.app)

## Overview

YATA-MIRROR uses a phone's speaker, microphone, camera and orientation sensors to check a closed door for acoustic changes consistent with occupancy. It saves the direction of the scan so you can turn back toward the same door.

**Try it on a phone.** Start at low volume. Select your Friendly Stack, tap **Activate sensors** and stand quietly for three seconds. Aim at the door, hold still and tap **Ping & Decode Door**.

> **Prototype limits** — Sound can travel through door gaps and reflect from nearby surfaces. The phone cannot reliably determine which side produced a return. `BIO · 1` flags a possible signal, not a verified headcount. `EMPTY_CLEAR` does not establish vacancy or safety. The displayed confidence is a heuristic score.

## How it works

1. **Calibrate the room.** The browser requests 48 kHz audio with `echoCancellation: false`, `noiseSuppression: false` and `autoGainControl: false` to preserve echoes. The three-second calibration locks the ambient noise floor until you tap **Recalibrate**.
2. **Account for the Friendly Stack.** Select **1, 2, 3 or 4+** people on the phone side, including yourself. The baseline captures the group in position. Stack subtraction is approximate. Each additional operator increases damping tolerance by 20%, capped at four operators. Astra also receives the count to help exclude near-side voices, movement and gear noise. Recalibrate after changing the stack.
3. **Send three pulses.** The speaker sweeps from **95 Hz to 1,800 Hz** over 45 ms per pulse. Pulses start 250 ms apart. The engine matches each recorded chirp against the emitted waveform and examines returns **4–55 ms** after the direct arrival to reduce speaker-to-microphone bleed.
4. **Measure the return.** The engine combines changes in low-band reverberation and mid-band absorption with differences between consecutive pulses. It weights damping and motion equally. The app exports the FFT spectrogram and echo impulse as a PNG alongside the 48 kHz mono WAV.
5. **Fuse sound and video.** The [server route](src/app/api/yata-fusion/route.ts) calls OpenAI's `/v1/responses` with `gpt-6.3-astra`, the recorded clip, three JPEG frames, WAV, spectrogram and sensor telemetry. If the video format is rejected, it retries on the same model without the clip. For a valid closed-door scan, a score of **20/100 or higher** can trigger the marker even when the door is opaque. The route excludes identified near-side interference.
6. **Turn back to the door.** Where available, the browser's gyroscope-assisted relative rotation stabilizes compass readings. The HUD compares the live heading with the saved scan bearing, shows the shortest left or right turn and displays **ON TARGET** within ±10°. The bearing points along the original scan direction, not to a triangulated person.

**Data flow** — Each ping sends captured media, acoustic measurements and available heading and GPS coordinates through the server to OpenAI. The server requests deletion of the uploaded video after analysis. The responder card is a draft and is never sent automatically.

## Local setup

Use Node.js 20.9 or later, npm and an OpenAI API key with access to `gpt-6.3-astra`.

```bash
git clone https://github.com/ak10082247-max/yata-mirror.git
cd yata-mirror
npm install
```

Create `.env.local` in the project root. Keep this file private and the key server-side.

```dotenv
OPENAI_API_KEY=your_openai_api_key_here
```

```bash
npm run dev
```

Open [localhost:3000](http://localhost:3000). For testing on a separate phone, use an HTTPS origin. Allow camera and microphone access, then enable motion and location permissions for bearing guidance and GPS stamping.
