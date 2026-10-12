import React from 'react';
import {
  LayoutDashboard,
  Inbox,
  AlertTriangle,
  CalendarDays,
  CalendarCheck2,
  Clock,
  Users,
  GraduationCap,
  FileSpreadsheet,
  Settings,
  LogOut,
  UserCheck,
} from 'lucide-react';
import { SchoolSession } from '../../types';
import { useLanguage } from '../../i18n/LanguageContext';
import { AuthenticatedUser } from '../../server/auth';

export type NavSection =
  | 'dashboard'
  | 'requests'
  | 'exceptions'
  | 'sessions'
  | 'timetable'
  | 'slots'
  | 'students'
  | 'teachers'
  | 'imports'
  | 'settings';

interface SidebarProps {
  currentSection: NavSection;
  onSelectSection: (section: NavSection) => void;
  pendingRequestsCount: number;
  exceptionsCount: number;
  activeSession: SchoolSession | undefined;
  currentUser: AuthenticatedUser | null;
  onLogout: () => void;
}

export const Sidebar: React.FC<SidebarProps> = ({
  currentSection,
  onSelectSection,
  pendingRequestsCount,
  exceptionsCount,
  activeSession,
  currentUser,
  onLogout,
}) => {
  const { t } = useLanguage();

  const navigationGroups = [
    {
      label: 'Opérations',
      items: [
        {
          id: 'dashboard' as NavSection,
          label: t.nav.dashboard,
          icon: LayoutDashboard,
          badge: null,
        },
        {
          id: 'requests' as NavSection,
          label: t.nav.requests,
          icon: Inbox,
          badge: pendingRequestsCount > 0 ? pendingRequestsCount : null,
          badgeColor: 'bg-red-600/90 text-white',
        },
        {
          id: 'exceptions' as NavSection,
          label: t.nav.exceptions,
          icon: AlertTriangle,
          badge: exceptionsCount > 0 ? exceptionsCount : null,
          badgeColor: 'bg-amber-500/20 text-amber-300 border border-amber-500/30',
        },
      ],
    },
    {
      label: 'Planning & Sessions',
      items: [
        {
          id: 'sessions' as NavSection,
          label: t.nav.sessions,
          icon: CalendarDays,
          badge: null,
        },
        {
          id: 'slots' as NavSection,
          label: t.nav.slots,
          icon: Clock,
          badge: null,
        },
        {
          id: 'timetable' as NavSection,
          label: t.nav.timetable,
          icon: CalendarCheck2,
          badge: null,
        },
      ],
    },
    {
      label: 'Annuaire & Données',
      items: [
        {
          id: 'students' as NavSection,
          label: t.nav.students,
          icon: Users,
          badge: null,
        },
        {
          id: 'teachers' as NavSection,
          label: t.nav.teachers,
          icon: GraduationCap,
          badge: null,
        },
        {
          id: 'imports' as NavSection,
          label: t.nav.imports,
          icon: FileSpreadsheet,
          badge: null,
        },
        {
          id: 'settings' as NavSection,
          label: t.nav.settings,
          icon: Settings,
          badge: null,
        },
      ],
    },
  ];

  return (
    <aside className="hidden lg:flex w-64 flex-col bg-neutral-950 border-r border-neutral-800/90 text-neutral-200 select-none shrink-0 h-screen sticky top-0 z-30 shadow-[4px_0_24px_-4px_rgba(0,0,0,0.5)]">
      {/* Brand Header — Official Logo with subtle red light flow behind it */}
      <div className="relative px-5 py-5 border-b border-neutral-800/80 overflow-hidden flex items-center">
        {/* Subtle flowing red ambient glow behind the logo */}
        <div className="odak-logo-ambient-glow" aria-hidden="true" />

        <div className="relative z-10 flex items-center">
          {/* Logo directly on dark background with gentle glow accent */}
          <div className="relative inline-block w-fit py-1">
            <img
              src="/logo.png"
              alt="ODAK AKADEMIE"
              className="h-10 w-auto max-w-[200px] object-contain object-left select-none drop-shadow-[0_2px_10px_rgba(220,38,38,0.35)]"
            />
          </div>
        </div>
      </div>

      {/* Active Session Indicator Pill */}
      {activeSession ? (
        <div className="px-5 py-2.5 bg-neutral-900/60 border-b border-neutral-800/60 flex items-center justify-between text-xs">
          <div className="flex items-center gap-2 truncate">
            <span className="w-2 h-2 rounded-full bg-emerald-500 shrink-0 shadow-[0_0_6px_rgba(16,185,129,0.6)]" />
            <span className="text-neutral-400 text-[11px] truncate">{t.common.activePeriod}</span>
            <span className="font-bold text-white text-[11px] truncate font-mono">
              {activeSession.shortCode}
            </span>
          </div>
        </div>
      ) : (
        <div className="px-5 py-2 bg-neutral-900/40 border-b border-neutral-800/60 text-[11px] text-neutral-500">
          Aucune session active
        </div>
      )}

      {/* Navigation Sections */}
      <nav className="flex-1 overflow-y-auto px-3 py-4 space-y-5">
        {navigationGroups.map((group) => (
          <div key={group.label} className="space-y-1">
            <div className="px-3 text-[10px] font-bold text-neutral-500 uppercase tracking-wider">
              {group.label}
            </div>
            <div className="space-y-0.5">
              {group.items.map((item) => {
                const Icon = item.icon;
                const isActive = currentSection === item.id;
                return (
                  <button
                    key={item.id}
                    onClick={() => onSelectSection(item.id)}
                    className={`w-full flex items-center justify-between px-3 py-2 rounded-xl text-xs font-medium cursor-pointer transition-all duration-200 outline-none focus-visible:ring-2 focus-visible:ring-red-500 focus-visible:ring-offset-1 focus-visible:ring-offset-neutral-950 ${
                      isActive
                        ? 'odak-sidebar-active text-white font-semibold'
                        : 'odak-sidebar-hover text-neutral-400 hover:text-neutral-100 border-l-[2.5px] border-transparent'
                    }`}
                  >
                    <div className="flex items-center gap-2.5 truncate">
                      <Icon
                        className={`w-4 h-4 shrink-0 transition-colors ${
                          isActive
                            ? 'text-red-400 drop-shadow-[0_0_6px_rgba(239,68,68,0.8)]'
                            : 'text-neutral-400 group-hover:text-neutral-200'
                        }`}
                      />
                      <span className="truncate">{item.label}</span>
                    </div>

                    {item.badge !== null && (
                      <span
                        className={`ml-2 px-1.5 py-0.5 text-[10px] font-bold rounded tabular-nums shrink-0 ${
                          item.badgeColor || 'bg-neutral-800 text-neutral-300'
                        }`}
                      >
                        {item.badge}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </nav>

      {/* Footer / Authenticated Profile & Working Logout */}
      <div className="p-3.5 border-t border-neutral-800/80 bg-neutral-950/90 flex flex-col gap-2">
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
            onClick={onLogout}
            className="p-1.5 text-neutral-400 hover:text-red-400 hover:bg-neutral-900 rounded-lg transition cursor-pointer"
            title={t.common.logout}
            aria-label={t.common.logout}
          >
            <LogOut className="w-4 h-4" />
          </button>
        </div>

        <div className="flex items-center gap-1.5 px-2 py-1 rounded bg-neutral-900/80 border border-neutral-800/80 text-[10px] text-neutral-400">
          <UserCheck className="w-3 h-3 text-emerald-400" />
          <span className="truncate">Session sécurisée (HttpOnly)</span>
        </div>
      </div>
    </aside>
  );
};
