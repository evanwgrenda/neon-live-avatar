# Neon Live Avatar

Real-time interactive talking-head avatar powered by the **Gemini 4 Live API** (`gemini-4-live`) and its native voice models, dynamically grounded in your resume/portfolio data and rendered live from a real headshot photograph.

> *Personal creative sprint built on my own time. Code, opinions, and neon choices are my own.*

---

## What It Does

- **Live Deployment:** Running in locked Public Visitor Mode on Google Cloud Run (`us-west1`) at **[avatar.grenda.ai](https://avatar.grenda.ai)**.
- **Real-Time Bidirectional Voice (`gemini-4-live`) + Cloned Voice Streaming:** Streams 16 kHz mono Int16 PCM microphone audio over WebSockets to Google's Gemini 4 Live API (`gemini-4-live`) for low-latency reasoning, VAD, and barge-in, paired with a pipelined **hybrid cloned-voice TTS streamer** (`gemini-3.8-flash-lite-tts` with verified Gemini Voices API `voice_...` IDs enrolled via the built-in `/record` Voice Cloning Studio) or native 24 kHz Gemini Live preset voices (`Charon`, `Puck`, `Orus`, `Fenrir`, `Kore`, `Aoede`, `Zephyr`). Zero mocked responses or fake audio.
- **−41% Latency-Optimized Streaming Pipeline:** Pipelined lookahead (`3`) cloned-TTS sentence prefetching with strict ordered PCM draining and simultaneous multi-abort barge-in, eager first-clause/phrase chunking on turn start, parallelized `@anam-ai/js-sdk` preload + WebRTC/mic/WebSocket startup handshake, and 4 KB WAV header probing with warm `MediaStore` + `WeakMap` system-prompt caching.
- **Natural Barge-In, Auto-Greeting & Suggestion Pills:** Server-side automatic voice activity detection (`START_OF_ACTIVITY_INTERRUPTS`), browser AEC/NS/AGC, instant playback buffer flush on interruption, a brief automatic spoken opener on **Start Conversation**, and one-click warm-amber suggestion pills from standby.
- **Pluggable Photorealistic & Local Avatar Engines:** Supports **Anam.ai Audio Passthrough** (24 kHz PCM WebRTC `cara-4` likeness), **Google Cloud Native Live Avatars** (Vertex AI `Modality.VIDEO` fMP4), and **Local WebGL2 + MediaPipe 478** facial animation from any headshot photograph.
- **Dynamic Knowledge Grounding (No Hardcoded Bio Copy):** Dynamically parses `KNOWLEDGE_BASE_PATH` (`.ts`, `.md`, `.txt`, `.json`, or a folder) + optional `PERSONA_DIRECTIVES_PATH` at startup and auto-reloads on edit, enforcing strict first-person grounding and polite out-of-scope deflection.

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

### 1. Configure Environment (or Use GCP Secret Manager Automatically)

The backend loads `GEMINI_API_KEY` in strict precedence order:
1. `process.env.GEMINI_API_KEY` (or `GOOGLE_API_KEY`)
2. Local gitignored `.env`
3. **Automatic GCP Secret Manager fallback** (`GCP_PROJECT_ID=neon-christmas-2026`, `GEMINI_API_KEY_SECRET=GEMINI_API_KEY`, cached in memory — never logged or printed)

To hydrate a local gitignored `.env` directly from GCP Secret Manager without echoing the secret to stdout:

```bash
cp .env.example .env
(umask 077 && printf 'GEMINI_API_KEY=%s\n' "$(gcloud secrets versions access latest --secret=GEMINI_API_KEY --project=neon-christmas-2026)" >> .env)
```

Or copy `.env.example` to `.env` and set `GEMINI_API_KEY` manually.

> Without `GEMINI_API_KEY` (and without authenticated GCP Secret Manager access), the web UI, persona summary, and avatar image still load cleanly so you can inspect the interface and upload custom assets; starting a live voice session surfaces a clear `MISSING_API_KEY` setup prompt instead of mocking audio.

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
| `GEMINI_API_KEY` | *(required for live voice)* | Google AI Studio / Gemini API key (or loaded automatically from GCP Secret Manager) |
| `GCP_PROJECT_ID` | `neon-christmas-2026` | GCP project ID used for Secret Manager fallback and Vertex AI Live Avatars |
| `GCP_LOCATION` | `us-central1` | Vertex AI region for Google Cloud Native Live Avatars |
| `GEMINI_API_KEY_SECRET` | `GEMINI_API_KEY` | Secret name in GCP Secret Manager containing the Gemini API key |
| `GCP_SECRET_MANAGER_ENABLED` | `true` | Enable (`true`) or disable (`false`) automatic GCP Secret Manager fallback |
| `GEMINI_LIVE_MODEL` | `gemini-4-live` | Gemini 4 Live API native audio model ID |
| `GEMINI_API_VERSION` | `v1beta` | Gemini API version used by `@google/genai` |
| `GEMINI_VOICE_ID` | `Charon` | Native Gemini Live preset voice (`Charon`, `Puck`, `Orus`, `Fenrir`, `Kore`, `Aoede`, `Zephyr`) |
| `GEMINI_REPLICATED_VOICE_ID` | *(empty)* | Verified Gemini Voices API replicated voice ID (`voice_...` / `voicekey_...`), streamed via `gemini-3.8-flash-lite-tts` alongside `gemini-4-live` |
| `GEMINI_CLONED_TTS_MODEL` | `gemini-3.8-flash-lite-tts` | Streaming TTS model used in hybrid cloned-voice mode with lookahead sentence prefetching |
| `GEMINI_THINKING_LEVEL` | `low` | Adjustable Gemini 4 Live thinking depth (`minimal`, `low`, `medium`, `high`) |
| `AVATAR_ENGINE` | `local-webgl` | Default avatar renderer: `local-webgl`, `google-live-avatar`, or `anam` |
| `GOOGLE_LIVE_AVATAR_USE_VERTEX` | `true` | Route `google-live-avatar` through Vertex AI ADC (`aiplatform.googleapis.com`) |
| `GOOGLE_LIVE_AVATAR_MODEL` | `gemini-4-live` | Primary Vertex AI Live Avatar model ID (`Modality.VIDEO` + `avatarConfig`) |
| `GOOGLE_LIVE_AVATAR_FALLBACK_MODEL` | `gemini-3.8-live` | Transparent Vertex AI fallback model if Vertex hasn't published `GOOGLE_LIVE_AVATAR_MODEL` on your project yet (set `none` to disable) |
| `GOOGLE_LIVE_AVATAR_MODE` | `prebuilt` | Google Live Avatar mode (`prebuilt` works live out of the box; `custom-photo` auto-fits to 704×1280 9:16 JPEG and requires enterprise allowlisting) |
| `GOOGLE_LIVE_AVATAR_NAME` | `Ben` | Default prebuilt Google Live Avatar name when `prebuilt` mode is selected |
| `ANAM_API_KEY` | *(empty)* | Anam.ai API key (env, `.env`, or GCP Secret Manager via `ANAM_API_KEY_SECRET`) |
| `ANAM_API_KEY_SECRET` | `ANAM_API_KEY` | Optional GCP Secret Manager secret name for `ANAM_API_KEY` |
| `ANAM_AVATAR_ID` | *(empty)* | Anam Lab Avatar ID for Audio Passthrough (`cara-4` @ native 24 kHz PCM) |
| `ANAM_AVATAR_MODEL` | `cara-4` | Anam avatar model used when minting ephemeral session tokens |
| `KNOWLEDGE_BASE_PATH` | `knowledge/evan-knowledge.json` | `.ts`, `.md`, `.txt`, `.json` file or directory dynamically parsed into persona context |
| `PERSONA_DIRECTIVES_PATH` | `knowledge/persona-directives.md` | Optional editable Markdown file injected at high priority for conversational opener, tone, and active vs. past chapter framing (auto-reloads on edit; set `none` to disable) |
| `HEADSHOT_PATH` | `knowledge/default-avatar.jpg` | Default portrait image served at `/api/avatar-image` |
| `VOICE_SAMPLE_PATH` | *(empty)* | Optional local 24 kHz 16-bit signed LE mono WAV voice reference clip |
| `VOICE_CONSENT_PATH` | *(empty)* | Optional local 24 kHz 16-bit signed LE mono WAV verbal consent recording paired with `VOICE_SAMPLE_PATH` |
| `VAD_SILENCE_DURATION_MS` | `500` | Server-side VAD silence duration before end-of-speech |
| `VAD_PREFIX_PADDING_MS` | `40` | Server-side VAD prefix padding before speech onset |
| `PUBLIC_VISITOR_MODE` | `false` | Set `true` on Cloud Run to lock uploads (`403`), lock Anam avatar & Evan's cloned voice, and enable per-IP rate limiting + concurrency caps |
| `MAX_CONCURRENT_SESSIONS` | `10` | Maximum concurrent live WebSocket avatar sessions |
| `ANAM_TOKEN_RATE_LIMIT_PER_MIN` | `12` | Per-IP sliding-window Anam token mint limit in public visitor mode |
| `VOICE_SAMPLE_GCS_URI` | *(empty)* | Private `gs://` URI hydrated on startup to `server/uploads/voice.wav` (`0600`) |
| `VOICE_CONSENT_GCS_URI` | *(empty)* | Private `gs://` URI hydrated on startup to `server/uploads/consent.wav` (`0600`) |
| `AVATAR_IMAGE_GCS_URI` | *(empty)* | Private `gs://` URI hydrated on startup to `server/uploads/avatar.jpg` (`0600`) |
| `PORT` | `3001` | Backend HTTP + WebSocket port (`8080` in Cloud Run Docker) |

### Production Deployment (Cloud Run `us-west1` + `avatar.grenda.ai`)

- Multi-stage `Dockerfile` builds both `client/dist` and `server/dist` cleanly into a `node:22-slim` runtime serving static assets + `/api/*` + `/ws/live` on port `8080`.
- Private voice/consent/portrait assets are NEVER baked into the Docker image (excluded by `.dockerignore`) — they are hydrated securely at container startup from a private GCS bucket (`public-access-prevention=enforced`) using the Cloud Run Metadata Server OAuth token, while `GEMINI_API_KEY` and `ANAM_API_KEY` are mounted via GCP Secret Manager.
- Deploy with: `npm run deploy`

### Pluggable Avatar Engines (`Local WebGL` · `Anam.ai` · `Google Live`)

1. **Local WebGL2 (`local-webgl` — default, zero extra keys):** Renders Evan's actual headshot with MediaPipe 478 facial landmarks and WebGL2 lip-sync driven by Gemini 4 Live 24 kHz PCM audio.
2. **Anam.ai Audio Passthrough (`anam`):** Uses Gemini 4 Live as the brain & native voice and pipes 24 kHz Int16 LE mono PCM audio directly into Anam's WebRTC avatar (`POST /api/anam/session-token` -> `@anam-ai/js-sdk` `createAgentAudioInputStream({ encoding: 'pcm_s16le', sampleRate: 24000, channels: 1 })`). Requires `ANAM_API_KEY` and `ANAM_AVATAR_ID` from Anam Lab.
3. **Google Cloud Native Live Avatars (`google-live-avatar`):** Connects to Vertex AI `gemini-4-live` with `responseModalities: [Modality.VIDEO]` and `avatarConfig` (auto-fitting your active headshot to 704×1280 9:16 JPEG for `custom-photo`, or choosing a prebuilt avatar such as `Ben`). Requires `aiplatform.googleapis.com` enabled on `GCP_PROJECT_ID` (and enterprise allowlisting for `custom-photo`).

### Verified Cloned-Voice Streaming (Hybrid `gemini-4-live` + `gemini-3.8-flash-lite-tts`)

The built-in **`/record` Voice Cloning Studio** enrolls your voice cleanly via Google's Gemini Voices API (`POST /v1beta/voices`) without mocking:
1. **Voice Reference Sample (`POST /api/upload/voice`):** 10–30s recording encoded as **24 kHz 16-bit signed LE mono PCM WAV** (`server/uploads/voice.wav`).
2. **Verbal Consent Clip (`POST /api/upload/consent`):** Same speaker reciting Google's verbatim consent statement, encoded as **24 kHz 16-bit signed LE mono PCM WAV** (`server/uploads/consent.wav`):
   > *"I am the owner of this voice and have consented to the creation of a synthetic model of my voice through the use of Google Cloud."*
3. **Enrollment (`POST /api/voice/enroll`):** Submits the pair to Gemini Voices API, persists the verified `voice_...` ID + SHA-256 clip hashes to `server/uploads/replicated-voice.json` (`0600`), and lets you audition it immediately via `POST /api/voice/test-sample`.
4. **Low-Latency Hybrid Playback:** Because direct `gemini-4-live` voice replication requires Paid Quota Tier 3 (and inline `replicatedVoiceConfig` silently falls back to a ~200 Hz default voice), `neon-live-avatar` runs `gemini-4-live` for real-time VAD, reasoning, and barge-in while pipelining `outputTranscription` through `gemini-3.8-flash-lite-tts` with lookahead prefetching (`3`) and eager first-clause chunking — delivering verified cloned-voice 24 kHz PCM straight into Anam WebRTC or local Web Audio.
5. If no verified `voice_...` ID is present yet, the server strictly validates and falls back to an explicit Gemini preset voice (`GEMINI_VOICE_ID`, default `Charon`) so it never hits the unset default fallback.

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
- `POST /api/upload/voice` / `DELETE /api/upload/voice` — Upload (WAV/MP3/WebM/M4A <= 15 MB, magic-byte & WAV RIFF verified) or clear voice clip
- `POST /api/upload/consent` / `DELETE /api/upload/consent` — Upload (strict 24 kHz 16-bit LE mono PCM WAV <= 15 MB) or clear verbal consent recording
- `POST /api/anam/session-token` — Mint short-lived ephemeral Anam.ai Audio Passthrough session token (server-side `ANAM_API_KEY`, never leaked to browser)
- `WS /ws/live` — Bidirectional JSON control frames (`session.start`, `session.stop`, `client.interrupt`, `text.turn` -> `session.ready`, `state`, `transcript.input`, `transcript.output`, `video.chunk`, `interrupted`, `turn.complete`, `metrics`, `error`) + binary Int16 PCM streams (16 kHz up, 24 kHz down)
