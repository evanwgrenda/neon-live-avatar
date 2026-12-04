---
name: neon-live-avatar
description: Launch, configure, and customize the Neon Live Avatar full-stack talking-head app powered by the Gemini 4 Live API, dynamic resume/bio knowledge grounding, and real-time audio-driven facial animation.
---

# Neon Live Avatar Skill

Use this skill when running, customizing, or extending the **Neon Live Avatar** talking-head app (`https://avatar.grenda.ai`).

## Quick Start

1. Copy `.env.example` to `.env` and set `GEMINI_API_KEY`.
2. Install server and client dependencies:
   ```bash
   npm run setup
   ```
3. Launch both the backend (`http://localhost:3001`) and frontend (`http://localhost:5173`) with one command:
   ```bash
   npm run dev
   ```

## Customizing the Persona, Likeness, and Voice

- **Knowledge Base (`KNOWLEDGE_BASE_PATH`)**: Point to any `.ts` (such as `worldData.ts`), `.md`, `.txt`, `.json` file, or directory of documents. The server parses it dynamically and auto-reloads when the source file changes.
- **Headshot Likeness (`HEADSHOT_PATH` or UI upload)**: Defaults to Evan Grenda's headshot and supports live replacement via `POST /api/upload/avatar` (JPEG/PNG/WebP up to 10MB) or reset via `DELETE /api/upload/avatar`.
- **Voice Configuration (`GEMINI_VOICE_ID`, `GEMINI_REPLICATED_VOICE_ID`, or `/record` Studio)**:
  - Uses native Gemini 4 Live (`gemini-4-live`) audio voices (`Charon`, `Puck`, `Orus`, `Fenrir`, `Kore`, `Aoede`, `Zephyr`) by default.
  - Supports verified Gemini Voices API replicated voice IDs (`voice_...` / `voicekey_...`) enrolled via the built-in `/record` Voice Cloning Studio (`POST /api/voice/enroll`) or provided via `GEMINI_REPLICATED_VOICE_ID`, streamed through the pipelined hybrid `gemini-4-live` + `gemini-3.8-flash-lite-tts` synthesizer (lookahead=3 prefetching, eager first-clause chunking, instant multi-abort barge-in).
  - Runtime uploads (`POST /api/upload/voice`, `POST /api/upload/consent`) are stored in gitignored `server/uploads/` and transparently fall back to a validated preset voice (`Charon`) if no verified `voice_...` ID is active.
- **Thinking Depth (`GEMINI_THINKING_LEVEL`)**: Configure `minimal`, `low`, `medium`, or `high` for Gemini 4 Live adjustable reasoning.

## Verification & Testing

```bash
npm run typecheck
npm run lint
npm run build
npm test
# Optional real Gemini 4 Live API smoke test (requires GEMINI_API_KEY):
npm run test:live
```
