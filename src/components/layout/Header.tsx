import React, { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Calendar,
  Check,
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

interface DropdownPosition {
  left: number;
  width: number;
  top?: number;
  bottom?: number;
  maxHeight: number;
}

const SESSION_VIEWPORT_MARGIN = 12;
const SESSION_MENU_MAX_HEIGHT = 320;
const SESSION_MENU_MIN_HEIGHT = 112;

/** Mobile-only compact native selector pill — kept intact for phone rows. */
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

/**
 * Desktop-only bespoke session selector in the top navbar.
 * Renders a tactile trigger capsule and an elevated, body-portaled popover
 * list driven purely from real `sessions` records.
 */
const DesktopSessionDropdown: React.FC<Omit<SessionPillProps, 'fullWidth'>> = React.memo(({
  sessions,
  activeSessionId,
  onSelectSession,
  sessionLabel,
}) => {
  const { language } = useLanguage();
  const baseId = useId().replace(/:/g, '');
  const listId = `desktop-session-menu-${baseId}`;
  const optionId = (index: number) => `${listId}-opt-${index}`;

  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [position, setPosition] = useState<DropdownPosition | null>(null);

  const closeMenu = (restoreFocus = false) => {
    setOpen(false);
    setActiveIndex(-1);
    if (restoreFocus) buttonRef.current?.focus();
  };

  useEffect(() => {
    if (!open) return;
    if (sessions.length === 0) {
      setOpen(false);
      setActiveIndex(-1);
      return;
    }

    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (rootRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      closeMenu();
    };
    const onScroll = (event: Event) => {
      const target = event.target as Node | null;
      if (!target || target === document || menuRef.current?.contains(target) || rootRef.current?.contains(target)) return;
      closeMenu();
    };
    const onResize = () => closeMenu();

    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onResize);
    };
  }, [open, sessions.length]);

  useEffect(() => {
    if (!open || activeIndex < 0 || sessions.length === 0) return;
    const listEl = listRef.current;
    const optEl = document.getElementById(optionId(activeIndex));
    if (!listEl || !optEl) return;
    const optTop = optEl.offsetTop;
    const optBottom = optTop + optEl.offsetHeight;
    const viewTop = listEl.scrollTop;
    const viewBottom = viewTop + listEl.clientHeight;
    if (optTop < viewTop) {
      listEl.scrollTop = optTop;
    } else if (optBottom > viewBottom) {
      listEl.scrollTop = optBottom - listEl.clientHeight;
    }
  }, [open, activeIndex, sessions.length]);

  if (sessions.length === 0) return null;

  const selectedIndex = sessions.findIndex((s) => s.id === activeSessionId);
  const selectedSession = selectedIndex >= 0 ? sessions[selectedIndex] : sessions[0];
  const selectedStatus = calculateSessionStatus(selectedSession.startDate, selectedSession.endDate);

  const statusDotClass = (status: 'UPCOMING' | 'ACTIVE' | 'COMPLETED') =>
    status === 'ACTIVE'
      ? 'bg-emerald-500'
      : status === 'UPCOMING'
        ? 'bg-blue-500'
        : 'bg-neutral-400';

  const openMenu = (target: 'selected' | 'first' | 'last' = 'selected') => {
    const rect = buttonRef.current?.getBoundingClientRect();
    if (!rect) return;
    const width = Math.min(300, Math.max(240, window.innerWidth - SESSION_VIEWPORT_MARGIN * 2));
    const preferredLeft = rect.right - width;
    const left = Math.min(
      Math.max(preferredLeft, SESSION_VIEWPORT_MARGIN),
      Math.max(SESSION_VIEWPORT_MARGIN, window.innerWidth - width - SESSION_VIEWPORT_MARGIN)
    );
    const spaceBelow = window.innerHeight - rect.bottom - SESSION_VIEWPORT_MARGIN;
    const spaceAbove = rect.top - SESSION_VIEWPORT_MARGIN;
    const openUp = spaceBelow < SESSION_MENU_MIN_HEIGHT && spaceAbove > spaceBelow;
    const available = openUp ? spaceAbove : spaceBelow;
    const maxHeight = Math.max(
      SESSION_MENU_MIN_HEIGHT,
      Math.min(SESSION_MENU_MAX_HEIGHT, available - 8)
    );

    setPosition(
      openUp
        ? { left, width, bottom: window.innerHeight - rect.top + 8, maxHeight }
        : { left, width, top: rect.bottom + 8, maxHeight }
    );

    const nextIdx =
      target === 'first'
        ? 0
        : target === 'last'
          ? sessions.length - 1
          : selectedIndex >= 0
            ? selectedIndex
            : 0;
    setActiveIndex(nextIdx);
    setOpen(true);
  };

  const selectSession = (id: string) => {
    onSelectSession(id);
    closeMenu(true);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (!open) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        openMenu(event.key === 'ArrowUp' ? 'last' : 'first');
      } else if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        openMenu('selected');
      }
      return;
    }

    switch (event.key) {
      case 'Escape':
        event.preventDefault();
        event.stopPropagation();
        closeMenu(true);
        break;
      case 'Tab':
        closeMenu();
        break;
      case 'ArrowDown':
        event.preventDefault();
        setActiveIndex((prev) => (prev + 1 + sessions.length) % sessions.length);
        break;
      case 'ArrowUp':
        event.preventDefault();
        setActiveIndex((prev) => (prev - 1 + sessions.length) % sessions.length);
        break;
      case 'Home':
        event.preventDefault();
        setActiveIndex(0);
        break;
      case 'End':
        event.preventDefault();
        setActiveIndex(sessions.length - 1);
        break;
      case 'Enter':
      case ' ':
        event.preventDefault();
        if (activeIndex >= 0 && sessions[activeIndex]) {
          selectSession(sessions[activeIndex].id);
        }
        break;
      default:
        break;
    }
  };

  const popover =
    open && position
      ? createPortal(
          <div
            ref={menuRef}
            id={listId}
            role="listbox"
            aria-label={sessionLabel}
            className="odak-session-menu odak-scroll-contain fixed z-[200] rounded-2xl border"
            style={{
              left: position.left,
              width: position.width,
              top: position.top,
              bottom: position.bottom,
            }}
          >
            <div className="odak-session-menu-header px-3.5 py-2 text-[10px] font-semibold uppercase tracking-wider border-b truncate">
              {sessionLabel}
            </div>
            <div
              ref={listRef}
              className="odak-scroll-inner p-1.5 space-y-1"
              style={{ maxHeight: position.maxHeight }}
            >
              {sessions.map((s, index) => {
                const status = calculateSessionStatus(s.startDate, s.endDate);
                const statusLabel = getSessionStatusLabel(status, language);
                const isSelected = s.id === activeSessionId;
                const isActive = index === activeIndex;
                return (
                  <div
                    key={s.id}
                    id={optionId(index)}
                    role="option"
                    aria-selected={isSelected}
                    data-active={isActive ? 'true' : undefined}
                    data-selected={isSelected ? 'true' : undefined}
                    onMouseEnter={() => setActiveIndex(index)}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => selectSession(s.id)}
                    className="odak-session-option flex items-center justify-between gap-3 rounded-xl px-3 py-2.5 cursor-pointer transition-colors"
                  >
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex items-center gap-2 min-w-0">
                        <span
                          className={`w-1.5 h-1.5 rounded-full shrink-0 ${statusDotClass(status)}`}
                          aria-hidden="true"
                        />
                        <span className="font-mono font-bold text-xs truncate">
                          {s.shortCode}
                        </span>
                        <span
                          data-status={status}
                          className="odak-session-status-badge px-1.5 py-0.5 rounded-md text-[10px] font-semibold shrink-0"
                        >
                          {statusLabel}
                        </span>
                      </div>
                      {s.name && (
                        <span className="odak-session-option-name block text-[11px] truncate pl-3.5">
                          {s.name}
                        </span>
                      )}
                    </div>
                    {isSelected && (
                      <Check className="odak-session-check w-4 h-4 shrink-0" aria-hidden="true" />
                    )}
                  </div>
                );
              })}
            </div>
          </div>,
          document.body
        )
      : null;

  return (
    <div ref={rootRef} className="relative">
      <button
        ref={buttonRef}
        type="button"
        role="combobox"
        aria-label="Select school session"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open && activeIndex >= 0 ? optionId(activeIndex) : undefined}
        onClick={() => (open ? closeMenu() : openMenu('selected'))}
        onKeyDown={handleKeyDown}
        className="odak-session-trigger flex items-center gap-2 px-3 py-1.5 min-h-[36px] max-w-[240px] rounded-xl border text-xs transition-colors duration-150 cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-red-500/60"
      >
        <Calendar className="w-3.5 h-3.5 text-red-500 shrink-0" aria-hidden="true" />
        <span className="odak-session-trigger-label font-medium text-[11px] shrink-0">
          {sessionLabel} :
        </span>
        <span
          className={`w-1.5 h-1.5 rounded-full shrink-0 ${statusDotClass(selectedStatus)}`}
          aria-hidden="true"
        />
        <span className="font-mono font-bold text-xs truncate">
          {selectedSession.shortCode}
        </span>
        <ChevronDown
          className={`w-3.5 h-3.5 opacity-60 shrink-0 transition-transform duration-200 ${
            open ? 'rotate-180' : ''
          }`}
          aria-hidden="true"
        />
      </button>
      {popover}
    </div>
  );
});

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
    <header className="pwa-header-safe odak-header-surface sticky top-0 z-20 bg-[#0B0B0D]/95 backdrop-blur-md border-b border-white/10 px-4 sm:px-6 py-3 lg:py-4 shadow-2xs">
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

          {/* Desktop/tablet bespoke Session Dropdown (phones use row 2 below) */}
          <div className="hidden sm:block">
            <DesktopSessionDropdown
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
