import React, { useEffect, useState } from 'react';
import {
  CheckCircle2,
  Clock,
  Mic,
  MicOff,
  Phone,
  PhoneOff,
  X,
} from 'lucide-react';
import { AmbientField, AmbientState } from './AmbientField';
import { useLanguage } from '../../i18n/LanguageContext';

export type VoiceCallState =
  | 'idle'
  | 'connecting'
  | 'reconnecting'
  | 'listening'
  | 'thinking'
  | 'speaking'
  | 'muted'
  | 'error'
  | 'closing';

interface VoiceModeViewProps {
  callState: VoiceCallState;
  callError: string | null;
  callMuted: boolean;
  callElapsedSec: number;
  callMicLevel: number;
  callOutputLevel: number;
  callUserCaption: string;
  callAssistantCaption: string;
  callActiveTool: {
    label: string;
    status: 'running' | 'done' | 'error';
  } | null;
  onToggleMute: () => void;
  onEndCall: (notice?: string) => void;
  onRetryCall: () => void;
  formatCallDuration: (secs: number) => string;
}

const SVG_W = 360;
const SVG_H = 180;
const SVG_MID_Y = 92;

function buildHarmonicWavePath(opts: {
  phase: number;
  amplitude: number;
  freq: number;
  phaseOffset: number;
  yShift?: number;
}): string {
  const { phase, amplitude, freq, phaseOffset, yShift = 0 } = opts;
  const steps = 28;
  const points: Array<{ x: number; y: number }> = [];

  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const x = t * SVG_W;
    // Smooth Hanning-style envelope so ends taper effortlessly into the background
    const envelope = Math.sin(Math.PI * t) ** 1.65;
    const primary = Math.sin(t * Math.PI * freq + phase + phaseOffset);
    const harmonic = Math.sin(t * Math.PI * (freq * 1.85) - phase * 1.2 + phaseOffset * 0.7) * 0.38;
    const y = SVG_MID_Y + yShift + (primary + harmonic) * amplitude * envelope;
    points.push({ x, y });
  }

  let d = `M ${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)}`;
  for (let i = 1; i < points.length - 1; i++) {
    const xc = (points[i].x + points[i + 1].x) / 2;
    const yc = (points[i].y + points[i + 1].y) / 2;
    d += ` Q ${points[i].x.toFixed(1)} ${points[i].y.toFixed(1)} ${xc.toFixed(1)} ${yc.toFixed(1)}`;
  }
  const last = points[points.length - 1];
  d += ` L ${last.x.toFixed(1)} ${last.y.toFixed(1)}`;
  return d;
}

/**
 * Integrated fluid organic voice field in ORM's brand identity (red / crimson / orange / amber).
 * Zero concentric ring clichés, zero loading spinners, zero off-brand blue/cyan accents.
 */
export const VoiceModeView: React.FC<VoiceModeViewProps> = ({
  callState,
  callError,
  callMuted,
  callElapsedSec,
  callMicLevel,
  callOutputLevel,
  callUserCaption,
  callAssistantCaption,
  callActiveTool,
  onToggleMute,
  onEndCall,
  onRetryCall,
  formatCallDuration,
}) => {
  const { t } = useLanguage();
  const [wavePhase, setWavePhase] = useState(0);

  const isUserActivelySpeaking =
    callState === 'listening' && !callMuted && callMicLevel > 0.04;

  const isFrozenState =
    callState === 'muted' ||
    callState === 'error' ||
    callState === 'closing' ||
    callState === 'idle';

  useEffect(() => {
    if (isFrozenState) return;
    if (
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches
    ) {
      return;
    }

    let rafId = 0;
    let lastTs = performance.now();

    const tick = (now: number) => {
      const dt = Math.min(0.06, Math.max(0.008, (now - lastTs) / 1000));
      lastTs = now;
      const speed =
        callState === 'speaking'
          ? 4.8
          : callState === 'connecting' || callState === 'reconnecting'
          ? 3.1
          : callState === 'thinking'
          ? 3.8
          : isUserActivelySpeaking
          ? 4.2
          : 1.9;
      setWavePhase((prev) => (prev + dt * speed) % (Math.PI * 200));
      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [callState, isFrozenState, isUserActivelySpeaking]);

  const rawMic = Math.min(1, Math.max(0, Number.isFinite(callMicLevel) ? callMicLevel : 0));
  const rawOut = Math.min(1, Math.max(0, Number.isFinite(callOutputLevel) ? callOutputLevel : 0));

  const activeLevel =
    callState === 'speaking'
      ? Math.max(0.18, rawOut)
      : callMuted || callState === 'error' || callState === 'closing' || callState === 'idle'
      ? 0
      : callState === 'connecting' || callState === 'reconnecting'
      ? 0.16
      : callState === 'thinking'
      ? 0.24
      : Math.max(0.04, rawMic);

  const ambientState: AmbientState =
    callState === 'speaking'
      ? 'speaking'
      : callState === 'thinking' || callState === 'connecting' || callState === 'reconnecting'
      ? 'thinking'
      : callState === 'muted'
      ? 'muted'
      : callState === 'error' || callState === 'closing'
      ? 'ending'
      : isUserActivelySpeaking
      ? 'user-speaking'
      : 'listening';

  const statusText =
    callState === 'connecting'
      ? t.agent.callConnecting
      : callState === 'reconnecting'
      ? t.agent.callReconnecting
      : callState === 'closing'
      ? t.agent.callClosing
      : callState === 'thinking'
      ? t.agent.thinkingVoice
      : callState === 'speaking'
      ? t.agent.speakingVoice
      : callState === 'muted'
      ? t.agent.mutedVoice
      : isUserActivelySpeaking
      ? t.agent.userSpeaking
      : t.agent.callListening;

  // Dynamic harmonic wave amplitudes per real state (zero fake peaks when muted/error)
  const mainAmp =
    callState === 'error' || callState === 'closing'
      ? 0
      : callState === 'muted'
      ? 1.5
      : callState === 'speaking'
      ? 14 + activeLevel * 38
      : isUserActivelySpeaking
      ? 10 + activeLevel * 34
      : callState === 'thinking'
      ? 16
      : callState === 'connecting' || callState === 'reconnecting'
      ? 11
      : 5 + activeLevel * 18;

  const secondaryAmp = mainAmp * 0.72;
  const tertiaryAmp = mainAmp * 0.48;

  const wavePath1 = buildHarmonicWavePath({
    phase: wavePhase,
    amplitude: mainAmp,
    freq: callState === 'speaking' ? 2.8 : 2.2,
    phaseOffset: 0,
  });
  const wavePath2 = buildHarmonicWavePath({
    phase: wavePhase * 1.18,
    amplitude: secondaryAmp,
    freq: 3.1,
    phaseOffset: 1.9,
    yShift: 2,
  });
  const wavePath3 = buildHarmonicWavePath({
    phase: -wavePhase * 0.85,
    amplitude: tertiaryAmp,
    freq: 3.7,
    phaseOffset: 3.5,
    yShift: -2,
  });

  const auraScale =
    callState === 'error' || callState === 'muted'
      ? 0.94
      : 1 + Math.min(0.28, activeLevel * 0.36);

  const controlsDisabled = callState === 'connecting' || callState === 'closing';

  return (
    <div className="orm-voice-stage relative flex-1 min-h-0 flex flex-col justify-between overflow-hidden text-white">
      <AmbientField state={ambientState} micLevel={callMicLevel} outputLevel={callOutputLevel} />

      {/* Minimal Top Bar */}
      <div className="relative z-10 flex items-center justify-between px-4 pt-3 pb-2 shrink-0">
        <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full border border-white/15 bg-white/[0.06] backdrop-blur-md text-[11px] font-medium text-slate-200">
          <span
            className={`w-2 h-2 rounded-full ${
              callState === 'error'
                ? 'bg-red-500'
                : callState === 'connecting' || callState === 'reconnecting'
                ? 'bg-amber-400 animate-pulse'
                : callState === 'thinking'
                ? 'bg-orange-400 animate-pulse'
                : callState === 'speaking'
                ? 'bg-red-500 animate-pulse'
                : callState === 'muted' || callState === 'closing'
                ? 'bg-neutral-500'
                : 'bg-red-400'
            }`}
          />
          <span>{t.agent.voiceChatLabel}</span>
          {callState !== 'connecting' && callState !== 'error' && callState !== 'idle' && (
            <span className="font-mono text-slate-300 border-l border-white/15 pl-2 tabular-nums">
              {formatCallDuration(callElapsedSec)}
            </span>
          )}
        </div>

        <button
          type="button"
          onClick={() => onEndCall()}
          aria-label={t.agent.callBackToChat}
          title={t.agent.callBackToChat}
          className="w-9 h-9 rounded-full border border-white/10 bg-white/[0.06] hover:bg-white/[0.14] text-slate-200 hover:text-white flex items-center justify-center transition-colors"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Organic Volumetric Aura & Harmonic Wave Field */}
      <div className="relative z-10 flex-1 min-h-0 flex flex-col items-center justify-center px-5 py-4 gap-5">
        <div className="relative w-full max-w-[360px] h-48 flex items-center justify-center select-none">
          {/* Diffused volumetric ORM crimson / orange aurora (no ring outlines) */}
          <div
            className="absolute inset-x-4 inset-y-2 transition-transform duration-200 ease-out pointer-events-none"
            style={{
              transform: `scale(${auraScale.toFixed(3)})`,
              opacity:
                callState === 'error'
                  ? 0.16
                  : callState === 'muted'
                  ? 0.2
                  : callState === 'speaking' || isUserActivelySpeaking
                  ? 0.92
                  : 0.65,
            }}
          >
            <div
              className="w-full h-full orm-aurora-morph"
              style={{
                background:
                  callState === 'thinking'
                    ? 'radial-gradient(ellipse 68% 58% at 50% 50%, rgba(245, 158, 11, 0.34) 0%, rgba(234, 88, 12, 0.24) 44%, rgba(220, 38, 38, 0) 76%)'
                    : callState === 'muted' || callState === 'error'
                    ? 'radial-gradient(ellipse 65% 50% at 50% 50%, rgba(220, 38, 38, 0.14) 0%, rgba(220, 38, 38, 0) 72%)'
                    : 'radial-gradient(ellipse 72% 58% at 45% 50%, rgba(220, 38, 38, 0.38) 0%, rgba(234, 88, 12, 0.24) 48%, rgba(245, 158, 11, 0) 78%)',
                filter: 'blur(26px)',
              }}
            />
          </div>

          {/* Harmonic fluid wave ribbons */}
          <svg
            viewBox={`0 0 ${SVG_W} ${SVG_H}`}
            className="relative z-10 w-full h-full overflow-visible"
            aria-hidden="true"
          >
            <defs>
              <linearGradient id="ormWavePrimary" x1="0%" y1="0%" x2="100%" y2="0%">
                <stop offset="0%" stopColor="rgba(220, 38, 38, 0)" />
                <stop offset="22%" stopColor="#dc2626" />
                <stop offset="52%" stopColor="#ea580c" />
                <stop offset="80%" stopColor="#f59e0b" />
                <stop offset="100%" stopColor="rgba(245, 158, 11, 0)" />
              </linearGradient>
              <linearGradient id="ormWaveSecondary" x1="0%" y1="0%" x2="100%" y2="0%">
                <stop offset="0%" stopColor="rgba(234, 88, 12, 0)" />
                <stop offset="25%" stopColor="#f59e0b" />
                <stop offset="55%" stopColor="#ef4444" />
                <stop offset="82%" stopColor="#dc2626" />
                <stop offset="100%" stopColor="rgba(220, 38, 38, 0)" />
              </linearGradient>
              <linearGradient id="ormWaveVeil" x1="0%" y1="0%" x2="0%" y2="100%">
                <stop offset="0%" stopColor="rgba(220, 38, 38, 0.24)" />
                <stop offset="100%" stopColor="rgba(234, 88, 12, 0)" />
              </linearGradient>
              <filter id="ormWaveGlow" x="-15%" y="-35%" width="130%" height="170%">
                <feGaussianBlur stdDeviation="3.2" result="blur" />
                <feMerge>
                  <feMergeNode in="blur" />
                  <feMergeNode in="SourceGraphic" />
                </feMerge>
              </filter>
            </defs>

            {/* Luminous ember glow aura path */}
            {callState !== 'error' && (
              <path
                d={wavePath1}
                fill="none"
                stroke="url(#ormWavePrimary)"
                strokeWidth={callState === 'speaking' ? 6 : 4}
                strokeLinecap="round"
                opacity={callState === 'muted' ? 0.16 : 0.34}
                style={{ filter: 'blur(7px)' }}
              />
            )}

            {/* Tertiary delicate orange/amber filament */}
            <path
              d={wavePath3}
              fill="none"
              stroke="url(#ormWaveSecondary)"
              strokeWidth="1.5"
              strokeLinecap="round"
              opacity={callState === 'muted' || callState === 'error' ? 0.18 : 0.55}
            />

            {/* Secondary crimson harmonic ribbon */}
            <path
              d={wavePath2}
              fill="none"
              stroke="url(#ormWaveSecondary)"
              strokeWidth="2"
              strokeLinecap="round"
              opacity={callState === 'muted' || callState === 'error' ? 0.24 : 0.72}
            />

            {/* Primary glowing harmonic horizon */}
            <path
              d={wavePath1}
              fill="none"
              stroke="url(#ormWavePrimary)"
              strokeWidth={callState === 'speaking' || isUserActivelySpeaking ? 3 : 2.25}
              strokeLinecap="round"
              opacity={callState === 'muted' ? 0.4 : callState === 'error' ? 0.35 : 0.96}
              filter={callState === 'muted' || callState === 'error' ? undefined : 'url(#ormWaveGlow)'}
            />
          </svg>
        </div>

        {/* Status label & active ORM tool readout */}
        <div className="text-center space-y-2 max-w-xs">
          <div className="text-sm font-medium tracking-tight text-white">
            {callState === 'error' ? (
              <span className="text-red-400 text-xs leading-relaxed">
                {callError || t.agent.callConnectionError}
              </span>
            ) : (
              statusText
            )}
          </div>

          {callActiveTool && callState !== 'error' && (
            <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full border border-white/15 bg-white/[0.06] backdrop-blur-md text-[11px] text-slate-200">
              {callActiveTool.status === 'running' ? (
                <Clock className="w-3 h-3 text-amber-400 animate-pulse" />
              ) : callActiveTool.status === 'error' ? (
                <span className="w-2 h-2 rounded-full bg-red-500 shrink-0" />
              ) : (
                <CheckCircle2 className="w-3 h-3 text-emerald-400" />
              )}
              <span>{callActiveTool.label}</span>
            </div>
          )}
        </div>

        {/* Live transcript captions */}
        {callState !== 'error' && (
          <div className="w-full max-w-md rounded-2xl border border-white/12 bg-white/[0.04] backdrop-blur-md p-3.5 space-y-2 text-xs min-h-[82px]">
            {callUserCaption || callAssistantCaption ? (
              <>
                {callUserCaption && (
                  <div className="text-slate-200 leading-relaxed">
                    <span className="font-semibold text-amber-400 mr-1.5">
                      {t.agent.callCaptionYou}:
                    </span>
                    <span>{callUserCaption}</span>
                  </div>
                )}
                {callAssistantCaption && (
                  <div className="text-white leading-relaxed">
                    <span className="font-semibold text-red-400 mr-1.5">
                      {t.agent.callCaptionAssistant}:
                    </span>
                    <span>{callAssistantCaption}</span>
                  </div>
                )}
              </>
            ) : (
              <p className="text-[11px] text-slate-300/80 text-center leading-relaxed py-2">
                {t.agent.callLiveReadOnlyHint}
              </p>
            )}
          </div>
        )}
      </div>

      {/* Bottom Controls: Mute/Unmute & End Call (unified on shell background, zero seam) */}
      <div className="relative z-10 flex flex-col items-center gap-3 px-4 pt-2 pb-[max(18px,env(safe-area-inset-bottom))] shrink-0">
        {callState === 'error' ? (
          <div className="flex items-center justify-center gap-3">
            <button
              type="button"
              onClick={() => onEndCall()}
              className="px-4 py-2.5 rounded-full border border-white/15 bg-white/[0.07] hover:bg-white/[0.14] text-slate-200 text-xs font-medium min-h-[44px] transition-colors"
            >
              {t.agent.callBackToChat}
            </button>
            <button
              type="button"
              onClick={onRetryCall}
              className="px-5 py-2.5 rounded-full bg-red-600 hover:bg-red-500 text-white text-xs font-semibold inline-flex items-center gap-2 min-h-[44px] transition-colors shadow-lg shadow-red-600/25"
            >
              <Phone className="w-4 h-4" />
              <span>{t.agent.callRetryBtn}</span>
            </button>
          </div>
        ) : (
          <div className="flex items-center justify-center gap-5">
            <button
              type="button"
              disabled={controlsDisabled}
              onClick={onToggleMute}
              title={callMuted ? t.agent.callUnmuteBtn : t.agent.callMuteBtn}
              aria-label={callMuted ? t.agent.callUnmuteBtn : t.agent.callMuteBtn}
              className={`w-13 h-13 rounded-full border backdrop-blur-md flex items-center justify-center transition-all disabled:opacity-40 ${
                callMuted
                  ? 'bg-amber-500/25 border-amber-400/50 text-amber-200'
                  : 'bg-white/[0.1] border-white/15 text-white hover:bg-white/[0.18]'
              }`}
            >
              {callMuted ? <MicOff className="w-5 h-5" /> : <Mic className="w-5 h-5" />}
            </button>

            <button
              type="button"
              disabled={callState === 'closing'}
              onClick={() => onEndCall(t.agent.callEndedNotice)}
              title={t.agent.callHangupBtn}
              aria-label={t.agent.callHangupBtn}
              className="w-14 h-14 rounded-full bg-red-600 hover:bg-red-500 disabled:opacity-50 text-white shadow-xl shadow-red-600/30 flex items-center justify-center transition-transform active:scale-95"
            >
              <PhoneOff className="w-6 h-6" />
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
