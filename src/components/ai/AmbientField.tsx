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
 * Fluid ORM-brand atmospheric gradient field (red / crimson / warm orange / amber).
 * Concentrated in the upper viewport and fading cleanly into the exact shell
 * background (--orm-bg) so the lower composer and PWA safe-area stay unified.
 *
 * Audio-driven scale lives on outer wrappers while inner layers run CSS keyframe
 * animations uninterrupted (zero inline transform override).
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
      ? Math.max(0.24, safeOut)
      : state === 'user-speaking'
      ? Math.max(0.24, safeMic)
      : state === 'listening'
      ? Math.max(0.1, safeMic * 0.65)
      : state === 'thinking'
      ? 0.32
      : state === 'welcome'
      ? 0.22
      : state === 'muted' || state === 'ending'
      ? 0.03
      : 0.08;

  const isChatReading = state === 'chat';
  const isMutedOrEnding = state === 'muted' || state === 'ending';

  const redScale = 1 + energy * 0.18;
  const orangeScale =
    1 + (state === 'speaking' || state === 'user-speaking' ? energy * 0.22 : energy * 0.12);
  const amberScale = 1 + energy * 0.14;

  const redOpacity = isChatReading
    ? 0.28
    : isMutedOrEnding
    ? 0.16
    : state === 'speaking' || state === 'user-speaking'
    ? 0.72 + energy * 0.2
    : state === 'welcome'
    ? 0.62
    : 0.56 + energy * 0.2;

  const orangeOpacity = isChatReading
    ? 0.2
    : isMutedOrEnding
    ? 0.1
    : state === 'speaking' || state === 'thinking'
    ? 0.64 + energy * 0.22
    : state === 'welcome'
    ? 0.52
    : 0.44 + energy * 0.22;

  const amberOpacity = isChatReading
    ? 0.14
    : isMutedOrEnding
    ? 0.08
    : state === 'thinking' || state === 'speaking'
    ? 0.48 + energy * 0.22
    : 0.34 + energy * 0.16;

  return (
    <div
      aria-hidden="true"
      className={`pointer-events-none absolute inset-0 overflow-hidden select-none ${className}`}
      style={{ backgroundColor: 'var(--orm-bg, #08080a)' }}
    >
      {/* Upper fluid atmospheric field — fades smoothly before reaching composer/safe-area */}
      <div
        className="orm-ambient-gradients absolute inset-x-0 top-0 h-[62%] overflow-hidden"
        style={{
          WebkitMaskImage:
            'linear-gradient(to bottom, rgba(0,0,0,1) 0%, rgba(0,0,0,0.88) 44%, rgba(0,0,0,0.34) 76%, rgba(0,0,0,0) 100%)',
          maskImage:
            'linear-gradient(to bottom, rgba(0,0,0,1) 0%, rgba(0,0,0,0.88) 44%, rgba(0,0,0,0.34) 76%, rgba(0,0,0,0) 100%)',
        }}
      >
        {/* Ribbon A: Primary ORM Crimson / Scarlet flow */}
        <div
          className="absolute -inset-x-1/4 -top-1/3 h-[125%] transition-all duration-500 ease-out"
          style={{
            opacity: redOpacity,
            transform: `scale(${redScale.toFixed(3)})`,
          }}
        >
          <div
            className="w-full h-full orm-ambient-layer-a"
            style={{
              background:
                'radial-gradient(ellipse 68% 62% at 28% 36%, rgba(220, 38, 38, 0.58) 0%, rgba(185, 28, 28, 0.30) 42%, rgba(220, 38, 38, 0) 76%)',
              filter: 'blur(42px)',
            }}
          />
        </div>

        {/* Ribbon B: Warm Burnt-Orange counter-current */}
        <div
          className="absolute -inset-x-1/4 -top-1/4 h-[118%] transition-all duration-500 ease-out"
          style={{
            opacity: orangeOpacity,
            transform: `scale(${orangeScale.toFixed(3)})`,
          }}
        >
          <div
            className="w-full h-full orm-ambient-layer-b"
            style={{
              background:
                'radial-gradient(ellipse 62% 56% at 72% 32%, rgba(234, 88, 12, 0.50) 0%, rgba(220, 38, 38, 0.24) 44%, rgba(234, 88, 12, 0) 76%)',
              filter: 'blur(44px)',
            }}
          />
        </div>

        {/* Ribbon C: Soft Amber / Coral upper crest shimmer */}
        <div
          className="absolute inset-x-0 -top-1/4 h-[105%] transition-all duration-500 ease-out"
          style={{
            opacity: amberOpacity,
            transform: `scale(${amberScale.toFixed(3)})`,
          }}
        >
          <div
            className="w-full h-full orm-ambient-layer-c"
            style={{
              background:
                'radial-gradient(ellipse 52% 48% at 50% 24%, rgba(245, 158, 11, 0.34) 0%, rgba(239, 68, 68, 0.18) 46%, rgba(245, 158, 11, 0) 78%)',
              filter: 'blur(38px)',
            }}
          />
        </div>
      </div>
    </div>
  );
};
