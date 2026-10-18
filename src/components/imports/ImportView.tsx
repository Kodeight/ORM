import React, { useState, useEffect } from 'react';
import {
  FileSpreadsheet,
  Upload,
  CheckCircle2,
  AlertTriangle,
  RefreshCw,
  ShieldCheck,
  ArrowRight,
  Server,
  KeyRound,
  Lock,
  XCircle,
  Clock,
  History,
  Info,
} from 'lucide-react';
import { ImportPreviewRow, MakeUpRequest, SchoolSession } from '../../types';
import { useLanguage } from '../../i18n/LanguageContext';
import { parseCSVLine } from '../../services/timetableParser';
import { getAuthHeaders } from '../../services/apiClient';
import { AIClient } from '../../services/aiClient';
import { mapSheetRowsToPreview, buildHeaderMap, resolvePreviewRow, previewRowToRequest } from '../../services/sheetsPreview';
import { extractSpreadsheetId } from '../../services/sheetsFormat';
import { isAwaitingTreatment } from '../../services/planningManage';
import { PageContainer, PageSection } from '../layout/PageMotion';
import { useModalScrollLock } from '../../hooks/useModalScrollLock';

interface ImportViewProps {
  activeSession: SchoolSession | undefined;
  onImportRequests: (imported: MakeUpRequest[]) => void;
  onAnalyzeComplete?: (serverRequests: MakeUpRequest[]) => void;
  onUpdateSessionSheets?: (
    sessionId: string,
    spreadsheetId: string,
    worksheetName: string,
    connectionStatus: 'CONNECTED' | 'CONNECTION_ERROR'
  ) => void;
  /** Known request IDs for honest duplicate preview before commit. */
  existingRequestIds?: string[];
  /** Called after a server-side sync so the parent reloads records. */
  onSyncCompleted?: () => void;
  /** Administrator gate for the destructive import-reset action. */
  isAdmin?: boolean;
  /** All loaded requests (for reset preview counts + client-side backup). */
  sessionRequests?: MakeUpRequest[];
}

interface ServerSheetsStatus {
  configured: boolean;
  connected: boolean;
  scope: string;
  status: 'NOT_CONFIGURED' | 'CONFIGURATION_PRESENT' | 'CONNECTED' | 'CONNECTION_ERROR';
  message: string;
  checkedAt?: string;
  spreadsheetId?: string | null;
  spreadsheetTitle?: string | null;
  worksheets?: string[];
}

interface ImportSummaryLog {
  timestamp: string;
  source: string;
  totalRead: number;
  newCount: number;
  existingCount: number;
  updatedCount: number;
  rejectedCount: number;
  status: 'SUCCESS' | 'PARTIAL' | 'ERROR';
}

export const ImportView: React.FC<ImportViewProps> = ({
  activeSession,
  onImportRequests,
  onAnalyzeComplete,
  onUpdateSessionSheets,
  existingRequestIds = [],
  onSyncCompleted,
  isAdmin = false,
  sessionRequests = [],
}) => {
  const { language, t } = useLanguage();
  const [activeTab, setActiveTab] = useState<'SHEETS' | 'CSV'>('SHEETS');
  const [sheetUrl, setSheetUrl] = useState('');
  const [selectedSheetTab, setSelectedSheetTab] = useState('');
  const [isSimulatingSync, setIsSimulatingSync] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [syncErrorCode, setSyncErrorCode] = useState<string | null>(null);

  const [importReport, setImportReport] = useState<{
    totalRead: number;
    newCount: number;
    existingCount: number;
    updatedCount: number;
    flaggedExceptions: number;
    sourceSheetTitle: string | null;
    sourceHeaders: string[];
    headersUnrecognized?: string[];
    rows: (ImportPreviewRow & {
      horodateur?: string;
      importCategory: 'NEW' | 'EXISTING' | 'UPDATED' | 'REJECTED';
    })[];
  } | null>(null);

  const [hasCommitted, setHasCommitted] = useState(false);
  const [importHistory, setImportHistory] = useState<ImportSummaryLog[]>([]);

  // Server-side integration status
  const [serverStatus, setServerStatus] = useState<ServerSheetsStatus | null>(null);
  const [isCheckingServer, setIsCheckingServer] = useState(false);

  // Gemini AI analysis state (optional layer — import works without it)
  const [aiReady, setAiReady] = useState<boolean | null>(null);
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [aiResult, setAiResult] = useState<string | null>(null);
  const [lastImportedIds, setLastImportedIds] = useState<string[]>([]);

  const [discoveredTabs, setDiscoveredTabs] = useState<string[]>([]);
  const [isLoadingTabs, setIsLoadingTabs] = useState(false);
  const [tabFallbackNote, setTabFallbackNote] = useState<string | null>(null);
  const [isAutoSyncing, setIsAutoSyncing] = useState(false);
  const [autoSyncResult, setAutoSyncResult] = useState<string | null>(null);

  // Controlled import reset (administrator only): preview counts, client
  // backup download, explicit confirmation, server rebuild + report.
  const [resetOpen, setResetOpen] = useState(false);
  const [resetAck, setResetAck] = useState(false);
  const [isResetting, setIsResetting] = useState(false);
  const [resetReport, setResetReport] = useState<string | null>(null);

  // Delete-ALL-requests (administrator only): removes every request in the
  // database and seeds nothing in return. Fresh imports come afterwards
  // from the normal import/sync flow.
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteAck, setDeleteAck] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [deleteReport, setDeleteReport] = useState<string | null>(null);

  const handleDeleteAllRequests = async () => {
    if (!deleteAck || isDeleting) return;
    setIsDeleting(true);
    setDeleteReport(null);
    try {
      const res = await fetch('/api/dev/clear-requests', {
        method: 'POST',
        headers: getAuthHeaders(),
        credentials: 'include',
        body: JSON.stringify({ confirm: true }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success) {
        setDeleteReport(`${t.deleteAll.failed} (${data?.error || `HTTP_${res.status}`})`);
        return;
      }
      setDeleteReport(t.deleteAll.report.replace('{count}', String(data.removed)));
      setDeleteOpen(false);
      setDeleteAck(false);
      onSyncCompleted?.();
    } catch (err: any) {
      setDeleteReport(`${t.deleteAll.failed} (${err.message || 'network'})`);
    } finally {
      setIsDeleting(false);
    }
  };

  const importedForSession = activeSession
    ? sessionRequests.filter(
        (r) =>
          r.schoolSessionId === activeSession.id &&
          (r.auditLog || []).some((a) => a.action === 'SHEETS_IMPORT')
      )
    : [];
  const treatedForSession = importedForSession.filter(
    (r) => r.confirmedSlotId || r.scheduledDate || r.status === 'CANCELLED' || r.status === 'APPROVED' || r.status === 'CONFIRMED'
  );
  const manualForSession = activeSession
    ? sessionRequests.filter(
        (r) =>
          r.schoolSessionId === activeSession.id &&
          !(r.auditLog || []).some((a) => a.action === 'SHEETS_IMPORT')
      )
    : [];

  const downloadResetBackup = () => {
    const blob = new Blob([JSON.stringify(importedForSession, null, 2)], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `import-backup-${activeSession?.shortCode || 'session'}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleResetImport = async () => {
    if (!activeSession || !resetAck || isResetting) return;
    setIsResetting(true);
    setResetReport(null);
    try {
      const res = await fetch('/api/sheets/reset-import', {
        method: 'POST',
        headers: getAuthHeaders(),
        credentials: 'include',
        body: JSON.stringify({ schoolSessionId: activeSession.id, confirm: true }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success) {
        setResetReport(`${t.reset.failed} (${data?.error || `HTTP_${res.status}`})`);
        return;
      }
      setResetReport(
        t.reset.report
          .replace('{removed}', String(data.removed))
          .replace('{imported}', String(data.imported))
          .replace('{restored}', String(data.restored))
          .replace('{duplicates}', String(data.duplicatesSkipped))
          .replace('{errors}', String(data.errors))
      );
      setResetOpen(false);
      setResetAck(false);
      onSyncCompleted?.();
    } catch (err: any) {
      setResetReport(`${t.reset.failed} (${err.message || 'network'})`);
    } finally {
      setIsResetting(false);
    }
  };

  const fetchServerSheetsStatus = async (spreadsheetId?: string) => {
    setIsCheckingServer(true);
    try {
      const url = spreadsheetId
        ? `/api/sheets/status?spreadsheetId=${encodeURIComponent(spreadsheetId)}`
        : '/api/sheets/status';
      const res = await fetch(url, {
        headers: getAuthHeaders(),
        credentials: 'include',
      });
      if (res.ok) {
        const data = await res.json();
        setServerStatus(data);
      } else {
        setServerStatus({
          configured: false,
          connected: false,
          scope: 'https://www.googleapis.com/auth/spreadsheets.readonly',
          status: 'CONNECTION_ERROR',
          message: 'Le serveur a renvoyé un statut d\'erreur lors du diagnostic.',
        });
      }
    } catch {
      setServerStatus({
        configured: false,
        connected: false,
        scope: 'https://www.googleapis.com/auth/spreadsheets.readonly',
        status: 'NOT_CONFIGURED',
        message: 'Intégration Google Sheets préparée sur le serveur. Variables requises pour la production.',
      });
    } finally {
      setIsCheckingServer(false);
    }
  };

  const loadDiscoveredTabs = async (spreadsheetId: string) => {
    if (!spreadsheetId || isLoadingTabs) return;
    setIsLoadingTabs(true);
    try {
      const res = await fetch('/api/sheets/worksheets', {
        method: 'POST',
        headers: getAuthHeaders(),
        credentials: 'include',
        body: JSON.stringify({ spreadsheetId, schoolSessionId: activeSession?.id }),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data && Array.isArray(data.worksheets)) {
        setDiscoveredTabs(data.worksheets);
        // If current selected tab is not in discovered tabs, select the best matching tab
        if (data.worksheets.length > 0 && !data.worksheets.includes(selectedSheetTab)) {
          const formTab = data.worksheets.find((w: string) => /r[ée]ponses|responses|form/i.test(w));
          setSelectedSheetTab(formTab || data.worksheets[0]);
        }
      } else {
        setDiscoveredTabs([]);
      }
    } catch {
      setDiscoveredTabs([]);
    } finally {
      setIsLoadingTabs(false);
    }
  };

  useEffect(() => {
    fetchServerSheetsStatus(activeSession?.spreadsheetId);
    AIClient.getStatus().then(
      (s) => setAiReady(s.configured),
      () => setAiReady(false)
    );
    if (activeSession?.spreadsheetId) {
      setSheetUrl(`https://docs.google.com/spreadsheets/d/${activeSession.spreadsheetId}/edit`);
      loadDiscoveredTabs(activeSession.spreadsheetId);
    } else {
      // Never prefill Google's sample spreadsheet: importing it produces a
      // fake "Example Spreadsheet" connection and doomed imports. The admin
      // configures the real ID in Sessions scolaires (or pastes a URL below).
      setSheetUrl('');
      setDiscoveredTabs([]);
    }
    if (activeSession?.worksheetName) {
      setSelectedSheetTab(activeSession.worksheetName);
    }
    // Primitive deps: the session object identity changes on every poll,
    // which must not wipe typed input.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSession?.id, activeSession?.spreadsheetId, activeSession?.worksheetName]);

  // Effective import source: explicit field values win over saved session
  // config (they express deliberate intent); saved config is the fallback.
  // Never invented: an empty tab stays empty and the server reports
  // MISSING_WORKSHEET instead of silently reading a default tab.
  const urlSpreadsheetId = extractSpreadsheetId(sheetUrl);
  const effectiveSpreadsheetId = urlSpreadsheetId || activeSession?.spreadsheetId || '';
  const effectiveWorksheet =
    selectedSheetTab.trim() || activeSession?.worksheetName?.trim() || '';
  const differsFromSaved =
    Boolean(activeSession) &&
    ((Boolean(urlSpreadsheetId) &&
      Boolean(activeSession?.spreadsheetId) &&
      urlSpreadsheetId !== activeSession?.spreadsheetId) ||
      (Boolean(activeSession?.worksheetName) &&
        selectedSheetTab.trim() !== activeSession?.worksheetName));
  const unsavedSessionConfig =
    Boolean(activeSession) && (!activeSession?.spreadsheetId || !activeSession?.worksheetName);

  const handleSaveToSession = () => {
    if (!activeSession || !onUpdateSessionSheets || !effectiveSpreadsheetId || !effectiveWorksheet) return;
    onUpdateSessionSheets(
      activeSession.id,
      effectiveSpreadsheetId,
      effectiveWorksheet,
      'CONNECTED'
    );
  };

  // Safe data validation preview & live fetch per session
  const handleInspectAndValidate = async () => {
    setIsSimulatingSync(true);
    setSyncError(null);
    setSyncErrorCode(null);
    setHasCommitted(false);

    const targetSpreadsheetId = effectiveSpreadsheetId;
    if (!targetSpreadsheetId) {
      setIsSimulatingSync(false);
      setSyncError('Veuillez renseigner un ID ou une URL valide de tableur Google Sheets.');
      return;
    }

    try {
      const res = await fetch('/api/sheets/import-session', {
        method: 'POST',
        headers: getAuthHeaders(),
        credentials: 'include',
        body: JSON.stringify({
          spreadsheetId: targetSpreadsheetId,
          worksheetName: effectiveWorksheet,
          schoolSessionId: activeSession?.id,
        }),
      });

      if (!res.ok) {
        const errorData = await res.json().catch(() => ({}));
        setIsSimulatingSync(false);
        // Keep backend and frontend errors distinguishable: error code chip + message.
        setSyncErrorCode(typeof errorData.error === 'string' ? errorData.error : `HTTP_${res.status}`);
        setSyncError(
          errorData.message ||
            'Échec de la communication avec le tableur Google Sheets. Vérifiez les droits d\'accès du compte de service.'
        );
        if (typeof errorData.requestId === 'string' && errorData.requestId) {
          setSyncError((prev) => `${prev} (Réf : ${errorData.requestId})`);
        }
        return;
      }

      const data = await res.json();
      // Honest tab resolution: the server reports which tab was actually read.
      if (data.worksheetFallback && data.worksheetResolved) {
        const asked = data.worksheetRequested ? `« ${data.worksheetRequested} »` : 'aucun onglet précisé';
        setTabFallbackNote(`Onglet ${asked} introuvable ou non précisé — lecture de « ${data.worksheetResolved} » (premier onglet).`);
        if (data.worksheetResolved && data.worksheetResolved !== selectedSheetTab) {
          setSelectedSheetTab(data.worksheetResolved);
        }
      } else {
        setTabFallbackNote(null);
      }
      const apiRows: Array<{
        rowNumber: number;
        values: string[];
        isTreated: boolean;
        sourceStatus?: 'planned_other_day' | 'planned_today' | 'rejected' | 'untreated' | 'needs_review';
      }> = data.rows || [];
      // Authoritative read receipt: which tab was actually retrieved.
      const sourceTitle: string | null =
        data.source && typeof data.source.sheetTitle === 'string' ? data.source.sheetTitle : null;
      if (sourceTitle && sourceTitle !== selectedSheetTab) {
        setSelectedSheetTab(sourceTitle);
      }
      const headerValues: string[] = apiRows.length > 0 ? [...(apiRows[0].values || [])] : [];

      if (apiRows.length === 0) {
        setIsSimulatingSync(false);
        setSyncError(
          sourceTitle
            ? `Le tableur a répondu avec succès mais l’onglet « ${sourceTitle} » est vide.`
            : 'Le tableur a répondu avec succès mais l\'onglet sélectionné est vide.'
        );
        return;
      }

      // If row 1 is header, data starts from index 1 (row 2).
      // Physical row numbers pass through untouched (see sheetsPreview).
      const dataRows = apiRows.slice(1);
      if (dataRows.length === 0) {
        setIsSimulatingSync(false);
        setSyncError('Seule la ligne d\'en-tête a été trouvée. Aucune demande d\'élève présente dans cet onglet.');
        return;
      }

      // Field mapping is by header name: prefer server-provided headers when
      // present, otherwise resolve from the physical header row (row 1).
      const serverHeaders: string[] | undefined =
        data.source && Array.isArray(data.source.headers) ? data.source.headers : undefined;
      const report = mapSheetRowsToPreview(
        apiRows,
        activeSession ? activeSession.shortCode : 'SEPT-26',
        serverHeaders ?? headerValues
      );
      const { rows: previewRows } = report;
      const newCount = report.newCount;
      const existingCount = report.existingCount;
      const updatedCount = report.updatedCount;
      const flaggedExceptions = report.flaggedExceptions;

      setImportReport({
        totalRead: previewRows.length,
        newCount,
        existingCount,
        updatedCount,
        flaggedExceptions,
        sourceSheetTitle: sourceTitle,
        sourceHeaders: headerValues,
        headersUnrecognized: report.headersUnrecognized,
        rows: previewRows,
      });

      setIsSimulatingSync(false);
    } catch (err: any) {
      setIsSimulatingSync(false);
      setSyncError(`Erreur réseau ou indisponibilité du service Google Sheets : ${err.message || 'Inconnu'}`);
    }
  };

  // Sync observability: cron configuration + per-session run history so
  // every automatic run is visible (tab read, rows inspected, outcome).
  interface SyncStatusSession {
    id: string;
    name: string;
    shortCode: string;
    spreadsheetConfigured: boolean;
    worksheetName: string;
    lastSyncedAt: string | null;
    lastSyncResult: string | null;
    history: Array<{
      at: string; tab: string; inspected: number; fresh: number; refreshed: number;
      conflicts: number; skipped: number; outcome: string; errorCode?: string;
    }>;
  }
  const [syncStatus, setSyncStatus] = useState<{ cronConfigured: boolean; sessions: SyncStatusSession[] } | null>(null);
  const [rejectedInfo, setRejectedInfo] = useState<string | null>(null);

  const fetchSyncStatus = async () => {
    try {
      const res = await fetch('/api/sheets/sync-status', {
        headers: getAuthHeaders(),
        credentials: 'include',
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.success) {
        setSyncStatus({ cronConfigured: Boolean(data.cronConfigured), sessions: data.sessions || [] });
      }
    } catch {
      /* status panel stays hidden on failure */
    }
  };

  useEffect(() => {
    void fetchSyncStatus();
  }, []);

  // Confirm dialogs freeze the page behind them; restore on close.
  useModalScrollLock(resetOpen || deleteOpen);

  // Manual trigger of the server-side automatic sync (same pipeline as cron).
  // The server persists; the parent reloads records into the UI.
  const handleAutoSync = async () => {
    setIsAutoSyncing(true);
    setAutoSyncResult(null);
    setRejectedInfo(null);
    try {
      const res = await fetch('/api/sheets/sync', {
        method: 'POST',
        headers: getAuthHeaders(),
        credentials: 'include',
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data) {
        setAutoSyncResult(
          `Synchronisation impossible (${data?.error || `HTTP_${res.status}`}).`
        );
        return;
      }
      const sessions = Array.isArray(data.sessions) ? data.sessions : [];
      const fresh = sessions.reduce((n: number, s: any) => n + (s.fresh || 0), 0);
      const refreshed = sessions.reduce((n: number, s: any) => n + (s.refreshed || 0), 0);
      const conflicts = sessions.reduce((n: number, s: any) => n + (s.conflicts || 0), 0);
      const failed = sessions.filter((s: any) => s.outcome === 'failed');
      const tabs = [...new Set(sessions.map((s: any) => s.tab).filter(Boolean))].join(', ');
      setAutoSyncResult(
        `Synchronisation terminée : ${fresh} nouvelle(s), ${refreshed} actualisée(s), ${conflicts} conflit(s)` +
          (tabs ? ` — onglet(s) : ${tabs}` : '') +
          (failed.length > 0 ? `, ${failed.length} session(s) en échec.` : '.')
      );
      const samples: string[] = [];
      for (const s of sessions) {
        for (const r of s.rejectedSample || []) {
          samples.push(`ligne ${r.row} : ${(r.errors || []).join(', ')}`);
          if (samples.length >= 3) break;
        }
        if (samples.length >= 3) break;
      }
      if (samples.length > 0) {
        setRejectedInfo(`${t.sync.skippedRows} — ${samples.join(' ; ')}`);
      }
      await fetchSyncStatus();
      onSyncCompleted?.();
    } catch (err: any) {
      setAutoSyncResult(`Synchronisation impossible (${err.message || 'réseau'}).`);
    } finally {
      setIsAutoSyncing(false);
    }
  };

  // CSV file parser
  const handleCSVUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setSyncError(null);
    setIsSimulatingSync(true);
    const reader = new FileReader();

    reader.onload = (event) => {
      const text = event.target?.result as string;
      const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);

      if (lines.length < 2) {
        setIsSimulatingSync(false);
        setSyncError('Le fichier CSV est vide ou ne comporte pas de données après l\'en-tête.');
        return;
      }

      const knownIds = new Set(existingRequestIds);
      const shortCode = activeSession?.shortCode || 'SESS';
      // Same header-alias logic as the Sheets path: resolve the CSV header
      // line by name, never by fixed position.
      const csvHeaders = parseCSVLine(lines[0]);
      const { map: csvHeaderMap, unrecognized: csvUnrecognized } = buildHeaderMap(csvHeaders);
      const rowsData = lines.slice(1).map((line, idx) => {
        const cols = parseCSVLine(line);
        const rowNumber = idx + 2;
        const base = resolvePreviewRow(cols, csvHeaderMap, rowNumber, shortCode, {
          isTreated: false,
          sourceStatus: 'untreated',
          missedLessonFallback: 'Séance ratée',
        });
        // Stable ID identical to the commit path: known IDs preview as
        // duplicates honestly instead of inflating the "new" count.
        const stableId = `REQ-${activeSession?.shortCode || 'SESS'}-${rowNumber.toString().padStart(4, '0')}`;
        const isDuplicate = base.isValid && knownIds.has(stableId);

        return {
          ...base,
          importCategory: !base.isValid ? ('REJECTED' as const) : isDuplicate ? ('EXISTING' as const) : ('NEW' as const),
        };
      });

      const newCount = rowsData.filter((r) => r.importCategory === 'NEW').length;
      const existingCount = rowsData.filter((r) => r.importCategory === 'EXISTING').length;
      const flaggedExceptions = rowsData.filter((r) => r.importCategory === 'REJECTED').length;

      setImportReport({
        totalRead: rowsData.length,
        newCount,
        existingCount,
        updatedCount: 0,
        flaggedExceptions,
        sourceSheetTitle: null,
        sourceHeaders: csvHeaders,
        headersUnrecognized: csvUnrecognized,
        rows: rowsData,
      });

      setIsSimulatingSync(false);
    };

    reader.onerror = () => {
      setIsSimulatingSync(false);
      setSyncError('Impossible de lire le fichier CSV.');
    };

    reader.readAsText(file, 'utf-8');
  };

  const handleCommitImport = () => {
    if (!importReport) return;
    const validRows = importReport.rows.filter((r) => r.isValid);

    // Shared builder (also used by automatic server sync): identical records.
    const ctx = {
      sessionId: activeSession ? activeSession.id : 'sess-sept-2026',
      sessionShortCode: activeSession?.shortCode || 'SESS',
      performedBy: 'Pipeline ODAK',
      tabLabel: selectedSheetTab,
    };
    const newRequests: MakeUpRequest[] = validRows.map((r) => previewRowToRequest(r, ctx));

    onImportRequests(newRequests);
    setHasCommitted(true);
    setLastImportedIds(newRequests.map((r) => r.id));
    setAiResult(null);

    const logEntry: ImportSummaryLog = {
      timestamp: new Date().toLocaleTimeString(),
      source: activeTab === 'SHEETS' ? `Google Sheets: ${selectedSheetTab}` : 'Fichier CSV',
      totalRead: importReport.totalRead,
      newCount: importReport.newCount,
      existingCount: importReport.existingCount,
      updatedCount: importReport.updatedCount,
      rejectedCount: importReport.flaggedExceptions,
      status: importReport.flaggedExceptions > 0 ? 'PARTIAL' : 'SUCCESS',
    };

    setImportHistory((prev) => [logEntry, ...prev.slice(0, 4)]);
  };

  // Optional AI analysis of just-imported requests. Import is already
  // committed — analysis only attaches validated `aiAnalysis` records.
  const handleAnalyzeImported = async () => {
    if (isAnalyzing || lastImportedIds.length === 0) return;
    setIsAnalyzing(true);
    setAiResult(null);
    try {
      const data = await AIClient.analyzeBatch(lastImportedIds.slice(0, 10));
      const ok = data.results.filter((r) => r.ok).length;
      const failed = data.results.length - ok;
      onAnalyzeComplete?.(data.requests);
      setAiResult(
        failed === 0
          ? t.imports.aiBatchOk.replace('{ok}', String(ok))
          : t.imports.aiBatchPartial.replace('{ok}', String(ok)).replace('{failed}', String(failed))
      );
    } catch (err: any) {
      setAiResult(
        err.message === 'UNAUTHORIZED'
          ? t.imports.aiSessionExpired
          : t.imports.aiUnavailableKept.replace('{error}', String(err.message || 'réseau'))
      );
    } finally {
      setIsAnalyzing(false);
    }
  };

  return (
    <PageContainer className="space-y-6 max-w-7xl mx-auto">
      {/* Read-Only Safety Protocol Banner */}
      <PageSection className="p-4 rounded-2xl bg-neutral-900 border border-neutral-800 text-white flex items-start gap-3 shadow-md">
        <ShieldCheck className="w-5 h-5 text-emerald-500 shrink-0 mt-0.5" />
        <div className="text-xs space-y-1">
          <p className="font-bold text-sm text-white">
            Protocole de Sécurité en Lecture Seule (Read-Only)
          </p>
          <p className="text-neutral-300 leading-relaxed">
            Synchronisation sécurisée par Google Service Account avec portée stricte{' '}
            <code className="bg-neutral-800 text-emerald-400 px-1 py-0.5 rounded font-mono">
              spreadsheets.readonly
            </code>
            . Aucune écriture n'est jamais effectuée sur le formulaire ou tableur d'origine. Les identifiants source sont conservés sans doublons.
          </p>
        </div>
      </PageSection>

      {/* Header & Mode Switcher */}
      <PageSection className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-bold text-white">
            Import des Demandes de Rattrapage — {activeSession ? activeSession.name : 'Session active'}
          </h2>
          <p className="text-xs text-neutral-400">
            Extraction, déduplication et audit des formulaires d'élèves par session
          </p>
        </div>
        <div className="flex bg-white/10 p-1 rounded-xl">
          <button
            onClick={() => {
              setActiveTab('SHEETS');
              setSyncError(null);
              setSyncErrorCode(null);
              setImportReport(null);
            }}
            className={`px-3 py-1.5 rounded-lg text-xs font-bold transition cursor-pointer ${
              activeTab === 'SHEETS'
                ? 'bg-white/10 text-white shadow-xs'
                : 'text-neutral-400 hover:text-white'
            }`}
          >
            Google Sheets
          </button>
          <button
            onClick={() => {
              setActiveTab('CSV');
              setSyncError(null);
              setSyncErrorCode(null);
              setImportReport(null);
            }}
            className={`px-3 py-1.5 rounded-lg text-xs font-bold transition cursor-pointer ${
              activeTab === 'CSV'
                ? 'bg-white/10 text-white shadow-xs'
                : 'text-neutral-400 hover:text-white'
            }`}
          >
            Fichier CSV
          </button>
        </div>
      </PageSection>

      {/* Sync Error Notice */}
      {syncError && (
        <div className="p-4 rounded-xl bg-red-500/15 border border-red-500/30 text-red-200 text-xs flex items-start gap-2.5">
          <XCircle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
          <div className="space-y-1">
            <p className="font-bold flex flex-wrap items-center gap-2">
              <span>Impossible de synchroniser les demandes</span>
              {syncErrorCode && (
                <span className="px-1.5 py-0.5 rounded font-mono text-[10px] bg-red-600 text-white">
                  {syncErrorCode}
                </span>
              )}
            </p>
            <p className="text-red-200 leading-relaxed">{syncError}</p>
          </div>
        </div>
      )}

      {activeTab === 'SHEETS' ? (
        <PageSection className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          {/* Left panel: connection config */}
          <div className="lg:col-span-1 bg-[#0B0B0D] rounded-2xl p-5 border border-white/10 shadow-xs space-y-4">
            <div className="flex items-center gap-2 pb-3 border-b border-white/10">
              <FileSpreadsheet className="w-5 h-5 text-emerald-600" />
              <h3 className="text-sm font-bold text-white">Source Google Sheets</h3>
            </div>

            <div className="space-y-3 text-xs">
              <div>
                <label className="block font-semibold text-neutral-300 mb-1">
                  URL ou ID du Google Sheet ({activeSession?.shortCode || 'SEPT-26'})
                </label>
                <input
                  type="text"
                  value={sheetUrl}
                  onChange={(e) => setSheetUrl(e.target.value)}
                  placeholder="https://docs.google.com/spreadsheets/d/..."
                  className="w-full p-2.5 font-mono text-[11px] border bg-black/60 border-white/10 text-neutral-100 rounded-lg focus:outline-none focus:ring-1 focus:ring-red-500"
                />
                {activeSession?.spreadsheetId && (
                  <p className="text-[11px] text-emerald-600 font-medium mt-1">
                    ID associé à la session : <code className="font-mono">{activeSession.spreadsheetId}</code>
                  </p>
                )}
              </div>

              {/* No free-text worksheet field: the source tab is resolved
                  from the session's saved configuration or, failing that,
                  auto-detected from the spreadsheet (first readable tab),
                  surfaced honestly in the effective-source panel below. */}
              {discoveredTabs.length > 0 && (
                <div>
                  <label className="block font-semibold text-neutral-300 mb-1">
                    Onglet du tableur
                  </label>
                  <div className="flex flex-wrap gap-1.5">
                    {discoveredTabs.map((tab) => (
                      <button
                        key={tab}
                        type="button"
                        onClick={() => setSelectedSheetTab(tab)}
                        title={`Importer depuis l’onglet "${tab}"`}
                        className={`px-2 py-1 rounded-lg border text-[11px] font-semibold transition cursor-pointer ${
                          selectedSheetTab.trim() === tab
                            ? 'bg-emerald-600 text-white border-emerald-600'
                            : 'bg-white/5 text-neutral-300 border-white/10 hover:border-emerald-500'
                        }`}
                      >
                        {tab}
                      </button>
                    ))}
                  </div>
                </div>
              )}
              {activeSession?.spreadsheetId && !isLoadingTabs && discoveredTabs.length === 0 && (
                <p className="text-[11px] text-neutral-400">
                  Onglets non chargés — l’import utilisera l’onglet enregistré de la session, sinon le premier onglet lisible.
                </p>
              )}

              {/* Effective import source: exactly what will be sent */}
              <div className="p-2.5 rounded-lg bg-white/5 border border-white/10 text-[11px] text-neutral-400 space-y-1.5">
                <p className="leading-relaxed">
                  Importera depuis l’onglet <span className="font-bold text-white">{effectiveWorksheet || '—'}</span>
                  {effectiveSpreadsheetId ? (
                    <> du tableur <code className="font-mono text-[10px] bg-white/10 px-1 py-px rounded border border-white/10">{effectiveSpreadsheetId}</code></>
                  ) : (
                    <span className="font-semibold text-red-200"> — aucun tableur renseigné</span>
                  )}
                </p>
                {(differsFromSaved || unsavedSessionConfig) && effectiveSpreadsheetId && onUpdateSessionSheets && activeSession && (
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-amber-200">
                      {differsFromSaved
                        ? 'Différent de la configuration enregistrée de la session.'
                        : 'Configuration de session incomplète.'}
                    </span>
                    <button
                      type="button"
                      onClick={handleSaveToSession}
                      className="px-2 py-1 rounded-lg bg-white/10 border border-white/10 text-white font-bold hover:border-emerald-500 transition cursor-pointer"
                    >
                      Enregistrer dans la session
                    </button>
                  </div>
                )}
                {tabFallbackNote && (
                  <p className="text-[11px] text-amber-200 leading-relaxed">
                    {tabFallbackNote}
                  </p>
                )}
                <p className="leading-relaxed">
                  <span className="font-bold text-neutral-200">{t.sync.autoTitle}</span>
                  {' — '}
                  {isAutoSyncing ? (
                    <span className="text-neutral-300">{t.sync.running}…</span>
                  ) : activeSession?.lastSyncedAt ? (
                    <>
                      {t.sync.lastOk} :{' '}
                      <span className="font-semibold text-neutral-200">
                        {new Date(activeSession.lastSyncedAt).toLocaleString('fr-FR')}
                      </span>
                      {activeSession.lastSyncResult ? ` — ${activeSession.lastSyncResult}` : ''}
                    </>
                  ) : (
                    <span className="text-neutral-500">—</span>
                  )}
                </p>
                <p className="leading-relaxed text-neutral-500">
                  {t.sync.noDataLoss}
                </p>
                {syncStatus && !syncStatus.cronConfigured && (
                  <p className="text-[11px] leading-relaxed text-amber-200 bg-amber-500/10 border border-amber-500/30 rounded-lg px-2.5 py-1.5">
                    {t.sync.cronMissing}
                  </p>
                )}
                {(() => {
                  const hist = (syncStatus?.sessions || []).find((s) => activeSession && s.id === activeSession.id)?.history || [];
                  if (hist.length === 0) return null;
                  return (
                    <div className="space-y-1">
                      <p className="text-[11px] font-bold text-neutral-300">{t.sync.historyTitle}</p>
                      {hist.slice(-3).reverse().map((h, i) => (
                        <p key={i} className="text-[11px] text-neutral-400 font-mono leading-relaxed">
                          {new Date(h.at).toLocaleString('fr-FR')} · {h.tab || '—'} · {h.inspected} lues, {h.fresh} nouvelles, {h.conflicts} conflit(s)
                          {h.outcome !== 'synced' && ` · ${h.outcome}${h.errorCode ? ` (${h.errorCode})` : ''}`}
                        </p>
                      ))}
                    </div>
                  );
                })()}
              </div>

              <div className="pt-2 space-y-2">
                <button
                  onClick={handleInspectAndValidate}
                  disabled={isSimulatingSync || isAutoSyncing}
                  className="w-full py-2.5 px-4 rounded-xl bg-red-600 hover:bg-red-500 text-white font-bold text-xs flex items-center justify-center gap-2 shadow-xs transition cursor-pointer disabled:opacity-50"
                >
                  {isSimulatingSync ? (
                    <RefreshCw className="w-4 h-4 animate-spin" />
                  ) : (
                    <FileSpreadsheet className="w-4 h-4" />
                  )}
                  <span>{t.imports.inspectBtn}</span>
                </button>
                <button
                  onClick={handleAutoSync}
                  disabled={isSimulatingSync || isAutoSyncing}
                  className="w-full py-2.5 px-4 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-neutral-100 font-bold text-xs flex items-center justify-center gap-2 transition cursor-pointer disabled:opacity-50"
                >
                  {isAutoSyncing ? (
                    <RefreshCw className="w-4 h-4 animate-spin" />
                  ) : (
                    <RefreshCw className="w-4 h-4 text-emerald-400" />
                  )}
                  <span>{isAutoSyncing ? `${t.sync.running}…` : t.sync.trigger}</span>
                </button>
                {autoSyncResult && (
                  <p className="text-[11px] text-neutral-300 leading-relaxed">{autoSyncResult}</p>
                )}
                {rejectedInfo && (
                  <p className="text-[11px] text-amber-200/90 leading-relaxed">{rejectedInfo}</p>
                )}
              </div>

              {/* Controlled import reset — administrator only */}
              {isAdmin && activeSession && (
                <div className="pt-2 mt-2 border-t border-red-500/20 space-y-2">
                  <button
                    onClick={() => {
                      setResetReport(null);
                      setResetAck(false);
                      setResetOpen(true);
                    }}
                    className="w-full py-2.5 px-4 rounded-xl bg-red-600/15 hover:bg-red-600/25 border border-red-500/40 text-red-200 font-bold text-xs transition cursor-pointer"
                  >
                    {t.reset.action}
                  </button>
                  {resetReport && (
                    <p className="text-[11px] text-neutral-300 leading-relaxed">{resetReport}</p>
                  )}
                  <button
                    onClick={() => {
                      setDeleteReport(null);
                      setDeleteAck(false);
                      setDeleteOpen(true);
                    }}
                    className="w-full py-2.5 px-4 rounded-xl bg-red-600/25 hover:bg-red-600/35 border border-red-500/50 text-red-100 font-bold text-xs transition cursor-pointer"
                  >
                    {t.deleteAll.action}
                  </button>
                  {deleteReport && (
                    <p className="text-[11px] text-neutral-300 leading-relaxed">{deleteReport}</p>
                  )}
                </div>
              )}
            </div>

            {/* Reset confirmation dialog */}
            {resetOpen && activeSession && (
              <div className="fixed inset-0 z-50 flex items-center justify-center p-4" role="dialog" aria-modal="true">
                <div className="absolute inset-0 bg-black/70" onClick={() => setResetOpen(false)} />
                <div className="odak-modal-scroll relative w-full max-w-lg max-h-[90dvh] overflow-y-auto bg-[#0B0B0D] rounded-2xl border border-red-500/30 p-5 space-y-3 text-xs">
                  <h3 className="text-sm font-bold text-white">{t.reset.confirmTitle}</h3>
                  <p className="text-neutral-300 leading-relaxed">{t.reset.explainer}</p>
                  <ul className="text-neutral-300 space-y-1 leading-relaxed">
                    <li>{t.reset.willRemove.replace('{count}', String(importedForSession.length))}</li>
                    <li>{t.reset.willRestore.replace('{count}', String(treatedForSession.length))}</li>
                    <li>{t.reset.willKeep.replace('{count}', String(manualForSession.length))}</li>
                    <li>{t.reset.neverTouched}</li>
                  </ul>
                  <div className="flex gap-2">
                    <button
                      onClick={downloadResetBackup}
                      className="flex-1 py-2 rounded-lg border border-white/10 bg-white/5 hover:bg-white/10 text-neutral-100 font-bold cursor-pointer"
                    >
                      {t.reset.downloadBackup}
                    </button>
                  </div>
                  <label className="flex items-start gap-2 text-neutral-200 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={resetAck}
                      onChange={(e) => setResetAck(e.target.checked)}
                      className="w-4 h-4 mt-0.5 accent-red-600 cursor-pointer"
                    />
                    <span>{t.reset.ack}</span>
                  </label>
                  <div className="flex gap-2">
                    <button
                      onClick={() => setResetOpen(false)}
                      className="flex-1 py-2 rounded-lg border border-white/10 bg-white/5 hover:bg-white/10 text-neutral-100 font-bold cursor-pointer"
                    >
                      {t.common.cancel}
                    </button>
                    <button
                      onClick={handleResetImport}
                      disabled={!resetAck || isResetting}
                      className="flex-1 py-2 rounded-lg bg-red-600 hover:bg-red-700 disabled:opacity-40 text-white font-bold cursor-pointer"
                    >
                      {isResetting ? t.sync.running : t.reset.confirmBtn}
                    </button>
                  </div>
                </div>
              </div>
            )}

            {/* Delete-ALL confirmation dialog */}
            {deleteOpen && (
              <div className="fixed inset-0 z-50 flex items-center justify-center p-4" role="dialog" aria-modal="true">
                <div className="absolute inset-0 bg-black/70" onClick={() => setDeleteOpen(false)} />
                <div className="odak-modal-scroll relative w-full max-w-lg max-h-[90dvh] overflow-y-auto bg-[#0B0B0D] rounded-2xl border border-red-500/30 p-5 space-y-3 text-xs">
                  <h3 className="text-sm font-bold text-white">{t.deleteAll.confirmTitle}</h3>
                  <p className="text-neutral-300 leading-relaxed">
                    {t.deleteAll.explainer.replace('{count}', String(sessionRequests.length))}
                  </p>
                  <p className="text-neutral-400 leading-relaxed">{t.deleteAll.noDemo}</p>
                  <label className="flex items-start gap-2 text-neutral-200 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={deleteAck}
                      onChange={(e) => setDeleteAck(e.target.checked)}
                      className="w-4 h-4 mt-0.5 accent-red-600 cursor-pointer"
                    />
                    <span>{t.deleteAll.ack}</span>
                  </label>
                  <div className="flex gap-2">
                    <button
                      onClick={() => setDeleteOpen(false)}
                      className="flex-1 py-2 rounded-lg border border-white/10 bg-white/5 hover:bg-white/10 text-neutral-100 font-bold cursor-pointer"
                    >
                      {t.common.cancel}
                    </button>
                    <button
                      onClick={handleDeleteAllRequests}
                      disabled={!deleteAck || isDeleting}
                      className="flex-1 py-2 rounded-lg bg-red-600 hover:bg-red-700 disabled:opacity-40 text-white font-bold cursor-pointer"
                    >
                      {isDeleting ? t.sync.running : t.deleteAll.confirmBtn}
                    </button>
                  </div>
                </div>
              </div>
            )}

            {/* Server connection diagnostics */}
            {serverStatus && (
              <div className="mt-4 pt-4 border-t border-white/10 text-[11px] space-y-2 text-neutral-400">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-neutral-100">État du service</span>
                  <span
                    className={`px-2 py-0.5 rounded font-bold text-[10px] ${
                      serverStatus.connected
                        ? 'bg-emerald-500/15 text-emerald-200'
                        : 'bg-amber-500/15 text-amber-200'
                    }`}
                  >
                    {serverStatus.connected ? 'Connecté' : 'Configuration requise'}
                  </span>
                </div>
                <p className="text-neutral-400 leading-relaxed text-[11px]">{serverStatus.message}</p>
                {(serverStatus.spreadsheetId || serverStatus.spreadsheetTitle) && (
                  <p className="text-neutral-400 leading-relaxed text-[11px]">
                    Tableur interrogé :{' '}
                    <span className="font-semibold text-neutral-300">
                      {serverStatus.spreadsheetTitle || 'sans titre'}
                    </span>{' '}
                    {serverStatus.spreadsheetId && (
                      <code className="font-mono text-[10px] bg-white/10 px-1 py-px rounded">
                        {serverStatus.spreadsheetId}
                      </code>
                    )}
                    {serverStatus.worksheets && serverStatus.worksheets.length > 0 && (
                      <> — onglets : {serverStatus.worksheets.join(', ')}</>
                    )}
                  </p>
                )}
              </div>
            )}
          </div>

          {/* Right panel: validation preview & categorization */}
          <div className="lg:col-span-2 bg-[#0B0B0D] rounded-2xl p-5 border border-white/10 shadow-xs space-y-4 flex flex-col justify-between">
            <div>
              <div className="flex flex-col sm:flex-row sm:items-center justify-between pb-3 border-b border-white/10 gap-2">
                <h3 className="text-sm font-bold text-white">Aperçu & Classification des Demandes</h3>
                {importReport && (
                  <div className="flex flex-wrap items-center gap-1.5 text-xs">
                    <span className="px-2 py-0.5 rounded bg-white/10 font-semibold text-neutral-300">
                      {t.imports.previewTotal.replace('{count}', String(importReport.totalRead))}
                    </span>
                    <span className="px-2 py-0.5 rounded bg-emerald-500/15 font-semibold text-emerald-200">
                      {t.imports.previewNewRows.replace('{count}', String(importReport.newCount))}
                    </span>
                    {importReport.existingCount > 0 && (
                      <span className="px-2 py-0.5 rounded bg-blue-500/15 font-semibold text-blue-200">
                        {t.imports.previewExistingRows.replace('{count}', String(importReport.existingCount))}
                      </span>
                    )}
                    {importReport.flaggedExceptions > 0 && (
                      <span className="px-2 py-0.5 rounded bg-red-500/15 font-semibold text-red-200">
                        {t.imports.previewRejectedRows.replace('{count}', String(importReport.flaggedExceptions))}
                      </span>
                    )}
                  </div>
                )}
              </div>
              {importReport && activeSession && (
                <p className="text-[11px] text-neutral-400 leading-relaxed">
                  {t.imports.previewDbLine
                    .replace('{session}', activeSession.name)
                    .replace('{total}', String(sessionRequests.filter((r) => r.schoolSessionId === activeSession.id).length))
                    .replace('{untreated}', String(sessionRequests.filter((r) => r.schoolSessionId === activeSession.id && isAwaitingTreatment(r)).length))}
                </p>
              )}

              {importReport ? (
                <div className="mt-4 space-y-3">
                  {/* Read receipt: proves which tab + headers were retrieved */}
                  {(importReport.sourceSheetTitle || importReport.sourceHeaders.length > 0) && (
                    <div className="p-2.5 rounded-lg bg-white/5 border border-white/10 text-[11px] text-neutral-400 space-y-1">
                      {importReport.sourceSheetTitle && (
                        <p>
                          {t.imports.readTab} <span className="font-bold text-white">{importReport.sourceSheetTitle}</span>
                        </p>
                      )}
                      {importReport.sourceHeaders.length > 0 && (
                        <p className="leading-relaxed">
                          {t.imports.readHeaders} <span className="font-mono">{importReport.sourceHeaders.join(' · ')}</span>
                        </p>
                      )}
                    </div>
                  )}
                  <div className="overflow-x-auto max-h-96">
                    <table className="w-full text-left text-xs">
                      <thead className="bg-white/5 text-neutral-400 font-bold border-b border-white/10 sticky top-0">
                        <tr>
                          <th className="p-2.5">{t.imports.colRow}</th>
                          <th className="p-2.5">{t.imports.colHorodateur}</th>
                          <th className="p-2.5">{t.imports.colStudent}</th>
                          <th className="p-2.5">{t.imports.colLevel}</th>
                          <th className="p-2.5">{t.imports.colLesson}</th>
                          <th className="p-2.5">{t.imports.colSourceStatus}</th>
                          <th className="p-2.5">{t.imports.colAction}</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-white/10">
                        {importReport.rows.map((row) => (
                          <tr key={row.rowNumber} className="hover:bg-white/5">
                            <td className="p-2.5 font-mono text-neutral-400">#{row.rowNumber}</td>
                            <td className="p-2.5 font-mono text-neutral-400 tabular-nums">
                              {row.horodateur || '—'}
                            </td>
                            <td className="p-2.5 font-bold text-white">{row.studentName}</td>
                            <td className="p-2.5 font-mono">{row.level}</td>
                            <td className="p-2.5 text-neutral-400 max-w-xs line-clamp-2 break-words" title={row.missedLesson}>{row.missedLesson}</td>
                            <td className="p-2.5">
                              {row.isTreated ? (
                                <span className="inline-flex items-center gap-1 text-purple-200 bg-purple-500/15 px-2 py-0.5 rounded font-semibold text-[10px]">
                                  {t.imports.rowTreated}
                                </span>
                              ) : (
                                <span className="inline-flex items-center gap-1 text-amber-200 bg-amber-500/15 px-2 py-0.5 rounded font-semibold text-[10px]">
                                  {t.imports.rowUntreated}
                                </span>
                              )}
                            </td>
                            <td className="p-2.5">
                              {row.importCategory === 'NEW' ? (
                                <span className="inline-flex items-center gap-1 text-emerald-200 bg-emerald-500/15 px-2 py-0.5 rounded font-semibold text-[10px]">
                                  {t.imports.rowNew}
                                </span>
                              ) : row.importCategory === 'EXISTING' ? (
                                <span className="inline-flex items-center gap-1 text-blue-200 bg-blue-500/15 px-2 py-0.5 rounded font-semibold text-[10px]">
                                  {t.imports.rowExisting}
                                </span>
                              ) : (
                                <span className="inline-flex items-center gap-1 text-red-200 bg-red-500/15 px-2 py-0.5 rounded font-semibold text-[10px]">
                                  {t.imports.rowIncomplete}
                                </span>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              ) : (
                <div className="py-16 text-center text-neutral-400 space-y-2">
                  <FileSpreadsheet className="w-10 h-10 text-neutral-300 mx-auto" />
                  <p className="font-semibold text-neutral-300">{t.imports.previewEmpty}</p>
                  <p className="text-xs text-neutral-400 max-w-md mx-auto">
                    {t.imports.previewEmptyHint}
                  </p>
                </div>
              )}
            </div>

            {importReport && (
              <div className="pt-4 border-t border-white/10 flex flex-col sm:flex-row items-center justify-between gap-3">
                <span className="text-xs text-neutral-400">
                  {t.imports.footerValid
                    .replace('{count}', String(importReport.rows.filter((r) => r.isValid).length))
                    .replace('{session}', activeSession?.name || '')}
                </span>
                <button
                  onClick={handleCommitImport}
                  disabled={hasCommitted || importReport.rows.filter((r) => r.isValid).length === 0}
                  className="w-full sm:w-auto flex items-center justify-center gap-1.5 px-4 py-2.5 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white font-bold rounded-xl text-xs shadow-xs transition cursor-pointer"
                >
                  <CheckCircle2 className="w-4 h-4" />
                  <span>{hasCommitted ? t.imports.commitDone : t.imports.commitAction}</span>
                </button>
              </div>
            )}

            {/* Optional AI analysis — after commit only, never blocks import */}
            {hasCommitted && lastImportedIds.length > 0 && (
              <div className="pt-4 border-t border-white/10 space-y-2">
                <div className="flex flex-col sm:flex-row items-center justify-between gap-3">
                  <span className="text-xs text-neutral-400">
                    Analyse IA {aiReady === false ? '(non configurée côté serveur)' : 'optionnelle'} : résumés, infos manquantes, aide à l’arbitrage interne.
                  </span>
                  <button
                    onClick={handleAnalyzeImported}
                    disabled={isAnalyzing || aiReady === false}
                    className="w-full sm:w-auto flex items-center justify-center gap-1.5 px-4 py-2.5 bg-white/10 border border-white/10 text-white hover:bg-white/15 disabled:opacity-50 font-bold rounded-xl text-xs shadow-xs transition cursor-pointer"
                  >
                    {isAnalyzing ? (
                      <RefreshCw className="w-4 h-4 animate-spin" />
                    ) : (
                      <CheckCircle2 className="w-4 h-4" />
                    )}
                    <span>{isAnalyzing ? 'Analyse en cours…' : 'Analyser avec IA'}</span>
                  </button>
                </div>
                {aiResult && (
                  <p className="text-[11px] font-semibold text-neutral-300 bg-white/10 border border-white/10 rounded-lg px-2.5 py-2">
                    {aiResult}
                  </p>
                )}
              </div>
            )}
          </div>
        </PageSection>
      ) : (
        /* CSV Upload tab */
        <PageSection className="bg-[#0B0B0D] rounded-2xl p-8 border border-white/10 text-center space-y-4">
          <Upload className="w-10 h-10 text-neutral-400 mx-auto" />
          <h3 className="text-sm font-bold text-white">Import direct de fichier CSV</h3>
          <p className="text-xs text-neutral-400 max-w-md mx-auto">
            Glissez-déposez ou sélectionnez votre export CSV des réponses du formulaire Google.
          </p>
          <input
            type="file"
            accept=".csv"
            onChange={handleCSVUpload}
            className="mx-auto block text-xs text-neutral-400 file:mr-4 file:py-2 file:px-4 file:rounded-xl file:border-0 file:text-xs file:font-semibold file:bg-white/10 file:text-neutral-100 hover:file:bg-white/10 cursor-pointer"
          />
        </PageSection>
      )}

      {/* Import Observability Log */}
      {importHistory.length > 0 && (
        <PageSection className="bg-[#0B0B0D] rounded-2xl p-4 border border-white/10 shadow-2xs space-y-2">
          <div className="flex items-center gap-2 text-xs font-bold text-neutral-100">
            <History className="w-4 h-4 text-neutral-400" />
            <span>Historique des imports de cette session</span>
          </div>
          <div className="divide-y divide-white/10 text-xs">
            {importHistory.map((log, idx) => (
              <div key={idx} className="py-2 flex items-center justify-between text-neutral-400">
                <div className="flex items-center gap-2">
                  <span className="font-mono text-neutral-400">{log.timestamp}</span>
                  <span className="font-medium text-neutral-100">{log.source}</span>
                </div>
                <div className="flex items-center gap-2 text-[11px]">
                  <span className="text-emerald-300">+{log.newCount} nouveaux</span>
                  <span>·</span>
                  <span className="text-neutral-400">{log.existingCount} existants</span>
                  {log.rejectedCount > 0 && (
                    <>
                      <span>·</span>
                      <span className="text-red-600">{log.rejectedCount} rejetés</span>
                    </>
                  )}
                </div>
              </div>
            ))}
          </div>
        </PageSection>
      )}
    </PageContainer>
  );
};
