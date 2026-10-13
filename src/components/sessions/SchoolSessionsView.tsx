import React, { useState } from 'react';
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
import { MakeUpRequest, MakeUpSlot, SchoolSession, SchoolSessionStatus } from '../../types';
import { useLanguage } from '../../i18n/LanguageContext';
import { getAuthHeaders } from '../../services/apiClient';
import { normalizeSheetsConfigInput } from '../../services/sheetsFormat';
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
  const { t } = useLanguage();
  const [isAddModalOpen, setIsAddModalOpen] = useState(false);
  const [name, setName] = useState('');
  const [shortCode, setShortCode] = useState('');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [isCreating, setIsCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  // Per-session Google Sheets config modal state
  const [editingSession, setEditingSession] = useState<SchoolSession | null>(null);
  const [spreadsheetIdInput, setSpreadsheetIdInput] = useState('');
  const [worksheetNameInput, setWorksheetNameInput] = useState('');
  const [isTestingConnection, setIsTestingConnection] = useState(false);
  const [isLoadingTabs, setIsLoadingTabs] = useState(false);
  const [discoveredTabs, setDiscoveredTabs] = useState<string[] | null>(null);
  // Worksheet verified against real tab inventory (picked or tested-found).
  // A hand-typed name that was never verified shows a warning, never a block.
  const [verifiedTab, setVerifiedTab] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<{
    success: boolean;
    message: string;
    worksheets?: string[];
    suggestions?: string[];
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
      worksheetName: 'Form Responses 1',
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
    setWorksheetNameInput(sess.worksheetName || 'Form Responses 1');
    setTestResult(null);
    setDiscoveredTabs(null);
    setVerifiedTab(null);
  };

  // Worksheet discovery: real tab inventory from the typed spreadsheet ID.
  const handleLoadTabs = async () => {
    const normalizedId = normalizeSheetsConfigInput(spreadsheetIdInput, '').spreadsheetId;
    if (!normalizedId || isLoadingTabs) return;
    setIsLoadingTabs(true);
    try {
      const res = await fetch('/api/sheets/worksheets', {
        method: 'POST',
        headers: getAuthHeaders(),
        credentials: 'include',
        body: JSON.stringify({ spreadsheetId: normalizedId }),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data && Array.isArray(data.worksheets)) {
        setDiscoveredTabs(data.worksheets);
      } else {
        setDiscoveredTabs([]);
        setTestResult({ success: false, message: data?.message || 'Impossible de lister les onglets de ce tableur.' });
      }
    } catch {
      setDiscoveredTabs([]);
      setTestResult({ success: false, message: 'Erreur réseau lors de la découverte des onglets.' });
    } finally {
      setIsLoadingTabs(false);
    }
  };

  const handleTestAndSaveSheets = async (saveAfterTest = false) => {
    if (!editingSession) return;
    setIsTestingConnection(true);
    setTestResult(null);

    // Normalize once (pasted URLs → bare IDs, trimmed names) so test, save,
    // and later imports all resolve the identical configuration.
    const normalized = normalizeSheetsConfigInput(spreadsheetIdInput, worksheetNameInput);
    const normalizedId = normalized.spreadsheetId;
    const normalizedWorksheet = normalized.worksheetName;

    try {
      const res = await fetch('/api/sheets/test-spreadsheet', {
        method: 'POST',
        headers: getAuthHeaders(),
        credentials: 'include',
        body: JSON.stringify({ spreadsheetId: normalizedId, worksheetName: normalizedWorksheet || undefined }),
      });
      const data = await res.json();
      if (data.connected) {
        if (data.worksheetChecked && data.worksheetFound === true) {
          setVerifiedTab(data.worksheetChecked);
        }
        setTestResult({
          success: !data.worksheetChecked || data.worksheetFound !== false,
          message: data.message,
          worksheets: Array.isArray(data.worksheets) ? data.worksheets : undefined,
          suggestions: Array.isArray(data.suggestions) ? data.suggestions : undefined,
        });
        if (saveAfterTest) {
          // Never mark CONNECTED when the configured tab itself is missing.
          const status = data.worksheetChecked && data.worksheetFound === false ? 'CONNECTION_ERROR' : 'CONNECTED';
          onUpdateSessionSheets(editingSession.id, normalizedId, normalizedWorksheet, status);
          setEditingSession(null);
        }
      } else {
        setTestResult({ success: false, message: data.message || 'Échec de connexion au tableur.' });
        if (saveAfterTest) {
          onUpdateSessionSheets(editingSession.id, normalizedId, normalizedWorksheet, 'CONNECTION_ERROR');
        }
      }
    } catch (err: any) {
      setTestResult({ success: false, message: err.message || 'Erreur réseau lors du test de connexion.' });
      if (saveAfterTest) {
        onUpdateSessionSheets(editingSession.id, normalizedId, normalizedWorksheet, 'CONNECTION_ERROR');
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
          <h2 className="text-base font-bold text-neutral-900">
            {t.sessions.headerTitle}
          </h2>
          <p className="text-xs text-neutral-500">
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
          const statusLabel = getSessionStatusLabel(dynamicStatus, 'fr');
          const statusBadgeClass = getSessionStatusBadgeClass(dynamicStatus);

          return (
            <div
              key={sess.id}
              className={`rounded-2xl p-5 border transition-all relative flex flex-col justify-between ${
                isActive
                  ? 'bg-white border-red-600 shadow-md ring-2 ring-red-600/20'
                  : 'bg-white border-neutral-200 hover:border-neutral-300'
              }`}
            >
              <div>
                <div className="flex items-center justify-between">
                  <span className="font-mono text-xs font-black px-2 py-0.5 rounded bg-neutral-100 text-neutral-800">
                    {sess.shortCode}
                  </span>
                  <span
                    className={`text-[10px] font-extrabold px-2.5 py-0.5 rounded-full ${statusBadgeClass}`}
                  >
                    {statusLabel}
                  </span>
                </div>

                <h3 className="text-base font-bold text-neutral-900 mt-2.5">{sess.name}</h3>
                <p className="text-xs text-neutral-500 mt-0.5 font-mono">ID: {sess.id}</p>

                <div className="mt-4 pt-3 border-t border-neutral-100 space-y-2 text-xs">
                  <div className="flex justify-between text-neutral-600">
                    <span>{t.sessions.datesRange}</span>
                    <span className="font-medium text-neutral-800">{sess.startDate} — {sess.endDate}</span>
                  </div>
                  <div className="flex justify-between text-neutral-600">
                    <span>{t.sessions.requestsCount}</span>
                    <span className="font-bold text-neutral-900 tabular-nums">{reqCount}</span>
                  </div>
                  <div className="flex justify-between text-neutral-600">
                    <span>{t.sessions.slotsConfigured}</span>
                    <span className="font-bold text-neutral-900 tabular-nums">{slotCount}</span>
                  </div>

                  {/* Google Sheets per-session status indicator */}
                  <div className="pt-2 mt-2 border-t border-neutral-100 flex items-center justify-between">
                    <div className="flex items-center gap-1.5 text-neutral-700">
                      <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-600" />
                      <span className="font-semibold">Google Sheets</span>
                    </div>
                    <button
                      onClick={() => handleOpenSheetsModal(sess)}
                      className={`text-[11px] font-bold px-2 py-1 rounded border transition cursor-pointer ${
                        sess.spreadsheetId
                          ? sess.connectionStatus === 'CONNECTION_ERROR'
                            ? 'bg-amber-50 text-amber-800 border-amber-300 hover:bg-amber-100'
                            : 'bg-emerald-50 text-emerald-800 border-emerald-300 hover:bg-emerald-100'
                          : 'bg-neutral-100 text-neutral-700 border-neutral-300 hover:bg-neutral-200'
                      }`}
                    >
                      {sess.spreadsheetId ? (sess.connectionStatus === 'CONNECTION_ERROR' ? 'Erreur connexion' : 'Connecté') : 'Configurer ID'}
                    </button>
                  </div>
                </div>
              </div>

              {/* Action Button */}
              <div className="mt-5 pt-3 border-t border-neutral-100 flex items-center justify-between">
                {isActive ? (
                  <span className="text-xs font-bold text-emerald-600 flex items-center gap-1.5">
                    <CheckCircle2 className="w-4 h-4" /> {t.sessions.currentActive}
                  </span>
                ) : (
                  <button
                    onClick={() => {
                      onSelectActiveSession(sess.id);
                    }}
                    className="w-full py-2 px-3 rounded-lg border border-neutral-300 hover:border-red-600 bg-white hover:bg-red-50 text-neutral-800 hover:text-red-700 font-bold text-xs transition cursor-pointer"
                  >
                    {t.sessions.setActiveBtn}
                  </button>
                )}
              </div>
            </div>
          );
        })}

        {sessions.length === 0 && (
          <div className="col-span-full py-12 text-center text-neutral-400 text-xs bg-white rounded-xl border border-neutral-200 p-8 space-y-2">
            <CalendarDays className="w-8 h-8 text-neutral-300 mx-auto" />
            <p className="font-semibold text-neutral-700">Aucune session scolaire configurée</p>
            <p className="text-neutral-500 text-[11px]">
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
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs">
          <div className="w-full max-w-md bg-white rounded-2xl p-5 shadow-2xl border border-neutral-200">
            <div className="flex items-center justify-between pb-3 border-b border-neutral-100">
              <h3 className="text-sm font-bold text-neutral-900">{t.sessions.modalTitle}</h3>
              <button
                onClick={() => setIsAddModalOpen(false)}
                className="text-neutral-400 hover:text-neutral-600 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={handleCreate} className="mt-4 space-y-3 text-xs">
              <div>
                <label className="block font-semibold text-neutral-700 mb-1">{t.sessions.fullNameLabel}</label>
                <input
                  type="text"
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Ex: Session Janvier 2027"
                  className="w-full p-2 border border-neutral-300 rounded-lg"
                />
              </div>
              <div>
                <label className="block font-semibold text-neutral-700 mb-1">{t.sessions.shortCodeLabel}</label>
                <input
                  type="text"
                  required
                  value={shortCode}
                  onChange={(e) => setShortCode(e.target.value)}
                  placeholder="JAN-27"
                  className="w-full p-2 border border-neutral-300 rounded-lg uppercase"
                />
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block font-semibold text-neutral-700 mb-1">{t.sessions.startDate}</label>
                  <input
                    type="date"
                    value={startDate}
                    onChange={(e) => setStartDate(e.target.value)}
                    className="w-full p-2 border border-neutral-300 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-neutral-700 mb-1">{t.sessions.endDate}</label>
                  <input
                    type="date"
                    value={endDate}
                    onChange={(e) => setEndDate(e.target.value)}
                    className="w-full p-2 border border-neutral-300 rounded-lg"
                  />
                </div>
              </div>
              <div className="pt-2 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setIsAddModalOpen(false)}
                  disabled={isCreating}
                  className="px-4 py-2 border rounded-lg text-neutral-600 hover:bg-neutral-50 cursor-pointer disabled:opacity-50"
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
                <p className="text-[11px] font-semibold text-red-700 bg-red-50 border border-red-200 rounded-lg px-2.5 py-2">
                  {createError}
                </p>
              )}
            </form>
          </div>
        </div>
      )}

      {/* Per-Session Google Sheets Configuration Modal */}
      {editingSession && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs">
          <div className="w-full max-w-lg bg-white rounded-2xl p-6 shadow-2xl border border-neutral-200 space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-neutral-100">
              <div className="flex items-center gap-2">
                <FileSpreadsheet className="w-5 h-5 text-emerald-600" />
                <h3 className="text-sm font-bold text-neutral-900">
                  Configuration Google Sheets — {editingSession.name}
                </h3>
              </div>
              <button
                onClick={() => setEditingSession(null)}
                className="text-neutral-400 hover:text-neutral-600 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="space-y-3 text-xs">
              <p className="text-neutral-600 leading-relaxed">
                Chaque session scolaire se connecte à son propre Google Spreadsheet ID. Les identifiants du compte de service (Google Service Account) restent partagés en arrière-plan.
              </p>

              <div>
                <label className="block font-semibold text-neutral-700 mb-1">
                  Google Spreadsheet ID (ID du tableur)
                </label>
                <input
                  type="text"
                  value={spreadsheetIdInput}
                  onChange={(e) => setSpreadsheetIdInput(e.target.value)}
                  placeholder="1aB2cD3eF4gH5iJ6kL7mN8oP9qR0sT1uV2wX3yZ4... ou URL complète Google Sheets"
                  className="w-full p-2.5 font-mono border border-neutral-300 rounded-lg text-xs"
                />
                <p className="text-[11px] text-neutral-400 mt-1">
                  Extrait de l'URL du Google Sheet entre <code className="bg-neutral-100 px-1 py-0.5 rounded">/d/</code> et <code className="bg-neutral-100 px-1 py-0.5 rounded">/edit</code>.
                </p>
              </div>

              <div>
                <label className="block font-semibold text-neutral-700 mb-1">
                  Nom de la feuille / onglet (Worksheet)
                </label>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={worksheetNameInput}
                    onChange={(e) => {
                      setWorksheetNameInput(e.target.value);
                      setVerifiedTab(null);
                    }}
                    placeholder="Ex: Form Responses 1 ou Réponses au formulaire 1"
                    className="flex-1 min-w-0 p-2.5 border border-neutral-300 rounded-lg text-xs"
                  />
                  <button
                    type="button"
                    onClick={handleLoadTabs}
                    disabled={isLoadingTabs || !spreadsheetIdInput.trim()}
                    title="Lister les onglets réels de ce tableur"
                    className="shrink-0 px-3 py-2 border border-neutral-300 rounded-lg text-neutral-800 hover:bg-neutral-50 font-bold text-xs disabled:opacity-50 cursor-pointer"
                  >
                    {isLoadingTabs ? (
                      <RefreshCw className="w-3.5 h-3.5 animate-spin text-neutral-600" />
                    ) : (
                      <span>Onglets</span>
                    )}
                  </button>
                </div>
                {discoveredTabs !== null && (
                  <div className="mt-2">
                    {discoveredTabs.length === 0 ? (
                      <p className="text-[11px] text-red-700">Aucun onglet trouvé pour cet ID de tableur.</p>
                    ) : (
                      <div className="flex flex-wrap gap-1.5">
                        {discoveredTabs.map((tab) => (
                          <button
                            key={tab}
                            type="button"
                            onClick={() => {
                              setWorksheetNameInput(tab);
                              setVerifiedTab(tab);
                            }}
                            title={`Utiliser l’onglet "${tab}"`}
                            className={`px-2 py-1 rounded-lg border text-[11px] font-semibold transition cursor-pointer ${
                              worksheetNameInput.trim() === tab
                                ? 'bg-emerald-600 text-white border-emerald-600'
                                : 'bg-neutral-50 text-neutral-700 border-neutral-300 hover:border-emerald-500'
                            }`}
                          >
                            {tab}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}
                {worksheetNameInput.trim() && verifiedTab !== worksheetNameInput.trim() && (
                  <p className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-1.5 mt-2">
                    Onglet non vérifié : chargez les onglets du tableur ou testez la connexion avant d’enregistrer.
                  </p>
                )}
              </div>

              {testResult && (
                <div
                  className={`p-3 rounded-lg border text-xs flex items-start gap-2.5 ${
                    testResult.success
                      ? 'bg-emerald-50 text-emerald-900 border-emerald-200'
                      : 'bg-red-50 text-red-900 border-red-200'
                  }`}
                >
                  {testResult.success ? (
                    <Check className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                  ) : (
                    <AlertTriangle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
                  )}
                  <div className="space-y-0.5">
                    <p className="font-bold">
                      {testResult.success ? 'Connexion réussie' : 'Échec de connexion'}
                    </p>
                    <p className="text-[11px] leading-relaxed">{testResult.message}</p>
                    {testResult.suggestions && testResult.suggestions.length > 0 && (
                      <div className="flex flex-wrap gap-1.5 pt-1">
                        {testResult.suggestions.map((s) => (
                          <button
                            key={s}
                            type="button"
                            onClick={() => {
                              setWorksheetNameInput(s);
                              setVerifiedTab(s);
                            }}
                            className="px-2 py-1 rounded-lg bg-white border border-amber-300 text-amber-900 text-[11px] font-semibold hover:bg-amber-100 transition cursor-pointer"
                          >
                            Utiliser « {s} »
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>

            <div className="pt-3 border-t border-neutral-100 flex items-center justify-between">
              <button
                type="button"
                onClick={() => handleTestAndSaveSheets(false)}
                disabled={isTestingConnection || !spreadsheetIdInput.trim()}
                className="flex items-center gap-1.5 px-3.5 py-2 border border-neutral-300 rounded-lg text-neutral-800 hover:bg-neutral-50 font-bold text-xs disabled:opacity-50 cursor-pointer"
              >
                {isTestingConnection ? (
                  <RefreshCw className="w-3.5 h-3.5 animate-spin text-neutral-600" />
                ) : (
                  <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-600" />
                )}
                <span>Tester la connexion</span>
              </button>

              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setEditingSession(null)}
                  className="px-3.5 py-2 border rounded-lg text-neutral-600 hover:bg-neutral-50 cursor-pointer text-xs"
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
