import React, { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { useModalScrollLock } from '../../hooks/useModalScrollLock';

interface ModalShellProps {
  /** Close handler; also wires Escape and the backdrop click. */
  onClose?: () => void;
  ariaLabel?: string;
  labelledBy?: string;
  children: React.ReactNode;
}

/**
 * Single shared modal layer for the whole application.
 *
 * Owns the viewport overlay, themed backdrop, centering (horizontal AND
 * vertical on every breakpoint), four-sided safe padding, stacking above the
 * header/sidebar/bottom nav, body portal, Escape handling and background
 * scroll lock. Each feature keeps its own content/surface as `children`.
 *
 * Do not re-implement the outer layer per modal: pass content only.
 */
export const ModalShell: React.FC<ModalShellProps> = ({
  onClose,
  ariaLabel,
  labelledBy,
  children,
}) => {
  useModalScrollLock(true);

  useEffect(() => {
    if (!onClose) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const content = (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6 pt-[max(1rem,env(safe-area-inset-top))] pb-[max(1rem,env(safe-area-inset-bottom))] overflow-hidden"
      role="dialog"
      aria-modal="true"
      aria-label={ariaLabel}
      aria-labelledby={labelledBy}
    >
      {onClose && (
        <div
          className="absolute inset-0 z-0 odak-modal-overlay"
          onClick={onClose}
          aria-hidden="true"
        />
      )}
      {children}
    </div>
  );

  if (typeof document === 'undefined') return content;
  return createPortal(content, document.body);
};
