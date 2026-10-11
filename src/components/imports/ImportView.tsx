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
} from 'lucide-react';
import { ImportPreviewRow, MakeUpRequest, SchoolSession } from '../../types';
import { useLanguage } from '../../i18n/LanguageContext';

interface ImportViewProps {
  activeSession: SchoolSession | undefined;
  onImportRequests: (imported: MakeUpRequest[]) => void;
}

interface ServerSheetsStatus {
  configured: boolean;
  connected: boolean;
  scope: string;
  status: 'NOT_CONFIGURED' | 'CONFIGURATION_PRESENT' | 'CONNECTED' | 'CONNECTION_ERROR';
  message: string;
  checkedAt?: string;
}

export const ImportView: React.FC<ImportViewProps> = ({
  activeSession,
  onImportRequests,
}) => {
  const { language, t } = useLanguage();
  const [activeTab, setActiveTab] = useState<'SHEETS' | 'CSV'>('SHEETS');
  const [sheetUrl, setSheetUrl] = useState('https://docs.google.com/spreadsheets/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/edit');
  const [selectedSheetTab, setSelectedSheetTab] = useState('Form Responses 1');
  const [isSimulatingSync, setIsSimulatingSync] = useState(false);
  const [importReport, setImportReport] = useState<{
    totalRead: number;
    validCount: number;
    flaggedExceptions: number;
    rows: ImportPreviewRow[];
  } | null>(null);
  const [hasCommitted, setHasCommitted] = useState(false);

  // Server-side integration status
  const [serverStatus, setServerStatus] = useState<ServerSheetsStatus | null>(null);
  const [isCheckingServer, setIsCheckingServer] = useState(false);

  const fetchServerSheetsStatus = async () => {
    setIsCheckingServer(true);
    try {
      const res = await fetch('/api/sheets/status');
      if (res.ok) {
        const data = await res.json();
        setServerStatus(data);
      } else {
        setServerStatus({
          configured: false,
          connected: false,
          scope: 'https://www.googleapis.com/auth/spreadsheets.readonly',
          status: 'CONNECTION_ERROR',
          message: 'Server endpoint returned an error status.',
        });
      }
    } catch {
      // In standalone client preview before server boot
      setServerStatus({
        configured: false,
        connected: false,
        scope: 'https://www.googleapis.com/auth/spreadsheets.readonly',
        status: 'NOT_CONFIGURED',
        message: 'Google Sheets integration is prepared in server-side code. To enable live sync, configure GOOGLE_SHEETS_SPREADSHEET_ID, GOOGLE_SERVICE_ACCOUNT_EMAIL, and GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY in your server-side environment.',
      });
    } finally {
      setIsCheckingServer(false);
    }
  };

  useEffect(() => {
    fetchServerSheetsStatus();
  }, []);

  // Safe data validation preview
  const handleInspectAndValidate = () => {
    setIsSimulatingSync(true);
    setHasCommitted(false);

    setTimeout(() => {
      const mockRows: ImportPreviewRow[] = [
        {
          rowNumber: 2,
          studentName: 'Amine Benali',
          level: 'A1.2',
          missedDate: '2026-10-08',
          missedLesson: 'Leçon 5 : Perfekt',
          phone: '+33 6 12 34 56 78',
          schoolSession: activeSession ? activeSession.shortCode : 'SEPT-26',
          isValid: true,
          validationErrors: [],
        },
        {
          rowNumber: 3,
          studentName: 'Sarah Khelifi',
          level: 'A1.2',
          missedDate: '2026-10-08',
          missedLesson: 'Leçon 5 : Perfekt',
          phone: '+33 6 23 45 67 89',
          schoolSession: activeSession ? activeSession.shortCode : 'SEPT-26',
          isValid: true,
          validationErrors: [],
        },
        {
          rowNumber: 4,
          studentName: 'Inès Bouazizi',
          level: 'A2.2',
          missedDate: '2026-10-10',
          missedLesson: 'Leçon 9 : Adjektivdeklination',
          phone: '+33 6 45 67 89 01',
          schoolSession: activeSession ? activeSession.shortCode : 'SEPT-26',
          isValid: true,
          validationErrors: [],
        },
        {
          rowNumber: 5,
          studentName: 'Alex M.',
          level: 'A1.2',
          missedDate: '2026-10-04',
          missedLesson: 'Leçon 2 Perfekt',
          phone: '+33 6 99 88 77 66',
          schoolSession: activeSession ? activeSession.shortCode : 'SEPT-26',
          isValid: false,
          validationErrors: ['Élève non identifié dans l\'annuaire (Nom abrégé)'],
        },
        {
          rowNumber: 6,
          studentName: 'Karim Trabelsi',
          level: 'B1.2',
          missedDate: '2026-10-06',
          missedLesson: 'Leçon 4 : Konjunktiv II',
          phone: '+33 6 78 90 12 34',
          schoolSession: activeSession ? activeSession.shortCode : 'SEPT-26',
          isValid: false,
          validationErrors: ['Capacité pleine sur le créneau correspondant'],
        },
      ];

      setImportReport({
        totalRead: 5,
        validCount: 3,
        flaggedExceptions: 2,
        rows: mockRows,
      });
      setIsSimulatingSync(false);
    }, 800);
  };

  const handleCommitImport = () => {
    if (!importReport) return;
    const validRows = importReport.rows.filter((r) => r.isValid);
    const newRequests: MakeUpRequest[] = validRows.map((r) => ({
      id: `REQ-IMP-${Date.now().toString().slice(-4)}-${r.rowNumber}`,
      schoolSessionId: activeSession ? activeSession.id : 'sess-sept-2026',
      studentId: `stu-imp-${r.rowNumber}`,
      studentName: r.studentName,
      studentPhone: r.phone,
      level: r.level,
      regularGroupId: `GRP-${r.level}-SOIR`,
      regularSchedule: 'Mardi & Jeudi 18:00 - 20:00',
      regularTeacherId: 't-weber',
      regularTeacherName: 'Herr Lukas Weber',
      missedLessonNumber: 5,
      missedLessonTitle: r.missedLesson,
      missedDate: r.missedDate,
      reason: 'Google Sheets Import (Read-only)',
      submissionDate: new Date().toISOString().split('T')[0],
      status: 'READY_FOR_REVIEW',
      priority: 'NORMAL',
      availabilityStatus: 'NOT_CHECKED',
      zoomStatus: 'MISSING',
      auditLog: [
        {
          id: 'aud-' + Date.now(),
          timestamp: new Date().toLocaleString(),
          action: 'SHEETS_IMPORT',
          performedBy: 'Pipeline ODAK',
          details: `${selectedSheetTab} (#${r.rowNumber})`,
        },
      ],
    }));

    onImportRequests(newRequests);
    setHasCommitted(true);
  };

  return (
    <div className="space-y-6 max-w-7xl mx-auto">
      {/* Read-Only Safety Protocol Banner */}
      <div className="bg-neutral-900 border border-neutral-800 rounded-xl p-5 text-white flex items-start gap-3 shadow-sm">
        <ShieldCheck className="w-6 h-6 text-emerald-400 shrink-0 mt-0.5" />
        <div className="text-xs space-y-1">
          <h2 className="text-sm font-bold text-white">
            {t.imports.safetyTitle}
          </h2>
          <p className="text-neutral-300 leading-relaxed">
            {t.imports.safetyDesc}
          </p>
        </div>
      </div>

      {/* Server Integration Readiness Card */}
      <div className="bg-white rounded-xl border border-neutral-200 p-5 shadow-2xs space-y-3">
        <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 pb-3 border-b border-neutral-100">
          <div className="flex items-center gap-2.5">
            <Server className="w-4 h-4 text-neutral-700" />
            <div>
              <h3 className="text-sm font-bold text-neutral-900">
                {language === 'fr'
                  ? 'État du Connecteur Serveur Google Sheets'
                  : 'Server Google Sheets Connector Status'}
              </h3>
              <p className="text-[11px] text-neutral-500 font-mono">
                GET /api/sheets/status · Scope: spreadsheets.readonly
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <span
              className={`px-2.5 py-1 rounded-md text-xs font-bold tabular-nums flex items-center gap-1.5 ${
                serverStatus?.connected
                  ? 'bg-emerald-100 text-emerald-800'
                  : serverStatus?.configured
                  ? 'bg-blue-100 text-blue-800'
                  : 'bg-amber-100 text-amber-800'
              }`}
            >
              <span className={`w-2 h-2 rounded-full ${serverStatus?.connected ? 'bg-emerald-500' : 'bg-amber-500'}`} />
              {serverStatus?.connected
                ? (language === 'fr' ? 'CONNECTÉ' : 'CONNECTED')
                : serverStatus?.configured
                ? (language === 'fr' ? 'CONFIGURÉ (NON TESTÉ)' : 'CONFIGURED (NOT TESTED)')
                : (language === 'fr' ? 'NON CONNECTÉ (ATTENTE CONFIG)' : 'PENDING CREDENTIALS')}
            </span>

            <button
              onClick={fetchServerSheetsStatus}
              disabled={isCheckingServer}
              className="p-1.5 text-neutral-500 hover:text-neutral-800 hover:bg-neutral-100 rounded-lg transition cursor-pointer"
              title="Tester la connexion serveur"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isCheckingServer ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>

        {/* Security and status explanation */}
        <div className="text-xs space-y-2 text-neutral-600 bg-neutral-50 p-3.5 rounded-lg border border-neutral-200/80">
          <p className="leading-relaxed">
            {serverStatus?.message ||
              (language === 'fr'
                ? "Le module serveur utilise exclusivement le scope 'spreadsheets.readonly'. Aucune clé privée ni donnée sensible n'est transmise au navigateur."
                : "The server module exclusively uses 'spreadsheets.readonly'. No private keys or secrets are transmitted to client browsers.")}
          </p>

          <div className="pt-2 border-t border-neutral-200/60 flex flex-wrap items-center gap-3 text-[11px] text-neutral-500">
            <span className="flex items-center gap-1">
              <Lock className="w-3 h-3 text-neutral-400" />
              <span>{language === 'fr' ? 'Portée autorisée :' : 'Authorized Scope:'} <strong>https://www.googleapis.com/auth/spreadsheets.readonly</strong></span>
            </span>
            <span>·</span>
            <span className="flex items-center gap-1">
              <KeyRound className="w-3 h-3 text-neutral-400" />
              <span>{language === 'fr' ? 'Variables requises :' : 'Required Variables:'} GOOGLE_SHEETS_SPREADSHEET_ID, GOOGLE_SERVICE_ACCOUNT_EMAIL, GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY</span>
            </span>
          </div>
        </div>
      </div>

      {/* Import Configuration Panel */}
      <div className="bg-white rounded-xl border border-neutral-200 p-5 shadow-2xs space-y-4">
        {/* Source Switcher */}
        <div className="flex items-center gap-2 border-b border-neutral-200 pb-3">
          <button
            onClick={() => setActiveTab('SHEETS')}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition cursor-pointer ${
              activeTab === 'SHEETS'
                ? 'bg-neutral-900 text-white'
                : 'text-neutral-600 hover:bg-neutral-100'
            }`}
          >
            <FileSpreadsheet className="w-4 h-4 text-emerald-500" />
            <span>{t.imports.tabSheets}</span>
          </button>
          <button
            onClick={() => setActiveTab('CSV')}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition cursor-pointer ${
              activeTab === 'CSV'
                ? 'bg-neutral-900 text-white'
                : 'text-neutral-600 hover:bg-neutral-100'
            }`}
          >
            <Upload className="w-4 h-4 text-blue-500" />
            <span>{t.imports.tabCsv}</span>
          </button>
        </div>

        {activeTab === 'SHEETS' ? (
          <div className="space-y-3 text-xs">
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <div className="md:col-span-2">
                <label className="block font-bold text-neutral-700 mb-1">
                  {t.imports.urlLabel}
                </label>
                <input
                  type="text"
                  value={sheetUrl}
                  onChange={(e) => setSheetUrl(e.target.value)}
                  className="w-full p-2 border border-neutral-300 rounded-lg font-mono text-[11px] bg-neutral-50"
                />
              </div>
              <div>
                <label className="block font-bold text-neutral-700 mb-1">
                  {t.imports.tabSelectedLabel}
                </label>
                <select
                  value={selectedSheetTab}
                  onChange={(e) => setSelectedSheetTab(e.target.value)}
                  className="w-full p-2 border border-neutral-300 rounded-lg font-medium cursor-pointer"
                >
                  <option value="Form Responses 1">Form Responses 1</option>
                  <option value="Planning Cours">Planning Cours</option>
                  <option value="Liste Enseignants">Liste Enseignants</option>
                </select>
              </div>
            </div>

            <div className="flex items-center justify-between pt-2">
              <div className="flex items-center gap-2 text-neutral-500 text-[11px]">
                <span className="w-2 h-2 rounded-full bg-emerald-500" />
                <span>{t.imports.scopeNotice}</span>
              </div>
              <button
                onClick={handleInspectAndValidate}
                disabled={isSimulatingSync}
                className="flex items-center gap-1.5 px-4 py-2 bg-red-600 hover:bg-red-700 text-white font-bold rounded-lg text-xs transition shadow-2xs cursor-pointer disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isSimulatingSync ? 'animate-spin' : ''}`} />
                <span>{isSimulatingSync ? t.imports.analyzing : t.imports.inspectBtn}</span>
              </button>
            </div>
          </div>
        ) : (
          <div className="p-8 border-2 border-dashed border-neutral-300 rounded-xl text-center space-y-2">
            <Upload className="w-8 h-8 text-neutral-400 mx-auto" />
            <p className="text-xs font-bold text-neutral-800">
              {t.imports.dropCsvTitle}
            </p>
            <p className="text-[11px] text-neutral-500">
              {t.imports.dropCsvDesc}
            </p>
            <button
              onClick={handleInspectAndValidate}
              className="mt-2 px-4 py-2 bg-neutral-900 text-white font-bold rounded-lg text-xs cursor-pointer"
            >
              {t.imports.browseLocalBtn}
            </button>
          </div>
        )}
      </div>

      {/* Validation Report & Staging Table */}
      {importReport && (
        <div className="bg-white rounded-xl border border-neutral-200 shadow-2xs overflow-hidden space-y-4 p-5">
          <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 pb-3 border-b border-neutral-100">
            <div>
              <h3 className="text-sm font-bold text-neutral-900">
                {t.imports.reportTitle.replace('{count}', importReport.totalRead.toString())}
              </h3>
              <p className="text-xs text-neutral-500">
                {t.imports.reportSubtitle}
              </p>
            </div>
            <div className="flex items-center gap-2">
              <span className="px-2.5 py-1 rounded-md text-xs font-bold bg-emerald-100 text-emerald-800">
                {t.imports.validPill.replace('{count}', importReport.validCount.toString())}
              </span>
              <span className="px-2.5 py-1 rounded-md text-xs font-bold bg-amber-100 text-amber-800">
                {t.imports.exceptionPill.replace('{count}', importReport.flaggedExceptions.toString())}
              </span>
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-neutral-50 border-b border-neutral-200 text-neutral-500 font-semibold uppercase text-[10px]">
                <tr>
                  <th className="px-3 py-2.5">{t.imports.colRow}</th>
                  <th className="px-3 py-2.5">{t.imports.colStudent}</th>
                  <th className="px-3 py-2.5">{t.imports.colLevel}</th>
                  <th className="px-3 py-2.5">{t.imports.colLesson}</th>
                  <th className="px-3 py-2.5">{t.imports.colDate}</th>
                  <th className="px-3 py-2.5">{t.imports.colDiag}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-neutral-100">
                {importReport.rows.map((row) => (
                  <tr key={row.rowNumber} className={row.isValid ? 'bg-white' : 'bg-amber-50/40'}>
                    <td className="px-3 py-2.5 font-mono text-neutral-500">#{row.rowNumber}</td>
                    <td className="px-3 py-2.5 font-bold text-neutral-900">{row.studentName}</td>
                    <td className="px-3 py-2.5 font-semibold text-neutral-800">{row.level}</td>
                    <td className="px-3 py-2.5 text-neutral-700">{row.missedLesson}</td>
                    <td className="px-3 py-2.5 text-neutral-500">{row.missedDate}</td>
                    <td className="px-3 py-2.5">
                      {row.isValid ? (
                        <span className="text-[11px] font-bold text-emerald-600 flex items-center gap-1">
                          <CheckCircle2 className="w-3.5 h-3.5" /> {t.imports.readyToImport}
                        </span>
                      ) : (
                        <span className="text-[11px] font-bold text-amber-700 flex items-center gap-1">
                          <AlertTriangle className="w-3.5 h-3.5" /> {row.validationErrors.join(', ')}
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Commit Button */}
          <div className="pt-3 border-t border-neutral-100 flex items-center justify-between">
            <span className="text-xs text-neutral-500">
              {t.imports.idempotentNotice}
            </span>
            {hasCommitted ? (
              <span className="text-xs font-bold text-emerald-600 flex items-center gap-1.5 bg-emerald-50 px-3 py-1.5 rounded-lg border border-emerald-200">
                <CheckCircle2 className="w-4 h-4" /> {t.imports.commitSuccess}
              </span>
            ) : (
              <button
                onClick={handleCommitImport}
                className="flex items-center gap-1.5 px-4 py-2 bg-neutral-900 hover:bg-neutral-800 text-white font-bold rounded-lg text-xs transition cursor-pointer"
              >
                <span>{t.imports.commitBtn.replace('{count}', importReport.validCount.toString())}</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
