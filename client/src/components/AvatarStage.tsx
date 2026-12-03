import { useEffect, useRef, useState } from 'react';
import type { SessionState } from '../../../shared/protocol';
import {
  FormantAnalyzer,
  SILENT_LIP_SYNC,
  type AudioLipSyncMetrics,
} from '../audio/formantAnalyzer';
import type { LiveAudioEngine } from '../audio/liveAudioEngine';
import { detectFacialRig, type FacialRig } from '../avatar/faceLandmarker';
import { buildAvatarMesh } from '../avatar/meshBuilder';
import { AvatarMotionController } from '../avatar/motionController';
import { TalkingHeadRenderer } from '../avatar/webglAvatarRenderer';

export interface AvatarRigTelemetry {
  source: FacialRig['source'];
  landmarkCount: number;
  detectionMs: number;
  renderMode: 'webgl2' | 'canvas2d';
  triangleCount: number;
}

interface AvatarStageProps {
  avatarUrl: string;
  sessionState: SessionState;
  interruptedFlash: boolean;
  audioEngine: LiveAudioEngine;
  userSpeaking: boolean;
  showDiagnostics: boolean;
  onLipSyncUpdate: (metrics: AudioLipSyncMetrics) => void;
  onRigTelemetry: (info: AvatarRigTelemetry) => void;
}

function formatStatusLabel(
  state: SessionState,
  interruptedFlash: boolean,
  isAudioActive: boolean,
): { spark: '✧' | '✦'; label: string; tone: 'idle' | 'live' | 'speaking' | 'interrupted' } {
  if (interruptedFlash) {
    return { spark: '✦', label: 'Interrupted', tone: 'interrupted' };
  }
  if (state === 'speaking' || isAudioActive) {
    return { spark: '✦', label: 'Speaking', tone: 'speaking' };
  }
  switch (state) {
    case 'connecting':
      return { spark: '✦', label: 'Connecting', tone: 'live' };
    case 'listening':
      return { spark: '✦', label: 'Listening', tone: 'live' };
    case 'thinking':
      return { spark: '✦', label: 'Thinking', tone: 'live' };
    case 'error':
      return { spark: '✧', label: 'Attention', tone: 'idle' };
    case 'idle':
    default:
      return { spark: '✧', label: 'Standby', tone: 'idle' };
  }
}

export function AvatarStage({
  avatarUrl,
  sessionState,
  interruptedFlash,
  audioEngine,
  userSpeaking,
  showDiagnostics,
  onLipSyncUpdate,
  onRigTelemetry,
}: AvatarStageProps) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const overlayRef = useRef<HTMLCanvasElement | null>(null);

  const rendererRef = useRef<TalkingHeadRenderer | null>(null);
  const formantRef = useRef<FormantAnalyzer>(new FormantAnalyzer());
  const motionRef = useRef<AvatarMotionController>(new AvatarMotionController());

  const sessionStateRef = useRef<SessionState>(sessionState);
  const userSpeakingRef = useRef<boolean>(userSpeaking);
  const showDiagRef = useRef<boolean>(showDiagnostics);
  const onLipSyncRef = useRef(onLipSyncUpdate);
  const onRigRef = useRef(onRigTelemetry);

  const [loadingStage, setLoadingStage] = useState<'loading' | 'ready' | 'error'>('loading');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [audioActive, setAudioActive] = useState(false);

  sessionStateRef.current = sessionState;
  userSpeakingRef.current = userSpeaking;
  showDiagRef.current = showDiagnostics;
  onLipSyncRef.current = onLipSyncUpdate;
  onRigRef.current = onRigTelemetry;

  // Initialize renderer & 60fps requestAnimationFrame loop once
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const renderer = new TalkingHeadRenderer(canvas, overlayRef.current);
    rendererRef.current = renderer;

    let rafId = 0;
    let lastTimeMs = performance.now();
    let lastTelemetryPushMs = 0;

    const tick = (nowMs: number) => {
      const dtSec = Math.min(0.05, Math.max(0.001, (nowMs - lastTimeMs) / 1000));
      lastTimeMs = nowMs;

      const analyser = audioEngine.getAnalyser();
      const syncLatencyMs = audioEngine.getSyncLatencyMs();
      const lipSync = formantRef.current.sampleFromAnalyser(analyser, dtSec, syncLatencyMs);

      const pose = motionRef.current.step(
        dtSec,
        sessionStateRef.current,
        lipSync,
        userSpeakingRef.current,
      );

      // Smoothly modulate amber halo glow directly via CSS variable (zero React re-renders!)
      if (wrapRef.current) {
        wrapRef.current.style.setProperty('--halo-glow', pose.haloGlow.toFixed(3));
      }

      renderer.render(pose, showDiagRef.current);

      if (nowMs - lastTelemetryPushMs >= 95) {
        lastTelemetryPushMs = nowMs;
        setAudioActive(lipSync.isAudioActive);
        onLipSyncRef.current(lipSync);
      }

      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);

    return () => {
      window.cancelAnimationFrame(rafId);
      renderer.dispose();
      rendererRef.current = null;
      onLipSyncRef.current(SILENT_LIP_SYNC);
    };
  }, [audioEngine]);

  // Load headshot photo & run MediaPipe FaceLandmarker whenever avatarUrl updates
  useEffect(() => {
    let cancelled = false;
    setLoadingStage('loading');
    setLoadError(null);

    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.decoding = 'async';

    img.onload = async () => {
      if (cancelled) return;
      try {
        const rig = await detectFacialRig(img);
        if (cancelled) return;
        const mesh = buildAvatarMesh(rig);
        const renderer = rendererRef.current;
        if (renderer) {
          renderer.setAvatarAsset(img, mesh);
          onRigRef.current({
            source: rig.source,
            landmarkCount: rig.landmarkCount,
            detectionMs: rig.detectionMs,
            renderMode: renderer.getRenderMode(),
            triangleCount: Math.round(mesh.skinIndices.length / 3),
          });
        }
        setLoadingStage('ready');
      } catch (err) {
        if (cancelled) return;
        setLoadError(err instanceof Error ? err.message : 'Unable to initialize facial mesh');
        setLoadingStage('error');
      }
    };

    img.onerror = () => {
      if (cancelled) return;
      setLoadError('Unable to load headshot image from /api/avatar-image');
      setLoadingStage('error');
    };

    img.src = avatarUrl;

    return () => {
      cancelled = true;
    };
  }, [avatarUrl]);

  const status = formatStatusLabel(sessionState, interruptedFlash, audioActive);

  return (
    <div ref={wrapRef} className="avatar-stage-wrap">
      <div className="portrait-aperture" data-testid="avatar-aperture">
        <div className="portrait-inner">
          <canvas
            ref={canvasRef}
            className="portrait-canvas"
            aria-label="Live talking-head avatar portrait"
            data-testid="avatar-canvas"
          />
          <canvas ref={overlayRef} className="portrait-overlay" aria-hidden="true" />
          {loadingStage === 'loading' && (
            <div className="portrait-loading">
              <span className="status-spark neon-text">✦</span>
              <span>Mapping facial landmarks…</span>
            </div>
          )}
          {loadingStage === 'error' && (
            <div className="portrait-loading">
              <span className="status-spark">✧</span>
              <span>{loadError ?? 'Portrait unavailable'}</span>
            </div>
          )}
        </div>

        <div
          className={`status-pill ${status.tone}`}
          role="status"
          aria-live="polite"
          data-testid="session-status-pill"
        >
          <span className="status-spark" aria-hidden="true">
            {status.spark}
          </span>
          <span>{status.label}</span>
        </div>
      </div>
    </div>
  );
}
