import React from 'react';
import { createPortal } from 'react-dom';
import {
  LayoutDashboard,
  Inbox,
  CalendarCheck2,
  Clock,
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
}

/**
 * Mobile bottom navigation. "More" navigates to the dedicated More page
 * (a content section) — it never opens or toggles the desktop sidebar,
 * and shares no state with it.
 */
export const MobileNav: React.FC<MobileNavProps> = ({
  currentSection,
  onSelectSection,
  pendingRequestsCount,
  exceptionsCount,
}) => {
  const { t } = useLanguage();

  // Mobile-only: Plannings (timetable) replaces the exceptions tab. Desktop
  // sidebar and the exceptions page itself are untouched.
  const mainBottomTabs: { id: NavSection; label: string; icon: React.ElementType; badge?: number }[] = [
    { id: 'dashboard', label: t.nav.dashboard, icon: LayoutDashboard },
    { id: 'requests', label: t.nav.requests, icon: Inbox, badge: pendingRequestsCount },
    { id: 'timetable', label: t.nav.timetable, icon: CalendarCheck2 },
    { id: 'slots', label: t.nav.slots, icon: Clock },
  ];

  const moreActive = currentSection === 'more' ||
    !['dashboard', 'requests', 'timetable', 'slots'].includes(currentSection);

  const navContent = (
    <nav
      aria-label="Mobile Navigation"
      className="lg:hidden fixed bottom-0 left-0 right-0 z-40 bg-[#08080A] border-t border-neutral-800 pb-[calc(env(safe-area-inset-bottom)*0.2)]"
    >
      <div className="grid grid-cols-5 h-14 items-center">
        {mainBottomTabs.map((tab) => {
          const Icon = tab.icon;
          const isActive = currentSection === tab.id;
          return (
            <a
              key={tab.id}
              href={pathForSection(tab.id)}
              onClick={(e) => {
                e.preventDefault();
                onSelectSection(tab.id);
              }}
              aria-current={isActive ? 'page' : undefined}
              className={`flex flex-col items-center justify-center h-full min-h-[44px] relative transition-colors ${
                isActive ? 'text-red-500 font-bold' : 'text-neutral-400 hover:text-neutral-200'
              }`}
            >
              <div className="relative">
                <Icon className="w-5 h-5" />
                {tab.badge && tab.badge > 0 ? (
                  <span className="absolute -top-1 -right-2 bg-red-600 text-white text-[9px] font-bold rounded-full w-4 h-4 flex items-center justify-center">
                    {tab.badge}
                  </span>
                ) : null}
              </div>
              <span className="text-[10px] mt-1 truncate max-w-[58px]">{tab.label}</span>
            </a>
          );
        })}

        {/* More → dedicated page, never the desktop sidebar */}
        <a
          href={pathForSection('more')}
          onClick={(e) => {
            e.preventDefault();
            onSelectSection('more');
          }}
          aria-current={moreActive ? 'page' : undefined}
          aria-label={t.nav.more}
          className={`flex flex-col items-center justify-center h-full min-h-[44px] transition-colors ${
            moreActive ? 'text-red-500 font-bold' : 'text-neutral-400 hover:text-neutral-200'
          }`}
        >
          <LayoutGrid className="w-5 h-5" />
          <span className="text-[10px] mt-1">{t.nav.more}</span>
        </a>
      </div>
    </nav>
  );

  if (typeof document !== 'undefined') {
    return createPortal(navContent, document.body);
  }
  return navContent;
};
