import React from 'react';
import { createPortal } from 'react-dom';
import {
  Bot,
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
 * Mobile-only docked bottom navigation bar with rounded paddings (5 items):
 * 1. Dashboard  2. Demandes  3. Centered AI Chatbot (Bot)  4. Plannings  5. Plus (MorePage)
 * Docked flush at bottom-0 across the home-indicator safe area to eliminate PWA bottom gaps.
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
    <nav
      aria-label="Mobile Navigation"
      className="lg:hidden fixed bottom-0 left-0 right-0 z-40 rounded-t-2xl bg-[#0B0B0D]/95 backdrop-blur-md border-t border-white/10 shadow-[0_-8px_30px_rgba(0,0,0,0.45)] px-2 pt-1.5 pb-[max(0.375rem,env(safe-area-inset-bottom))] odak-mobile-capsule"
    >
      <div className="grid grid-cols-5 h-14 items-center gap-1">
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
              className={`flex flex-col items-center justify-center h-full min-h-[44px] px-1.5 py-1 relative rounded-2xl transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-red-500/60 ${
                isActive
                  ? 'bg-red-500/15 text-red-400 font-bold'
                  : 'text-neutral-400 hover:text-neutral-200 hover:bg-white/5'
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

        {/* 3. Centered AI Chatbot Button */}
        <div className="flex items-center justify-center h-full">
          <button
            type="button"
            onClick={onToggleAgent}
            aria-label={t.nav.aiAssistant}
            aria-pressed={isAgentOpen}
            className={`w-11 h-11 rounded-full flex items-center justify-center transition-transform active:scale-95 shadow-lg ring-2 ring-white/15 focus:outline-none focus-visible:ring-2 focus-visible:ring-red-500 odak-mobile-ai-btn ${
              isAgentOpen
                ? 'bg-white text-red-600'
                : 'bg-red-600 hover:bg-red-500 text-white'
            }`}
          >
            <Bot className="w-5 h-5" />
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
          className={`flex flex-col items-center justify-center h-full min-h-[44px] px-1.5 py-1 rounded-2xl transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-red-500/60 ${
            timetableActive
              ? 'bg-red-500/15 text-red-400 font-bold'
              : 'text-neutral-400 hover:text-neutral-200 hover:bg-white/5'
          }`}
        >
          <TimetableIcon className="w-[18px] h-[18px]" />
          <span className="text-[10px] mt-0.5 truncate max-w-[54px]">{timetableTab.label}</span>
        </a>

        {/* 5. Plus (Restored MorePage Navigation & LayoutGrid Icon) */}
        <a
          href={pathForSection('more')}
          onClick={(e) => {
            e.preventDefault();
            if (isAgentOpen) onToggleAgent();
            onSelectSection('more');
          }}
          aria-current={moreActive ? 'page' : undefined}
          aria-label={t.nav.more}
          className={`flex flex-col items-center justify-center h-full min-h-[44px] px-1.5 py-1 relative rounded-2xl transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-red-500/60 ${
            moreActive
              ? 'bg-red-500/15 text-red-400 font-bold'
              : 'text-neutral-400 hover:text-neutral-200 hover:bg-white/5'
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
          <span className="text-[10px] mt-0.5 truncate max-w-[54px]">{t.nav.more}</span>
        </a>
      </div>
    </nav>
  );

  if (typeof document !== 'undefined') {
    return createPortal(navContent, document.body);
  }
  return navContent;
};
