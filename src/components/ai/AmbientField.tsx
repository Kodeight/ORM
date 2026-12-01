import React from 'react';

export type AmbientState =
  | 'welcome'
  | 'chat'
  | 'listening'
  | 'user-speaking'
  | 'thinking'
  | 'speaking'
  | 'muted'
  | 'ending';

interface AmbientFieldProps {
  state: AmbientState;
  micLevel?: number;
  outputLevel?: number;
  className?: string;
}

/**
 * Reusable fluid deep-navy / ORM-crimson / electric-blue atmospheric background.
 * Adapts smoothly across welcome, reading-focused chat, and live voice interaction states.
 */
export const AmbientField: React.FC<AmbientFieldProps> = ({
  state,
  micLevel = 0,
  outputLevel = 0,
  className = '',
}) => {
  const safeMic = Math.min(1, Math.max(0, Number.isFinite(micLevel) ? micLevel : 0));
  const safeOut = Math.min(1, Math.max(0, Number.isFinite(outputLevel) ? outputLevel : 0));

  const energy =
    state === 'speaking'
      ? Math.max(0.25, safeOut)
      : state === 'user-speaking'
      ? Math.max(0.25, safeMic)
      : state === 'listening'
      ? Math.max(0.12, safeMic * 0.6)
      : state === 'thinking'
      ? 0.35
      : state === 'welcome'
      ? 0.24
      : state === 'muted' || state === 'ending'
      ? 0.04
      : 0.1;

  const isChatReading = state === 'chat';
  const isMutedOrEnding = state === 'muted' || state === 'ending';

  const blueScale = 1 + energy * 0.22;
  const crimsonScale = 1 + (state === 'speaking' || state === 'user-speaking' ? energy * 0.28 : energy * 0.12);

  const blueOpacity = isChatReading
    ? 0.24
    : isMutedOrEnding
    ? 0.16
    : state === 'listening' || state === 'thinking'
    ? 0.62 + energy * 0.22
    : 0.48 + energy * 0.24;

  const crimsonOpacity = isChatReading
    ? 0.16
    : isMutedOrEnding
    ? 0.1
    : state === 'speaking' || state === 'user-speaking'
    ? 0.56 + energy * 0.3
    : state === 'welcome'
    ? 0.36
    : 0.26 + energy * 0.18;

  return (
    <div
      aria-hidden="true"
      className={`pointer-events-none absolute inset-0 overflow-hidden select-none ${className}`}
    >
      {/* Deep midnight navy atmospheric base */}
      <div
        className="absolute inset-0 transition-opacity duration-500"
        style={{
          background:
            'radial-gradient(120% 90% at 50% 0%, #09132B 0%, #050914 55%, #040710 100%)',
        }}
      />

      {/* Sweeping electric blue & cyan fluid ribbon layer */}
      <div
        className="absolute -inset-x-1/4 -top-1/3 h-[92%] orm-ambient-layer-a transition-all duration-500 ease-out"
        style={{
          opacity: blueOpacity,
          transform: `scale(${blueScale.toFixed(3)})`,
          background:
            'radial-gradient(ellipse 68% 58% at 62% 28%, rgba(37, 99, 235, 0.42) 0%, rgba(14, 165, 233, 0.22) 38%, rgba(5, 9, 20, 0) 76%)',
          filter: 'blur(42px)',
        }}
      />

      {/* Fluid ORM red-crimson counter-flow layer */}
      <div
        className="absolute -inset-x-1/4 -bottom-1/4 h-[85%] orm-ambient-layer-b transition-all duration-500 ease-out"
        style={{
          opacity: crimsonOpacity,
          transform: `scale(${crimsonScale.toFixed(3)})`,
          background:
            'radial-gradient(ellipse 65% 55% at 32% 72%, rgba(220, 38, 38, 0.44) 0%, rgba(185, 28, 28, 0.2) 42%, rgba(5, 9, 20, 0) 78%)',
          filter: 'blur(46px)',
        }}
      />

      {/* Subtle horizon luminous mist blending red & blue near bottom composer */}
      <div
        className="absolute inset-x-0 bottom-0 h-40 transition-opacity duration-500"
        style={{
          opacity: isChatReading ? 0.28 : 0.55,
          background:
            'linear-gradient(to top, rgba(5, 9, 20, 0.92) 0%, rgba(9, 17, 38, 0.35) 55%, rgba(5, 9, 20, 0) 100%)',
        }}
      />
    </div>
  );
};
