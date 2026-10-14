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
  ChevronsLeft,
  ChevronsRight,
} from 'lucide-react';
import { SchoolSession } from '../../types';
import { useLanguage } from '../../i18n/LanguageContext';
import { AuthenticatedUser } from '../../server/auth';
import { Logo } from './Logo';
import { pathForSection } from '../../services/routing';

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
  | 'settings'
  | 'more';

interface SidebarProps {
  currentSection: NavSection;
  onSelectSection: (section: NavSection) => void;
  pendingRequestsCount: number;
  exceptionsCount: number;
  activeSession: SchoolSession | undefined;
  currentUser: AuthenticatedUser | null;
  onLogout: () => void;
  collapsed: boolean;
  onToggleCollapsed: () => void;
}

export const Sidebar: React.FC<SidebarProps> = ({
  currentSection,
  onSelectSection,
  pendingRequestsCount,
  exceptionsCount,
  activeSession,
  currentUser,
  onLogout,
  collapsed,
  onToggleCollapsed,
}) => {
  const { t } = useLanguage();

  const navigationGroups = [
    {
      label: t.nav.groupOperations,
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
      label: t.nav.groupPlanning,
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
      label: t.nav.groupDirectory,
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
    <aside
      className={`odak-sidebar hidden lg:flex flex-col bg-neutral-950 border-r border-neutral-800/90 text-neutral-200 select-none shrink-0 h-screen sticky top-0 z-30 overflow-hidden transition-[width] duration-300 ease-[cubic-bezier(0.32,0.72,0,1)] ${
        collapsed ? 'w-[68px]' : 'w-64'
      }`}
    >
      {/* Brand Header — ODAK logo, no glow or shadow */}
      <div className="px-3 py-4 border-b border-neutral-800/80 flex flex-col items-center gap-1">
        <Logo
          className={`object-center transition-all duration-200 ${
            collapsed ? 'h-8 w-auto max-w-[48px]' : 'h-10 w-auto max-w-[200px]'
          }`}
        />
      </div>

      {/* Active Session Indicator */}
      <div
        className={`border-b border-neutral-800/60 bg-neutral-900/60 transition-all duration-300 overflow-hidden whitespace-nowrap ${
          collapsed ? 'opacity-0 max-h-0 border-b-0' : 'opacity-100 max-h-12'
        }`}
        aria-hidden={collapsed}
      >
        {activeSession ? (
          <div className="px-4 py-2 flex items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-2 truncate min-w-0">
              <span className="w-2 h-2 rounded-full bg-emerald-500 shrink-0" />
              <span className="text-neutral-400 text-[11px] truncate">{t.common.activePeriod}</span>
              <span className="font-bold text-white text-[11px] truncate font-mono">
                {activeSession.shortCode}
              </span>
            </div>
            <button
              onClick={onToggleCollapsed}
              className="p-2 -mr-2 text-neutral-500 hover:text-neutral-100 hover:bg-neutral-800 rounded-lg transition cursor-pointer shrink-0 min-h-[36px] min-w-[36px] flex items-center justify-center"
              title="Réduire"
              aria-label="Collapse sidebar"
              aria-expanded={true}
            >
              <ChevronsLeft className="w-4 h-4" />
            </button>
          </div>
        ) : (
          <div className="px-4 py-2 flex items-center justify-between gap-2 text-[11px] text-neutral-500">
            <span className="truncate">Aucune session active</span>
            <button
              onClick={onToggleCollapsed}
              className="p-2 -mr-2 text-neutral-500 hover:text-neutral-100 hover:bg-neutral-800 rounded-lg transition cursor-pointer shrink-0 min-h-[36px] min-w-[36px] flex items-center justify-center"
              title="Réduire"
              aria-label="Collapse sidebar"
              aria-expanded={true}
            >
              <ChevronsLeft className="w-4 h-4" />
            </button>
          </div>
        )}
      </div>
      {collapsed && (
        <div
          className="py-1.5 border-b border-neutral-800/60 flex items-center justify-center gap-1"
          title={activeSession ? `${t.common.activePeriod} ${activeSession.shortCode}` : 'Aucune session active'}
        >
          <span className={`w-2 h-2 rounded-full shrink-0 ${activeSession ? 'bg-emerald-500' : 'bg-neutral-600'}`} />
          <button
            onClick={onToggleCollapsed}
            className="p-2 text-neutral-500 hover:text-neutral-100 hover:bg-neutral-800 rounded-lg transition cursor-pointer min-h-[36px] min-w-[36px] flex items-center justify-center"
            title="Développer"
            aria-label="Expand sidebar"
            aria-expanded={false}
          >
            <ChevronsRight className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Navigation Sections */}
      <nav className={`flex-1 overflow-y-auto py-4 space-y-5 ${collapsed ? 'px-2' : 'px-3'}`}>
        {navigationGroups.map((group) => (
          <div key={group.label} className="space-y-1">
            <div
              className={`px-3 text-[10px] font-bold text-neutral-500 uppercase tracking-wider whitespace-nowrap overflow-hidden transition-all duration-300 ${
                collapsed ? 'opacity-0 max-h-0' : 'opacity-100 max-h-6'
              }`}
              aria-hidden={collapsed}
            >
              {group.label}
            </div>
            <div className="space-y-0.5">
              {group.items.map((item) => {
                const Icon = item.icon;
                const isActive = currentSection === item.id;
                return (
                  <a
                    key={item.id}
                    href={pathForSection(item.id)}
                    onClick={(e) => {
                      e.preventDefault();
                      onSelectSection(item.id);
                    }}
                    title={collapsed ? item.label : undefined}
                    aria-label={item.label}
                    aria-current={isActive ? 'page' : undefined}
                    className={`relative w-full flex items-center whitespace-nowrap overflow-hidden cursor-pointer transition-colors duration-150 outline-none focus-visible:ring-2 focus-visible:ring-red-500 focus-visible:ring-offset-1 focus-visible:ring-offset-neutral-950 ${
                      collapsed ? 'justify-center px-0 py-2.5 rounded-xl' : 'justify-between px-3 py-2 rounded-xl text-xs font-medium'
                    } ${
                      isActive
                        ? 'odak-sidebar-active text-white font-semibold'
                        : 'odak-sidebar-hover text-neutral-400 hover:text-neutral-100'
                    }`}
                  >
                    <div className={`flex items-center truncate ${collapsed ? '' : 'gap-2.5'}`}>
                      <Icon
                        className={`shrink-0 transition-colors ${collapsed ? 'w-5 h-5' : 'w-4 h-4'} ${
                          isActive ? 'text-red-400' : 'text-neutral-400'
                        }`}
                      />
                      <span
                        aria-hidden={collapsed}
                        className={`truncate transition-all duration-300 ${
                          collapsed ? 'opacity-0 max-w-0' : 'opacity-100 max-w-[140px]'
                        }`}
                      >
                        {item.label}
                      </span>
                    </div>

                    {!collapsed && item.badge !== null && (
                      <span
                        className={`ml-2 px-1.5 py-0.5 text-[10px] font-bold rounded tabular-nums shrink-0 transition-opacity duration-300 ${
                          item.badgeColor || 'bg-neutral-800 text-neutral-300'
                        }`}
                      >
                        {item.badge}
                      </span>
                    )}
                    {collapsed && item.badge !== null && (
                      <span className="absolute ml-6 -mt-5 px-1 text-[9px] font-bold rounded-full bg-red-600 text-white leading-4 min-w-4 text-center">
                        {item.badge}
                      </span>
                    )}
                  </a>
                );
              })}
            </div>
          </div>
        ))}
      </nav>

      {/* Footer / Authenticated Profile & Working Logout */}
      <div className={`border-t border-neutral-800/80 bg-neutral-950/90 flex flex-col gap-2 ${collapsed ? 'p-2 items-center' : 'p-3.5'}`}>
        {!collapsed ? (
          <>
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2.5 min-w-0">
                {currentUser?.avatarUrl ? (
                  <img src={currentUser.avatarUrl} alt="" className="w-8 h-8 rounded-full object-cover border border-white/10 shrink-0" />
                ) : (
                  <div className="w-8 h-8 rounded-full bg-neutral-800 border border-neutral-700 flex items-center justify-center text-xs font-bold text-amber-400 shrink-0">
                    {(currentUser?.name || 'O').trim().charAt(0).toUpperCase()}
                  </div>
                )}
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
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 shrink-0" />
              <span className="truncate">Session sécurisée</span>
            </div>
          </>
        ) : (
          <button
            onClick={onLogout}
            className="p-2 text-neutral-400 hover:text-red-400 hover:bg-neutral-900 rounded-lg transition cursor-pointer"
            title={t.common.logout}
            aria-label={t.common.logout}
          >
            <LogOut className="w-4 h-4" />
          </button>
        )}
      </div>
    </aside>
  );
};
