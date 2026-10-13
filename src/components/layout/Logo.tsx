import React from 'react';

interface LogoProps {
  /** Image source — defaults to the ODAK logo. */
  src?: string;
  alt?: string;
  /** Sizing classes for the img (e.g. "h-10 w-auto"). */
  className?: string;
  /** Extra classes for the wrap (e.g. margins). */
  wrapClassName?: string;
}

/**
 * Shared ODAK logo: centered artwork, no glow, no shadow, no decoration.
 */
export const Logo: React.FC<LogoProps> = ({
  src = '/logo.webp',
  alt = 'ODAK',
  className = 'h-10 w-auto',
  wrapClassName = '',
}) => {
  return (
    <span className={`odak-logo-wrap ${wrapClassName}`}>
      <img src={src} alt={alt} className={`odak-logo ${className}`} />
    </span>
  );
};
