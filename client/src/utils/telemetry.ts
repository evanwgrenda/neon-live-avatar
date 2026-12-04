declare global {
  interface Window {
    neonTrack?: (event: string, label?: string) => void;
  }
}

export type NeonTelemetryEvent =
  | 'start_conversation'
  | 'stop_conversation'
  | 'upload_avatar'
  | 'upload_voice'
  | 'interrupt'
  | 'switch_avatar_engine'
  | 'record_voice_sample'
  | 'record_consent_clip'
  | 'suggestion_click'
  | 'anam_fallback_local_webgl';

export function trackNeonEvent(event: NeonTelemetryEvent, label?: string): void {
  try {
    window.neonTrack?.(event, label);
  } catch {
    // Telemetry must never interrupt user interaction
  }
}
