import React, { useId } from 'react';
import { createPortal } from 'react-dom';
import {
  CalendarCheck2,
  Inbox,
  LayoutDashboard,
  LayoutGrid,
} from 'lucide-react';
import { NavSection } from './Sidebar';
import { useLanguage } from '../../i18n/LanguageContext';
import { pathForSection } from '../../services/routing';

interface MobileNavProps {
  currentSection: NavSection;
  onSelectSection: (section: NavSection) => void;
  pendingRequestsCount: number;
  exceptionsCount: number;
  isAgentOpen: boolean;
  onToggleAgent: () => void;
}

const PRIMARY_ROUTE_IDS = new Set<NavSection>(['dashboard', 'requests', 'timetable']);

/**
 * Mobile-only floating rounded capsule bottom navigation (5 icon-only items):
 * 1. Dashboard  2. Demandes  3. Centered AI Chatbot (chatbot.png)  4. Plannings  5. Plus (MorePage)
 * Preserves exact positioning, spacing, safe-area/PWA behavior, routes, and order
 * with centered red icons and an integrated curved red active-item arch.
 */
export const MobileNav: React.FC<MobileNavProps> = ({
  currentSection,
  onSelectSection,
  pendingRequestsCount,
  exceptionsCount,
  isAgentOpen,
  onToggleAgent,
}) => {
  const { t } = useLanguage();
  const svgUid = useId().replace(/:/g, '');
  const fillGradId = `orm-nav-arch-fill-${svgUid}`;
  const strokeGradId = `orm-nav-arch-stroke-${svgUid}`;

  const leftTabs: { id: NavSection; label: string; icon: React.ElementType; badge?: number }[] = [
    { id: 'dashboard', label: t.nav.dashboard, icon: LayoutDashboard },
    { id: 'requests', label: t.nav.requests, icon: Inbox, badge: pendingRequestsCount },
  ];

  const timetableTab: { id: NavSection; label: string; icon: React.ElementType } = {
    id: 'timetable',
    label: t.nav.timetable,
    icon: CalendarCheck2,
  };

  const moreActive = !isAgentOpen && (currentSection === 'more' || !PRIMARY_ROUTE_IDS.has(currentSection));
  const TimetableIcon = timetableTab.icon;
  const timetableActive = currentSection === 'timetable' && !isAgentOpen;

  // Map active state to one of the 5 grid columns (0..4) for the sliding arch indicator
  const activeIndex = isAgentOpen
    ? 2
    : currentSection === 'dashboard'
      ? 0
      : currentSection === 'requests'
        ? 1
        : currentSection === 'timetable'
          ? 3
          : 4;

  // 11-slot wide curve track (220% of grid width), arch centered at x=550 (slot 5.5).
  // Shifting by (-5 + activeIndex) / 11 * 100% aligns x=550 directly with slot activeIndex.
  const trackShiftPct = ((-5 + activeIndex) / 11) * 100;

  const archCurvePath =
    'M -80 52.5 L 502 52.5 C 507.5 52.5, 509.5 48.2, 511 41 L 516 17 C 518.7 4, 524 4, 532 4 L 568 4 C 576 4, 581.3 4, 584 17 L 589 41 C 590.5 48.2, 592.5 52.5, 598 52.5 L 1180 52.5';
  const archFillPath =
    'M 502 52.5 C 507.5 52.5, 509.5 48.2, 511 41 L 516 17 C 518.7 4, 524 4, 532 4 L 568 4 C 576 4, 581.3 4, 584 17 L 589 41 C 590.5 48.2, 592.5 52.5, 598 52.5 Z';

  const navContent = (
    <>
      {/* Subtle non-interactive gradient behind the bottom navbar */}
      <div
        aria-hidden="true"
        className="lg:hidden pointer-events-none fixed inset-x-0 bottom-0 h-20 z-30 odak-mobile-nav-gradient"
      />

      {/* Floating Rounded Capsule Mobile Navbar with centered red icons & curved active arch */}
      <nav
        aria-label="Mobile Navigation"
        className="lg:hidden fixed bottom-2.5 inset-x-3 z-40 rounded-full bg-[#0B0B0D] border border-white/12 shadow-2xl px-1.5 odak-mobile-capsule"
      >
        {/* Clipped curved active-arch layer aligned to the 5-column grid */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 rounded-full overflow-hidden odak-mobile-curve-mask z-0"
        >
          <div className="relative mx-1.5 h-full">
            <div
              className="absolute inset-y-0 left-0 w-[220%] transition-transform duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none will-change-transform"
              style={{ transform: `translate3d(${trackShiftPct}%, 0, 0)` }}
            >
              <svg
                viewBox="0 0 1100 56"
                preserveAspectRatio="none"
                className="w-full h-full overflow-visible"
              >
                <defs>
                  <linearGradient id={fillGradId} x1="0%" y1="0%" x2="0%" y2="100%">
                    <stop offset="0%" stopColor="var(--orm-nav-arch-wash-top, rgba(220, 38, 38, 0.20))" />
                    <stop offset="55%" stopColor="var(--orm-nav-arch-wash-mid, rgba(220, 38, 38, 0.07))" />
                    <stop offset="100%" stopColor="rgba(220, 38, 38, 0)" />
                  </linearGradient>
                  <linearGradient id={strokeGradId} x1="0%" y1="0%" x2="100%" y2="0%">
                    <stop offset="0%" stopColor="var(--orm-nav-line-edge, rgba(220, 38, 38, 0.25))" />
                    <stop offset="43%" stopColor="var(--orm-nav-line-edge, rgba(220, 38, 38, 0.48))" />
                    <stop offset="46%" stopColor="var(--orm-nav-line-crown, rgba(239, 68, 68, 0.90))" />
                    <stop offset="50%" stopColor="var(--orm-nav-line-peak, rgba(248, 113, 113, 0.98))" />
                    <stop offset="54%" stopColor="var(--orm-nav-line-crown, rgba(239, 68, 68, 0.90))" />
                    <stop offset="57%" stopColor="var(--orm-nav-line-edge, rgba(220, 38, 38, 0.48))" />
                    <stop offset="100%" stopColor="var(--orm-nav-line-edge, rgba(220, 38, 38, 0.25))" />
                  </linearGradient>
                </defs>
                <path d={archFillPath} fill={`url(#${fillGradId})`} />
                <path
                  d={archCurvePath}
                  fill="none"
                  stroke={`url(#${strokeGradId})`}
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  vectorEffect="non-scaling-stroke"
                />
              </svg>
            </div>
          </div>
        </div>

        <div className="relative z-10 grid grid-cols-5 h-14 items-center">
          {/* 1. Dashboard & 2. Demandes */}
          {leftTabs.map((tab) => {
            const Icon = tab.icon;
            const isActive = currentSection === tab.id && !isAgentOpen;
            return (
              <a
                key={tab.id}
                href={pathForSection(tab.id)}
                onClick={(e) => {
                  e.preventDefault();
                  if (isAgentOpen) onToggleAgent();
                  onSelectSection(tab.id);
                }}
                aria-label={tab.label}
                aria-current={isActive ? 'page' : undefined}
                className="group flex items-center justify-center h-full min-h-[44px] relative rounded-full transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-500/60 focus-visible:ring-inset"
              >
                <div className="relative flex items-center justify-center">
                  <Icon
                    className={`w-5 h-5 transition-all duration-200 ease-out motion-reduce:transition-none ${
                      isActive
                        ? 'text-red-500 scale-110 drop-shadow-[0_0_8px_rgba(220,38,38,0.55)]'
                        : 'text-red-500/75 group-hover:text-red-500 scale-100'
                    }`}
                  />
                  {tab.badge && tab.badge > 0 ? (
                    <span className="absolute -top-1.5 -right-2.5 bg-red-600 text-white text-[9px] font-bold rounded-full min-w-[16px] h-4 px-1 flex items-center justify-center tabular-nums">
                      {tab.badge}
                    </span>
                  ) : null}
                </div>
              </a>
            );
          })}

          {/* 3. Centered Icon-Only AI Chatbot Button (fits inside h-14 navbar) */}
          <div className="flex items-center justify-center h-full">
            <button
              type="button"
              onClick={onToggleAgent}
              aria-label={t.nav.aiAssistant}
              aria-pressed={isAgentOpen}
              className="w-12 h-12 rounded-full bg-transparent flex items-center justify-center transition-transform duration-200 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-500/70"
            >
              <img
                src="/chatbot.png"
                alt=""
                aria-hidden="true"
                className={`w-11 h-11 object-contain pointer-events-none select-none drop-shadow-[0_2px_6px_rgba(0,0,0,0.45)] transition-transform duration-200 motion-reduce:transition-none ${
                  isAgentOpen ? 'scale-[1.06]' : 'scale-100'
                }`}
              />
            </button>
          </div>

          {/* 4. Plannings */}
          <a
            href={pathForSection(timetableTab.id)}
            onClick={(e) => {
              e.preventDefault();
              if (isAgentOpen) onToggleAgent();
              onSelectSection(timetableTab.id);
            }}
            aria-label={timetableTab.label}
            aria-current={timetableActive ? 'page' : undefined}
            className="group flex items-center justify-center h-full min-h-[44px] rounded-full transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-500/60 focus-visible:ring-inset"
          >
            <TimetableIcon
              className={`w-5 h-5 transition-all duration-200 ease-out motion-reduce:transition-none ${
                timetableActive
                  ? 'text-red-500 scale-110 drop-shadow-[0_0_8px_rgba(220,38,38,0.55)]'
                  : 'text-red-500/75 group-hover:text-red-500 scale-100'
              }`}
            />
          </a>

          {/* 5. Plus (Restored MorePage navigation) */}
          <a
            href={pathForSection('more')}
            onClick={(e) => {
              e.preventDefault();
              if (isAgentOpen) onToggleAgent();
              onSelectSection('more');
            }}
            aria-current={moreActive ? 'page' : undefined}
            aria-label={t.nav.more}
            className="group flex items-center justify-center h-full min-h-[44px] relative rounded-full transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-500/60 focus-visible:ring-inset"
          >
            <div className="relative flex items-center justify-center">
              <LayoutGrid
                className={`w-5 h-5 transition-all duration-200 ease-out motion-reduce:transition-none ${
                  moreActive
                    ? 'text-red-500 scale-110 drop-shadow-[0_0_8px_rgba(220,38,38,0.55)]'
                    : 'text-red-500/75 group-hover:text-red-500 scale-100'
                }`}
              />
              {exceptionsCount > 0 && (
                <span
                  aria-hidden="true"
                  className="absolute -top-1 -right-1.5 w-2 h-2 rounded-full bg-red-500"
                />
              )}
            </div>
          </a>
        </div>
      </nav>
    </>
  );

  if (typeof document !== 'undefined') {
    return createPortal(navContent, document.body);
  }
  return navContent;
};
