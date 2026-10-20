import React, { useState, useEffect } from 'react';
import {
  Plus,
  CheckCircle2,
  ShieldAlert,
  X,
  CalendarDays,
  FileSpreadsheet,
  RefreshCw,
  AlertTriangle,
  Check,
} from 'lucide-react';
import { useModalScrollLock } from '../../hooks/useModalScrollLock';
import { MakeUpRequest, MakeUpSlot, SchoolSession, SchoolSessionStatus } from '../../types';
import { useLanguage } from '../../i18n/LanguageContext';
import { getAuthHeaders } from '../../services/apiClient';
import { extractSpreadsheetId } from '../../services/sheetsFormat';
import { PageContainer, PageSection } from '../layout/PageMotion';
import {
  calculateSessionStatus,
  getSessionStatusLabel,
  getSessionStatusBadgeClass,
  getTodayInAlgiers,
} from '../../services/sessionService';

interface SchoolSessionsViewProps {
  sessions: SchoolSession[];
  activeSessionId: string;
  requests: MakeUpRequest[];
  slots: MakeUpSlot[];
  onSelectActiveSession: (id: string) => void;
  onAddSession: (newSession: SchoolSession) => void;
  onUpdateSessionStatus?: (id: string, status: SchoolSessionStatus) => void;
  onUpdateSessionSheets: (sessionId: string, spreadsheetId: string, worksheetName: string, connectionStatus: 'CONNECTED' | 'CONNECTION_ERROR') => void;
}

export const SchoolSessionsView: React.FC<SchoolSessionsViewProps> = ({
  sessions,
  activeSessionId,
  requests,
  slots,
  onSelectActiveSession,
  onAddSession,
  onUpdateSessionStatus,
  onUpdateSessionSheets,
}) => {
  const { t, language } = useLanguage();
  const [isAddModalOpen, setIsAddModalOpen] = useState(false);
  const [name, setName] = useState('');
  const [shortCode, setShortCode] = useState('');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [isCreating, setIsCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  // Freeze the page behind whichever modal is open; restore on close.
  useModalScrollLock(isAddModalOpen);
  useEffect(() => {
    if (!isAddModalOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setIsAddModalOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isAddModalOpen]);

  // Per-session Google Sheets config modal state
  const [editingSession, setEditingSession] = useState<SchoolSession | null>(null);
  const [spreadsheetIdInput, setSpreadsheetIdInput] = useState('');
  const [isTestingConnection, setIsTestingConnection] = useState(false);

  useModalScrollLock(!!editingSession);
  useEffect(() => {
    if (!editingSession) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setEditingSession(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [editingSession]);
  const [testResult, setTestResult] = useState<{
    success: boolean;
    message: string;
  } | null>(null);

  const handleCreate = (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !shortCode.trim() || isCreating) return;
    setIsCreating(true);
    setCreateError(null);

    const start = startDate || getTodayInAlgiers();
    const end = endDate || '2027-06-30';
    const computedStatus = calculateSessionStatus(start, end);

    const newId = `sess-${shortCode.toLowerCase().replace(/[^a-z0-9]/g, '-')}-${Date.now().toString().slice(-4)}`;
    const newSession: SchoolSession = {
      id: newId,
      name: name.trim(),
      shortCode: shortCode.toUpperCase().trim(),
      startDate: start,
      endDate: end,
      status: computedStatus,
      totalStudents: 0,
      totalRequests: 0,
      connectionStatus: 'NOT_CONFIGURED',
    };

    try {
      onAddSession(newSession);
      setIsAddModalOpen(false);
      setName('');
      setShortCode('');
      setStartDate('');
      setEndDate('');
    } finally {
      setIsCreating(false);
    }
  };

  const handleOpenSheetsModal = (sess: SchoolSession) => {
    setEditingSession(sess);
    setSpreadsheetIdInput(sess.spreadsheetId || '');
    setTestResult(null);
  };

  const handleTestAndSaveSheets = async (saveAfterTest = false) => {
    if (!editingSession) return;
    setIsTestingConnection(true);
    setTestResult(null);

    // Pasted URLs → bare IDs so test, save, and imports resolve the same file.
    const normalizedId = extractSpreadsheetId(spreadsheetIdInput);

    try {
      const res = await fetch('/api/sheets/test-spreadsheet', {
        method: 'POST',
        headers: getAuthHeaders(),
        credentials: 'include',
        body: JSON.stringify({ spreadsheetId: normalizedId }),
      });
      const data = await res.json();
      if (data.connected) {
        setTestResult({ success: true, message: data.message });
        if (saveAfterTest) {
          onUpdateSessionSheets(editingSession.id, normalizedId, '', 'CONNECTED');
          setEditingSession(null);
        }
      } else {
        setTestResult({ success: false, message: data.message || 'Échec de connexion au tableur.' });
        if (saveAfterTest) {
          onUpdateSessionSheets(editingSession.id, normalizedId, '', 'CONNECTION_ERROR');
        }
      }
    } catch (err: any) {
      setTestResult({ success: false, message: err.message || 'Erreur réseau lors du test de connexion.' });
      if (saveAfterTest) {
        onUpdateSessionSheets(editingSession.id, normalizedId, '', 'CONNECTION_ERROR');
      }
    } finally {
      setIsTestingConnection(false);
    }
  };

  return (
    <PageContainer className="space-y-6 max-w-7xl mx-auto">
      {/* Non-Negotiable Invariant Banner */}
      <PageSection className="p-4 rounded-xl bg-neutral-900 border border-neutral-800 text-white flex items-start gap-3">
        <ShieldAlert className="w-5 h-5 text-red-500 shrink-0 mt-0.5" />
        <div className="text-xs space-y-1">
          <p className="font-bold text-sm text-white">
            {t.sessions.isolationNoticeTitle}
          </p>
          <p className="text-neutral-300 leading-relaxed">
            {t.sessions.isolationNoticeDesc} Chaque session possède son propre tableur Google Sheets et ses données isolées.
          </p>
        </div>
      </PageSection>

      {/* Header Bar */}
      <PageSection className="flex items-center justify-between">
        <div>
          <h2 className="text-base font-bold text-white">
            {t.sessions.headerTitle}
          </h2>
          <p className="text-xs text-neutral-400">
            {t.sessions.headerSubtitle}
          </p>
        </div>
        <button
          onClick={() => setIsAddModalOpen(true)}
          className="flex items-center gap-1.5 px-3 py-2 rounded-lg bg-red-600 hover:bg-red-700 text-white font-bold text-xs shadow-2xs transition cursor-pointer"
        >
          <Plus className="w-4 h-4" />
          <span>{t.sessions.newSessionBtn}</span>
        </button>
      </PageSection>

      {/* Sessions Grid */}
      <PageSection className="grid grid-cols-1 md:grid-cols-3 gap-5">
        {sessions.map((sess) => {
          const isActive = sess.id === activeSessionId;
          const reqCount = requests.filter((r) => r.schoolSessionId === sess.id).length;
          const slotCount = slots.filter((s) => s.schoolSessionId === sess.id).length;

          // Dynamically calculate chronological session status from configured start and end dates
          const dynamicStatus = calculateSessionStatus(sess.startDate, sess.endDate);
          const statusLabel = getSessionStatusLabel(dynamicStatus, language);
          const statusBadgeClass = getSessionStatusBadgeClass(dynamicStatus);

          return (
            <div
              key={sess.id}
              className={`rounded-2xl p-5 border transition-all relative flex flex-col justify-between ${
                isActive
                  ? 'bg-[#0B0B0D] border-red-600 shadow-md ring-2 ring-red-600/20'
                  : 'bg-[#0B0B0D] border-white/10 hover:border-white/25'
              }`}
            >
              <div>
                <div className="flex items-center justify-between">
                  <span className="font-mono text-xs font-black px-2 py-0.5 rounded bg-white/10 text-neutral-100">
                    {sess.shortCode}
                  </span>
                  <span
                    className={`text-[10px] font-extrabold px-2.5 py-0.5 rounded-full ${statusBadgeClass}`}
                  >
                    {statusLabel}
                  </span>
                </div>

                <h3 className="text-base font-bold text-white mt-2.5">{sess.name}</h3>
                <p className="text-xs text-neutral-400 mt-0.5 font-mono">ID: {sess.id}</p>

                <div className="mt-4 pt-3 border-t border-white/10 space-y-2 text-xs">
                  <div className="flex justify-between text-neutral-400">
                    <span>{t.sessions.datesRange}</span>
                    <span className="font-medium text-neutral-100">{sess.startDate} — {sess.endDate}</span>
                  </div>
                  <div className="flex justify-between text-neutral-400">
                    <span>{t.sessions.requestsCount}</span>
                    <span className="font-bold text-white tabular-nums">{reqCount}</span>
                  </div>
                  <div className="flex justify-between text-neutral-400">
                    <span>{t.sessions.slotsConfigured}</span>
                    <span className="font-bold text-white tabular-nums">{slotCount}</span>
                  </div>

                  {/* Google Sheets per-session status indicator */}
                  <div className="pt-2 mt-2 border-t border-white/10 flex items-center justify-between">
                    <div className="flex items-center gap-1.5 text-neutral-300">
                      <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-300" />
                      <span className="font-semibold">Google Sheets</span>
                    </div>
                    <button
                      onClick={() => handleOpenSheetsModal(sess)}
                      className={`text-[11px] font-bold px-2 py-1 rounded border transition cursor-pointer ${
                        sess.spreadsheetId
                          ? sess.connectionStatus === 'CONNECTION_ERROR'
                            ? 'bg-amber-500/15 text-amber-200 border-amber-500/30 hover:bg-amber-500/25'
                            : 'bg-emerald-500/15 text-emerald-200 border-emerald-500/30 hover:bg-emerald-500/25'
                          : 'bg-white/10 text-neutral-300 border-white/10 hover:bg-white/15'
                      }`}
                    >
                      {sess.spreadsheetId ? (sess.connectionStatus === 'CONNECTION_ERROR' ? 'Erreur connexion' : 'Connecté') : 'Configurer ID'}
                    </button>
                  </div>
                </div>
              </div>

              {/* Action Button */}
              <div className="mt-5 pt-3 border-t border-white/10 flex items-center justify-between">
                {isActive ? (
                  <span className="text-xs font-bold text-emerald-300 flex items-center gap-1.5">
                    <CheckCircle2 className="w-4 h-4" /> {t.sessions.currentActive}
                  </span>
                ) : (
                  <button
                    onClick={() => {
                      onSelectActiveSession(sess.id);
                    }}
                    className="w-full py-2 px-3 rounded-lg border border-white/10 hover:border-red-600 bg-[#0B0B0D] hover:bg-red-500/15 text-neutral-100 hover:text-red-300 font-bold text-xs transition cursor-pointer"
                  >
                    {t.sessions.setActiveBtn}
                  </button>
                )}
              </div>
            </div>
          );
        })}

        {sessions.length === 0 && (
          <div className="col-span-full py-12 text-center text-neutral-400 text-xs bg-[#0B0B0D] rounded-xl border border-white/10 p-8 space-y-2">
            <CalendarDays className="w-8 h-8 text-neutral-300 mx-auto" />
            <p className="font-semibold text-neutral-300">Aucune session scolaire configurée</p>
            <p className="text-neutral-400 text-[11px]">
              Créez votre première session (ex: Session Septembre 2026) pour commencer la gestion des rattrapages.
            </p>
            <button
              type="button"
              onClick={() => setIsAddModalOpen(true)}
              className="mt-2 inline-flex items-center gap-1.5 px-3.5 py-2 bg-red-600 hover:bg-red-700 text-white font-bold rounded-lg text-xs cursor-pointer shadow-xs"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Créer une première session</span>
            </button>
          </div>
        )}
      </PageSection>

      {/* Add Session Modal */}
      {isAddModalOpen && (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-6 pt-[max(1rem,env(safe-area-inset-top))] pb-0 sm:pb-6 overflow-hidden" role="dialog" aria-modal="true">
          <div className="fixed inset-0 odak-modal-overlay" onClick={() => setIsAddModalOpen(false)} />
          <div className="odak-modal-scroll relative w-full max-w-md max-h-[calc(100dvh-3.5rem)] sm:max-h-[82vh] overflow-y-auto bg-[#0B0B0D] border-t sm:border border-white/10 rounded-t-2xl sm:rounded-2xl rounded-b-none sm:rounded-b-2xl shadow-2xl p-5 pb-[max(1.75rem,calc(env(safe-area-inset-bottom)+1rem))] sm:p-6">
            <div className="flex items-center justify-between pb-3 border-b border-white/10">
              <h3 className="text-sm font-bold text-white">{t.sessions.modalTitle}</h3>
              <button
                onClick={() => setIsAddModalOpen(false)}
                className="text-neutral-400 hover:text-white cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={handleCreate} className="mt-4 space-y-3 text-xs">
              <div>
                <label className="block font-semibold text-neutral-300 mb-1">{t.sessions.fullNameLabel}</label>
                <input
                  type="text"
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Ex: Session Janvier 2027"
                  className="w-full p-2 bg-black/60 border border-white/10 rounded-lg text-neutral-100"
                />
              </div>
              <div>
                <label className="block font-semibold text-neutral-300 mb-1">{t.sessions.shortCodeLabel}</label>
                <input
                  type="text"
                  required
                  value={shortCode}
                  onChange={(e) => setShortCode(e.target.value)}
                  placeholder="JAN-27"
                  className="w-full p-2 bg-black/60 border border-white/10 rounded-lg uppercase text-neutral-100"
                />
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block font-semibold text-neutral-300 mb-1">{t.sessions.startDate}</label>
                  <input
                    type="date"
                    value={startDate}
                    onChange={(e) => setStartDate(e.target.value)}
                    className="w-full p-2 bg-black/60 border border-white/10 rounded-lg text-neutral-100"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-neutral-300 mb-1">{t.sessions.endDate}</label>
                  <input
                    type="date"
                    value={endDate}
                    onChange={(e) => setEndDate(e.target.value)}
                    className="w-full p-2 bg-black/60 border border-white/10 rounded-lg text-neutral-100"
                  />
                </div>
              </div>
              <div className="pt-2 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setIsAddModalOpen(false)}
                  disabled={isCreating}
                  className="px-4 py-2 border border-white/10 rounded-lg text-neutral-400 hover:bg-white/5 cursor-pointer disabled:opacity-50"
                >
                  {t.common.cancel}
                </button>
                <button
                  type="submit"
                  disabled={isCreating}
                  className="px-4 py-2 bg-red-600 text-white font-bold rounded-lg hover:bg-red-700 cursor-pointer disabled:opacity-50"
                >
                  {isCreating ? 'Enregistrement…' : t.common.save}
                </button>
              </div>
              {createError && (
                <p className="text-[11px] font-semibold text-red-200 bg-red-500/15 border border-red-500/30 rounded-lg px-2.5 py-2">
                  {createError}
                </p>
              )}
            </form>
          </div>
        </div>
      )}

      {/* Per-Session Google Sheets Configuration Modal */}
      {editingSession && (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-6 pt-[max(1rem,env(safe-area-inset-top))] pb-0 sm:pb-6 overflow-hidden" role="dialog" aria-modal="true">
          <div className="fixed inset-0 odak-modal-overlay" onClick={() => setEditingSession(null)} />
          <div className="odak-modal-scroll relative w-full max-w-lg max-h-[calc(100dvh-3.5rem)] sm:max-h-[82vh] overflow-y-auto bg-[#0B0B0D] border-t sm:border border-white/10 rounded-t-2xl sm:rounded-2xl rounded-b-none sm:rounded-b-2xl shadow-2xl p-5 pb-[max(1.75rem,calc(env(safe-area-inset-bottom)+1rem))] sm:p-6 space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-white/10">
              <div className="flex items-center gap-2">
                <FileSpreadsheet className="w-5 h-5 text-emerald-300" />
                <h3 className="text-sm font-bold text-white">
                  Configuration Google Sheets — {editingSession.name}
                </h3>
              </div>
              <button
                onClick={() => setEditingSession(null)}
                className="text-neutral-400 hover:text-white cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="space-y-3 text-xs">
              <p className="text-neutral-400 leading-relaxed">
                Chaque session scolaire se connecte à son propre Google Spreadsheet. L'onglet des réponses au formulaire est détecté et lu automatiquement. Les identifiants du compte de service (Google Service Account) restent partagés en arrière-plan.
              </p>

              <div>
                <label className="block font-semibold text-neutral-300 mb-1">
                  Google Spreadsheet ID (ID du tableur)
                </label>
                <input
                  type="text"
                  value={spreadsheetIdInput}
                  onChange={(e) => setSpreadsheetIdInput(e.target.value)}
                  placeholder="URL ou ID du Google Sheet"
                  className="w-full p-2.5 font-mono bg-black/60 border border-white/10 rounded-lg text-xs text-neutral-100"
                />
                <p className="text-[11px] text-neutral-400 mt-1">
                  Extrait de l'URL du Google Sheet entre <code className="bg-white/10 px-1 py-0.5 rounded">/d/</code> et <code className="bg-white/10 px-1 py-0.5 rounded">/edit</code>.
                </p>
              </div>

              {testResult && (
                <div
                  className={`p-3 rounded-lg border text-xs flex items-start gap-2.5 ${
                    testResult.success
                      ? 'bg-emerald-500/15 text-emerald-200 border-emerald-500/30'
                      : 'bg-red-500/15 text-red-200 border-red-500/30'
                  }`}
                >
                  {testResult.success ? (
                    <Check className="w-4 h-4 text-emerald-300 shrink-0 mt-0.5" />
                  ) : (
                    <AlertTriangle className="w-4 h-4 text-red-300 shrink-0 mt-0.5" />
                  )}
                  <div className="space-y-0.5">
                    <p className="font-bold">
                      {testResult.success ? 'Connexion réussie' : 'Échec de connexion'}
                    </p>
                    <p className="text-[11px] leading-relaxed">{testResult.message}</p>
                  </div>
                </div>
              )}
            </div>

            <div className="pt-3 border-t border-white/10 flex items-center justify-between">
              <button
                type="button"
                onClick={() => handleTestAndSaveSheets(false)}
                disabled={isTestingConnection || !spreadsheetIdInput.trim()}
                className="flex items-center gap-1.5 px-3.5 py-2 border border-white/10 rounded-lg text-neutral-100 hover:bg-white/5 font-bold text-xs disabled:opacity-50 cursor-pointer"
              >
                {isTestingConnection ? (
                  <RefreshCw className="w-3.5 h-3.5 animate-spin text-neutral-400" />
                ) : (
                  <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-300" />
                )}
                <span>Tester la connexion</span>
              </button>

              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setEditingSession(null)}
                  className="px-3.5 py-2 border border-white/10 rounded-lg text-neutral-400 hover:bg-white/5 cursor-pointer text-xs"
                >
                  {t.common.cancel}
                </button>
                <button
                  type="button"
                  onClick={() => handleTestAndSaveSheets(true)}
                  disabled={isTestingConnection || !spreadsheetIdInput.trim()}
                  className="px-4 py-2 bg-red-600 text-white font-bold rounded-lg hover:bg-red-700 cursor-pointer text-xs disabled:opacity-50 shadow-xs"
                >
                  Enregistrer & Connecter
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </PageContainer>
  );
};
