import { useEffect, useRef, useState } from 'react';
import type {
  AvatarEngine,
  EngineCapabilitiesMap,
  SessionState,
} from '../../../shared/protocol';
import {
  FormantAnalyzer,
  SILENT_LIP_SYNC,
  type AudioLipSyncMetrics,
} from '../audio/formantAnalyzer';
import type { LiveAudioEngine } from '../audio/liveAudioEngine';
import {
  formatAvatarEngineLabel,
  getEngineReadiness,
} from '../avatar/engines/engineState';
import type {
  GoogleLiveVideoEngine,
  GoogleLiveVideoTelemetry,
} from '../avatar/engines/googleLiveVideoEngine';
import type { AvatarEngineConnectionState } from '../avatar/engines/types';
import { detectFacialRig, type FacialRig } from '../avatar/faceLandmarker';
import { buildAvatarMesh } from '../avatar/meshBuilder';
import { AvatarMotionController } from '../avatar/motionController';
import { TalkingHeadRenderer } from '../avatar/webglAvatarRenderer';

export const ANAM_VIDEO_ELEMENT_ID = 'anam-avatar-video';

export interface AvatarRigTelemetry {
  source: FacialRig['source'];
  landmarkCount: number;
  detectionMs: number;
  renderMode: 'webgl2' | 'canvas2d';
  triangleCount: number;
}

interface AvatarStageProps {
  avatarUrl: string;
  avatarEngine: AvatarEngine;
  publicVisitorMode?: boolean;
  engines?: EngineCapabilitiesMap | null;
  googleAvatarMode?: 'custom-photo' | 'prebuilt';
  googleAvatarName?: string;
  anamAvatarIdOverride?: string;
  anamConnectionState: AvatarEngineConnectionState;
  anamStatusDetail?: string | null;
  googleVideoEngine: GoogleLiveVideoEngine;
  googleVideoTelemetry: GoogleLiveVideoTelemetry;
  googleErrorMessage?: string | null;
  sessionState: SessionState;
  interruptedFlash: boolean;
  audioEngine: LiveAudioEngine;
  userSpeaking: boolean;
  showDiagnostics: boolean;
  onLipSyncUpdate: (metrics: AudioLipSyncMetrics) => void;
  onRigTelemetry: (info: AvatarRigTelemetry) => void;
  onSwitchEngine: (engine: AvatarEngine) => void;
  onUseGooglePrebuilt?: () => void;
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
  avatarEngine,
  publicVisitorMode = false,
  engines,
  googleAvatarMode = 'prebuilt',
  googleAvatarName = 'Ben',
  anamAvatarIdOverride,
  anamConnectionState,
  anamStatusDetail,
  googleVideoEngine,
  googleVideoTelemetry,
  googleErrorMessage,
  sessionState,
  interruptedFlash,
  audioEngine,
  userSpeaking,
  showDiagnostics,
  onLipSyncUpdate,
  onRigTelemetry,
  onSwitchEngine,
  onUseGooglePrebuilt,
}: AvatarStageProps) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const overlayRef = useRef<HTMLCanvasElement | null>(null);
  const googleCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const googleVideoRef = useRef<HTMLVideoElement | null>(null);

  const rendererRef = useRef<TalkingHeadRenderer | null>(null);
  const formantRef = useRef<FormantAnalyzer>(new FormantAnalyzer());
  const motionRef = useRef<AvatarMotionController>(new AvatarMotionController());

  const sessionStateRef = useRef<SessionState>(sessionState);
  const userSpeakingRef = useRef<boolean>(userSpeaking);
  const showDiagRef = useRef<boolean>(showDiagnostics);
  const avatarEngineRef = useRef<AvatarEngine>(avatarEngine);
  const onLipSyncRef = useRef(onLipSyncUpdate);
  const onRigRef = useRef(onRigTelemetry);

  const [loadingStage, setLoadingStage] = useState<'loading' | 'ready' | 'error'>('loading');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [audioActive, setAudioActive] = useState(false);

  sessionStateRef.current = sessionState;
  userSpeakingRef.current = userSpeaking;
  showDiagRef.current = showDiagnostics;
  avatarEngineRef.current = avatarEngine;
  onLipSyncRef.current = onLipSyncUpdate;
  onRigRef.current = onRigTelemetry;

  // Shared 60fps AnalyserNode loop for halo glow + RMS telemetry across ALL 3 engines,
  // plus WebGL2 rendering when `local-webgl` is active.
  useEffect(() => {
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

      // Smoothly modulate amber halo glow directly via CSS variable (zero React re-renders)
      if (wrapRef.current) {
        wrapRef.current.style.setProperty('--halo-glow', pose.haloGlow.toFixed(3));
      }

      if (avatarEngineRef.current === 'local-webgl' && rendererRef.current) {
        rendererRef.current.render(pose, showDiagRef.current);
      }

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
      onLipSyncRef.current(SILENT_LIP_SYNC);
    };
  }, [audioEngine]);

  // Mount / tear down local WebGL2 TalkingHeadRenderer when `local-webgl` is active
  useEffect(() => {
    if (avatarEngine !== 'local-webgl') {
      return;
    }
    const canvas = canvasRef.current;
    if (!canvas) return;

    const renderer = new TalkingHeadRenderer(canvas, overlayRef.current);
    rendererRef.current = renderer;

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
        if (rendererRef.current === renderer) {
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
      renderer.dispose();
      if (rendererRef.current === renderer) {
        rendererRef.current = null;
      }
    };
  }, [avatarEngine, avatarUrl]);

  // Attach native Google Live Video DOM elements whenever `google-live-avatar` is selected
  useEffect(() => {
    if (avatarEngine !== 'google-live-avatar') {
      googleVideoEngine.attach(null, null);
      return;
    }
    googleVideoEngine.attach(googleCanvasRef.current, googleVideoRef.current);
    return () => {
      googleVideoEngine.attach(null, null);
    };
  }, [avatarEngine, googleVideoEngine]);

  const status = formatStatusLabel(sessionState, interruptedFlash, audioActive);
  const anamReadiness = getEngineReadiness('anam', engines, anamAvatarIdOverride);
  const googleReadiness = getEngineReadiness('google-live-avatar', engines);

  const showAnamSetupCard =
    avatarEngine === 'anam' &&
    (!anamReadiness.ready ||
      anamConnectionState === 'needs-setup' ||
      anamConnectionState === 'error');

  const showGoogleSetupCard =
    avatarEngine === 'google-live-avatar' &&
    (!googleReadiness.ready || Boolean(googleErrorMessage) || Boolean(googleVideoTelemetry.error));

  return (
    <div ref={wrapRef} className="avatar-stage-wrap">
      <div
        className="portrait-aperture"
        data-testid="avatar-aperture"
        data-avatar-engine={avatarEngine}
      >
        <div className="portrait-inner">
          {/* Engine 1: Local WebGL2 + MediaPipe 478 */}
          {avatarEngine === 'local-webgl' && (
            <>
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
            </>
          )}

          {/* Engine 2: Anam.ai WebRTC Audio Passthrough */}
          {avatarEngine === 'anam' && (
            <>
              <img
                src={avatarUrl}
                alt="Portrait preview"
                className="portrait-still"
                draggable={false}
              />
              <video
                id={ANAM_VIDEO_ELEMENT_ID}
                className={`portrait-video${anamConnectionState === 'streaming' ? ' visible' : ''}`}
                autoPlay
                playsInline
                aria-label="Anam.ai photorealistic WebRTC avatar stream"
                data-testid="anam-video"
              />
              {anamConnectionState === 'connecting' && (
                <div className="portrait-loading">
                  <span className="status-spark neon-text">✦</span>
                  <span>{anamStatusDetail || 'Connecting Anam.ai WebRTC…'}</span>
                </div>
              )}
              {showAnamSetupCard && (
                <div className="engine-setup-card" data-testid="engine-setup-card">
                  <span className="status-spark neon-text">✧</span>
                  <h3 className="engine-setup-title">
                    {publicVisitorMode ? 'Live Avatar Reconnecting' : 'Anam.ai Setup Required'}
                  </h3>
                  <p className="engine-setup-body">
                    {publicVisitorMode
                      ? 'The live video stream is momentarily unavailable. Please try starting the conversation again in a moment.'
                      : anamConnectionState === 'error' && anamStatusDetail
                        ? anamStatusDetail
                        : 'Add your Anam Lab credentials to .env to stream photorealistic WebRTC video with 24kHz Gemini audio passthrough.'}
                  </p>
                  {!publicVisitorMode && (
                    <>
                      <div className="engine-setup-keys">
                        <span className="notice-code">ANAM_API_KEY</span>
                        <span className="notice-code">ANAM_AVATAR_ID</span>
                      </div>
                      <div className="engine-setup-actions">
                        <button
                          type="button"
                          className="wire-btn active"
                          style={{ padding: '6px 11px', fontSize: '11.5px' }}
                          onClick={() => onSwitchEngine('local-webgl')}
                          data-testid="fallback-local-webgl-btn"
                        >
                          Use {formatAvatarEngineLabel('local-webgl')}
                        </button>
                        <button
                          type="button"
                          className="wire-btn"
                          style={{ padding: '6px 11px', fontSize: '11.5px' }}
                          onClick={() => onSwitchEngine('google-live-avatar')}
                          data-testid="fallback-google-live-btn"
                        >
                          Try {formatAvatarEngineLabel('google-live-avatar')}
                        </button>
                      </div>
                    </>
                  )}
                </div>
              )}
            </>
          )}

          {/* Engine 3: Google Cloud Native Live Avatar (Vertex AI Modality.VIDEO) */}
          {avatarEngine === 'google-live-avatar' && (
            <>
              <img
                src={avatarUrl}
                alt="Portrait preview"
                className="portrait-still"
                draggable={false}
              />
              <canvas
                ref={googleCanvasRef}
                className={`portrait-video${
                  googleVideoTelemetry.hasVideo && googleVideoTelemetry.mode === 'canvas-frame'
                    ? ' visible'
                    : ''
                }`}
                aria-label="Google Cloud Native Live Avatar video frames"
                data-testid="google-live-canvas"
              />
              <video
                ref={googleVideoRef}
                className={`portrait-video${
                  googleVideoTelemetry.hasVideo && googleVideoTelemetry.mode === 'mse-video'
                    ? ' visible'
                    : ''
                }`}
                autoPlay
                playsInline
                aria-label="Google Cloud Native Live Avatar stream"
                data-testid="google-live-video"
              />
              {showGoogleSetupCard && (
                <div className="engine-setup-card" data-testid="engine-setup-card">
                  <span className="status-spark neon-text">✧</span>
                  <h3 className="engine-setup-title">
                    {publicVisitorMode ? 'Live Avatar Reconnecting' : 'Google Live Avatar (Vertex AI)'}
                  </h3>
                  <p className="engine-setup-body">
                    {publicVisitorMode
                      ? 'The live video stream is momentarily unavailable. Please try starting the conversation again in a moment.'
                      : googleErrorMessage ||
                        googleVideoTelemetry.error ||
                        googleReadiness.note}
                  </p>
                  {!publicVisitorMode && !googleReadiness.ready && (
                    <div className="engine-setup-keys">
                      <span className="notice-code">GOOGLE_LIVE_AVATAR_USE_VERTEX=true</span>
                      <span className="notice-code">aiplatform.googleapis.com</span>
                    </div>
                  )}
                  {!publicVisitorMode && (
                    <div className="engine-setup-actions">
                      {googleAvatarMode === 'custom-photo' && onUseGooglePrebuilt && (
                        <button
                          type="button"
                          className="wire-btn active"
                          style={{ padding: '6px 11px', fontSize: '11.5px' }}
                          onClick={onUseGooglePrebuilt}
                          data-testid="fallback-google-prebuilt-btn"
                        >
                          Use Prebuilt ({googleAvatarName})
                        </button>
                      )}
                      <button
                        type="button"
                        className={`wire-btn${googleAvatarMode !== 'custom-photo' || !onUseGooglePrebuilt ? ' active' : ''}`}
                        style={{ padding: '6px 11px', fontSize: '11.5px' }}
                        onClick={() => onSwitchEngine('local-webgl')}
                        data-testid="fallback-local-webgl-btn"
                      >
                        Use {formatAvatarEngineLabel('local-webgl')}
                      </button>
                      <button
                        type="button"
                        className="wire-btn"
                        style={{ padding: '6px 11px', fontSize: '11.5px' }}
                        onClick={() => onSwitchEngine('anam')}
                        data-testid="fallback-anam-btn"
                      >
                        Try {formatAvatarEngineLabel('anam')}
                      </button>
                    </div>
                  )}
                </div>
              )}
            </>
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
