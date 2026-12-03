import type { AvatarEngine } from '../../../../shared/protocol';

export type AvatarEngineConnectionState =
  | 'idle'
  | 'connecting'
  | 'streaming'
  | 'needs-setup'
  | 'error';

export interface AvatarEngineStatusInfo {
  engine: AvatarEngine;
  connectionState: AvatarEngineConnectionState;
  detail: string;
  errorCode?: string;
  framesRendered?: number;
  mimeType?: string;
  audioSampleRate?: number;
}

export interface EngineReadiness {
  ready: boolean;
  badge: string;
  note: string;
  missingEnvVars: string[];
}
