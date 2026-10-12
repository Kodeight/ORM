import React from 'react';

interface LogoProps {
  /** Image source — defaults to the ODAK Akademie logo. */
  src?: string;
  alt?: string;
  /** Sizing classes for the img (e.g. "h-12 w-auto max-w-[200px]"). */
  className?: string;
  /** Extra classes for the wrap (e.g. margins). */
  wrapClassName?: string;
  /** Local halo for black-on-black backgrounds. Off on light surfaces. */
  glow?: boolean;
}

/**
 * Shared ODAK logo with one consistent contained-glow treatment.
 * The halo scales proportionally with the rendered logo (percent-based),
 * fades to transparent inside its own box, and sits behind the artwork.
 */
export const Logo: React.FC<LogoProps> = ({
  src = '/logo.png',
  alt = 'ODAK AKADEMIE',
  className = 'h-12 w-auto max-w-[200px]',
  wrapClassName = '',
  glow = true,
}) => {
  return (
    <span className={`odak-logo-wrap ${wrapClassName}`}>
      {glow && <span className="odak-logo-glow" aria-hidden="true" />}
      <img src={src} alt={alt} className={`odak-logo ${className}`} />
    </span>
  );
};
