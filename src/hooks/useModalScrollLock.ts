import { useEffect } from 'react';

/**
 * Shared modal background-scroll lock.
 *
 * While at least one modal is active the page behind it is frozen (body and
 * documentElement overflow hidden, scrollbar gap compensated) and the prior
 * scroll position is restored on the last modal's close. A reference count
 * makes nested/stacked modals safe: the *first* lock captures the state and
 * the *last* unlock restores it, so an inner modal closing never re-enables
 * background scrolling prematurely.
 *
 * The modal's own scroll area must also carry `overscroll-contain` (via the
 * `odak-modal-scroll` class) so touch/wheel scroll never chains to the page
 * behind it on iOS.
 */
let lockCount = 0;
let savedScrollY = 0;
let savedBodyOverflow = '';
let savedBodyPaddingRight = '';
let savedHtmlOverflow = '';

export function useModalScrollLock(active: boolean): void {
  useEffect(() => {
    if (!active || typeof document === 'undefined') return;

    if (lockCount === 0) {
      const body = document.body;
      const html = document.documentElement;
      savedScrollY = window.scrollY || window.pageYOffset || 0;
      savedBodyOverflow = body.style.overflow;
      savedBodyPaddingRight = body.style.paddingRight;
      savedHtmlOverflow = html.style.overflow;
      const scrollbar = window.innerWidth - html.clientWidth;
      body.style.overflow = 'hidden';
      html.style.overflow = 'hidden';
      if (scrollbar > 0) body.style.paddingRight = `${scrollbar}px`;
    }
    lockCount += 1;

    return () => {
      lockCount = Math.max(0, lockCount - 1);
      if (lockCount === 0) {
        document.body.style.overflow = savedBodyOverflow;
        document.body.style.paddingRight = savedBodyPaddingRight;
        document.documentElement.style.overflow = savedHtmlOverflow;
        // Restore the exact pre-modal scroll position (overflow:hidden may
        // have reset it on some browsers).
        window.scrollTo(0, savedScrollY);
      }
    };
  }, [active]);
}
