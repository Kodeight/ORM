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
 * Mobile-only rounded capsule bottom navigation (5 items):
 * 1. Dashboard  2. Demandes  3. Centered AI Chatbot (chatbot.png)  4. Plannings  5. Plus (MorePage)
 * Keeps the rounded capsule and larger centered chatbot button while restoring
 * direct MorePage navigation for the Plus/More button with minimal bottom gap.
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
        className="lg:hidden pointer-events-none fixed inset-x-0 bottom-0 h-20 z-30 odak-mobile-nav-gradient"
      />

      {/* Rounded Capsule Mobile Navbar with minimal bottom offset */}
      <nav
        aria-label="Mobile Navigation"
        className="lg:hidden fixed bottom-2.5 inset-x-3 z-40 rounded-full bg-[#0B0B0D] border border-white/12 shadow-2xl px-1.5 odak-mobile-capsule"
      >
        <div className="grid grid-cols-5 h-14 items-center">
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
                aria-current={isActive ? 'page' : undefined}
                className={`flex flex-col items-center justify-center h-full min-h-[44px] relative rounded-full transition-colors ${
                  isActive ? 'text-red-500 font-bold' : 'text-neutral-400 hover:text-neutral-200'
                }`}
              >
                <div className="relative">
                  <Icon className="w-[18px] h-[18px]" />
                  {tab.badge && tab.badge > 0 ? (
                    <span className="absolute -top-1.5 -right-2.5 bg-red-600 text-white text-[9px] font-bold rounded-full min-w-[16px] h-4 px-1 flex items-center justify-center">
                      {tab.badge}
                    </span>
                  ) : null}
                </div>
                <span className="text-[10px] mt-0.5 truncate max-w-[54px]">{tab.label}</span>
              </a>
            );
          })}

          {/* 3. Centered Prominent Circular AI Chatbot Button */}
          <div className="flex items-center justify-center h-full">
            <button
              type="button"
              onClick={onToggleAgent}
              aria-label={t.nav.aiAssistant}
              aria-pressed={isAgentOpen}
              className={`w-12 h-12 rounded-full flex items-center justify-center transition-[transform,background-color] active:scale-95 shadow-lg ring-4 ring-[#08080A] odak-mobile-ai-btn ${
                isAgentOpen
                  ? 'bg-white text-red-600'
                  : 'bg-[#7F1D1D] hover:bg-[#450A0A] active:bg-[#450A0A] text-white odak-ai-trigger'
              }`}
            >
              <img
                src="/chatbot.png"
                alt=""
                aria-hidden="true"
                className="w-8 h-8 object-contain pointer-events-none select-none drop-shadow-[0_2px_4px_rgba(0,0,0,0.45)]"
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
            aria-current={timetableActive ? 'page' : undefined}
            className={`flex flex-col items-center justify-center h-full min-h-[44px] rounded-full transition-colors ${
              timetableActive ? 'text-red-500 font-bold' : 'text-neutral-400 hover:text-neutral-200'
            }`}
          >
            <TimetableIcon className="w-[18px] h-[18px]" />
            <span className="text-[10px] mt-0.5 truncate max-w-[54px]">{timetableTab.label}</span>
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
            className={`flex flex-col items-center justify-center h-full min-h-[44px] relative rounded-full transition-colors ${
              moreActive ? 'text-red-500 font-bold' : 'text-neutral-400 hover:text-neutral-200'
            }`}
          >
            <div className="relative">
              <LayoutGrid className="w-[18px] h-[18px]" />
              {exceptionsCount > 0 && (
                <span
                  aria-hidden="true"
                  className="absolute -top-1 -right-1.5 w-2 h-2 rounded-full bg-red-500"
                />
              )}
            </div>
            <span className="text-[10px] mt-0.5">{t.nav.more}</span>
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
