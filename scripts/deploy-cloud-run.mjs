#!/usr/bin/env node
/**
 * Deploys Neon Live Avatar to Google Cloud Run (us-west1) on neon-christmas-2026
 * in locked Public Visitor Mode with Secret Manager + private GCS hydration.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const project = process.env.GCP_PROJECT_ID || 'neon-christmas-2026';
const region = process.env.CLOUD_RUN_REGION || 'us-west1';
const service = process.env.CLOUD_RUN_SERVICE || 'neon-live-avatar';
const bucket = process.env.AVATAR_GCS_BUCKET || 'neon-christmas-2026-private-avatar';
const anamAvatarId = process.env.ANAM_AVATAR_ID || 'f08f0e7d-7a70-47c3-94d2-518e340470ae';
const replicatedVoiceId = (process.env.GEMINI_REPLICATED_VOICE_ID || '').trim();

const envVars = [
  'NODE_ENV=production',
  'HOST=0.0.0.0',
  'PUBLIC_VISITOR_MODE=true',
  'AVATAR_ENGINE=anam',
  `ANAM_AVATAR_ID=${anamAvatarId}`,
  ...(replicatedVoiceId ? [`GEMINI_REPLICATED_VOICE_ID=${replicatedVoiceId}`] : []),
  `VOICE_SAMPLE_GCS_URI=gs://${bucket}/neon-live-avatar/voice.wav`,
  `VOICE_CONSENT_GCS_URI=gs://${bucket}/neon-live-avatar/consent.wav`,
  `AVATAR_IMAGE_GCS_URI=gs://${bucket}/neon-live-avatar/avatar.jpg`,
  'KNOWLEDGE_BASE_PATH=/app/knowledge/evan-knowledge.json',
  'PERSONA_DIRECTIVES_PATH=/app/knowledge/persona-directives.md',
  'HEADSHOT_PATH=/app/knowledge/default-avatar.jpg',
  'MAX_CONCURRENT_SESSIONS=5',
  'MAX_ACTIVE_SESSIONS=5',
  'MAX_SESSION_DURATION_SEC=180',
  'DAILY_SESSION_CAP=50',
  'CORS_ORIGIN=https://neon.grenda.ai',
].join(',');

const args = [
  'run',
  'deploy',
  service,
  '--source',
  '.',
  '--project',
  project,
  '--region',
  region,
  '--allow-unauthenticated',
  '--session-affinity',
  '--timeout=180',
  '--memory=1Gi',
  '--cpu=1',
  '--min-instances=0',
  '--max-instances=2',
  '--concurrency=10',
  '--set-secrets=GEMINI_API_KEY=GEMINI_API_KEY:latest,ANAM_API_KEY=ANAM_API_KEY:latest',
  `--set-env-vars=${envVars}`,
];

console.log(`[deploy] Deploying ${service} to Cloud Run (${project} / ${region})...`);
const res = spawnSync('gcloud', args, {
  cwd: rootDir,
  stdio: 'inherit',
  env: process.env,
});

process.exit(res.status ?? 1);
