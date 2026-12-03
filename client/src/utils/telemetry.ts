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
  | 'interrupt';

export function trackNeonEvent(event: NeonTelemetryEvent, label?: string): void {
  try {
    window.neonTrack?.(event, label);
  } catch {
    // Telemetry must never interrupt user interaction
  }
}
