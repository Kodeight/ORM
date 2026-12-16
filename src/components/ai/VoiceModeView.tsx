import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUp,
  Mic,
  MicOff,
  RotateCcw,
  Square,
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

export const VOICE_CAPTION_MAX_LINES = 3;

/**
 * Wraps live spoken text into clean word-boundary lines and strictly keeps at most
 * `maxLines` (3) lines — shifting older lines upward and discarding lines past
 * the 3-line limit so captions stay compact like ambient Voice mode.
 */
export function computeRollingVoiceLines(
  text: string,
  maxLines = VOICE_CAPTION_MAX_LINES,
  maxCharsPerLine = 42
): string[] {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  const safeMaxLines = Math.max(1, maxLines);
  const safeMaxChars = Math.max(16, maxCharsPerLine);

  const words = clean.split(' ');
  const wrapped: string[] = [];
  let currentLine = '';

  for (const word of words) {
    if (!currentLine) {
      if (word.length <= safeMaxChars) {
        currentLine = word;
      } else {
        for (let i = 0; i < word.length; i += safeMaxChars) {
          const slice = word.slice(i, i + safeMaxChars);
          if (slice.length === safeMaxChars && i + safeMaxChars < word.length) {
            wrapped.push(slice);
          } else {
            currentLine = slice;
          }
        }
      }
      continue;
    }

    if (currentLine.length + 1 + word.length <= safeMaxChars) {
      currentLine = `${currentLine} ${word}`;
    } else {
      wrapped.push(currentLine);
      if (word.length <= safeMaxChars) {
        currentLine = word;
      } else {
        currentLine = '';
        for (let i = 0; i < word.length; i += safeMaxChars) {
          const slice = word.slice(i, i + safeMaxChars);
          if (slice.length === safeMaxChars && i + safeMaxChars < word.length) {
            wrapped.push(slice);
          } else {
            currentLine = slice;
          }
        }
      }
    }
  }
  if (currentLine) {
    wrapped.push(currentLine);
  }

  return wrapped.slice(-safeMaxLines);
}

/**
 * Computes progressive word reveal for spoken replies synced to playback progress (0..1).
 */
export function sliceTextBySpeechProgress(text: string, progress: number): string {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  if (progress >= 0.98) return clean;
  const words = clean.split(' ');
  if (words.length <= 2) return clean;
  const clamped = Math.max(0.06, Math.min(1, Number.isFinite(progress) ? progress : 1));
  const count = Math.max(1, Math.min(words.length, Math.ceil(words.length * clamped)));
  return words.slice(0, count).join(' ');
}

interface VoiceModeViewProps {
  callState: VoiceCallState;
  callError: string | null;
  callMuted: boolean;
  callMicLevel: number;
  callOutputLevel: number;
  callUserCaption: string;
  callAssistantCaption: string;
  speechProgress?: number;
  hasActiveCapture?: boolean;
  callActiveTool: {
    label: string;
    status: 'running' | 'done' | 'error';
  } | null;
  onToggleMute: () => void;
  onEndCall: (notice?: string) => void;
  onRetryCall: () => void;
  onCommitSpeech?: () => void;
  onInterruptSpeaking?: () => void;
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
 * Minimal Ambient ORM Voice interface:
 * - Zero call/hang-up icons
 * - Zero status pill badges
 * - Unboxed rolling 3-line assistant caption area (older lines shift up and discard cleanly)
 */
export const VoiceModeView: React.FC<VoiceModeViewProps> = ({
  callState,
  callError,
  callMuted,
  callMicLevel,
  callOutputLevel,
  callUserCaption,
  callAssistantCaption,
  speechProgress = 1,
  hasActiveCapture = false,
  callActiveTool,
  onToggleMute,
  onEndCall,
  onRetryCall,
  onCommitSpeech,
  onInterruptSpeaking,
}) => {
  const { t } = useLanguage();
  const [wavePhase, setWavePhase] = useState(0);
  const captionAreaRef = useRef<HTMLDivElement>(null);
  const [maxCharsPerLine, setMaxCharsPerLine] = useState(42);

  useEffect(() => {
    const updateWidth = () => {
      const w = captionAreaRef.current?.clientWidth || (typeof window !== 'undefined' ? Math.min(380, window.innerWidth - 40) : 340);
      setMaxCharsPerLine(Math.max(26, Math.min(54, Math.floor(w / 8.2))));
    };
    updateWidth();
    if (typeof window === 'undefined') return;
    window.addEventListener('resize', updateWidth);
    return () => window.removeEventListener('resize', updateWidth);
  }, []);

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

  const revealedAssistantText = useMemo(() => {
    if (!callAssistantCaption) return '';
    return sliceTextBySpeechProgress(callAssistantCaption, speechProgress);
  }, [callAssistantCaption, speechProgress]);

  const rollingAssistantLines = useMemo(
    () => computeRollingVoiceLines(revealedAssistantText, VOICE_CAPTION_MAX_LINES, maxCharsPerLine),
    [revealedAssistantText, maxCharsPerLine]
  );

  const rollingUserLines = useMemo(
    () =>
      rollingAssistantLines.length === 0 && callUserCaption
        ? computeRollingVoiceLines(callUserCaption, 2, maxCharsPerLine)
        : [],
    [rollingAssistantLines.length, callUserCaption, maxCharsPerLine]
  );

  return (
    <div className="orm-voice-stage relative flex-1 min-h-0 flex flex-col justify-between overflow-hidden text-white">
      <AmbientField state={ambientState} micLevel={callMicLevel} outputLevel={callOutputLevel} />

      {/* Minimal Borderless Top Control (exit button only, zero badges) */}
      <div className="pwa-header-safe relative z-10 flex items-center justify-end px-4 pt-3 pb-2 shrink-0">
        <button
          type="button"
          onClick={() => onEndCall()}
          aria-label={t.agent.callBackToChat}
          title={t.agent.callBackToChat}
          className="w-9 h-9 rounded-full border-0 bg-transparent hover:bg-white/10 text-slate-200 hover:text-white flex items-center justify-center transition-colors cursor-pointer"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Ambient Centered Volumetric Aura, Harmonic Wave & Unboxed Rolling 3-Line Display */}
      <div className="relative z-10 flex-1 min-h-0 flex flex-col items-center justify-center px-5 py-2 gap-5">
        <div className="relative w-full max-w-[360px] h-48 flex items-center justify-center select-none">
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
              <filter id="ormWaveGlow" x="-15%" y="-35%" width="130%" height="170%">
                <feGaussianBlur stdDeviation="3.2" result="blur" />
                <feMerge>
                  <feMergeNode in="blur" />
                  <feMergeNode in="SourceGraphic" />
                </feMerge>
              </filter>
            </defs>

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

            <path
              d={wavePath3}
              fill="none"
              stroke="url(#ormWaveSecondary)"
              strokeWidth="1.5"
              strokeLinecap="round"
              opacity={callState === 'muted' || callState === 'error' ? 0.18 : 0.55}
            />

            <path
              d={wavePath2}
              fill="none"
              stroke="url(#ormWaveSecondary)"
              strokeWidth="2"
              strokeLinecap="round"
              opacity={callState === 'muted' || callState === 'error' ? 0.24 : 0.72}
            />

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

        {/* Clean Unboxed Status Text */}
        <div className="text-center space-y-1 max-w-xs">
          <div className="text-sm font-medium tracking-tight text-white">
            {callState === 'error' ? (
              <span className="text-red-400 text-xs leading-relaxed">
                {callError || t.agent.callConnectionError}
              </span>
            ) : (
              statusText
            )}
          </div>
          {callActiveTool && callState === 'thinking' && (
            <div className="text-[11px] text-slate-400 tracking-tight">
              {callActiveTool.label}
            </div>
          )}
        </div>

        {/* Unboxed Rolling 3-Line Dynamic Spoken Reply Display */}
        {callState !== 'error' && (
          <div
            ref={captionAreaRef}
            data-testid="orm-voice-rolling-lines"
            className="w-full max-w-md min-h-[72px] h-[72px] px-2 flex flex-col justify-end items-center overflow-hidden select-none"
          >
            {rollingAssistantLines.length > 0 ? (
              <div className="w-full flex flex-col justify-end items-center space-y-0.5">
                {rollingAssistantLines.map((line, idx) => {
                  const total = rollingAssistantLines.length;
                  const fadeClass =
                    total === 3 && idx === 0
                      ? 'text-slate-400/80'
                      : total >= 2 && idx < total - 1
                      ? 'text-slate-200/90'
                      : 'text-white';
                  return (
                    <div
                      key={`${total}-${idx}-${line}`}
                      className={`w-full text-center text-[13px] sm:text-sm leading-6 truncate transition-all duration-200 ${fadeClass}`}
                    >
                      {line}
                    </div>
                  );
                })}
              </div>
            ) : rollingUserLines.length > 0 ? (
              <div className="w-full flex flex-col justify-end items-center space-y-0.5">
                {rollingUserLines.map((line, idx) => (
                  <div
                    key={`u-${idx}-${line}`}
                    className="w-full text-center text-xs leading-5 text-slate-300/85 truncate transition-opacity duration-200"
                  >
                    {line}
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        )}
      </div>

      {/* Bottom Clean Circular Controls (mute, commit/interrupt, exit) */}
      <div className="relative z-10 flex flex-col items-center gap-3 px-4 pt-2 pb-[max(22px,env(safe-area-inset-bottom))] shrink-0">
        {callState === 'error' ? (
          <div className="flex items-center justify-center gap-3">
            <button
              type="button"
              onClick={() => onEndCall()}
              className="px-4 py-2.5 rounded-full bg-white/[0.08] hover:bg-white/[0.15] text-slate-200 text-xs font-medium min-h-[44px] transition-colors cursor-pointer"
            >
              {t.agent.callBackToChat}
            </button>
            <button
              type="button"
              onClick={onRetryCall}
              className="px-5 py-2.5 rounded-full bg-red-600 hover:bg-red-500 text-white text-xs font-semibold inline-flex items-center gap-2 min-h-[44px] transition-colors shadow-lg shadow-red-600/25 cursor-pointer"
            >
              <RotateCcw className="w-4 h-4" />
              <span>{t.agent.retryMsg}</span>
            </button>
          </div>
        ) : (
          <div className="flex items-center justify-center gap-5">
            {/* Mic Mute / Unmute */}
            <button
              type="button"
              disabled={controlsDisabled}
              onClick={onToggleMute}
              title={callMuted ? t.agent.callUnmuteBtn : t.agent.callMuteBtn}
              aria-label={callMuted ? t.agent.callUnmuteBtn : t.agent.callMuteBtn}
              className={`w-13 h-13 rounded-full flex items-center justify-center transition-all disabled:opacity-40 cursor-pointer ${
                callMuted
                  ? 'bg-amber-500/25 text-amber-200'
                  : 'bg-white/[0.1] text-white hover:bg-white/[0.18]'
              }`}
            >
              {callMuted ? <MicOff className="w-5 h-5" /> : <Mic className="w-5 h-5" />}
            </button>

            {/* Quick Commit / Interrupt Action */}
            {callState === 'speaking' && onInterruptSpeaking ? (
              <button
                type="button"
                onClick={onInterruptSpeaking}
                title={t.agent.voiceInterrupt}
                aria-label={t.agent.voiceInterrupt}
                className="w-13 h-13 rounded-full bg-white/[0.14] hover:bg-white/[0.22] text-white flex items-center justify-center transition-all cursor-pointer"
              >
                <Square className="w-4 h-4 fill-current" />
              </button>
            ) : callState === 'listening' && !callMuted && hasActiveCapture && onCommitSpeech ? (
              <button
                type="button"
                onClick={onCommitSpeech}
                title={t.agent.voiceSendNow}
                aria-label={t.agent.voiceSendNow}
                className="w-13 h-13 rounded-full bg-red-600 hover:bg-red-500 text-white flex items-center justify-center transition-all shadow-lg shadow-red-600/30 cursor-pointer"
              >
                <ArrowUp className="w-5 h-5" />
              </button>
            ) : null}

            {/* Exit Voice Mode */}
            <button
              type="button"
              disabled={callState === 'closing'}
              onClick={() => onEndCall()}
              title={t.agent.callBackToChat}
              aria-label={t.agent.callBackToChat}
              className="w-13 h-13 rounded-full bg-white/[0.1] hover:bg-red-600 disabled:opacity-50 text-white flex items-center justify-center transition-colors cursor-pointer"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
