import type { AvatarEngine, SessionState, VoiceMode } from '../../../shared/protocol';
import { formatAvatarEngineShortTag } from '../avatar/engines/engineState';
import type { TranscriptItem } from '../components/TranscriptDrawer';

export const DEFAULT_USE_VOICE_SAMPLE = true;

export interface ConversationSuggestion {
  id: string;
  label: string;
  prompt: string;
}

export const CONVERSATION_SUGGESTIONS: readonly ConversationSuggestion[] = [
  {
    id: 'neon-christmas',
    label: 'Ask about Neon Christmas',
    prompt: "Tell me more about Neon Christmas and what you're building.",
  },
  {
    id: 'work',
    label: 'What I do for work',
    prompt: 'What do you do for work at Google?',
  },
  {
    id: 'avatar-tech',
    label: 'How this avatar works',
    prompt: 'How did you build this talking-head avatar?',
  },
  {
    id: 'background',
    label: 'My background',
    prompt: 'Tell me a bit about your background before Google.',
  },
] as const;

export type SuggestionClickAction =
  | { action: 'ignore' }
  | { action: 'send-now'; prompt: string }
  | { action: 'start-and-queue'; prompt: string };

/**
 * Determines how clicking a stage/drawer suggestion pill behaves across active & standby states:
 * - While `connecting`, ignores clicks to prevent double-connect or premature sends.
 * - While active, immediately sends the prompt on the live session.
 * - While standby, starts the conversation and queues the prompt for `session.ready`.
 */
export function decideSuggestionClickAction(
  prompt: string,
  sessionActive: boolean,
  sessionState: SessionState,
): SuggestionClickAction {
  const trimmed = prompt.trim();
  if (!trimmed || sessionState === 'connecting') {
    return { action: 'ignore' };
  }
  if (sessionActive) {
    return { action: 'send-now', prompt: trimmed };
  }
  return { action: 'start-and-queue', prompt: trimmed };
}

/**
 * Atomically consumes and clears a queued standby suggestion prompt once `session.ready` fires.
 */
export function takePendingPrompt(ref: { current: string | null }): string | null {
  const queued = ref.current?.trim() || null;
  ref.current = null;
  return queued;
}

/**
 * Triggers a warm spoken opening intro when the visitor clicks "Start Conversation" directly,
 * while skipping the generic intro when starting via a standby suggestion pill.
 */
export function shouldAutoGreetOnStart(pendingPrompt: string | null | undefined): boolean {
  return !(pendingPrompt && pendingPrompt.trim().length > 0);
}

export const KNOWN_PRESET_VOICES = [
  'Charon',
  'Puck',
  'Fenrir',
  'Orus',
  'Kore',
  'Aoede',
  'Zephyr',
  'Leda',
] as const;

/**
 * Ensures the preset fallback `voiceId` sent in `session.start` is ALWAYS a valid Gemini
 * preset voice (e.g. `Charon`), never a `replicated:...` or `voice_...` identifier that
 * could cause Gemini Live to fall back to its default ~200Hz female voice.
 */
export function sanitizePresetVoiceId(
  candidate: string | null | undefined,
  availableVoices?: readonly { id: string }[],
  fallback = 'Charon',
): string {
  const trimmed = (candidate ?? '').trim();
  if (!trimmed) return fallback;
  const lower = trimmed.toLowerCase();
  if (lower.startsWith('replicated:') || lower.startsWith('voice_')) {
    return fallback;
  }

  const allowedIds =
    availableVoices && availableVoices.length > 0
      ? availableVoices.map((v) => v.id)
      : [...KNOWN_PRESET_VOICES];
  const matched = allowedIds.find((id) => id.toLowerCase() === lower);
  return matched ?? fallback;
}

/**
 * Gates the dedicated `/record` voice studio route: strictly disabled when
 * `publicVisitorMode` is true so public visitors only ever see the locked avatar stage.
 */
export function shouldRenderVoiceRecordPage(
  pathname: string,
  publicVisitorMode: boolean,
): boolean {
  if (publicVisitorMode) return false;
  const normalized = pathname.replace(/\/+$/, '') || '/';
  return normalized === '/record';
}

export interface ErrorBannerState {
  code: string;
  message: string;
}

export interface TranscriptItemMeta {
  id: string;
  timestamp: string;
}

export interface VisitorModeUiPolicy {
  showCustomizeControls: boolean;
  showMeshToggle: boolean;
  showEngineSetupControls: boolean;
}

export function getVisitorModeUiPolicy(publicVisitorMode: boolean): VisitorModeUiPolicy {
  return {
    showCustomizeControls: !publicVisitorMode,
    showMeshToggle: !publicVisitorMode,
    showEngineSetupControls: !publicVisitorMode,
  };
}

/**
 * Resolves whether `session.start` requests the native replicated voice clip.
 * Defaults to `true` before `/api/persona` loads to eliminate startup race fallbacks,
 * and stays locked to `true` in Public Visitor Mode whenever voice replication is ready.
 */
export function resolveEffectiveUseVoiceSample(
  selectedUseVoiceSample: boolean,
  publicVisitorMode: boolean,
  voiceReplicationReady?: boolean,
): boolean {
  if (publicVisitorMode) {
    return voiceReplicationReady !== false;
  }
  return selectedUseVoiceSample;
}

export function formatHeaderSubtitle(
  engine: AvatarEngine,
  publicVisitorMode: boolean,
): string {
  if (publicVisitorMode) {
    return 'GEMINI 4 LIVE · LIVE AVATAR';
  }
  return `GEMINI 4 LIVE · ${formatAvatarEngineShortTag(engine)}`;
}

export interface VoiceFooterLabelOptions {
  publicVisitorMode: boolean;
  useVoiceSample: boolean;
  voiceReplicationReady: boolean;
  replicatedVoiceId?: string | null;
  activeVoiceMode: VoiceMode;
  selectedVoiceId: string;
  personaName?: string;
}

export function formatVoiceFooterLabel(
  opts: VoiceFooterLabelOptions,
): { label: string; lit: boolean } {
  const isClonedActive =
    (opts.useVoiceSample && (opts.voiceReplicationReady || Boolean(opts.replicatedVoiceId))) ||
    opts.activeVoiceMode === 'voice-sample' ||
    opts.selectedVoiceId.startsWith('replicated:') ||
    opts.selectedVoiceId.startsWith('voice_');

  if (opts.publicVisitorMode) {
    if (isClonedActive) {
      const firstName = (opts.personaName ?? 'Evan').trim().split(/\s+/)[0] || 'Evan';
      return { label: `✦ ${firstName}'s Voice`, lit: true };
    }
    return { label: opts.selectedVoiceId, lit: false };
  }

  if (isClonedActive) {
    return { label: '✦ Cloned Voice', lit: true };
  }
  return { label: opts.selectedVoiceId, lit: false };
}

export interface PlaybackAlignmentState {
  localPlaybackActive: boolean;
  anamTailActive: boolean;
}

/**
 * Aligns server-driven session state transitions with actual client audio playback.
 * When the server finishes sending PCM and emits `state: 'listening'`, holds the UI
 * in `'speaking'` while local Web Audio or Anam WebRTC's audio tail is still playing
 * so the stage indicator never flips prematurely mid-sentence.
 */
export function resolveServerSessionState(
  currentState: SessionState,
  nextServerState: SessionState,
  playback: PlaybackAlignmentState,
): SessionState {
  if (
    currentState === 'speaking' &&
    nextServerState === 'listening' &&
    (playback.localPlaybackActive || playback.anamTailActive)
  ) {
    return 'speaking';
  }
  return nextServerState;
}

const ATTACH_WITHOUT_SPACE_RE = /^(?:[,.;:!?%)\]}]|'(?:s|m|re|ve|ll|d|t)\b|n't\b)/i;

/**
 * Merges streaming transcript chunks into the last unfinished entry for the same role
 * with natural punctuation & contraction spacing, and deduplicates identical finalized entries.
 */
export function upsertTranscriptItem(
  prev: TranscriptItem[],
  role: 'user' | 'assistant',
  text: string,
  finished: boolean,
  createMeta: () => TranscriptItemMeta,
  maxItems = 60,
): TranscriptItem[] {
  const clean = text.trim();
  if (!clean && !finished) return prev;

  const last = prev[prev.length - 1];
  if (last && last.role === role && !last.finished) {
    let combined = last.text;
    if (clean) {
      if (clean.startsWith(last.text)) {
        combined = clean;
      } else {
        const needsSpace =
          Boolean(last.text) &&
          !/[\s([{"'—-]$/.test(last.text) &&
          !ATTACH_WITHOUT_SPACE_RE.test(clean);
        combined = `${last.text}${needsSpace ? ' ' : ''}${clean}`;
      }
    }
    const next = [...prev];
    next[next.length - 1] = {
      ...last,
      text: combined,
      finished,
    };
    return next;
  }

  if (!clean) return prev;

  if (last && last.role === role && last.finished && last.text === clean) {
    return prev;
  }

  const meta = createMeta();
  return [
    ...prev,
    {
      id: meta.id,
      role,
      text: clean,
      timestamp: meta.timestamp,
      finished,
    },
  ].slice(-maxItems);
}

/**
 * Server `interrupted` events only emit Neon telemetry for voice barge-in;
 * manual interrupts are already tracked once on the client when triggered.
 */
export function shouldTrackServerInterrupt(reason: 'barge-in' | 'client'): boolean {
  return reason === 'barge-in';
}

/**
 * Suppresses only the redundant `MISSING_API_KEY` error banner while the setup banner
 * is already visible, without hiding unrelated errors like `MIC_UNAVAILABLE` or `WS_ERROR`.
 */
export function shouldShowErrorBanner(
  errorBanner: ErrorBannerState | null,
  missingGeminiKey: boolean,
): boolean {
  if (!errorBanner) return false;
  return !(missingGeminiKey && errorBanner.code === 'MISSING_API_KEY');
}

const FATAL_SESSION_ERROR_CODES = new Set([
  'MISSING_API_KEY',
  'VERTEX_API_DISABLED',
  'GOOGLE_AVATAR_NOT_ALLOWLISTED',
  'VOICE_CONSENT_VERIFICATION_FAILED',
  'AVATAR_NOT_FOUND',
  'AVATAR_PREP_FAILED',
  'GEMINI_DISCONNECTED',
  'KILL_SWITCH_ACTIVE',
  'DAILY_SESSION_CAP_REACHED',
  'IP_DAILY_CAP_REACHED',
  'MAX_SESSIONS_REACHED',
  'SESSION_DURATION_LIMIT',
  'SESSION_IDLE_TIMEOUT',
]);

export function isFatalSessionErrorCode(code: string): boolean {
  return FATAL_SESSION_ERROR_CODES.has(code);
}

/**
 * Returns true when an Anam WebRTC connection error is due to Anam's daily/plan usage cap
 * rather than a global session block — allowing seamless automatic fallback to Local WebGL2
 * with Evan's real cloned voice so visitors never hit a dead end.
 */
export function shouldFallbackAnamToLocalWebgl(code: string, message: string): boolean {
  if (code === 'ANAM_DAILY_CAP_REACHED') {
    return true;
  }
  if (
    code === 'KILL_SWITCH_ACTIVE' ||
    code === 'DAILY_SESSION_CAP_REACHED' ||
    code === 'IP_DAILY_CAP_REACHED' ||
    code === 'RATE_LIMITED'
  ) {
    return false;
  }
  return /usage limit|quota|limit reached|upgrade your plan|429|too many requests|capacity/i.test(
    message,
  );
}
