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
import { pathForSection } from '../../services/routing';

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
  const [avatarError, setAvatarError] = React.useState(false);

  React.useEffect(() => {
    setAvatarError(false);
  }, [currentUser?.avatarUrl]);

  const getInitials = (name?: string): string => {
    if (!name) return 'OP';
    const parts = name.trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) return 'OP';
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  };

  const groups: Array<{
    label: string;
    items: Array<{ id: NavSection; label: string; icon: React.ElementType; badge?: number }>;
  }> = [
    {
      label: t.nav.groupOperations,
      items: [
        { id: 'dashboard', label: t.nav.dashboard, icon: LayoutDashboard },
        { id: 'requests', label: t.nav.requests, icon: Inbox, badge: pendingRequestsCount },
        { id: 'exceptions', label: t.nav.exceptions, icon: AlertTriangle, badge: exceptionsCount },
      ],
    },
    {
      label: t.nav.groupPlanning,
      items: [
        { id: 'sessions', label: t.nav.sessions, icon: CalendarDays },
        { id: 'timetable', label: t.nav.timetable, icon: CalendarCheck2 },
        { id: 'slots', label: t.nav.slots, icon: Clock },
      ],
    },
    {
      label: t.nav.groupDirectory,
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
      <PageSection className="bg-[#0B0B0D] rounded-2xl p-5 text-white flex items-center gap-3 border border-white/10">
        <Logo className="h-9 w-auto" />
        <div className="min-w-0">
          <p className="text-xs font-bold truncate">
            {activeSession ? `${t.common.session} : ${activeSession.shortCode}` : 'Aucune session active'}
          </p>
          <p className="text-[11px] text-neutral-400 truncate">{t.nav.more}</p>
        </div>
      </PageSection>

      {groups.map((group) => (
        <PageSection key={group.label} aria-label={group.label} className="bg-[#0B0B0D] rounded-2xl border border-white/10 overflow-hidden shadow-2xs">
          <h2 className="px-5 pt-4 pb-2 text-[11px] font-bold text-neutral-400 uppercase tracking-wider">
            {group.label}
          </h2>
          <div className="divide-y divide-white/10">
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
                  aria-current={isActive ? 'page' : undefined}
                  className={`w-full flex items-center justify-between px-5 py-3.5 min-h-[60px] text-left transition cursor-pointer ${
                    isActive ? 'bg-red-500/15' : 'hover:bg-white/5 active:bg-white/10'
                  }`}
                >
                  <span className="flex items-center gap-3.5 min-w-0">
                    <span
                      className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 border ${
                        isActive
                          ? 'bg-red-500/15 text-red-400 border-red-500/30'
                          : 'bg-white/10 text-neutral-300 border-white/10'
                      }`}
                    >
                      <Icon className="w-5 h-5" />
                    </span>
                    <span className={`text-[15px] font-semibold truncate ${isActive ? 'text-red-400' : 'text-white'}`}>
                      {item.label}
                    </span>
                    {item.badge !== undefined && item.badge > 0 && (
                      <span className="px-1.5 py-0.5 text-[10px] font-bold rounded-full bg-red-600 text-white tabular-nums">
                        {item.badge}
                      </span>
                    )}
                  </span>
                  <ChevronRight className="w-4 h-4 text-neutral-300 shrink-0" />
                </a>
              );
            })}
          </div>
        </PageSection>
      ))}

      {/* Account area */}
      <PageSection aria-label="Compte" className="bg-[#0B0B0D] rounded-2xl border border-white/10 p-5 space-y-4">
        <div className="flex items-center gap-3 min-w-0">
          {currentUser?.avatarUrl && !avatarError ? (
            <img
              src={currentUser.avatarUrl}
              alt={currentUser.name || 'Photo de profil'}
              onError={() => setAvatarError(true)}
              className="w-10 h-10 rounded-full object-cover border border-white/10 shrink-0"
            />
          ) : (
            <div className="w-10 h-10 rounded-full bg-neutral-800 border border-neutral-700 flex items-center justify-center text-sm font-bold text-amber-400 shrink-0">
              {getInitials(currentUser?.name)}
            </div>
          )}
          <div className="min-w-0 flex-1">
            <p className="text-sm font-bold text-white truncate">
              {currentUser?.name || 'ODAK Pedago'}
            </p>
            <p className="text-xs text-neutral-400 truncate">
              {currentUser?.email || 'odak.pedago.assistance@gmail.com'}
            </p>
          </div>
        </div>
        <button
          onClick={onLogout}
          className="w-full flex items-center justify-center gap-2 px-4 py-3.5 min-h-[54px] rounded-xl border border-white/10 text-neutral-300 font-bold text-[15px] hover:bg-white/5 active:bg-white/10 transition cursor-pointer"
        >
          <LogOut className="w-4 h-4" />
          <span>{t.common.logout}</span>
        </button>
      </PageSection>
    </PageContainer>
  );
};
