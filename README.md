# Neon Live Avatar

Real-time interactive talking-head avatar powered by the **Gemini 4 Live API** (`gemini-4-live`) and its native voice models, dynamically grounded in your resume/portfolio data and rendered live from a real headshot photograph.

> *Personal creative sprint built on my own time. Code, opinions, and neon choices are my own.*

---

## What It Does

- **Real-Time Bidirectional Voice (`gemini-4-live`):** Streams 16 kHz mono Int16 PCM microphone audio over WebSockets directly to Google's Gemini 4 Live API and plays back native 24 kHz PCM voice output with adjustable thinking depth (`minimal`, `low`, `medium`, `high`). Zero mocked responses or fake audio.
- **Natural Barge-In & Echo Reduction:** Enables Gemini Live server-side automatic voice activity detection (`START_OF_ACTIVITY_INTERRUPTS`), browser acoustic echo cancellation (`echoCancellation`, `noiseSuppression`, `autoGainControl`), instant playback buffer flush on interruption, and client-side manual interrupt controls.
- **Real-Time Talking-Head Likeness:** Animates the active headshot image (defaulting to Evan Grenda's portrait, replaceable at runtime via upload) with real-time Web Audio `AnalyserNode` lip-sync, jaw movement, breathing, head sway, and blinking.
- **Dynamic Knowledge Grounding (No Hardcoded Bio Copy):** Dynamically parses `KNOWLEDGE_BASE_PATH` (`.ts`, `.md`, `.txt`, `.json`, or a folder) at startup and automatically re-parses when the source file changes. Enforces strict first-person grounding and polite out-of-scope deflection.
- **Customizable Avatar & Voice Controls:** Upload a replacement headshot (`POST /api/upload/avatar`) or voice reference clip (`POST /api/upload/voice`), switch native Gemini 4 Live preset voices or thinking levels, and reset back to defaults anytime.

---

## Architecture

```
Browser (Vite + React, port 5173)
  ├── Real-time Headshot Avatar (MediaPipe Face Landmarker + Web Audio AnalyserNode)
  ├── AudioWorklet Mic Capture (16kHz Int16 PCM, AEC/NS/AGC) ──► ws://localhost:3001/ws/live
  └── 24kHz PCM Playback Queue + Instant Barge-In Flush ◄─────── ws://localhost:3001/ws/live
                                                                        │
Node.js + Express + ws Backend (port 3001)                              ▼
  ├── Dynamic Knowledge Parser (`worldData.ts` / `.md` / `.json` / `.txt` / dir)
  ├── Grounded First-Person System Prompt Builder (strict deflection rules)
  ├── Media Store (`server/uploads/`, magic-byte validation, gitignored)
  └── `@google/genai` v3.7+ Live Session Bridge ◄══════════════► Gemini 4 Live API (`gemini-4-live`)
```

---

## Quick Start

### 1. Configure Environment

```bash
cp .env.example .env
```

Open `.env` and add your Gemini API key:

```env
GEMINI_API_KEY=your_gemini_api_key_here
```

> Without `GEMINI_API_KEY`, the web UI, persona summary, and avatar image still load cleanly so you can inspect the interface and upload custom assets; starting a live voice session surfaces a clear `MISSING_API_KEY` setup prompt instead of mocking audio.

### 2. Install Dependencies

```bash
npm run setup
```

### 3. Run Locally (Single Command)

```bash
npm run dev
```

- **Web App:** `http://localhost:5173`
- **Backend API & WebSocket:** `http://localhost:3001` (`ws://localhost:3001/ws/live`)

---

## Configuration Reference (`.env`)

| Variable | Default | Description |
| --- | --- | --- |
| `GEMINI_API_KEY` | *(required for live voice)* | Google AI Studio / Gemini API key |
| `GEMINI_LIVE_MODEL` | `gemini-4-live` | Gemini 4 Live API native audio model ID |
| `GEMINI_API_VERSION` | `v1beta` | Gemini API version used by `@google/genai` |
| `GEMINI_VOICE_ID` | `Charon` | Native Gemini Live preset voice (`Charon`, `Puck`, `Orus`, `Fenrir`, `Kore`, `Aoede`, `Zephyr`) |
| `GEMINI_REPLICATED_VOICE_ID` | *(empty)* | Optional Tier-3 Gemini replicated voice ID (`voice_...` / `voicekey_...`) |
| `GEMINI_THINKING_LEVEL` | `low` | Adjustable Gemini 4 Live thinking depth (`minimal`, `low`, `medium`, `high`) |
| `KNOWLEDGE_BASE_PATH` | `/Users/volpicel/AGY/drops/personal-website/src/data/worldData.ts` | `.ts`, `.md`, `.txt`, `.json` file or directory dynamically parsed into persona context |
| `HEADSHOT_PATH` | `/Users/volpicel/AGY/drops/personal-website/public/evan.jpg` | Default portrait image served at `/api/avatar-image` |
| `VOICE_SAMPLE_PATH` | *(empty)* | Optional local WAV reference audio clip |
| `VOICE_CONSENT_PATH` | *(empty)* | Optional local WAV verbal consent recording paired with `VOICE_SAMPLE_PATH` for Gemini `ReplicatedVoiceConfig` |
| `VAD_SILENCE_DURATION_MS` | `500` | Server-side VAD silence duration before end-of-speech |
| `VAD_PREFIX_PADDING_MS` | `40` | Server-side VAD prefix padding before speech onset |
| `PORT` | `3001` | Backend HTTP + WebSocket port |

### Voice Replication & Fallback Behavior (Zero Mocking)

Gemini 4 Live (`gemini-4-live`) supports custom replicated voices under Google's safety & consent framework in two real modes:
1. **Verified Replicated Voice Profile (`GEMINI_REPLICATED_VOICE_ID`):** Pass a `voice_...` or `voicekey_...` identifier created via `POST /v1beta/voices` (requires Tier-3 API project access).
2. **Inline `ReplicatedVoiceConfig`:** Provide both a 24 kHz 16-bit WAV reference clip (`VOICE_SAMPLE_PATH` or uploaded `voice.wav`) **and** a matching verbal consent WAV (`VOICE_CONSENT_PATH`).

If you upload a single reference audio clip in the UI without a consent clip or Tier-3 replicated voice ID, the server stores your clip cleanly in gitignored `server/uploads/` and transparently falls back to the selected native Gemini 4 Live preset voice (`GEMINI_VOICE_ID`) with a clear status note — never faking or mocking voice cloning.

---

## Scripts & Verification

```bash
npm run typecheck   # Strict TypeScript check across server, shared protocol, and client
npm run lint        # ESLint check across server, shared protocol, and client
npm run build       # Production builds for both server and client
npm test            # Automated server unit + REST + WebSocket/barge-in tests
npm run test:live   # Optional real Gemini 4 Live API smoke test (runs when GEMINI_API_KEY is set)
```

---

## REST & WebSocket Contract (`shared/protocol.ts`)

- `GET /api/health` — Live readiness, Gemini model, voice mode, thinking level, active persona name
- `GET /api/persona` — Dynamically parsed bio, focus areas, metrics, fact count, avatar URL, available voices
- `GET /api/avatar-image` — Active portrait stream (`Cache-Control: no-store`)
- `POST /api/upload/avatar` / `DELETE /api/upload/avatar` — Upload (JPEG/PNG/WebP <= 10 MB, magic-byte verified) or revert headshot
- `POST /api/upload/voice` / `DELETE /api/upload/voice` — Upload (WAV/MP3/WebM/M4A <= 15 MB, magic-byte verified) or clear voice clip
- `WS /ws/live` — Bidirectional JSON control frames (`session.start`, `session.stop`, `client.interrupt`, `text.turn` -> `session.ready`, `state`, `transcript.input`, `transcript.output`, `interrupted`, `turn.complete`, `metrics`, `error`) + binary Int16 PCM streams (16 kHz up, 24 kHz down)
