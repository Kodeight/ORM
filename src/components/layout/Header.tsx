import React from 'react';
import {
  Calendar,
  ChevronDown,
  Menu,
  Redo2,
  RefreshCw,
  Undo2,
} from 'lucide-react';
import { SchoolSession } from '../../types';
import { NavSection } from './Sidebar';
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
  canUndo?: boolean;
  canRedo?: boolean;
  onUndo?: () => void;
  onRedo?: () => void;
}

interface SessionPillProps {
  sessions: SchoolSession[];
  activeSessionId: string;
  onSelectSession: (id: string) => void;
  sessionLabel: string;
  fullWidth?: boolean;
}

/** Session selector pill — rendered once for desktop row, once for mobile row. */
const SessionPill: React.FC<SessionPillProps> = ({
  sessions,
  activeSessionId,
  onSelectSession,
  sessionLabel,
  fullWidth = false,
}) => {
  const { language } = useLanguage();
  if (sessions.length === 0) return null;
  return (
    <div className="relative flex items-center">
      <div
        className={`flex items-center gap-1.5 px-2.5 py-1.5 bg-white/5 hover:bg-white/10 border border-white/10 rounded-lg text-xs transition cursor-pointer ${
          fullWidth ? 'w-full' : ''
        }`}
      >
        <Calendar className="w-3.5 h-3.5 text-red-600 shrink-0" />
        <span className="hidden sm:inline text-neutral-400 font-medium text-[11px]">
          {sessionLabel} :
        </span>
        <select
          aria-label="Select school session"
          value={activeSessionId}
          onChange={(e) => onSelectSession(e.target.value)}
          className={`bg-transparent font-bold text-white focus:outline-none cursor-pointer pr-5 text-xs font-mono appearance-none truncate ${
            fullWidth ? 'flex-1 min-w-0' : ''
          }`}
        >
          {sessions.map((s) => {
            const status = calculateSessionStatus(s.startDate, s.endDate);
            const statusLabel = getSessionStatusLabel(status, language);
            return (
              <option key={s.id} value={s.id}>
                {s.shortCode} ({statusLabel})
              </option>
            );
          })}
        </select>
        <ChevronDown className="w-3 h-3 text-neutral-400 -ml-4 pointer-events-none shrink-0" />
      </div>
    </div>
  );
};

export const Header: React.FC<HeaderProps> = ({
  currentSection,
  sessions,
  activeSessionId,
  onSelectSession,
  onOpenMobileMenu,
  onRefresh,
  isRefreshing = false,
  canUndo = false,
  canRedo = false,
  onUndo,
  onRedo,
}) => {
  const { t } = useLanguage();
  const meta = t.header[currentSection] || {
    title: t.common.appName,
    subtitle: t.common.subtagline,
  };

  return (
    <header className="pwa-header-safe sticky top-0 z-20 bg-[#0B0B0D]/95 backdrop-blur-md border-b border-white/10 px-4 sm:px-6 py-3 lg:py-4 shadow-2xs">
      {/* Row 1 (all viewports): title + refresh. Desktop adds the selector here. */}
      <div className="flex items-center justify-between gap-2 sm:gap-4">
        {/* Left Zone: Title & Mobile Drawer Button */}
        <div className="flex items-center gap-3 min-w-0 flex-1">
          {onOpenMobileMenu && (
            <button
              onClick={onOpenMobileMenu}
              className="lg:hidden p-2 -ml-1 text-neutral-400 hover:text-white hover:bg-white/10 rounded-lg transition"
              aria-label="Menu"
            >
              <Menu className="w-5 h-5" />
            </button>
          )}

          <div className="min-w-0">
            <h1 className="text-base sm:text-lg font-bold text-white tracking-tight truncate">
              {meta.title}
            </h1>
            <p className="hidden md:block text-xs text-neutral-400 truncate">{meta.subtitle}</p>
          </div>
        </div>

        {/* Right Zone: Undo/Redo (Requests page only) + Sync + Session Selector */}
        <div className="flex items-center gap-2 sm:gap-3 shrink-0">
          {currentSection === 'requests' && (onUndo || onRedo) && (
            <div className="flex items-center gap-1" role="group" aria-label={t.history.scope}>
              <button
                onClick={onUndo}
                disabled={!canUndo}
                title={`${t.history.undo} — ${t.history.scope}`}
                aria-label={t.history.undo}
                className="p-2 text-neutral-400 hover:text-white hover:bg-white/10 rounded-lg transition disabled:opacity-30 disabled:cursor-not-allowed min-h-[36px] min-w-[36px] flex items-center justify-center"
              >
                <Undo2 className="w-4 h-4" />
              </button>
              <button
                onClick={onRedo}
                disabled={!canRedo}
                title={`${t.history.redo} — ${t.history.scope}`}
                aria-label={t.history.redo}
                className="p-2 text-neutral-400 hover:text-white hover:bg-white/10 rounded-lg transition disabled:opacity-30 disabled:cursor-not-allowed min-h-[36px] min-w-[36px] flex items-center justify-center"
              >
                <Redo2 className="w-4 h-4" />
              </button>
            </div>
          )}
          {onRefresh && (
            <button
              onClick={onRefresh}
              disabled={isRefreshing}
              className="p-2 text-neutral-400 hover:text-white hover:bg-white/10 rounded-lg transition disabled:opacity-50 min-h-[36px] min-w-[36px] flex items-center justify-center"
              title="Synchroniser depuis Google Sheets"
              aria-label="Synchroniser depuis Google Sheets"
            >
              <RefreshCw className={`w-4 h-4 ${isRefreshing ? 'animate-spin text-red-600' : ''}`} />
            </button>
          )}

          {/* School Session Selector Dropdown (desktop/tablet row) */}
          <div className="hidden sm:block">
            <SessionPill
              sessions={sessions}
              activeSessionId={activeSessionId}
              onSelectSession={onSelectSession}
              sessionLabel={t.common.session}
            />
          </div>
        </div>
      </div>

      {/* Row 2 (phones only): full-width session selector, never overlapping status bar */}
      <div className="sm:hidden mt-2">
        <SessionPill
          sessions={sessions}
          activeSessionId={activeSessionId}
          onSelectSession={onSelectSession}
          sessionLabel={t.common.session}
          fullWidth
        />
      </div>
    </header>
  );
};
