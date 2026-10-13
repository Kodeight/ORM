import React from 'react';
import { motion, useReducedMotion } from 'motion/react';

/**
 * Shared entrance-motion primitives (fade-up, staggered).
 * - PageContainer: wrap a page root; staggers direct PageSection children.
 * - PageSection: one logical animation unit (heading, card row, panel...).
 *
 * Entrance replays only when the component remounts (page navigation via
 * keyed views). Filter toggles and minor state updates do not remount,
 * so animations do not replay. Respects prefers-reduced-motion.
 * Opacity/transform only — no layout-triggering animation.
 */

const SPRING = { type: 'spring' as const, stiffness: 210, damping: 26 };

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
        hidden: { opacity: 0, y: reduce ? 0 : 12 },
        visible: reduce
          ? { opacity: 1, y: 0, transition: { duration: 0 } }
          : { opacity: 1, y: 0, transition: SPRING },
      }}
      className={className}
      {...(rest as Record<string, unknown>)}
    >
      {children}
    </motion.div>
  );
};
