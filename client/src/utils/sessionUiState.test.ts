import { describe, expect, it } from 'vitest';
import type { TranscriptItem } from '../components/TranscriptDrawer';
import {
  isFatalSessionErrorCode,
  shouldShowErrorBanner,
  shouldTrackServerInterrupt,
  upsertTranscriptItem,
} from './sessionUiState';

function makeMetaFactory() {
  let seq = 0;
  return () => {
    seq += 1;
    return { id: `tx-${seq}`, timestamp: '12:00:00' };
  };
}

describe('sessionUiState helpers (transcript, interrupt telemetry, error banner)', () => {
  it('merges streaming chunks and deduplicates identical consecutive finalized entries', () => {
    const nextMeta = makeMetaFactory();
    let list: TranscriptItem[] = [];

    list = upsertTranscriptItem(list, 'user', 'Tell me about', false, nextMeta);
    list = upsertTranscriptItem(list, 'user', 'Tell me about AWS.', true, nextMeta);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      role: 'user',
      text: 'Tell me about AWS.',
      finished: true,
    });

    // Duplicate finalized echo for the same role & text does not create a second entry
    const deduped = upsertTranscriptItem(list, 'user', '  Tell me about AWS.  ', true, nextMeta);
    expect(deduped).toBe(list);
    expect(deduped).toHaveLength(1);

    // After an assistant reply, repeating the same user text creates a new turn entry
    list = upsertTranscriptItem(list, 'assistant', 'Sure, at AWS I built Voice AI.', true, nextMeta);
    list = upsertTranscriptItem(list, 'user', 'Tell me about AWS.', true, nextMeta);
    expect(list).toHaveLength(3);
    expect(list[2]?.role).toBe('user');
  });

  it('tracks server interrupt telemetry only for voice barge-in, avoiding double-counting manual interrupts', () => {
    expect(shouldTrackServerInterrupt('barge-in')).toBe(true);
    expect(shouldTrackServerInterrupt('client')).toBe(false);
  });

  it('suppresses only MISSING_API_KEY when setup banner is visible while showing non-key errors', () => {
    expect(shouldShowErrorBanner(null, false)).toBe(false);
    expect(shouldShowErrorBanner(null, true)).toBe(false);

    expect(
      shouldShowErrorBanner(
        { code: 'MISSING_API_KEY', message: 'API key missing' },
        true,
      ),
    ).toBe(false);

    expect(
      shouldShowErrorBanner(
        { code: 'MISSING_API_KEY', message: 'API key missing' },
        false,
      ),
    ).toBe(true);

    expect(
      shouldShowErrorBanner(
        { code: 'MIC_UNAVAILABLE', message: 'Permission denied' },
        true,
      ),
    ).toBe(true);

    expect(
      shouldShowErrorBanner(
        { code: 'WS_ERROR', message: 'WebSocket connection error' },
        true,
      ),
    ).toBe(true);
  });

  it('identifies fatal server session error codes that require clean teardown', () => {
    expect(isFatalSessionErrorCode('MISSING_API_KEY')).toBe(true);
    expect(isFatalSessionErrorCode('VERTEX_API_DISABLED')).toBe(true);
    expect(isFatalSessionErrorCode('GOOGLE_AVATAR_NOT_ALLOWLISTED')).toBe(true);
    expect(isFatalSessionErrorCode('VOICE_CONSENT_VERIFICATION_FAILED')).toBe(true);
    expect(isFatalSessionErrorCode('GEMINI_DISCONNECTED')).toBe(true);
    expect(isFatalSessionErrorCode('TEXT_SEND_FAILED')).toBe(false);
  });
});
