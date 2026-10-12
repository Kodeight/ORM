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
  ChevronRight,
} from 'lucide-react';
import { NavSection } from './Sidebar';
import { SchoolSession } from '../../types';
import { useLanguage } from '../../i18n/LanguageContext';
import { AuthenticatedUser } from '../../server/auth';
import { PageContainer, PageSection } from './PageMotion';
import { Logo } from './Logo';

interface MorePageProps {
  currentSection: NavSection;
  onSelectSection: (section: NavSection) => void;
  pendingRequestsCount: number;
  exceptionsCount: number;
  activeSession: SchoolSession | undefined;
  currentUser: AuthenticatedUser | null;
  onLogout: () => void;
}

/**
 * Dedicated mobile More page. Rendered as a normal content section —
 * it never touches the desktop sidebar state. Bottom navigation stays
 * visible; this page scrolls independently inside the main viewport.
 */
export const MorePage: React.FC<MorePageProps> = ({
  currentSection,
  onSelectSection,
  pendingRequestsCount,
  exceptionsCount,
  activeSession,
  currentUser,
  onLogout,
}) => {
  const { t } = useLanguage();

  const groups: Array<{
    label: string;
    items: Array<{ id: NavSection; label: string; icon: React.ElementType; badge?: number }>;
  }> = [
    {
      label: 'Opérations',
      items: [
        { id: 'dashboard', label: t.nav.dashboard, icon: LayoutDashboard },
        { id: 'requests', label: t.nav.requests, icon: Inbox, badge: pendingRequestsCount },
        { id: 'exceptions', label: t.nav.exceptions, icon: AlertTriangle, badge: exceptionsCount },
      ],
    },
    {
      label: 'Planning & Sessions',
      items: [
        { id: 'sessions', label: t.nav.sessions, icon: CalendarDays },
        { id: 'timetable', label: t.nav.timetable, icon: CalendarCheck2 },
        { id: 'slots', label: t.nav.slots, icon: Clock },
      ],
    },
    {
      label: 'Annuaire & Données',
      items: [
        { id: 'students', label: t.nav.students, icon: Users },
        { id: 'teachers', label: t.nav.teachers, icon: GraduationCap },
        { id: 'imports', label: t.nav.imports, icon: FileSpreadsheet },
        { id: 'settings', label: t.nav.settings, icon: Settings },
      ],
    },
  ];

  return (
    <PageContainer className="space-y-5 max-w-2xl mx-auto">
      {/* Session context */}
      <PageSection className="bg-neutral-900 rounded-2xl p-5 text-white flex items-center gap-3">
        <Logo className="h-8 w-auto" />
        <div className="min-w-0">
          <p className="text-xs font-bold truncate">
            {activeSession ? `${t.common.session} : ${activeSession.shortCode}` : 'Aucune session active'}
          </p>
          <p className="text-[11px] text-neutral-400 truncate">{t.nav.more}</p>
        </div>
      </PageSection>

      {groups.map((group) => (
        <PageSection key={group.label} aria-label={group.label} className="bg-white rounded-2xl border border-neutral-200 overflow-hidden shadow-2xs">
          <h2 className="px-5 pt-4 pb-2 text-[11px] font-bold text-neutral-500 uppercase tracking-wider">
            {group.label}
          </h2>
          <div className="divide-y divide-neutral-100">
            {group.items.map((item) => {
              const Icon = item.icon;
              const isActive = currentSection === item.id;
              return (
                <button
                  key={item.id}
                  onClick={() => onSelectSection(item.id)}
                  aria-current={isActive ? 'page' : undefined}
                  className={`w-full flex items-center justify-between px-5 py-3.5 min-h-[60px] text-left transition cursor-pointer ${
                    isActive ? 'bg-red-50/60' : 'hover:bg-neutral-50 active:bg-neutral-100'
                  }`}
                >
                  <span className="flex items-center gap-3.5 min-w-0">
                    <span
                      className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 border ${
                        isActive
                          ? 'bg-red-600/10 text-red-600 border-red-200'
                          : 'bg-neutral-100 text-neutral-600 border-neutral-200'
                      }`}
                    >
                      <Icon className="w-5 h-5" />
                    </span>
                    <span className={`text-[15px] font-semibold truncate ${isActive ? 'text-red-700' : 'text-neutral-900'}`}>
                      {item.label}
                    </span>
                    {item.badge !== undefined && item.badge > 0 && (
                      <span className="px-1.5 py-0.5 text-[10px] font-bold rounded-full bg-red-600 text-white tabular-nums">
                        {item.badge}
                      </span>
                    )}
                  </span>
                  <ChevronRight className="w-4 h-4 text-neutral-300 shrink-0" />
                </button>
              );
            })}
          </div>
        </PageSection>
      ))}

      {/* Account area */}
      <PageSection aria-label="Compte" className="bg-white rounded-2xl border border-neutral-200 p-5 space-y-4">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-10 h-10 rounded-full bg-neutral-800 flex items-center justify-center text-sm font-bold text-amber-400 shrink-0">
            OP
          </div>
          <div className="min-w-0 flex-1">
            <p className="text-sm font-bold text-neutral-900 truncate">
              {currentUser?.name || 'ODAK Pedago'}
            </p>
            <p className="text-xs text-neutral-500 truncate">
              {currentUser?.email || 'odak.pedago.assistance@gmail.com'}
            </p>
          </div>
        </div>
        <button
          onClick={onLogout}
          className="w-full flex items-center justify-center gap-2 px-4 py-3.5 min-h-[54px] rounded-xl border border-neutral-300 text-neutral-700 font-bold text-[15px] hover:bg-neutral-50 active:bg-neutral-100 transition cursor-pointer"
        >
          <LogOut className="w-4 h-4" />
          <span>{t.common.logout}</span>
        </button>
      </PageSection>
    </PageContainer>
  );
};
