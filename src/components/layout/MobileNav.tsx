import React, { useState } from 'react';
import {
  LayoutDashboard,
  Inbox,
  AlertTriangle,
  Clock,
  Menu,
  X,
  CalendarDays,
  CalendarCheck2,
  Users,
  GraduationCap,
  FileSpreadsheet,
  Settings,
  LogOut,
  UserCheck,
} from 'lucide-react';
import { NavSection } from './Sidebar';
import { SchoolSession } from '../../types';
import { useLanguage } from '../../i18n/LanguageContext';
import { AuthenticatedUser } from '../../server/auth';

interface MobileNavProps {
  currentSection: NavSection;
  onSelectSection: (section: NavSection) => void;
  pendingRequestsCount: number;
  exceptionsCount: number;
  activeSession: SchoolSession | undefined;
  currentUser: AuthenticatedUser | null;
  onLogout: () => void;
}

export const MobileNav: React.FC<MobileNavProps> = ({
  currentSection,
  onSelectSection,
  pendingRequestsCount,
  exceptionsCount,
  activeSession,
  currentUser,
  onLogout,
}) => {
  const { t } = useLanguage();
  const [drawerOpen, setDrawerOpen] = useState(false);

  const mainBottomTabs: { id: NavSection; label: string; icon: React.ElementType; badge?: number }[] = [
    { id: 'dashboard', label: t.nav.dashboard, icon: LayoutDashboard },
    { id: 'requests', label: t.nav.requests, icon: Inbox, badge: pendingRequestsCount },
    { id: 'exceptions', label: t.nav.exceptions, icon: AlertTriangle, badge: exceptionsCount },
    { id: 'slots', label: t.nav.slots, icon: Clock },
  ];

  const handleTabClick = (section: NavSection) => {
    onSelectSection(section);
    setDrawerOpen(false);
  };

  return (
    <>
      {/* Mobile Bottom Navigation Bar (height >= 56px, touch targets >= 44px) */}
      <nav
        aria-label="Mobile Navigation"
        className="lg:hidden fixed bottom-0 left-0 right-0 z-40 bg-neutral-950/95 border-t border-neutral-800 backdrop-blur-md pb-[env(safe-area-inset-bottom)]"
      >
        <div className="grid grid-cols-5 h-14 items-center">
          {mainBottomTabs.map((tab) => {
            const Icon = tab.icon;
            const isActive = currentSection === tab.id;
            return (
              <button
                key={tab.id}
                onClick={() => handleTabClick(tab.id)}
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
              </button>
            );
          })}

          {/* Menu Drawer Toggle */}
          <button
            onClick={() => setDrawerOpen(true)}
            className="flex flex-col items-center justify-center h-full min-h-[44px] text-neutral-400 hover:text-neutral-200"
          >
            <Menu className="w-5 h-5" />
            <span className="text-[10px] mt-1">{t.nav.more}</span>
          </button>
        </div>
      </nav>

      {/* Slide-out Full Navigation Drawer for Mobile */}
      {drawerOpen && (
        <div className="lg:hidden fixed inset-0 z-50 flex">
          {/* Backdrop */}
          <div
            className="fixed inset-0 bg-black/70 backdrop-blur-sm transition-opacity"
            onClick={() => setDrawerOpen(false)}
          />

          {/* Drawer Content */}
          <div className="relative w-4/5 max-w-xs bg-neutral-950 h-full flex flex-col z-10 border-r border-neutral-800 shadow-2xl">
            {/* Header — Unboxed logo with subtle red light flow */}
            <div className="relative p-4 border-b border-neutral-800 flex items-center justify-between overflow-hidden">
              <div className="odak-logo-ambient-glow" aria-hidden="true" />
              <div className="relative z-10 flex items-center">
                <img
                  src="/logo.png"
                  alt="ODAK AKADEMIE"
                  className="h-8 w-auto max-w-[150px] object-contain object-left select-none drop-shadow-[0_2px_8px_rgba(220,38,38,0.35)]"
                />
              </div>

              <button
                onClick={() => setDrawerOpen(false)}
                className="relative z-10 p-2 rounded-lg text-neutral-400 hover:text-white hover:bg-neutral-800 min-h-[44px] min-w-[44px] flex items-center justify-center cursor-pointer"
                aria-label="Fermer le menu"
              >
                <X className="w-6 h-6" />
              </button>
            </div>

            {/* Session Banner */}
            {activeSession && (
              <div className="px-5 py-2.5 bg-neutral-900 border-b border-neutral-800 flex items-center justify-between text-xs">
                <span className="text-neutral-400 text-[11px]">{t.common.activePeriod}</span>
                <span className="font-bold text-amber-400 text-[11px] font-mono">{activeSession.shortCode}</span>
              </div>
            )}

            {/* Nav List */}
            <div className="flex-1 overflow-y-auto p-4 space-y-1">
              {[
                { id: 'dashboard' as NavSection, label: t.nav.dashboard, icon: LayoutDashboard },
                { id: 'requests' as NavSection, label: t.nav.requests, icon: Inbox, badge: pendingRequestsCount },
                { id: 'exceptions' as NavSection, label: t.nav.exceptions, icon: AlertTriangle, badge: exceptionsCount },
                { id: 'sessions' as NavSection, label: t.nav.sessions, icon: CalendarDays },
                { id: 'timetable' as NavSection, label: t.nav.timetable, icon: CalendarCheck2 },
                { id: 'slots' as NavSection, label: t.nav.slots, icon: Clock },
                { id: 'students' as NavSection, label: t.nav.students, icon: Users },
                { id: 'teachers' as NavSection, label: t.nav.teachers, icon: GraduationCap },
                { id: 'imports' as NavSection, label: t.nav.imports, icon: FileSpreadsheet },
                { id: 'settings' as NavSection, label: t.nav.settings, icon: Settings },
              ].map((item) => {
                const Icon = item.icon;
                const isActive = currentSection === item.id;
                return (
                  <button
                    key={item.id}
                    onClick={() => handleTabClick(item.id)}
                    className={`w-full flex items-center justify-between px-3 py-2.5 rounded-xl text-xs font-medium transition cursor-pointer min-h-[44px] ${
                      isActive
                        ? 'odak-sidebar-active text-white font-semibold'
                        : 'odak-sidebar-hover text-neutral-400 hover:text-white border-l-[2.5px] border-transparent'
                    }`}
                  >
                    <div className="flex items-center gap-3">
                      <Icon className={`w-4 h-4 ${isActive ? 'text-red-400 drop-shadow-[0_0_6px_rgba(239,68,68,0.8)]' : 'text-neutral-400'}`} />
                      <span>{item.label}</span>
                    </div>
                    {item.badge && item.badge > 0 ? (
                      <span className="px-1.5 py-0.5 text-[10px] font-bold rounded bg-red-600 text-white">
                        {item.badge}
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>

            {/* Footer with Administrator Identity */}
            <div className="p-4 border-t border-neutral-800 bg-neutral-950 flex flex-col gap-2">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2.5 min-w-0">
                  <div className="w-8 h-8 rounded-full bg-neutral-800 border border-neutral-700 flex items-center justify-center text-xs font-bold text-amber-400 shrink-0">
                    OP
                  </div>
                  <div className="min-w-0">
                    <p className="text-xs font-bold text-white truncate">
                      {currentUser?.name || 'ODAK Pedago'}
                    </p>
                    <p className="text-[10px] text-neutral-400 truncate">
                      {currentUser?.email || 'odak.pedago.assistance@gmail.com'}
                    </p>
                  </div>
                </div>

                <button
                  onClick={() => {
                    setDrawerOpen(false);
                    onLogout();
                  }}
                  className="p-2 text-neutral-400 hover:text-red-400 hover:bg-neutral-900 rounded-lg min-h-[44px] min-w-[44px] flex items-center justify-center"
                  aria-label={t.common.logout}
                >
                  <LogOut className="w-4 h-4" />
                </button>
              </div>

              <div className="flex items-center gap-1.5 px-2 py-1 rounded bg-neutral-900/80 border border-neutral-800 text-[10px] text-neutral-400">
                <UserCheck className="w-3 h-3 text-emerald-400" />
                <span className="truncate">Session sécurisée</span>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
};
