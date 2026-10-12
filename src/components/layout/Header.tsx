import React from 'react';
import {
  Calendar,
  ChevronDown,
  Menu,
  RefreshCw,
} from 'lucide-react';
import { SchoolSession } from '../../types';
import { NavSection } from './Sidebar';
import { PWAInstallButton } from './PWAInstallButton';
import { useLanguage } from '../../i18n/LanguageContext';
import { calculateSessionStatus, getSessionStatusLabel } from '../../services/sessionService';

interface HeaderProps {
  currentSection: NavSection;
  sessions: SchoolSession[];
  activeSessionId: string;
  onSelectSession: (id: string) => void;
  onOpenMobileMenu?: () => void;
  onRefresh?: () => void;
  isRefreshing?: boolean;
}

export const Header: React.FC<HeaderProps> = ({
  currentSection,
  sessions,
  activeSessionId,
  onSelectSession,
  onOpenMobileMenu,
  onRefresh,
  isRefreshing = false,
}) => {
  const { t } = useLanguage();
  const meta = t.header[currentSection] || {
    title: t.common.appName,
    subtitle: t.common.subtagline,
  };

  return (
    <header className="pwa-header-safe sticky top-0 z-20 bg-white border-b border-neutral-200/90 px-4 sm:px-6 py-3 flex items-center justify-between gap-4 shadow-2xs">
      {/* Left Zone: Title & Mobile Drawer Button */}
      <div className="flex items-center gap-3 min-w-0">
        {onOpenMobileMenu && (
          <button
            onClick={onOpenMobileMenu}
            className="lg:hidden p-2 -ml-1 text-neutral-600 hover:text-neutral-900 hover:bg-neutral-100 rounded-lg transition"
            aria-label="Menu"
          >
            <Menu className="w-5 h-5" />
          </button>
        )}

        <div className="min-w-0">
          <h1 className="text-base sm:text-lg font-bold text-neutral-900 tracking-tight truncate">
            {meta.title}
          </h1>
          <p className="hidden md:block text-xs text-neutral-500 truncate">{meta.subtitle}</p>
        </div>
      </div>

      {/* Right Zone: Refresh, Session Selector & PWA Action */}
      <div className="flex items-center gap-2 sm:gap-3 shrink-0">
        {onRefresh && (
          <button
            onClick={onRefresh}
            disabled={isRefreshing}
            className="p-2 text-neutral-600 hover:text-neutral-900 hover:bg-neutral-100 rounded-lg transition disabled:opacity-50"
            title="Actualiser les données du serveur"
            aria-label="Actualiser"
          >
            <RefreshCw className={`w-4 h-4 ${isRefreshing ? 'animate-spin text-red-600' : ''}`} />
          </button>
        )}

        {/* School Session Selector Dropdown */}
        {sessions.length > 0 && (
          <div className="relative flex items-center">
            <div className="flex items-center gap-1.5 px-2.5 py-1.5 bg-neutral-100 hover:bg-neutral-200/70 border border-neutral-200 rounded-lg text-xs transition cursor-pointer">
              <Calendar className="w-3.5 h-3.5 text-red-600 shrink-0" />
              <span className="hidden sm:inline text-neutral-500 font-medium text-[11px]">
                {t.common.session} :
              </span>
              <select
                aria-label="Select school session"
                value={activeSessionId}
                onChange={(e) => onSelectSession(e.target.value)}
                className="bg-transparent font-bold text-neutral-900 focus:outline-none cursor-pointer pr-4 text-xs font-mono"
              >
                {sessions.map((s) => {
                  const status = calculateSessionStatus(s.startDate, s.endDate);
                  const statusLabel = getSessionStatusLabel(status, 'fr');
                  return (
                    <option key={s.id} value={s.id}>
                      {s.shortCode} ({statusLabel})
                    </option>
                  );
                })}
              </select>
              <ChevronDown className="w-3 h-3 text-neutral-400 -ml-3 pointer-events-none" />
            </div>
          </div>
        )}

        {/* In-App PWA Install Button */}
        <PWAInstallButton />
      </div>
    </header>
  );
};

