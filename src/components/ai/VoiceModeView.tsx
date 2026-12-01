import React from 'react';
import {
  CheckCircle2,
  Clock,
  Loader2,
  Mic,
  MicOff,
  Phone,
  PhoneOff,
  X,
  XCircle,
} from 'lucide-react';
import { AmbientField, AmbientState } from './AmbientField';
import { useLanguage } from '../../i18n/LanguageContext';

export type VoiceCallState =
  | 'idle'
  | 'connecting'
  | 'listening'
  | 'thinking'
  | 'speaking'
  | 'muted'
  | 'error';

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

/**
 * Immersive full-focus fluid ambient voice interaction mode.
 * Features curved energy ribbons, harmonic audio-reactive filaments,
 * zero cartoon/robot motifs, and clean mute + hangup controls.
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

  const isUserActivelySpeaking = callState === 'listening' && !callMuted && callMicLevel > 0.045;
  const activeLevel =
    callState === 'speaking'
      ? Math.max(0.18, callOutputLevel)
      : callMuted || callState === 'error'
      ? 0
      : callState === 'thinking' || callState === 'connecting'
      ? 0.22
      : Math.max(0.06, callMicLevel);

  const ambientState: AmbientState =
    callState === 'speaking'
      ? 'speaking'
      : callState === 'thinking' || callState === 'connecting'
      ? 'thinking'
      : callState === 'muted'
      ? 'muted'
      : callState === 'error'
      ? 'ending'
      : isUserActivelySpeaking
      ? 'user-speaking'
      : 'listening';

  const statusText =
    callState === 'connecting'
      ? t.agent.callConnecting
      : callState === 'thinking'
      ? t.agent.thinkingVoice
      : callState === 'speaking'
      ? t.agent.speakingVoice
      : callState === 'muted'
      ? t.agent.mutedVoice
      : isUserActivelySpeaking
      ? t.agent.userSpeaking
      : t.agent.callListening;

  const ribbonScale = 1 + Math.min(0.32, activeLevel * 0.42);
  const innerPulseScale = 1 + Math.min(0.24, activeLevel * 0.34);

  return (
    <div className="relative flex-1 min-h-0 flex flex-col justify-between overflow-hidden text-white">
      <AmbientField state={ambientState} micLevel={callMicLevel} outputLevel={callOutputLevel} />

      {/* Minimal Top Bar */}
      <div className="relative z-10 flex items-center justify-between px-4 pt-3 pb-2 shrink-0">
        <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full border border-white/15 bg-white/[0.06] backdrop-blur-md text-[11px] font-medium text-slate-200">
          <span
            className={`w-2 h-2 rounded-full ${
              callState === 'error'
                ? 'bg-red-500'
                : callState === 'connecting' || callState === 'thinking'
                ? 'bg-sky-400 animate-pulse'
                : callState === 'speaking'
                ? 'bg-red-400 animate-pulse'
                : callState === 'muted'
                ? 'bg-slate-500'
                : 'bg-sky-400'
            }`}
          />
          <span>{t.agent.voiceChatLabel}</span>
          {callState !== 'connecting' && callState !== 'error' && (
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

      {/* Center Abstract Ambient Wave Visual & Transcript */}
      <div className="relative z-10 flex-1 min-h-0 flex flex-col items-center justify-center px-5 py-4 gap-5">
        {/* Abstract futuristic ribbon aura */}
        <div className="relative flex items-center justify-center w-52 h-52 select-none">
          {/* Outer diffused chromatic halo */}
          <div
            className="absolute inset-2 rounded-full transition-transform duration-150 ease-out"
            style={{
              transform: `scale(${ribbonScale.toFixed(3)})`,
              background:
                callState === 'speaking'
                  ? 'radial-gradient(circle, rgba(220,38,38,0.38) 0%, rgba(37,99,235,0.22) 55%, rgba(5,9,20,0) 76%)'
                  : callState === 'muted' || callState === 'error'
                  ? 'radial-gradient(circle, rgba(148,163,184,0.14) 0%, rgba(5,9,20,0) 72%)'
                  : 'radial-gradient(circle, rgba(14,165,233,0.34) 0%, rgba(220,38,38,0.22) 56%, rgba(5,9,20,0) 76%)',
              filter: 'blur(20px)',
            }}
          />

          {/* Rotating distorted fluid wave ribbon A */}
          <div
            className="absolute inset-4 rounded-[46%_54%_52%_48%/48%_44%_56%_52%] border border-sky-400/35 orm-voice-ribbon-a transition-transform duration-150"
            style={{
              transform: `scale(${(1 + activeLevel * 0.28).toFixed(3)})`,
              background:
                'conic-gradient(from 40deg, rgba(14,165,233,0.26), rgba(37,99,235,0.08), rgba(220,38,38,0.32), rgba(14,165,233,0.26))',
              boxShadow: '0 0 36px rgba(14, 165, 233, 0.22)',
            }}
          />

          {/* Counter-rotating crimson/cobalt ribbon B */}
          <div
            className="absolute inset-7 rounded-[54%_46%_45%_55%/52%_58%_42%_48%] border border-red-400/40 orm-voice-ribbon-b transition-transform duration-150"
            style={{
              transform: `scale(${innerPulseScale.toFixed(3)})`,
              background:
                'conic-gradient(from 210deg, rgba(220,38,38,0.34), rgba(14,165,233,0.16), rgba(37,99,235,0.24), rgba(220,38,38,0.34))',
              boxShadow: 'inset 0 0 28px rgba(220, 38, 38, 0.24)',
            }}
          />

          {/* Central glass harmonic lens */}
          <div
            className="relative w-24 h-24 rounded-full border border-white/25 backdrop-blur-xl flex items-center justify-center transition-transform duration-150 shadow-2xl"
            style={{
              transform: `scale(${(1 + activeLevel * 0.14).toFixed(3)})`,
              background:
                'radial-gradient(circle at 35% 30%, rgba(255,255,255,0.16) 0%, rgba(15,23,42,0.72) 60%, rgba(5,9,20,0.92) 100%)',
            }}
          >
            {callState === 'connecting' || callState === 'thinking' ? (
              <Loader2 className="w-7 h-7 text-sky-300 animate-spin" />
            ) : callState === 'muted' ? (
              <MicOff className="w-7 h-7 text-slate-300" />
            ) : callState === 'error' ? (
              <XCircle className="w-7 h-7 text-red-400" />
            ) : (
              <div className="flex items-center gap-1 h-7" aria-hidden="true">
                {[0.55, 0.95, 1.25, 0.9, 0.55].map((mult, i) => {
                  const barH = Math.max(
                    6,
                    Math.min(28, 7 + activeLevel * 28 * mult * (callState === 'speaking' ? 1.15 : 1))
                  );
                  return (
                    <span
                      key={i}
                      className={`w-1 rounded-full transition-all duration-100 ${
                        callState === 'speaking'
                          ? 'bg-gradient-to-t from-red-500 to-sky-300'
                          : isUserActivelySpeaking
                          ? 'bg-gradient-to-t from-sky-400 to-red-400'
                          : 'bg-sky-300/80'
                      }`}
                      style={{ height: `${barH.toFixed(1)}px` }}
                    />
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {/* Status label & active ORM tool readout */}
        <div className="text-center space-y-2 max-w-xs">
          <div className="text-sm font-medium tracking-tight text-white">
            {callState === 'error' ? (
              <span className="text-red-300 text-xs leading-relaxed">
                {callError || t.agent.callConnectionError}
              </span>
            ) : (
              statusText
            )}
          </div>

          {callActiveTool && callState !== 'error' && (
            <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full border border-white/15 bg-white/[0.06] backdrop-blur-md text-[11px] text-slate-200">
              {callActiveTool.status === 'running' ? (
                <Clock className="w-3 h-3 text-sky-300 animate-spin" />
              ) : callActiveTool.status === 'error' ? (
                <XCircle className="w-3 h-3 text-red-400" />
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
                    <span className="font-semibold text-sky-300 mr-1.5">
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

      {/* Bottom Controls: Mute/Unmute & End Call */}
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
              disabled={callState === 'connecting'}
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
              onClick={() => onEndCall(t.agent.callEndedNotice)}
              title={t.agent.callHangupBtn}
              aria-label={t.agent.callHangupBtn}
              className="w-14 h-14 rounded-full bg-red-600 hover:bg-red-500 text-white shadow-xl shadow-red-600/30 flex items-center justify-center transition-transform active:scale-95"
            >
              <PhoneOff className="w-6 h-6" />
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
