import React from 'react';
import { motion, useReducedMotion } from 'motion/react';

/**
 * Shared entrance-motion primitives (fade, staggered).
 * - PageContainer: wrap a page root; staggers direct PageSection children.
 * - PageSection: one logical animation unit (heading, card row, panel...).
 *
 * Entrance replays only when the component remounts (page navigation via
 * keyed views). Filter toggles and minor state updates do not remount,
 * so animations do not replay. Respects prefers-reduced-motion.
 * Opacity only — no transform offsets, so pages never slide in with a
 * visible gap above the content and no layout jump occurs.
 */

const EASE: [number, number, number, number] = [0.32, 0.72, 0, 1];

export const PageContainer: React.FC<{ children: React.ReactNode; className?: string }> = ({
  children,
  className,
}) => {
  const reduce = useReducedMotion();
  return (
    <motion.div
      initial="hidden"
      animate="visible"
      variants={{
        hidden: {},
        visible: { transition: { staggerChildren: reduce ? 0 : 0.06 } },
      }}
      className={className}
    >
      {children}
    </motion.div>
  );
};

export const PageSection: React.FC<{
  children: React.ReactNode;
  className?: string;
  [key: string]: unknown;
}> = ({ children, className, ...rest }) => {
  const reduce = useReducedMotion();
  return (
    <motion.div
      variants={{
        hidden: { opacity: 0 },
        visible: {
          opacity: 1,
          transition: { duration: reduce ? 0 : 0.3, ease: EASE },
        },
      }}
      className={className}
      {...(rest as Record<string, unknown>)}
    >
      {children}
    </motion.div>
  );
};
