import React, { useState, useEffect } from 'react';
import { NavSection, Sidebar } from './components/layout/Sidebar';
import { Header } from './components/layout/Header';
import { MobileNav } from './components/layout/MobileNav';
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
import {
  ExceptionItem,
  MakeUpRequest,
  MakeUpSlot,
  SchoolSession,
  SchoolSessionStatus,
  Student,
  Teacher,
  TelegramTemplate,
  TimetableSlot,
  DEFAULT_TELEGRAM_TEMPLATES,
} from './types';
import { DEFAULT_SCHEDULING_CONFIG, SchedulingRuleConfig } from './services/schedulingEngine';
import { ApiClient } from './services/apiClient';
import { AuthenticatedUser } from './server/auth';
import { enrichSessionWithComputedStatus, enrichSessionsWithComputedStatus } from './services/sessionService';
import { useLanguage } from './i18n/LanguageContext';
import { motion, AnimatePresence } from 'motion/react';

export default function App() {
  const { language, t } = useLanguage();

  // Authentication State — Initially unauthenticated until verified by server session
  const [isVerifyingSession, setIsVerifyingSession] = useState(true);
  const [currentUser, setCurrentUser] = useState<AuthenticatedUser | null>(null);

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
  const [telegramTemplates, setTelegramTemplates] = useState<TelegramTemplate[]>(DEFAULT_TELEGRAM_TEMPLATES);

  // Navigation State
  const [currentSection, setCurrentSection] = useState<NavSection>('dashboard');
  const [requestsInitialFilter, setRequestsInitialFilter] = useState<string>('ALL');
  const [selectedRequestForDetail, setSelectedRequestForDetail] = useState<MakeUpRequest | null>(null);

  // Toast Feedback State
  const [toastMessage, setToastMessage] = useState<{ text: string; type: 'success' | 'info' | 'error' } | null>(
    null
  );
  const [isRefreshing, setIsRefreshing] = useState(false);

  const showToast = (text: string, type: 'success' | 'info' | 'error' = 'success') => {
    setToastMessage({ text, type });
    setTimeout(() => setToastMessage(null), 3500);
  };

  const handleManualRefresh = async () => {
    setIsRefreshing(true);
    await loadPersistedData();
    setIsRefreshing(false);
    showToast('Données synchronisées avec succès.', 'info');
  };

  // Background polling every 30 seconds & window focus refresh for live dashboard updates
  useEffect(() => {
    if (!currentUser) return;
    const interval = setInterval(() => {
      loadPersistedData();
    }, 30000);

    const handleFocus = () => {
      loadPersistedData();
    };

    window.addEventListener('focus', handleFocus);
    return () => {
      clearInterval(interval);
      window.removeEventListener('focus', handleFocus);
    };
  }, [currentUser]);

  // 1. Initial Session Verification (Server-Side)
  useEffect(() => {
    let isMounted = true;
    async function verifySession() {
      try {
        const me = await ApiClient.getCurrentUser();
        if (isMounted) {
          if (me.authenticated && me.user) {
            setCurrentUser(me.user);
            await loadPersistedData();
          } else {
            setCurrentUser(null);
          }
        }
      } catch {
        if (isMounted) setCurrentUser(null);
      } finally {
        if (isMounted) setIsVerifyingSession(false);
      }
    }

    verifySession();
    return () => {
      isMounted = false;
    };
  }, []);

  // Load real records from server persistence
  const loadPersistedData = async () => {
    try {
      const data = await ApiClient.getAppData();
      const rawSessions = data.schoolSessions || [];
      const enrichedSessions = enrichSessionsWithComputedStatus(rawSessions);
      setSchoolSessions(enrichedSessions);
      setActiveSessionId(
        data.activeSessionId || (enrichedSessions[0] ? enrichedSessions[0].id : '')
      );
      setTeachers(data.teachers || []);
      setStudents(data.students || []);
      setTimetable(data.timetable || []);
      setSlots(data.slots || []);
      setRequests(data.requests || []);
      setExceptions(data.exceptions || []);
      if (data.schedulingConfig) setSchedulingConfig(data.schedulingConfig);
      if (data.telegramTemplates) setTelegramTemplates(data.telegramTemplates);
    } catch (err: any) {
      if (err.message === 'UNAUTHORIZED') {
        setCurrentUser(null);
      }
    }
  };

  // Sync state changes to server persistence
  const syncToServer = async (patch: any) => {
    try {
      await ApiClient.saveAppData(patch);
    } catch (err: any) {
      if (err.message === 'UNAUTHORIZED') {
        setCurrentUser(null);
      }
    }
  };

  // Active Session Object
  const activeSession = schoolSessions.find((s) => s.id === activeSessionId) || schoolSessions[0];

  // Derived Counts for Badges
  const pendingRequestsCount = requests.filter(
    (r) =>
      (!activeSession || r.schoolSessionId === activeSession.id) &&
      (r.status === 'NEW' || r.status === 'READY_FOR_REVIEW' || r.status === 'AWAITING_STUDENT')
  ).length;

  const exceptionsCount = exceptions.filter(
    (e) => (!activeSession || e.schoolSessionId === activeSession.id) && !e.resolved
  ).length;

  // Authentication Handlers
  const handleLoginSuccess = async (user: AuthenticatedUser) => {
    setCurrentUser(user);
    await loadPersistedData();
    showToast(
      language === 'fr'
        ? `Bienvenue, ${user.name} !`
        : `Welcome back, ${user.name}!`
    );
  };

  const handleLogout = async () => {
    await ApiClient.logout();
    setCurrentUser(null);
    showToast(language === 'fr' ? 'Déconnexion effectuée.' : 'Logged out.', 'info');
  };

  // Data Mutation Handlers
  const handleSelectActiveSession = (id: string) => {
    setActiveSessionId(id);
    syncToServer({ activeSessionId: id });
    const sess = schoolSessions.find((s) => s.id === id);
    if (sess) {
      showToast(`${t.common.activePeriod} ${sess.name}`);
    }
  };

  const handleUpdateRequest = (updated: MakeUpRequest) => {
    const nextRequests = requests.map((r) => (r.id === updated.id ? updated : r));
    // If request has a confirmed slot, update bookedCount
    let nextSlots = slots;
    if (updated.confirmedSlotId && updated.status === 'APPROVED') {
      nextSlots = slots.map((s) => {
        if (s.id === updated.confirmedSlotId) {
          return { ...s, bookedCount: Math.min(s.maxCapacity, s.bookedCount + 1) };
        }
        return s;
      });
      setSlots(nextSlots);
    }
    setRequests(nextRequests);
    syncToServer({ requests: nextRequests, slots: nextSlots });
    showToast(`${updated.id} mise à jour avec succès.`);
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
    syncToServer({ exceptions: nextExceptions });
    showToast(`${exceptionId} résolue.`);
  };

  const handleAddSchoolSession = (newSession: SchoolSession) => {
    const enriched = enrichSessionWithComputedStatus(newSession);
    const nextSessions = [...schoolSessions, enriched];
    setSchoolSessions(nextSessions);
    if (!activeSessionId) {
      setActiveSessionId(enriched.id);
    }
    syncToServer({ schoolSessions: nextSessions, activeSessionId: activeSessionId || enriched.id });
    showToast(`${enriched.name} créée avec succès.`);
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
    const nextSessions = schoolSessions.map((s) => {
      if (s.id === sessionId) {
        return {
          ...s,
          spreadsheetId,
          worksheetName,
          connectionStatus,
          lastSyncedAt: new Date().toISOString(),
          lastSyncResult: connectionStatus === 'CONNECTED' ? 'Connexion validée avec succès' : 'Échec de connexion',
        };
      }
      return s;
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

  const handleToggleSlotActive = (slotId: string) => {
    const nextSlots = slots.map((s) => {
      if (s.id === slotId) return { ...s, isActive: !s.isActive };
      return s;
    });
    setSlots(nextSlots);
    syncToServer({ slots: nextSlots });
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
    const existingIds = new Set(requests.map((r) => r.id));
    const nonDuplicates = newRequests.filter((r) => !existingIds.has(r.id));
    const nextRequests = [...nonDuplicates, ...requests];
    setRequests(nextRequests);
    syncToServer({ requests: nextRequests });
    showToast(`${nonDuplicates.length} demandes importées avec succès.`);
    setCurrentSection('requests');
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
    } catch {
      showToast('Échec du chargement de la fixture.', 'error');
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
      } catch {
        showToast('Échec de la réinitialisation.', 'error');
      }
    }
  };

  // Navigation from Dashboard
  const handleDashboardNavigate = (section: NavSection, filter?: string) => {
    if (filter) {
      setRequestsInitialFilter(filter);
    }
    setCurrentSection(section);
  };

  // 2. Initial Session Check Screen
  if (isVerifyingSession) {
    return (
      <div className="min-h-screen bg-neutral-950 flex flex-col justify-center items-center p-6 text-white select-none">
        <img
          src="/logo.png"
          alt="ODAK AKADEMIE"
          className="h-12 w-auto max-w-[200px] object-contain mb-4"
        />
        <div className="w-6 h-6 border-2 border-neutral-700 border-t-red-600 rounded-full animate-spin mb-3" />
        <p className="text-xs text-neutral-400 font-medium">
          Vérification de la session administrateur...
        </p>
      </div>
    );
  }

  // 3. Unauthenticated Visitor Flow (RULE 4: NEVER opens directly on dashboard)
  if (!currentUser) {
    return <LoginView onLoginSuccess={handleLoginSuccess} />;
  }

  // 4. Authenticated Administrator Workspace Flow
  return (
    <div className="flex h-screen bg-neutral-100 text-neutral-900 font-sans overflow-hidden">
      {/* Desktop Dark Sidebar */}
      <Sidebar
        currentSection={currentSection}
        onSelectSection={setCurrentSection}
        pendingRequestsCount={pendingRequestsCount}
        exceptionsCount={exceptionsCount}
        activeSession={activeSession}
        currentUser={currentUser}
        onLogout={handleLogout}
      />

      {/* Main Content Viewport */}
      <div className="flex-1 flex flex-col h-screen overflow-hidden">
        {/* Top Header */}
        <Header
          currentSection={currentSection}
          sessions={schoolSessions}
          activeSessionId={activeSessionId}
          onSelectSession={handleSelectActiveSession}
          onRefresh={handleManualRefresh}
          isRefreshing={isRefreshing}
        />

        {/* Offline Connectivity Notification Banner */}
        <OfflineIndicator />

        {/* Dynamic Main Workspace Content */}
        <main className="flex-1 overflow-y-auto p-4 sm:p-6 lg:p-8 pb-20 lg:pb-8">
          <AnimatePresence mode="wait">
            {currentSection === 'dashboard' && (
              <DashboardView
                key="dashboard"
                requests={requests}
                exceptions={exceptions}
                slots={slots}
                activeSession={activeSession}
                onNavigate={handleDashboardNavigate}
                onOpenRequest={(req) => {
                  setSelectedRequestForDetail(req);
                  setCurrentSection('requests');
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
                telegramTemplates={telegramTemplates}
                initialFilter={requestsInitialFilter}
                onUpdateRequest={handleUpdateRequest}
              />
            )}

            {currentSection === 'exceptions' && (
              <ExceptionQueueView
                key="exceptions"
                exceptions={exceptions}
                requests={requests}
                students={students}
                activeSession={activeSession}
                onResolveException={handleResolveException}
                onNavigateToRequest={() => {
                  setRequestsInitialFilter('ALL');
                  setCurrentSection('requests');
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
                onSelectSession={handleSelectActiveSession}
                onSaveTimetable={(newTimetable) => {
                  setTimetable(newTimetable);
                  syncToServer({ timetable: newTimetable });
                  showToast('Emploi du temps mis à jour avec succès.');
                }}
              />
            )}

            {currentSection === 'slots' && (
              <MakeUpSlotsView
                key="slots"
                slots={slots}
                teachers={teachers}
                activeSession={activeSession}
                onAddSlot={handleAddSlot}
                onToggleSlotActive={handleToggleSlotActive}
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
                teachers={teachers}
                onUpdateTeacherZoom={handleUpdateTeacherZoom}
              />
            )}

            {currentSection === 'imports' && (
              <ImportView
                key="imports"
                activeSession={activeSession}
                onImportRequests={handleImportRequests}
              />
            )}

            {currentSection === 'settings' && (
              <SettingsView
                key="settings"
                schedulingConfig={schedulingConfig}
                telegramTemplates={telegramTemplates}
                currentUser={currentUser}
                onSaveSchedulingConfig={(c) => {
                  setSchedulingConfig(c);
                  syncToServer({ schedulingConfig: c });
                }}
                onSaveTelegramTemplates={(t) => {
                  setTelegramTemplates(t);
                  syncToServer({ telegramTemplates: t });
                }}
                onLoadDevFixture={handleLoadDevFixture}
                onClearAllData={handleClearAllData}
              />
            )}
          </AnimatePresence>
        </main>
      </div>

      {/* Mobile Bottom Navigation & Drawer */}
      <MobileNav
        currentSection={currentSection}
        onSelectSection={setCurrentSection}
        pendingRequestsCount={pendingRequestsCount}
        exceptionsCount={exceptionsCount}
        activeSession={activeSession}
        currentUser={currentUser}
        onLogout={handleLogout}
      />

      {/* Toast Notification */}
      {toastMessage && (
        <div className="fixed bottom-16 lg:bottom-6 right-6 z-50 animate-bounce">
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
    </div>
  );
}
