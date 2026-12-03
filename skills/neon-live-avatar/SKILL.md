---
name: neon-live-avatar
description: Launch, configure, and customize the Neon Live Avatar full-stack talking-head app powered by the Gemini 4 Live API, dynamic resume/bio knowledge grounding, and real-time audio-driven facial animation.
---

# Neon Live Avatar Skill

Use this skill when running, customizing, or extending the **Neon Live Avatar** talking-head MVP in `/Users/volpicel/AGY/drops/neon-live-avatar`.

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
- **Voice Configuration (`GEMINI_VOICE_ID`, `GEMINI_REPLICATED_VOICE_ID`, or UI upload)**:
  - Uses native Gemini 4 Live (`gemini-4-live`) audio voices (`Charon`, `Puck`, `Orus`, `Fenrir`, `Kore`, `Aoede`, `Zephyr`).
  - Supports Tier-3 Gemini replicated voice IDs (`voice_...` / `voicekey_...`) via `GEMINI_REPLICATED_VOICE_ID`, or automated voice profile creation when both `VOICE_SAMPLE_PATH` and `VOICE_CONSENT_PATH` are supplied.
  - Runtime single-clip uploads (`POST /api/upload/voice`) are stored cleanly in gitignored `server/uploads/` and transparently fall back to the active preset voice unless a verified replicated voice profile is active.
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
