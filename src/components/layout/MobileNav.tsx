import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  CalendarCheck2,
  CalendarRange,
  Clock,
  FileSpreadsheet,
  GraduationCap,
  Inbox,
  LayoutDashboard,
  Plus,
  Settings,
  Users,
  X,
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
 * Mobile-only rounded capsule bottom navigation (5 items):
 * 1. Dashboard  2. Demandes  3. Centered AI Chatbot (chatbot.png)  4. Plannings  5. Plus (+) Menu
 * Positioned with equal left, right, and bottom spacing (16px) above a subtle
 * non-interactive bottom gradient so normal browser and standalone PWA match.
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
  const [plusOpen, setPlusOpen] = useState(false);

  useEffect(() => {
    setPlusOpen(false);
  }, [currentSection, isAgentOpen]);

  useEffect(() => {
    if (!plusOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPlusOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [plusOpen]);

  const leftTabs: { id: NavSection; label: string; icon: React.ElementType; badge?: number }[] = [
    { id: 'dashboard', label: t.nav.dashboard, icon: LayoutDashboard },
    { id: 'requests', label: t.nav.requests, icon: Inbox, badge: pendingRequestsCount },
  ];

  const timetableTab: { id: NavSection; label: string; icon: React.ElementType } = {
    id: 'timetable',
    label: t.nav.timetable,
    icon: CalendarCheck2,
  };

  // Secondary routes use `target` so the main tabs stay distinct
  const plusItems: Array<{ target: NavSection; label: string; icon: React.ElementType; badge?: number }> = [
    { target: 'slots', label: t.nav.slots, icon: Clock },
    { target: 'exceptions', label: t.nav.exceptions, icon: AlertTriangle, badge: exceptionsCount },
    { target: 'sessions', label: t.nav.sessions, icon: CalendarRange },
    { target: 'students', label: t.nav.students, icon: GraduationCap },
    { target: 'teachers', label: t.nav.teachers, icon: Users },
    { target: 'imports', label: t.nav.imports, icon: FileSpreadsheet },
    { target: 'settings', label: t.nav.settings, icon: Settings },
  ];

  const plusActive = plusOpen || (!PRIMARY_ROUTE_IDS.has(currentSection) && !isAgentOpen);
  const TimetableIcon = timetableTab.icon;
  const timetableActive = currentSection === 'timetable' && !isAgentOpen;

  const navContent = (
    <>
      {/* Subtle non-interactive gradient behind the bottom navbar */}
      <div
        aria-hidden="true"
        className="lg:hidden pointer-events-none fixed inset-x-0 bottom-0 h-24 z-30 odak-mobile-nav-gradient"
      />

      {/* Backdrop + Floating Plus (+) Popover Menu */}
      {plusOpen && (
        <div className="lg:hidden fixed inset-0 z-50">
          <div
            aria-hidden="true"
            onClick={() => setPlusOpen(false)}
            className="fixed inset-0 bg-black/50"
          />
          <div
            role="menu"
            aria-label={t.nav.quickMenu}
            className="fixed bottom-[5.25rem] right-4 left-4 sm:left-auto sm:w-72 max-h-[65dvh] overflow-y-auto rounded-2xl bg-[#0B0B0D] border border-white/15 shadow-2xl p-2 space-y-1 odak-mobile-plus-menu"
          >
            <div className="flex items-center justify-between px-3 py-1.5 border-b border-white/10 mb-1">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-neutral-400">
                {t.nav.quickMenu}
              </span>
              <button
                type="button"
                onClick={() => setPlusOpen(false)}
                aria-label={t.common.close}
                className="p-1.5 rounded-lg text-neutral-400 hover:text-white hover:bg-white/10"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
            {plusItems.map((item) => {
              const Icon = item.icon;
              const isItemActive = currentSection === item.target;
              return (
                <a
                  key={item.target}
                  role="menuitem"
                  href={pathForSection(item.target)}
                  onClick={(e) => {
                    e.preventDefault();
                    setPlusOpen(false);
                    onSelectSection(item.target);
                  }}
                  aria-current={isItemActive ? 'page' : undefined}
                  className={`flex items-center justify-between gap-3 px-3 py-2.5 rounded-xl text-xs font-medium min-h-[44px] transition-colors ${
                    isItemActive
                      ? 'bg-red-600/15 text-red-400 border border-red-500/30 font-semibold'
                      : 'text-neutral-200 hover:bg-white/10'
                  }`}
                >
                  <span className="flex items-center gap-2.5 min-w-0">
                    <Icon className={`w-4 h-4 shrink-0 ${isItemActive ? 'text-red-400' : 'text-neutral-400'}`} />
                    <span className="truncate">{item.label}</span>
                  </span>
                  {item.badge && item.badge > 0 ? (
                    <span className="shrink-0 px-2 py-0.5 rounded-full bg-red-600 text-white text-[10px] font-bold">
                      {item.badge}
                    </span>
                  ) : null}
                </a>
              );
            })}
          </div>
        </div>
      )}

      {/* Rounded Capsule Mobile Navbar: Left (16px) = Right (16px) = Bottom (16px) */}
      <nav
        aria-label="Mobile Navigation"
        className="lg:hidden fixed bottom-4 inset-x-4 z-40 rounded-full bg-[#0B0B0D] border border-white/12 shadow-2xl px-1.5 odak-mobile-capsule"
      >
        <div className="grid grid-cols-5 h-14 items-center">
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
                  setPlusOpen(false);
                  if (isAgentOpen) onToggleAgent();
                  onSelectSection(tab.id);
                }}
                aria-current={isActive ? 'page' : undefined}
                className={`flex flex-col items-center justify-center h-full min-h-[44px] relative rounded-full transition-colors ${
                  isActive ? 'text-red-500 font-bold' : 'text-neutral-400 hover:text-neutral-200'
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

          {/* 3. Centered Prominent Circular AI Chatbot Button */}
          <div className="flex items-center justify-center h-full">
            <button
              type="button"
              onClick={() => {
                setPlusOpen(false);
                onToggleAgent();
              }}
              aria-label={t.nav.aiAssistant}
              aria-pressed={isAgentOpen}
              className={`w-12 h-12 rounded-full flex items-center justify-center transition-transform active:scale-95 shadow-lg ring-4 ring-[#08080A] odak-mobile-ai-btn ${
                isAgentOpen
                  ? 'bg-white text-red-600'
                  : 'bg-red-600 hover:bg-red-500 text-white'
              }`}
            >
              <img
                src="/chatbot.png"
                alt=""
                aria-hidden="true"
                className="w-8 h-8 object-contain pointer-events-none select-none drop-shadow-[0_2px_4px_rgba(0,0,0,0.45)]"
              />
            </button>
          </div>

          {/* 4. Plannings */}
          <a
            href={pathForSection(timetableTab.id)}
            onClick={(e) => {
              e.preventDefault();
              setPlusOpen(false);
              if (isAgentOpen) onToggleAgent();
              onSelectSection(timetableTab.id);
            }}
            aria-current={timetableActive ? 'page' : undefined}
            className={`flex flex-col items-center justify-center h-full min-h-[44px] rounded-full transition-colors ${
              timetableActive ? 'text-red-500 font-bold' : 'text-neutral-400 hover:text-neutral-200'
            }`}
          >
            <TimetableIcon className="w-[18px] h-[18px]" />
            <span className="text-[10px] mt-0.5 truncate max-w-[54px]">{timetableTab.label}</span>
          </a>

          {/* 5. Plus (+) Quick Menu */}
          <button
            type="button"
            onClick={() => setPlusOpen((v) => !v)}
            aria-expanded={plusOpen}
            aria-haspopup="menu"
            aria-label={t.nav.more}
            className={`flex flex-col items-center justify-center h-full min-h-[44px] relative rounded-full transition-colors ${
              plusActive ? 'text-red-500 font-bold' : 'text-neutral-400 hover:text-neutral-200'
            }`}
          >
            <div className="relative">
              <Plus className={`w-[18px] h-[18px] transition-transform duration-150 ${plusOpen ? 'rotate-45' : ''}`} />
              {exceptionsCount > 0 && (
                <span
                  aria-hidden="true"
                  className="absolute -top-1 -right-1.5 w-2 h-2 rounded-full bg-red-500"
                />
              )}
            </div>
            <span className="text-[10px] mt-0.5">{t.nav.more}</span>
          </button>
        </div>
      </nav>
    </>
  );

  if (typeof document !== 'undefined') {
    return createPortal(navContent, document.body);
  }
  return navContent;
};
