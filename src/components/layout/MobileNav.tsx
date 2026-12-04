import React from 'react';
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
 * Clean subtle neutral border, active icon in red (text-red-500), inactive icons in white
 * (or dark slate in light mode via CSS). Desktop navigation remains untouched.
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

  const navContent = (
    <>
      {/* Subtle non-interactive gradient behind the bottom navbar */}
      <div
        aria-hidden="true"
        className="lg:hidden pointer-events-none fixed inset-x-0 bottom-0 h-16 z-30 odak-mobile-nav-gradient"
      />

      {/* Floating Rounded Capsule Mobile Navbar with neutral hairline border */}
      <nav
        aria-label="Mobile Navigation"
        className="lg:hidden fixed bottom-2.5 inset-x-3 z-40 rounded-full bg-[#0B0B0D] border border-white/[0.08] shadow-2xl px-1.5 odak-mobile-capsule"
      >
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
                        ? 'text-red-500 scale-110'
                        : 'text-white odak-mobile-nav-icon-idle group-hover:text-red-500 scale-100'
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
                  ? 'text-red-500 scale-110'
                  : 'text-white odak-mobile-nav-icon-idle group-hover:text-red-500 scale-100'
              }`}
            />
          </a>

          {/* 5. Plus (MorePage navigation) */}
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
                    ? 'text-red-500 scale-110'
                    : 'text-white odak-mobile-nav-icon-idle group-hover:text-red-500 scale-100'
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
