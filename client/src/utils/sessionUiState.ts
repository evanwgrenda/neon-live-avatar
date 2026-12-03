import type { TranscriptItem } from '../components/TranscriptDrawer';

export interface ErrorBannerState {
  code: string;
  message: string;
}

export interface TranscriptItemMeta {
  id: string;
  timestamp: string;
}

/**
 * Merges streaming transcript chunks into the last unfinished entry for the same role
 * and deduplicates identical consecutive finalized entries.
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
    const combined = clean
      ? clean.startsWith(last.text)
        ? clean
        : `${last.text}${last.text && !last.text.endsWith(' ') && !clean.startsWith(' ') ? ' ' : ''}${clean}`
      : last.text;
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
]);

export function isFatalSessionErrorCode(code: string): boolean {
  return FATAL_SESSION_ERROR_CODES.has(code);
}
