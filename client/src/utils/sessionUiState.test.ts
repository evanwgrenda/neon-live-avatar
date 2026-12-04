import { describe, expect, it } from 'vitest';
import { buildLiveWebSocketUrl } from '../api/liveSession';
import type { TranscriptItem } from '../components/TranscriptDrawer';
import {
  CONVERSATION_SUGGESTIONS,
  decideSuggestionClickAction,
  DEFAULT_USE_VOICE_SAMPLE,
  formatHeaderSubtitle,
  formatVoiceFooterLabel,
  getVisitorModeUiPolicy,
  isFatalSessionErrorCode,
  resolveEffectiveUseVoiceSample,
  resolveServerSessionState,
  sanitizePresetVoiceId,
  shouldAutoGreetOnStart,
  shouldFallbackAnamToLocalWebgl,
  shouldRenderVoiceRecordPage,
  shouldShowErrorBanner,
  shouldTrackServerInterrupt,
  takePendingPrompt,
  upsertTranscriptItem,
} from './sessionUiState';

function makeMetaFactory() {
  let seq = 0;
  return () => {
    seq += 1;
    return { id: `tx-${seq}`, timestamp: '12:00:00' };
  };
}

describe('sessionUiState helpers (transcript, interrupt telemetry, error banner, visitor mode)', () => {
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

  it('defaults useVoiceSample to true and locks Public Visitor Mode UI & voice labels cleanly', () => {
    // Eliminates startup race before /api/persona resolves
    expect(DEFAULT_USE_VOICE_SAMPLE).toBe(true);
    expect(resolveEffectiveUseVoiceSample(DEFAULT_USE_VOICE_SAMPLE, false, undefined)).toBe(true);
    expect(resolveEffectiveUseVoiceSample(false, true, true)).toBe(true);
    expect(resolveEffectiveUseVoiceSample(false, true, undefined)).toBe(true);
    expect(resolveEffectiveUseVoiceSample(false, true, false)).toBe(false);
    expect(resolveEffectiveUseVoiceSample(false, false, true)).toBe(false);

    // Public Visitor Mode hides Customize, Mesh, and local setup switches
    expect(getVisitorModeUiPolicy(true)).toEqual({
      showCustomizeControls: false,
      showMeshToggle: false,
      showEngineSetupControls: false,
    });
    expect(getVisitorModeUiPolicy(false)).toEqual({
      showCustomizeControls: true,
      showMeshToggle: true,
      showEngineSetupControls: true,
    });

    // Clean visitor header subtitle & friendly voice footer label (never raw replicated:voice.wav)
    expect(formatHeaderSubtitle('anam', true)).toBe('GEMINI 4 LIVE · LIVE AVATAR');
    expect(formatHeaderSubtitle('anam', false)).toBe('GEMINI 4 LIVE · ANAM WEBRTC');

    expect(
      formatVoiceFooterLabel({
        publicVisitorMode: true,
        useVoiceSample: true,
        voiceReplicationReady: true,
        replicatedVoiceId: 'voice_evan_verified_123',
        activeVoiceMode: 'voice-sample',
        selectedVoiceId: 'voice_evan_verified_123',
        personaName: 'Evan Grenda',
      }),
    ).toEqual({ label: "✦ Evan's Voice", lit: true });

    expect(
      formatVoiceFooterLabel({
        publicVisitorMode: false,
        useVoiceSample: true,
        voiceReplicationReady: true,
        activeVoiceMode: 'voice-sample',
        selectedVoiceId: 'Charon',
        personaName: 'Evan Grenda',
      }),
    ).toEqual({ label: '✦ Cloned Voice', lit: true });

    expect(
      formatVoiceFooterLabel({
        publicVisitorMode: false,
        useVoiceSample: false,
        voiceReplicationReady: true,
        activeVoiceMode: 'preset-voice',
        selectedVoiceId: 'Charon',
        personaName: 'Evan Grenda',
      }),
    ).toEqual({ label: 'Charon', lit: false });
  });

  it('builds wss:// production WebSocket URLs on HTTPS hosts with zero hardcoded localhost', () => {
    expect(buildLiveWebSocketUrl({ protocol: 'https:', host: 'avatar.grenda.ai' })).toBe(
      'wss://avatar.grenda.ai/ws/live',
    );
    expect(
      buildLiveWebSocketUrl({
        protocol: 'https:',
        host: 'neon-live-avatar-12345.us-west1.run.app',
      }),
    ).toBe('wss://neon-live-avatar-12345.us-west1.run.app/ws/live');
    expect(buildLiveWebSocketUrl({ protocol: 'http:', host: 'localhost:5173' })).toBe(
      'ws://localhost:5173/ws/live',
    );
  });

  it('sanitizes preset voice IDs to block replicated:/voice_ strings and gates /record in Visitor Mode', () => {
    expect(sanitizePresetVoiceId('replicated:voice.wav')).toBe('Charon');
    expect(sanitizePresetVoiceId('voice_abc123')).toBe('Charon');
    expect(sanitizePresetVoiceId('unknown-voice')).toBe('Charon');
    expect(sanitizePresetVoiceId('')).toBe('Charon');
    expect(sanitizePresetVoiceId('charon')).toBe('Charon');
    expect(sanitizePresetVoiceId('Fenrir')).toBe('Fenrir');
    expect(sanitizePresetVoiceId('puck', [{ id: 'Charon' }, { id: 'Puck' }])).toBe('Puck');

    expect(shouldRenderVoiceRecordPage('/record', false)).toBe(true);
    expect(shouldRenderVoiceRecordPage('/record/', false)).toBe(true);
    expect(shouldRenderVoiceRecordPage('/', false)).toBe(false);
    expect(shouldRenderVoiceRecordPage('/record', true)).toBe(false);
    expect(shouldRenderVoiceRecordPage('/record/', true)).toBe(false);
  });

  it('defines 4 grounded suggestion pills and handles active, standby-queue, and connecting clicks cleanly', () => {
    expect(CONVERSATION_SUGGESTIONS).toHaveLength(4);
    expect(CONVERSATION_SUGGESTIONS.map((s) => s.label)).toEqual([
      'Ask about Neon Christmas',
      'What I do for work',
      'How this avatar works',
      'My background',
    ]);

    const firstPrompt = CONVERSATION_SUGGESTIONS[0]!.prompt;

    // Active session sends immediately
    expect(decideSuggestionClickAction(firstPrompt, true, 'listening')).toEqual({
      action: 'send-now',
      prompt: firstPrompt,
    });

    // Standby starts conversation and queues prompt for session.ready
    expect(decideSuggestionClickAction(firstPrompt, false, 'idle')).toEqual({
      action: 'start-and-queue',
      prompt: firstPrompt,
    });

    // While connecting, clicks are ignored to avoid duplicate connects
    expect(decideSuggestionClickAction(firstPrompt, true, 'connecting')).toEqual({
      action: 'ignore',
    });
    expect(decideSuggestionClickAction(firstPrompt, false, 'connecting')).toEqual({
      action: 'ignore',
    });

    // Consuming a pending prompt returns it once and clears the ref
    const pendingRef: { current: string | null } = { current: `  ${firstPrompt}  ` };
    expect(takePendingPrompt(pendingRef)).toBe(firstPrompt);
    expect(pendingRef.current).toBeNull();
    expect(takePendingPrompt(pendingRef)).toBeNull();

    // Auto-greet is enabled for direct Start Conversation, skipped for standby suggestion pills
    expect(shouldAutoGreetOnStart(null)).toBe(true);
    expect(shouldAutoGreetOnStart(undefined)).toBe(true);
    expect(shouldAutoGreetOnStart('   ')).toBe(true);
    expect(shouldAutoGreetOnStart(firstPrompt)).toBe(false);
  });

  it('aligns server turn state with active audio playback and merges streamed subword punctuation cleanly', () => {
    // Hold 'speaking' while local Web Audio OR Anam WebRTC tail is still playing
    expect(
      resolveServerSessionState('speaking', 'listening', {
        localPlaybackActive: true,
        anamTailActive: false,
      }),
    ).toBe('speaking');
    expect(
      resolveServerSessionState('speaking', 'listening', {
        localPlaybackActive: false,
        anamTailActive: true,
      }),
    ).toBe('speaking');
    expect(
      resolveServerSessionState('speaking', 'listening', {
        localPlaybackActive: false,
        anamTailActive: false,
      }),
    ).toBe('listening');
    expect(
      resolveServerSessionState('speaking', 'thinking', {
        localPlaybackActive: true,
        anamTailActive: false,
      }),
    ).toBe('thinking');

    // Merge streamed punctuation & contractions without stray spaces
    const nextMeta = makeMetaFactory();
    let list: TranscriptItem[] = [];
    for (const [idx, delta] of ['Hey', ',', ' I', "'m", ' Evan', '!'].entries()) {
      list = upsertTranscriptItem(list, 'assistant', delta, idx === 5, nextMeta);
    }
    expect(list[0]?.text).toBe("Hey, I'm Evan!");

    // Spend guard fatal error codes & graceful Local WebGL2 fallback on Anam usage limits
    expect(isFatalSessionErrorCode('KILL_SWITCH_ACTIVE')).toBe(true);
    expect(isFatalSessionErrorCode('DAILY_SESSION_CAP_REACHED')).toBe(true);
    expect(isFatalSessionErrorCode('SESSION_IDLE_TIMEOUT')).toBe(true);
    expect(isFatalSessionErrorCode('SESSION_DURATION_LIMIT')).toBe(true);
    expect(shouldFallbackAnamToLocalWebgl('ANAM_DAILY_CAP_REACHED', 'Daily cap')).toBe(true);
    expect(
      shouldFallbackAnamToLocalWebgl(
        'ANAM_CONNECT_ERROR',
        'Usage limit reached, please upgrade your plan',
      ),
    ).toBe(true);
    expect(shouldFallbackAnamToLocalWebgl('KILL_SWITCH_ACTIVE', 'Paused')).toBe(false);
    expect(shouldFallbackAnamToLocalWebgl('DAILY_SESSION_CAP_REACHED', 'Cap reached')).toBe(false);
  });
});
