import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { NavSection, Sidebar } from './components/layout/Sidebar';
import { Header } from './components/layout/Header';
import { MobileNav } from './components/layout/MobileNav';
import { MorePage } from './components/layout/MorePage';
import { OfflineIndicator } from './components/layout/OfflineIndicator';
import { DashboardView } from './components/dashboard/DashboardView';
import { RequestsView } from './components/requests/RequestsView';
import { ExceptionQueueView } from './components/exceptions/ExceptionQueueView';
import { SchoolSessionsView } from './components/sessions/SchoolSessionsView';
import { TimetableView } from './components/timetable/TimetableView';
import { MakeUpSlotsView } from './components/timetable/MakeUpSlotsView';
import { StudentsView } from './components/people/StudentsView';
import { TeachersView } from './components/people/TeachersView';
import { ImportView } from './components/imports/ImportView';
import { SettingsView } from './components/settings/SettingsView';
import { LoginView } from './components/auth/LoginView';
import { ORMAgentChat } from './components/ai/ORMAgentChat';
import { AgentConfirmResponse } from './services/aiClient';
import {
  ExceptionItem,
  MakeUpRequest,
  MakeUpSlot,
  SchoolSession,
  SchoolSessionStatus,
  Student,
  Teacher,
  TimetableSlot,
} from './types';
import { DEFAULT_SCHEDULING_CONFIG, SchedulingRuleConfig } from './services/schedulingEngine';
import {
  ApiClient,
  authorizedFetch,
  isUnauthorizedError,
  resetSessionExpiredNotification,
  subscribeSessionExpired,
} from './services/apiClient';
import { AuthenticatedUser } from './server/auth';
import { enrichSessionWithComputedStatus, enrichSessionsWithComputedStatus, applySessionSheetsUpdate } from './services/sessionService';
import { collapseExactDuplicateIds, isAwaitingTreatment, isManualQueueCase, reconcileImport, repairFabricatedImportFields, resolveTeachers, restoreAutoReleasedRejections } from './services/planningManage';
import { applyHistorySnapshots, historyEntryStale } from './services/historyUtils';
import { parseRequestsQuery, pathForSection, sectionFromPath } from './services/routing';
import { markAnalysisStaleIfChanged } from './services/aiAnalysisUtils';
import { AppState } from './services/storage';
import { shouldPausePolling } from './services/pollBackoff';
import { useLanguage } from './i18n/LanguageContext';
import { motion, AnimatePresence, useReducedMotion } from 'motion/react';
import { isStandaloneOrIOS } from './components/layout/PageMotion';

export default function App() {
  const { language, t } = useLanguage();
  const reduceMotion = useReducedMotion();
  const disableRouteMotion = Boolean(reduceMotion) || isStandaloneOrIOS();

  // Authentication State — Initially unauthenticated until verified by server session
  const [isVerifyingSession, setIsVerifyingSession] = useState(true);
  const [currentUser, setCurrentUser] = useState<AuthenticatedUser | null>(null);
  const [loginReason, setLoginReason] = useState<'SESSION_EXPIRED' | null>(null);
  const [reauthRequired, setReauthRequired] = useState(false);
  const currentUserRef = useRef<AuthenticatedUser | null>(null);
  const reauthRequiredRef = useRef(false);
  const isLoggingOutRef = useRef(false);
  const expirationHandledRef = useRef(false);

  // Administrative Workspace State — Real records persisted on server
  const [activeSessionId, setActiveSessionId] = useState<string>('');
  const [schoolSessions, setSchoolSessions] = useState<SchoolSession[]>([]);
  const [teachers, setTeachers] = useState<Teacher[]>([]);
  const [students, setStudents] = useState<Student[]>([]);
  const [timetable, setTimetable] = useState<TimetableSlot[]>([]);
  const [slots, setSlots] = useState<MakeUpSlot[]>([]);
  const [requests, setRequests] = useState<MakeUpRequest[]>([]);
  const [exceptions, setExceptions] = useState<ExceptionItem[]>([]);
  const [schedulingConfig, setSchedulingConfig] = useState<SchedulingRuleConfig>(DEFAULT_SCHEDULING_CONFIG);
  const [isAgentOpen, setIsAgentOpen] = useState(false);

  // Navigation State — synced with the address bar (real page URLs).
  const [currentSection, setCurrentSection] = useState<NavSection>(() =>
    sectionFromPath(window.location.pathname) || 'dashboard'
  );
  // Last data-load failure (non-auth). Distinguishes a failed API load from
  // genuinely empty records so views never render fake successful zeros.
  const [dataError, setDataError] = useState<string | null>(null);
  // True after the first load settles (success or failure) — dashboard shows
  // skeletons instead of misleading zeros only before this point, never on
  // background refreshes.
  const [dataReady, setDataReady] = useState(false);
  const [requestsInitialFilter, setRequestsInitialFilter] = useState<string | undefined>(() => {
    if (sectionFromPath(window.location.pathname) !== 'requests') return undefined;
    // No explicit ?treatment means restore persisted session filters (or default ALL).
    return new URLSearchParams(window.location.search).has('treatment')
      ? parseRequestsQuery(window.location.search).treatment
      : undefined;
  });
  const [requestsInitialSearch, setRequestsInitialSearch] = useState<string>(() =>
    sectionFromPath(window.location.pathname) === 'requests'
      ? parseRequestsQuery(window.location.search).q
      : ''
  );

  /**
   * Central navigation: section state + address bar stay in sync so every
   * page has a working URL (direct open, refresh, Back/Forward, new tab).
   */
  const navigate = (section: NavSection, filter?: string) => {
    if (section === 'requests') {
      setRequestsInitialFilter(filter);
    }
    setCurrentSection(section);
    try {
      const url =
        filter !== undefined
          ? pathForSection(section, { treatment: filter })
          : pathForSection(section);
      window.history.pushState({ section }, '', url);
    } catch {
      /* non-browser/test environments */
    }
  };

  // Browser Back/Forward restores section + shareable requests state.
  useEffect(() => {
    const onPopState = () => {
      const section = sectionFromPath(window.location.pathname) || 'dashboard';
      setCurrentSection(section);
      if (section === 'requests') {
        const parsed = parseRequestsQuery(window.location.search);
        setRequestsInitialFilter(
          new URLSearchParams(window.location.search).has('treatment')
            ? parsed.treatment
            : undefined
        );
        setRequestsInitialSearch(parsed.q);
      }
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);
  const [selectedRequestForDetail, setSelectedRequestForDetail] = useState<MakeUpRequest | null>(null);
  // Sidebar collapsed state — single source of truth, persisted per device.
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => AppState.getSidebarCollapsed());
  const handleToggleSidebar = () => {
    setSidebarCollapsed((v) => {
      AppState.setSidebarCollapsed(!v);
      return !v;
    });
  };
  // Appearance — Settings-only switch, persisted per device, dark default.
  const [theme, setTheme] = useState<'dark' | 'light'>(() => AppState.getTheme());
  const syncThemeSurfaces = useCallback((activeTheme: 'dark' | 'light') => {
    const bg = activeTheme === 'light' ? '#ffffff' : '#08080a';
    const root = document.documentElement;
    root.dataset.theme = activeTheme;
    root.style.backgroundColor = bg;
    root.style.colorScheme = activeTheme;
    if (document.body) {
      document.body.style.backgroundColor = bg;
    }
    const rootEl = document.getElementById('root');
    if (rootEl) {
      rootEl.style.backgroundColor = bg;
    }
    // PWA/Android/iOS system bars paint the safe area with theme-color: keep it
    // identical to the shell so app switching or overscroll never shows gray.
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', activeTheme === 'light' ? '#ffffff' : '#08080A');
  }, []);

  useEffect(() => {
    syncThemeSurfaces(theme);
    AppState.setTheme(theme);
  }, [theme, syncThemeSurfaces]);

  // iOS Safari / standalone PWA snapshot & resume guard:
  // Synchronize opaque theme surfaces on visibilitychange/pagehide/pageshow
  // without mutating #root opacity or forcing root re-renders (which promotes
  // #root to an offscreen CALayer and triggers WebKit gray tiles on resume).
  useEffect(() => {
    let rafId = 0;
    const syncOnResume = () => {
      syncThemeSurfaces(theme);
      cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        syncThemeSurfaces(theme);
      });
    };
    const onVisibility = () => {
      syncOnResume();
    };
    const onPageHide = () => {
      syncThemeSurfaces(theme);
    };
    const onPageShow = () => {
      syncOnResume();
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', onPageShow);
    return () => {
      cancelAnimationFrame(rafId);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('pageshow', onPageShow);
    };
  }, [theme, syncThemeSurfaces]);

  // Circular theme reveal from the pressed control (View Transitions API).
  // Falls back to an instant switch when unsupported or reduced-motion.
  const applyTheme = useCallback((next: 'dark' | 'light', origin?: { x: number; y: number }) => {
    const doc = document as Document & {
      startViewTransition?: (cb: () => void) => { finished: Promise<void> };
    };
    const prefersReduced =
      typeof window !== 'undefined' && window.matchMedia
        ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
        : false;
    if (!doc.startViewTransition || prefersReduced) {
      setTheme(next);
      return;
    }
    const root = document.documentElement;
    if (origin) {
      root.style.setProperty('--theme-reveal-x', `${origin.x}px`);
      root.style.setProperty('--theme-reveal-y', `${origin.y}px`);
    }
    root.classList.add('theme-reveal-active');
    const transition = doc.startViewTransition(() => {
      document.documentElement.dataset.theme = next;
      setTheme(next);
    });
    transition.finished.finally(() => root.classList.remove('theme-reveal-active'));
  }, []);

  // Toast Feedback State
  const [toastMessage, setToastMessage] = useState<{ text: string; type: 'success' | 'info' | 'error' } | null>(
    null
  );
  const [isRefreshing, setIsRefreshing] = useState(false);

  const showToast = (text: string, type: 'success' | 'info' | 'error' = 'success') => {
    setToastMessage({ text, type });
    setTimeout(() => setToastMessage(null), 3500);
  };

  const handleAgentMutationsCommitted = (res: AgentConfirmResponse) => {
    if (res.updatedRequests && res.updatedRequests.length > 0) {
      const byId = new Map(res.updatedRequests.map((r) => [r.id, r]));
      setRequests((prev) => prev.map((r) => byId.get(r.id) || r));
    }
    if (res.updatedSlots && res.updatedSlots.length > 0) {
      setSlots(res.updatedSlots);
    }
    const lessonsToApply = [
      ...(res.updatedLessons || []),
      ...(res.updatedLesson ? [res.updatedLesson] : []),
    ];
    if (lessonsToApply.length > 0) {
      const lessonById = new Map(lessonsToApply.map((l) => [l.id, l]));
      setTimetable((prev) => prev.map((l) => lessonById.get(l.id) || l));
    }
    if (res.message) {
      showToast(res.message, res.ok ? 'success' : 'error');
    }
    void loadPersistedData();
  };

  // Top-bar synchronise action: invokes the SAME authenticated backend sync
  // pipeline as the cron and the Imports page (POST /api/sheets/sync), then
  // reloads persisted data and reports a truthful summary. Never a bare page
  // refresh and never a success toast on failure. A guard prevents overlapping
  // runs from rapid clicks.
  const syncInFlightRef = useRef(false);
  const handleManualRefresh = async () => {
    if (syncInFlightRef.current) return;
    const syncSession =
      schoolSessions.find((s) => s.id === activeSessionId) ||
      schoolSessions.find((s) => (s.spreadsheetId || '').trim()) ||
      schoolSessions[0];
    const syncErrorMessages: Record<string, string> = language === 'fr'
      ? {
          MISSING_SESSION_ID: 'Sélectionnez la session à synchroniser.',
          SESSION_NOT_FOUND: "La session sélectionnée n'existe plus.",
          SESSION_NOT_CONFIGURED: `Aucun tableur Google n'est enregistré${syncSession?.shortCode ? ` pour ${syncSession.shortCode}` : ''}. Enregistrez son URL dans Importer.`,
          SHEETS_PLACEHOLDER_ID: `Le tableur enregistré${syncSession?.shortCode ? ` pour ${syncSession.shortCode}` : ''} est un exemple. Remplacez-le par le vrai tableur dans Importer.`,
        }
      : {
          MISSING_SESSION_ID: 'Select the session to synchronize.',
          SESSION_NOT_FOUND: 'The selected session no longer exists.',
          SESSION_NOT_CONFIGURED: `No Google spreadsheet is saved${syncSession?.shortCode ? ` for ${syncSession.shortCode}` : ''}. Save its URL in Import.`,
          SHEETS_PLACEHOLDER_ID: `The spreadsheet saved${syncSession?.shortCode ? ` for ${syncSession.shortCode}` : ''} is an example. Replace it with the real sheet in Import.`,
        };
    if (!syncSession || !(syncSession.spreadsheetId || '').trim()) {
      showToast(syncErrorMessages.SESSION_NOT_CONFIGURED, 'error');
      return;
    }

    syncInFlightRef.current = true;
    setIsRefreshing(true);
    try {
      const res = await authorizedFetch('/api/sheets/sync', {
        method: 'POST',
        body: JSON.stringify({ schoolSessionId: syncSession.id }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data) {
        const errorCode = data?.error;
        showToast(
          syncErrorMessages[errorCode] ||
            data?.message ||
            `Synchronisation impossible (HTTP_${res.status}).`,
          'error'
        );
        return;
      }
      const sessionResult = Array.isArray(data.sessions) ? data.sessions[0] : null;
      if (!sessionResult) {
        showToast('Synchronisation impossible : réponse serveur incomplète.', 'error');
        return;
      }
      const fresh = sessionResult.fresh || 0;
      const refreshed = sessionResult.refreshed || 0;
      const conflicts = sessionResult.conflicts || 0;
      const unchanged = sessionResult.unchanged || 0;
      const reloadOk = await loadPersistedData();
      if (!reloadOk) {
        showToast('Synchronisation terminée mais le rechargement a échoué. Réessayez.', 'error');
        return;
      }
      if (sessionResult.outcome === 'failed') {
        showToast(
          `Synchronisation échouée pour ${syncSession.shortCode} (${sessionResult.errorCode || 'SYNC_FAILED'}). Aucune donnée existante modifiée.`,
          'error'
        );
      } else if (sessionResult.outcome === 'skipped') {
        showToast(
          syncErrorMessages[sessionResult.skipReason] ||
            `Synchronisation ignorée pour ${syncSession.shortCode}.`,
          'error'
        );
      } else if (fresh === 0 && refreshed === 0 && conflicts === 0) {
        showToast(`Synchronisation terminée : aucune nouvelle demande, ${unchanged} inchangée(s).`, 'info');
      } else {
        const parts = [
          `${fresh} nouvelle(s)`,
          `${refreshed} actualisée(s)`,
          `${unchanged} inchangée(s)`,
        ];
        if (conflicts > 0) parts.push(`${conflicts} conflit(s) à vérifier`);
        showToast(`Synchronisation terminée : ${parts.join(', ')}.`, 'success');
      }
    } catch (err: any) {
      if (!isUnauthorizedError(err)) {
        showToast(`Synchronisation impossible (${err?.message || 'réseau'}).`, 'error');
      }
    } finally {
      setIsRefreshing(false);
      syncInFlightRef.current = false;
    }
  };

  // Polling failure backoff: after 3 consecutive load failures the 30s
  // interval pauses (no backend/console flooding). Focus or manual refresh
  // retries and resumes polling on success.
  const aliveRef = useRef(true);
  const loadFailuresRef = useRef(0);
  const lastDataLoadAtRef = useRef(0);
  const lastAppliedAppDataRef = useRef<unknown>(null);
  const [pollPaused, setPollPaused] = useState(false);
  const [sessionVerifyError, setSessionVerifyError] = useState<{
    errorCode?: string;
    message: string;
  } | null>(null);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  // Centralized single-fire session-expiration handler:
  // Preserves active workspace, open modals, and mid-treatment drafts underneath
  // a non-destructive re-authentication overlay instead of unmounting the UI.
  const handleSessionExpired = useCallback(() => {
    if (!currentUserRef.current || isLoggingOutRef.current || expirationHandledRef.current) {
      return;
    }
    expirationHandledRef.current = true;
    reauthRequiredRef.current = true;
    syncInFlightRef.current = false;
    setIsRefreshing(false);
    loadFailuresRef.current = 0;
    setPollPaused(false);
    setReauthRequired(true);
    setLoginReason('SESSION_EXPIRED');
  }, []);

  useEffect(() => {
    currentUserRef.current = currentUser;
  }, [currentUser]);

  useEffect(() => {
    return subscribeSessionExpired(handleSessionExpired);
  }, [handleSessionExpired]);

  // Proactive silent session keepalive: renews cookies/tokens before expiry
  // on periodic activity, tab return, and network reconnect without interrupting work.
  useEffect(() => {
    if (!currentUser) return;
    const keepAlive = () => {
      if (!currentUserRef.current || isLoggingOutRef.current || reauthRequiredRef.current || expirationHandledRef.current) {
        return;
      }
      void ApiClient.refreshSessionIfNeeded(true);
    };
    const interval = setInterval(keepAlive, 10 * 60 * 1000);
    const onVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        keepAlive();
      }
    };
    window.addEventListener('online', keepAlive);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility);
    }
    return () => {
      clearInterval(interval);
      window.removeEventListener('online', keepAlive);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility);
      }
    };
  }, [currentUser]);

  // Background polling every 30 seconds (paused when tab is hidden) &
  // debounced window focus / visibility refresh for live dashboard updates
  useEffect(() => {
    if (!currentUser || pollPaused || reauthRequired) return;
    const POLL_FOCUS_COOLDOWN_MS = 15000;

    const interval = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      if (!currentUserRef.current || isLoggingOutRef.current || expirationHandledRef.current || reauthRequiredRef.current) return;
      void loadPersistedData();
    }, 30000);

    const triggerForegroundRefresh = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      if (!currentUserRef.current || isLoggingOutRef.current || expirationHandledRef.current || reauthRequiredRef.current) return;
      if (Date.now() - lastDataLoadAtRef.current < POLL_FOCUS_COOLDOWN_MS) return;
      void loadPersistedData();
    };

    const handleFocus = () => {
      triggerForegroundRefresh();
    };
    const handleVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        triggerForegroundRefresh();
      }
    };

    window.addEventListener('focus', handleFocus);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibility);
    }
    return () => {
      clearInterval(interval);
      window.removeEventListener('focus', handleFocus);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibility);
      }
    };
  }, [currentUser, pollPaused, reauthRequired]);

  // 1. Initial Session Verification (Server-Side)
  const verifySession = useCallback(async (isActive: () => boolean = () => aliveRef.current) => {
    setIsVerifyingSession(true);
    try {
      const me = await ApiClient.getCurrentUser();
      if (!isActive()) return;
      if (me.authenticated && me.user) {
        currentUserRef.current = me.user;
        expirationHandledRef.current = false;
        setSessionVerifyError(null);
        setLoginReason(null);
        setCurrentUser(me.user);
        void loadPersistedData();
      } else if (me.transientError) {
        // Never drop user into an empty dashboard or pretend session is revoked on 503/quota outage.
        setSessionVerifyError({
          errorCode: me.errorCode || 'SERVER_UNAVAILABLE',
          message:
            me.message ||
            'La base de données est momentanément indisponible. Vérifiez la connexion ou le quota.',
        });
      } else {
        setSessionVerifyError(null);
        currentUserRef.current = null;
        setCurrentUser(null);
      }
    } catch {
      if (isActive()) {
        setSessionVerifyError({
          errorCode: 'SERVER_UNAVAILABLE',
          message:
            'Impossible de joindre le serveur pour vérifier la session. Réessayez dans un instant.',
        });
      }
    } finally {
      if (isActive()) setIsVerifyingSession(false);
    }
  }, []);

  useEffect(() => {
    let isMounted = true;
    void verifySession(() => isMounted);
    return () => {
      isMounted = false;
    };
  }, [verifySession]);

  // Load real records from server persistence (Neon PostgreSQL first).
  // Never auto-switches the selected session: keeps the current selection
  // when still valid, else the server's activeSessionId when valid, else first.
  // Returns true on success. Tracks consecutive failures for polling backoff
  // and never updates state after disposal.
  const loadPersistedData = async (): Promise<boolean> => {
    if (!currentUserRef.current || isLoggingOutRef.current || expirationHandledRef.current) {
      return false;
    }
    try {
      const data = await ApiClient.getAppData();
      if (aliveRef.current) setDataReady(true);
      if (!aliveRef.current || !currentUserRef.current || isLoggingOutRef.current || expirationHandledRef.current) {
        return false;
      }
      lastDataLoadAtRef.current = Date.now();
      if (lastAppliedAppDataRef.current === data) {
        loadFailuresRef.current = 0;
        if (pollPaused) setPollPaused(false);
        setDataError(null);
        return true;
      }
      lastAppliedAppDataRef.current = data;
      const rawSessions = data.schoolSessions || [];
      const enrichedSessions = enrichSessionsWithComputedStatus(rawSessions);
      setSchoolSessions(enrichedSessions);
      setActiveSessionId((prev) => {
        const ids = new Set(enrichedSessions.map((s) => s.id));
        if (prev && ids.has(prev)) return prev;
        if (data.activeSessionId && ids.has(data.activeSessionId)) return data.activeSessionId;
        return enrichedSessions[0] ? enrichedSessions[0].id : '';
      });
      setTeachers(data.teachers || []);
      setStudents(data.students || []);
      setTimetable(data.timetable || []);
      setSlots(data.slots || []);
      // One-time audited repair: records stamped with historically hardcoded
      // import defaults (t-weber + default schedule + GRP-*-SOIR) get those
      // fields cleared. Runs once — repaired records no longer match.
      const collapsed = collapseExactDuplicateIds(data.requests || []);
      const restored = restoreAutoReleasedRejections(collapsed.requests);
      const repaired = repairFabricatedImportFields(restored.requests);
      setRequests(repaired.requests);
      setExceptions(data.exceptions || []);
      if (data.schedulingConfig) setSchedulingConfig(data.schedulingConfig);
      loadFailuresRef.current = 0;
      if (pollPaused) setPollPaused(false);
      setDataError(null);
      if (repaired.repairedCount > 0 || collapsed.collapsedCount > 0 || restored.restoredCount > 0) {
        syncToServer({ requests: repaired.requests });
        const parts: string[] = [];
        if (repaired.repairedCount > 0) {
          parts.push(`${repaired.repairedCount} demande(s) historique(s) nettoyée(s)`);
        }
        if (collapsed.collapsedCount > 0) {
          parts.push(`${collapsed.collapsedCount} doublon(s) exact(s) supprimé(s)`);
        }
        if (restored.restoredCount > 0) {
          parts.push(`${restored.restoredCount} rejet(s) rouge(s) restauré(s)`);
        }
        showToast(`${parts.join(' ; ')} : décisions conservées.`, 'info');
      }
      return true;
    } catch (err: any) {
      if (!aliveRef.current) return false;
      setDataReady(true);
      if (isUnauthorizedError(err)) {
        handleSessionExpired();
        return false;
      }
      setDataError(err.serverMessage || err.message || 'Échec du chargement des données.');
      loadFailuresRef.current += 1;
      const isQuota = err.code === 'DATABASE_QUOTA_EXCEEDED';
      if ((isQuota || shouldPausePolling(loadFailuresRef.current)) && !pollPaused) {
        setPollPaused(true);
        showToast(
          isQuota
            ? 'Quota base de données atteint : synchronisation en pause (mode éco).'
            : 'Synchronisation en pause après des échecs répétés. Actualisez manuellement.',
          'error'
        );
      }
      return false;
    }
  };

  // Sync state changes to server persistence.
  // Returns true only when the server confirms the commit; shows a real
  // error toast otherwise. Callers must handle `false` (e.g. rollback).
  const syncToServer = async (patch: any): Promise<boolean> => {
    if (!currentUserRef.current || isLoggingOutRef.current || expirationHandledRef.current) {
      return false;
    }
    try {
      await ApiClient.saveAppData(patch);
      return true;
    } catch (err: any) {
      if (isUnauthorizedError(err)) {
        handleSessionExpired();
      } else if (err.serverMessage) {
        showToast(err.serverMessage, 'error');
      } else if (err.message === 'PAYLOAD_TOO_LARGE') {
        showToast('Données trop volumineuses pour la requête. Importez un niveau à la fois.', 'error');
      } else {
        showToast('Échec de l’enregistrement sur le serveur. Modifications non validées.', 'error');
      }
      return false;
    }
  };

  // Active Session Object
  const activeSession = schoolSessions.find((s) => s.id === activeSessionId) || schoolSessions[0];

  // Single source of truth for teacher lists: authoritative records merged
  // with real Planning-derived names. Teachers page, slot dropdowns, and
  // planning filters all read this — never separate datasets.
  const resolvedTeachers = useMemo(() => resolveTeachers(teachers, timetable), [teachers, timetable]);

  // Derived Counts for Badges
  const pendingRequestsCount = requests.filter(
    (r) =>
      (!activeSession || r.schoolSessionId === activeSession.id) &&
      (r.status === 'NEW' || r.status === 'READY_FOR_REVIEW' || r.status === 'AWAITING_STUDENT') &&
      isAwaitingTreatment(r)
  ).length;

  // Manual-only queue badge: deliberately sent cases, never system diagnostics.
  const exceptionsCount = exceptions.filter(
    (e) => isManualQueueCase(e) && (!activeSession || e.schoolSessionId === activeSession.id) && !e.resolved
  ).length;

  // Authentication Handlers
  const handleLoginSuccess = (user: AuthenticatedUser) => {
    const previousEmail = currentUserRef.current?.email?.toLowerCase() || '';
    const nextEmail = (user.email || '').toLowerCase();
    const resumingSameUser = Boolean(reauthRequiredRef.current && previousEmail && previousEmail === nextEmail);

    isLoggingOutRef.current = false;
    expirationHandledRef.current = false;
    reauthRequiredRef.current = false;
    resetSessionExpiredNotification();
    setReauthRequired(false);
    setLoginReason(null);
    currentUserRef.current = user;
    loadFailuresRef.current = 0;
    setPollPaused(false);
    setDataError(null);
    if (!resumingSameUser) {
      setSelectedRequestForDetail(null);
      setIsAgentOpen(false);
      setDataReady(false);
    }
    setCurrentUser(user);
    void loadPersistedData();
    showToast(
      language === 'fr'
        ? `Bienvenue, ${user.name} !`
        : `Welcome back, ${user.name}!`
    );
  };

  const handleLogout = async () => {
    isLoggingOutRef.current = true;
    expirationHandledRef.current = false;
    reauthRequiredRef.current = false;
    setReauthRequired(false);
    setLoginReason(null);
    setSelectedRequestForDetail(null);
    setIsAgentOpen(false);
    setDataError(null);
    loadFailuresRef.current = 0;
    setPollPaused(false);
    currentUserRef.current = null;
    setCurrentUser(null);
    try {
      if (typeof window !== 'undefined' && window.sessionStorage) {
        window.sessionStorage.removeItem('orm_requests_draft_v1');
        window.sessionStorage.removeItem('orm_bulk_draft_v1');
      }
    } catch {
      /* ignore restricted storage */
    }
    try {
      await ApiClient.logout();
    } finally {
      resetSessionExpiredNotification();
      isLoggingOutRef.current = false;
    }
  };

  // ---- Undo/Redo (session-scoped history) -------------------------------
  // Covers request mutations (status, schedule, reject, bulk, exceptions).
  // Persisted to sessionStorage: survives reloads in the same tab; a new
  // tab starts empty and Redo never survives a reload (stated in the UI).
  // Undo/redo application never records new history (no loops). A stale
  // check aborts when the live records no longer match (sync/import moved
  // on) instead of overwriting newer changes.
  interface HistoryEntry {
    id: string;
    label: string;
    at: number;
    requestIds: string[];
    beforeRequests: MakeUpRequest[];
    afterRequests: MakeUpRequest[];
    beforeSlots?: MakeUpSlot[];
    afterSlots?: MakeUpSlot[];
    beforeExceptions?: ExceptionItem[];
    afterExceptions?: ExceptionItem[];
    reloadSlots?: boolean;
  }
  const HISTORY_KEY = 'orm_history_v1';
  const HISTORY_CAP = 30;
  const [past, setPast] = useState<HistoryEntry[]>(() => {
    try {
      const raw = sessionStorage.getItem(HISTORY_KEY);
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr.slice(-HISTORY_CAP) : [];
    } catch {
      return [];
    }
  });
  const [future, setFuture] = useState<HistoryEntry[]>([]);
  const applyingHistory = React.useRef(false);
  useEffect(() => {
    try {
      sessionStorage.setItem(HISTORY_KEY, JSON.stringify(past.slice(-HISTORY_CAP)));
    } catch {
      /* storage full or unavailable — history stays in memory */
    }
  }, [past]);

  const pushHistory = (entry: Omit<HistoryEntry, 'id' | 'at'>) => {
    if (applyingHistory.current) return;
    const full: HistoryEntry = {
      ...entry,
      id: `h-${Date.now().toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`,
      at: Date.now(),
    };
    setPast((prev) => [...prev.slice(-(HISTORY_CAP - 1)), full]);
    setFuture([]);
  };

  const applyHistoryEntry = async (entry: HistoryEntry, direction: 'undo' | 'redo'): Promise<boolean> => {
    const wantUndo = direction === 'undo';
    if (historyEntryStale(requests, entry, direction)) {
      showToast(t.history.stale, 'error');
      return false;
    }
    applyingHistory.current = true;
    try {
      const snap = wantUndo ? entry.beforeRequests : entry.afterRequests;
      const mergedRequests = applyHistorySnapshots(requests, snap);
      const slotSnap = wantUndo ? entry.beforeSlots : entry.afterSlots;
      const mergedSlots = slotSnap || slots;
      const excSnap = wantUndo ? entry.beforeExceptions : entry.afterExceptions;
      const mergedExceptions = excSnap || exceptions;
      setRequests(mergedRequests);
      setSlots(mergedSlots);
      setExceptions(mergedExceptions);
      const patch: Record<string, unknown> = { requests: mergedRequests };
      if (mergedSlots !== slots) patch.slots = mergedSlots;
      if (mergedExceptions !== exceptions) patch.exceptions = mergedExceptions;
      const ok = await syncToServer(patch);
      if (!ok) {
        setRequests(requests);
        setSlots(slots);
        setExceptions(exceptions);
        showToast(t.history.failed, 'error');
        return false;
      }
      if (entry.reloadSlots) await loadPersistedData();
      if (wantUndo) {
        setPast((p) => p.filter((e) => e.id !== entry.id));
        setFuture((f) => [...f, entry]);
        showToast(t.history.undone, 'info');
      } else {
        setFuture((f) => f.filter((e) => e.id !== entry.id));
        setPast((p) => [...p.slice(-(HISTORY_CAP - 1)), entry]);
        showToast(t.history.redone, 'info');
      }
      return true;
    } finally {
      applyingHistory.current = false;
    }
  };

  const handleUndo = () => {
    const entry = past[past.length - 1];
    if (entry) void applyHistoryEntry(entry, 'undo');
  };
  const handleRedo = () => {
    const entry = future[future.length - 1];
    if (entry) void applyHistoryEntry(entry, 'redo');
  };

  // Keyboard: Ctrl/Cmd+Z undo, Ctrl/Cmd+Shift+Z or Ctrl+Y redo — never
  // while typing in a field.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 'z') {
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
          const tag = (e.target as HTMLElement)?.tagName;
          if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') {
            e.preventDefault();
            handleRedo();
          }
        }
        return;
      }
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      e.preventDefault();
      if (e.shiftKey) handleRedo();
      else handleUndo();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  // Data Mutation Handlers
  const handleSelectActiveSession = (id: string) => {
    const prev = activeSessionId;
    setActiveSessionId(id);
    // Fire-and-verify: reload from server; rollback selection on failure.
    syncToServer({ activeSessionId: id }).then((ok) => {
      if (!ok) {
        setActiveSessionId(prev);
      } else {
        loadPersistedData();
      }
    });
    const sess = schoolSessions.find((s) => s.id === id);
    if (sess) {
      showToast(`${t.common.activePeriod} ${sess.name}`);
    }
  };

  const handleUpdateRequest = async (updated: MakeUpRequest) => {
    // AI analysis refers to source fields — stale it when they changed.
    const withStaleCheck = markAnalysisStaleIfChanged(updated);
    const prev = requests.find((r) => r.id === withStaleCheck.id);
    if (!prev) return;
    const nextRequests = requests.map((r) => (r.id === withStaleCheck.id ? withStaleCheck : r));
    // Move seat counters ONLY on slot change (server-side treatment commits
    // already persist their own booking — recounting them here would double
    // book). Manual client-side approvals still move the counter.
    let nextSlots = slots;
    const prevSlot = prev?.confirmedSlotId;
    const nextSlot = withStaleCheck.confirmedSlotId;
    if (nextSlot && withStaleCheck.status === 'APPROVED' && prevSlot !== nextSlot) {
      nextSlots = slots.map((s) => {
        if (s.id === nextSlot) {
          return { ...s, bookedCount: Math.min(s.maxCapacity, s.bookedCount + 1) };
        }
        if (prevSlot && s.id === prevSlot) {
          return { ...s, bookedCount: Math.max(0, s.bookedCount - 1) };
        }
        return s;
      });
    } else if (!nextSlot && prevSlot && withStaleCheck.status === 'CANCELLED') {
      nextSlots = slots.map((s) =>
        s.id === prevSlot ? { ...s, bookedCount: Math.max(0, s.bookedCount - 1) } : s
      );
    }
    setRequests(nextRequests);
    setSlots(nextSlots);
    const ok = await syncToServer({ requests: nextRequests, slots: nextSlots });
    if (!ok) {
      // Never report success on failure: roll back to live state, no history.
      setRequests(requests);
      setSlots(slots);
      return;
    }
    // Record history only for meaningful treatment changes — note keystrokes
    // and AI attachments sync without polluting Undo.
    const TREATMENT_KEYS = [
      'status', 'sourceStatus', 'scheduledDate', 'confirmedSlotId', 'confirmedLesson',
      'proposedSlotId', 'zoomStatus', 'zoomLink', 'availabilityStatus',
    ] as const;
    const meaningful = TREATMENT_KEYS.some(
      (k) => JSON.stringify((prev as any)[k]) !== JSON.stringify((withStaleCheck as any)[k])
    );
    if (meaningful) {
      pushHistory({
        label: 'request-update',
        requestIds: [withStaleCheck.id],
        beforeRequests: [prev],
        afterRequests: [withStaleCheck],
        beforeSlots: slots,
        afterSlots: nextSlots,
      });
    }
    showToast(`${updated.id} mise à jour avec succès.`);
  };

  /**
   * Applies a server-committed treatment-status change (four status
   * controls): the server already persisted, so only local state + history
   * apply here — with rollback when the follow-up slot refresh fails.
   */
  const applyServerTreatment = (updated: MakeUpRequest, freshSlots: MakeUpSlot[]) => {
    const prev = requests.find((r) => r.id === updated.id);
    if (!prev) return;
    setRequests(requests.map((r) => (r.id === updated.id ? markAnalysisStaleIfChanged(updated) : r)));
    setSlots(freshSlots);
    pushHistory({
      label: 'treatment-status',
      requestIds: [updated.id],
      beforeRequests: [prev],
      afterRequests: [markAnalysisStaleIfChanged(updated)],
      beforeSlots: slots,
      afterSlots: freshSlots,
    });
  };

  /**
   * Applies server-committed bulk-treatment results wholesale (the server
   * already persisted decisions + seat counters — never recount locally),
   * then reloads to refresh slot counters and derived views.
   */
  const handleBulkRequests = (serverRequests: MakeUpRequest[]) => {
    const byId = new Map(serverRequests.map((r) => [r.id, markAnalysisStaleIfChanged(r)]));
    const before = requests.filter((r) => byId.has(r.id));
    const after = before.map((r) => byId.get(r.id)!);
    setRequests((prev) => prev.map((r) => byId.get(r.id) || r));
    if (before.length > 0) {
      pushHistory({
        label: 'bulk-treatment',
        requestIds: before.map((r) => r.id),
        beforeRequests: before,
        afterRequests: after,
        beforeSlots: slots,
        reloadSlots: true,
      });
    }
    void loadPersistedData();
  };

  /**
   * Sends a request to the manual Exception Queue with an explicit reason.
   * The original request is never deleted or modified beyond an audit entry.
   */
  const handleSendToExceptions = (requestId: string, reason: string) => {
    const target = requests.find((r) => r.id === requestId);
    if (!target) {
      showToast('Demande introuvable.', 'error');
      return;
    }
    if (exceptions.some((e) => e.requestId === requestId && e.manual === true && !e.resolved)) {
      showToast('Cette demande est déjà dans la file d’exceptions.', 'info');
      return;
    }
    const now = new Date().toLocaleString();
    const item: ExceptionItem = {
      id: `exc-manual-${Date.now().toString(36)}`,
      requestId: target.id,
      schoolSessionId: target.schoolSessionId,
      studentName: target.studentName,
      title: `Suivi manuel — ${target.studentName}`,
      type: 'MANUAL_REVIEW',
      severity: 'WARNING',
      explanation: reason.trim() || 'Envoyée manuellement pour intervention.',
      submittedInfo: {
        rawStudentName: target.studentName,
        rawLesson: target.missedLessonTitle,
        rawDate: target.missedDate,
        rawPhone: target.studentPhone,
      },
      suggestedAction: 'Arbitrer manuellement, puis résoudre sans supprimer la demande.',
      resolved: false,
      manual: true,
      sentBy: currentUser?.email || currentUser?.name || t.common.coordinator,
      sentAt: now,
    };
    const updated: MakeUpRequest = {
      ...target,
      auditLog: [
        {
          id: `aud-${Date.now().toString(36)}`,
          timestamp: now,
          action: 'EXCEPTION_SEND',
          performedBy: currentUser?.email || t.common.coordinator,
          details: `Envoyée vers la file d’exceptions : ${item.explanation}`.slice(0, 500),
        },
        ...target.auditLog,
      ],
    };
    const nextRequests = requests.map((r) => (r.id === target.id ? updated : r));
    const nextExceptions = [item, ...exceptions];
    setRequests(nextRequests);
    setExceptions(nextExceptions);
    syncToServer({ requests: nextRequests, exceptions: nextExceptions }).then((ok) => {
      if (!ok) {
        setRequests(requests);
        setExceptions(exceptions);
        return;
      }
      pushHistory({
        label: 'exception-send',
        requestIds: [target.id],
        beforeRequests: [target],
        afterRequests: [updated],
        beforeExceptions: exceptions,
        afterExceptions: nextExceptions,
      });
    });
    showToast('Demande envoyée vers la file d’exceptions.');
  };

  const handleResolveException = (exceptionId: string, resolutionAction: string) => {
    const nextExceptions = exceptions.map((e) => {
      if (e.id === exceptionId) {
        return {
          ...e,
          resolved: true,
          resolvedAt: new Date().toLocaleString(),
          resolvedAction: resolutionAction,
        };
      }
      return e;
    });
    setExceptions(nextExceptions);
    syncToServer({ exceptions: nextExceptions }).then((ok) => {
      if (!ok) {
        setExceptions(exceptions);
        return;
      }
      pushHistory({
        label: 'exception-resolve',
        requestIds: [],
        beforeRequests: [],
        afterRequests: [],
        beforeExceptions: exceptions,
        afterExceptions: nextExceptions,
      });
    });
    showToast(`${exceptionId} résolue.`);
  };

  const handleAddSchoolSession = (newSession: SchoolSession) => {
    const enriched = enrichSessionWithComputedStatus(newSession);
    // Guard against duplicate submissions (double-click / retry)
    if (schoolSessions.some((s) => s.id === enriched.id)) return;
    const nextSessions = [...schoolSessions, enriched];
    const nextActive = activeSessionId || enriched.id;
    setSchoolSessions(nextSessions);
    if (!activeSessionId) {
      setActiveSessionId(enriched.id);
    }
    // Verify against the authoritative server record; rollback on failure
    // so a rejected write is never displayed as saved.
    syncToServer({ schoolSessions: nextSessions, activeSessionId: nextActive }).then(
      async (ok) => {
        if (!ok) {
          setSchoolSessions(schoolSessions);
          showToast('Échec de la création de la session sur le serveur.', 'error');
          return;
        }
        await loadPersistedData();
        showToast(`${enriched.name} créée avec succès.`);
      }
    );
  };

  const handleUpdateSessionStatus = (
    id: string,
    status: SchoolSessionStatus
  ) => {
    const nextSessions = schoolSessions.map((s) => {
      if (s.id === id) return { ...s, status };
      return s;
    });
    setSchoolSessions(nextSessions);
    syncToServer({ schoolSessions: nextSessions });
  };

  const handleUpdateSessionSheets = (
    sessionId: string,
    spreadsheetId: string,
    worksheetName: string,
    connectionStatus: 'CONNECTED' | 'CONNECTION_ERROR'
  ) => {
    // Label/worksheet separation enforced by the shared pure helper.
    const nextSessions = applySessionSheetsUpdate(schoolSessions, sessionId, {
      spreadsheetId,
      worksheetName,
      connectionStatus,
    });
    setSchoolSessions(nextSessions);
    syncToServer({ schoolSessions: nextSessions });
    showToast(`Configuration Google Sheets mise à jour pour la session.`);
  };

  const handleAddSlot = (newSlot: MakeUpSlot) => {
    const nextSlots = [newSlot, ...slots];
    setSlots(nextSlots);
    syncToServer({ slots: nextSlots });
    showToast(`Nouveau créneau ouvert pour le ${newSlot.date}.`);
  };

  const handleUpdateTeacherZoom = (teacherId: string, zoomLink: string) => {
    const nextTeachers = teachers.map((t) => {
      if (t.id === teacherId) return { ...t, defaultZoomLink: zoomLink };
      return t;
    });
    setTeachers(nextTeachers);
    syncToServer({ teachers: nextTeachers });
    showToast('Lien Zoom enseignant mis à jour.');
  };

  const handleImportRequests = (newRequests: MakeUpRequest[]) => {
    // Strict session isolation: only import rows scoped to the active session.
    const scoped = activeSession
      ? newRequests.filter((r) => r.schoolSessionId === activeSession.id)
      : newRequests;
    // Reconciliation (pure helper): fresh rows pass, identical re-imports
    // are skipped, source-color changes preserve ORM decisions and open
    // reviewable conflicts instead of overwriting.
    const { nextRequests, nextExceptions, freshCount, conflictCount, refreshedCount } = reconcileImport(
      requests,
      scoped,
      exceptions
    );
    if (freshCount === 0 && conflictCount === 0 && refreshedCount === 0) {
      showToast('Aucune nouvelle demande : doublons ignorés.', 'info');
      navigate('requests', 'ALL');
      return;
    }
    setRequests(nextRequests);
    setExceptions(nextExceptions);
    syncToServer({ requests: nextRequests, exceptions: nextExceptions }).then(async (ok) => {
      if (!ok) {
        setRequests(requests);
        setExceptions(exceptions);
        showToast('Échec de l’import : données existantes préservées.', 'error');
        return;
      }
      await loadPersistedData();
      const parts = [`${freshCount} nouvelle(s)`];
      if (refreshedCount > 0) parts.push(`${refreshedCount} actualisée(s) depuis le tableur`);
      if (conflictCount > 0) parts.push(`${conflictCount} conflit(s) source à vérifier`);
      showToast(`Import : ${parts.join(', ')}.`);
    });
    navigate('requests', 'ALL');
  };

  // Development Fixtures Loader (RULE 2)
  const handleLoadDevFixture = async () => {
    try {
      const data = await ApiClient.loadDevFixture();
      setSchoolSessions(data.schoolSessions);
      setActiveSessionId(data.activeSessionId);
      setTeachers(data.teachers);
      setStudents(data.students);
      setTimetable(data.timetable);
      setSlots(data.slots);
      setRequests(data.requests);
      setExceptions(data.exceptions);
      showToast('Fixture de test ODAK chargée avec succès.');
    } catch (err: unknown) {
      if (!isUnauthorizedError(err)) {
        showToast('Échec du chargement de la fixture.', 'error');
      }
    }
  };

  // Reset to Empty State (RULE 2)
  const handleClearAllData = async () => {
    if (confirm('Voulez-vous réinitialiser toutes les données à l’état vide (0 enregistrement) ?')) {
      try {
        const data = await ApiClient.clearAllData();
        setSchoolSessions(data.schoolSessions);
        setActiveSessionId('');
        setTeachers([]);
        setStudents([]);
        setTimetable([]);
        setSlots([]);
        setRequests([]);
        setExceptions([]);
        showToast('Toutes les données ont été réinitialisées à vide.', 'info');
      } catch (err: unknown) {
        if (!isUnauthorizedError(err)) {
          showToast('Échec de la réinitialisation.', 'error');
        }
      }
    }
  };

  // Navigation from Dashboard
  const handleDashboardNavigate = (section: NavSection, filter?: string) => {
    navigate(section, filter);
  };

  // 2. Initial Session Check Screen (logoless, centered, large spinner)
  if (isVerifyingSession) {
    return (
      <div className="min-h-lvh w-full bg-[#08080A] lg:fixed lg:inset-0 flex flex-col justify-center items-center p-6 text-white select-none">
        <div className="w-10 h-10 border-[3px] border-neutral-700 border-t-red-600 rounded-full animate-spin mb-4" role="status" />
        <p className="text-xs text-neutral-400 font-medium">
          Vérification de la session administrateur...
        </p>
      </div>
    );
  }

  // 2b. Explicit actionable database/connection outage state on reload (never drops to 0-count dashboard)
  if (sessionVerifyError && !currentUser) {
    const isQuota = sessionVerifyError.errorCode === 'DATABASE_QUOTA_EXCEEDED';
    return (
      <div className="min-h-lvh w-full bg-[#08080A] lg:fixed lg:inset-0 flex flex-col justify-center items-center p-6 text-white">
        <div className="w-full max-w-md rounded-2xl border border-red-900/50 bg-[#111114] p-6 text-center shadow-2xl">
          <h1 className="text-lg font-semibold text-white mb-2">
            {isQuota ? 'Quota de base de données atteint' : 'Connexion au serveur indisponible'}
          </h1>
          <p className="text-sm text-neutral-300 mb-5 leading-relaxed">
            {sessionVerifyError.message}
          </p>
          <p className="text-xs text-neutral-500 mb-5 font-mono">
            {sessionVerifyError.errorCode || 'SERVER_UNAVAILABLE'}
          </p>
          <div className="flex items-center justify-center gap-3">
            <button
              type="button"
              onClick={() => void verifySession()}
              className="px-4 py-2 rounded-xl bg-red-600 hover:bg-red-500 text-white text-sm font-medium transition-colors"
            >
              Réessayer
            </button>
            <button
              type="button"
              onClick={() => {
                setSessionVerifyError(null);
                setCurrentUser(null);
              }}
              className="px-4 py-2 rounded-xl border border-neutral-700 hover:bg-neutral-800 text-neutral-200 text-sm font-medium transition-colors"
            >
              Aller à la connexion
            </button>
          </div>
        </div>
      </div>
    );
  }

  // 3. Unauthenticated Visitor Flow (RULE 4: NEVER opens directly on dashboard)
  if (!currentUser) {
    return <LoginView onLoginSuccess={handleLoginSuccess} initialReason={loginReason} />;
  }

  // 4. Authenticated Administrator Workspace Flow
  // Mobile/iOS PWA uses normal document flow (min-h-lvh) so WKWebView paints
  // directly to the root scroll layer without fixed-layer tile eviction or
  // bottom 34px clipping; desktop keeps lg:fixed lg:inset-0 inner scrolling.
  return (
    <div className="min-h-lvh w-full flex flex-col lg:flex-row lg:fixed lg:inset-0 bg-[#08080A] text-neutral-100 font-sans lg:overflow-hidden">
      {/* Desktop Dark Sidebar */}
      <Sidebar
        currentSection={currentSection}
        onSelectSection={navigate}
        pendingRequestsCount={pendingRequestsCount}
        exceptionsCount={exceptionsCount}
        activeSession={activeSession}
        currentUser={currentUser}
        onLogout={handleLogout}
        collapsed={sidebarCollapsed}
        onToggleCollapsed={handleToggleSidebar}
      />

      {/* Main Content Viewport */}
      <div className="flex-1 flex flex-col lg:h-full lg:min-h-0 min-w-0 lg:overflow-hidden">
        {/* Top Header */}
        <Header
          currentSection={currentSection}
          sessions={schoolSessions}
          activeSessionId={activeSessionId}
          onSelectSession={handleSelectActiveSession}
          onRefresh={handleManualRefresh}
          isRefreshing={isRefreshing}
          canUndo={past.length > 0}
          canRedo={future.length > 0}
          onUndo={handleUndo}
          onRedo={handleRedo}
        />

        {/* Offline Connectivity Notification Banner */}
        <OfflineIndicator />

        {/* Dynamic Main Workspace Content.
            Shared bottom rule (mobile): clears the 56px capsule with minimal
            breathing room. Desktop keeps lg:overflow-y-auto and lg:pb-0 / lg:pb-8. */}
        <main
          className={`flex-1 lg:min-h-0 lg:overflow-y-auto ${currentSection === 'dashboard' ? 'bg-[#08080A] p-0 pb-[4.5rem] lg:pb-0' : 'p-4 sm:p-6 lg:p-8 pb-[4.75rem] lg:pb-8'}`}
        >
          <AnimatePresence initial={false}>
            {/* Route-level opacity cross-fade reveal with opaque shell background (instant on iOS/standalone). */}
            <motion.div
              key={currentSection}
              initial={disableRouteMotion ? false : { opacity: 0.72 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: disableRouteMotion ? 1 : 0, transition: { duration: disableRouteMotion ? 0 : 0.14 } }}
              transition={{ duration: disableRouteMotion ? 0 : 0.22, ease: [0.32, 0.72, 0, 1] }}
              className="bg-[#08080A] min-h-full"
            >
            {currentSection === 'dashboard' && (
              <DashboardView
                key="dashboard"
                requests={requests}
                exceptions={exceptions}
                slots={slots}
                timetable={timetable}
                activeSession={activeSession}
                schoolSessions={schoolSessions}
                currentUser={currentUser}
                dataError={dataError}
                isLoading={!dataReady}
                onNavigate={handleDashboardNavigate}
                onSelectSession={handleSelectActiveSession}
                onRetryLoad={() => void loadPersistedData()}
                onOpenRequest={(req) => {
                  setSelectedRequestForDetail(req);
                  navigate('requests');
                }}
              />
            )}

            {currentSection === 'requests' && (
              <RequestsView
                key="requests"
                requests={requests}
                slots={slots}
                timetable={timetable}
                activeSession={activeSession}
                schedulingConfig={schedulingConfig}
                initialFilter={requestsInitialFilter}
                initialSearchQuery={requestsInitialSearch}
                initialSelectedRequest={selectedRequestForDetail}
                onClearInitialSelectedRequest={() => setSelectedRequestForDetail(null)}
                onUpdateRequest={handleUpdateRequest}
                onBulkUpdate={handleBulkRequests}
                onApplyServerTreatment={applyServerTreatment}
                onSendToExceptions={handleSendToExceptions}
                loadError={dataError}
                onNavigateToImports={() => navigate('imports')}
              />
            )}

            {currentSection === 'exceptions' && (
              <ExceptionQueueView
                key="exceptions"
                exceptions={exceptions}
                requests={requests}
                students={students}
                schoolSessions={schoolSessions}
                activeSession={activeSession}
                onResolveException={handleResolveException}
                onNavigateToRequest={() => {
                  navigate('requests', 'ALL');
                }}
              />
            )}

            {currentSection === 'sessions' && (
              <SchoolSessionsView
                key="sessions"
                sessions={schoolSessions}
                requests={requests}
                slots={slots}
                activeSessionId={activeSessionId}
                onSelectActiveSession={handleSelectActiveSession}
                onAddSession={handleAddSchoolSession}
                onUpdateSessionStatus={handleUpdateSessionStatus}
                onUpdateSessionSheets={handleUpdateSessionSheets}
              />
            )}

            {currentSection === 'timetable' && (
              <TimetableView
                key="timetable"
                timetable={timetable}
                teachers={teachers}
                schoolSessions={schoolSessions}
                activeSession={activeSession}
                requests={requests}
                slots={slots}
                onSelectSession={handleSelectActiveSession}
                onSaveTimetable={(newTimetable) => {
                  setTimetable(newTimetable);
                  syncToServer({ timetable: newTimetable });
                  showToast('Emploi du temps mis à jour avec succès.');
                }}
                onUpdateLesson={(updated) => {
                  // Server already persisted (transactional endpoint) — merge only.
                  setTimetable((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
                  showToast('Séance mise à jour avec succès.');
                }}
              />
            )}

            {currentSection === 'slots' && (
              <MakeUpSlotsView
                key="slots"
                slots={slots}
                teachers={resolvedTeachers}
                activeSession={activeSession}
                planningLessons={timetable}
                onAddSlot={handleAddSlot}
                requests={requests}
              />
            )}

            {currentSection === 'students' && (
              <StudentsView
                key="students"
                students={students}
                requests={requests}
                activeSession={activeSession}
              />
            )}

            {currentSection === 'teachers' && (
              <TeachersView
                key="teachers"
                teachers={resolvedTeachers}
                loadError={dataError}
                onUpdateTeacherZoom={handleUpdateTeacherZoom}
              />
            )}

            {currentSection === 'imports' && (
              <ImportView
                key="imports"
                activeSession={activeSession}
                onImportRequests={handleImportRequests}
                existingRequestIds={requests.map((r) => r.id)}
                isAdmin={currentUser?.role === 'Administrateur'}
                sessionRequests={requests}
                onSyncCompleted={() => {
                  loadPersistedData();
                }}
                onUpdateSessionSheets={handleUpdateSessionSheets}
                onAnalyzeComplete={(serverRequests) => {
                  // Server already persisted analyses — merge into local state only.
                  const byId = new Map(serverRequests.map((r) => [r.id, r]));
                  setRequests((prev) => prev.map((r) => byId.get(r.id) || r));
                }}
              />
            )}

            {currentSection === 'more' && (
              <MorePage
                key="more"
                currentSection={currentSection}
                onSelectSection={navigate}
                pendingRequestsCount={pendingRequestsCount}
                exceptionsCount={exceptionsCount}
                activeSession={activeSession}
                currentUser={currentUser}
                onLogout={handleLogout}
              />
            )}

            {currentSection === 'settings' && (
              <SettingsView
                key="settings"
                currentUser={currentUser}
                onLoadDevFixture={handleLoadDevFixture}
                onClearAllData={handleClearAllData}
                theme={theme}
                onThemeChange={applyTheme}
                onProfileUpdated={(u) => setCurrentUser(u)}
              />
            )}
            </motion.div>
          </AnimatePresence>
        </main>
      </div>

      {/* Mobile Bottom Navigation (rounded capsule with centered chatbot.png trigger) */}
      <MobileNav
        currentSection={currentSection}
        onSelectSection={navigate}
        pendingRequestsCount={pendingRequestsCount}
        exceptionsCount={exceptionsCount}
        isAgentOpen={isAgentOpen}
        onToggleAgent={() => setIsAgentOpen((v) => !v)}
      />

      {/* Unified ORM Operations AI Assistant (docked desktop side panel & mobile drawer) */}
      <ORMAgentChat
        isOpen={isAgentOpen}
        onOpen={() => setIsAgentOpen(true)}
        onClose={() => setIsAgentOpen(false)}
        activeSession={activeSession}
        currentUser={currentUser}
        onMutationsCommitted={handleAgentMutationsCommitted}
      />

      {/* Toast Notification */}
      {toastMessage && (
        <div className="fixed bottom-[4.75rem] lg:bottom-6 right-6 z-50 animate-bounce">
          <div
            className={`px-4 py-2.5 rounded-xl shadow-lg text-xs font-bold text-white flex items-center gap-2 ${
              toastMessage.type === 'error'
                ? 'bg-red-600'
                : toastMessage.type === 'info'
                ? 'bg-neutral-800'
                : 'bg-emerald-600'
            }`}
          >
            <span>{toastMessage.text}</span>
          </div>
        </div>
      )}

      {/* Non-destructive Re-authentication Overlay (keeps open modals & drafts intact) */}
      {reauthRequired && (
        <LoginView
          isReauthOverlay
          onLoginSuccess={handleLoginSuccess}
          initialReason={loginReason}
          onSwitchAccount={handleLogout}
        />
      )}
    </div>
  );
}
