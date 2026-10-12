import React, { useState, useMemo, useRef } from 'react';
import {
  Upload,
  Download,
  Calendar,
  Layers,
  Search,
  CheckCircle2,
  AlertTriangle,
  XCircle,
  FileText,
  FileSpreadsheet,
  RefreshCw,
  ChevronLeft,
  ChevronRight,
} from 'lucide-react';
import { SchoolSession, TimetableSlot } from '../../types';
import { useLanguage } from '../../i18n/LanguageContext';
import {
  parseTimetableJSON,
  parseTimetableCSV,
  generateExampleJSON,
  generateExampleCSV,
  countLevelSessionLessons,
} from '../../services/timetableParser';
import {
  addDaysISO,
  bucketLessonsByDate,
  clampAnchorToSession,
  formatDayLabel,
  isISODate,
  weekDaysISO,
  weekRangeLabel,
} from '../../services/timetableCalendar';
import { getTodayInAlgiers } from '../../services/sessionService';
import { PageContainer, PageSection } from '../layout/PageMotion';

interface TimetableViewProps {
  timetable: TimetableSlot[];
  teachers?: any[];
  schoolSessions?: SchoolSession[];
  activeSession: SchoolSession | undefined;
  onSelectSession?: (sessionId: string) => void;
  onSaveTimetable?: (updatedTimetable: TimetableSlot[]) => void;
}

const SUPPORTED_LEVELS = ['A1', 'A2', 'B1', 'B2'] as const;
type SupportedLevel = (typeof SUPPORTED_LEVELS)[number];

export const TimetableView: React.FC<TimetableViewProps> = ({
  timetable,
  schoolSessions = [],
  activeSession,
  onSelectSession,
  onSaveTimetable,
}) => {
  const { language, t } = useLanguage();

  // Active filters
  const [selectedLevel, setSelectedLevel] = useState<string>('ALL');
  const [selectedGroup, setSelectedGroup] = useState<string>('ALL');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [viewMode, setViewMode] = useState<'WEEK' | 'LIST'>('WEEK');

  // Dynamic week calendar state (ISO dates; week always runs Monday..Sunday)
  const [weekAnchor, setWeekAnchor] = useState<string>(() =>
    clampAnchorToSession(
      getTodayInAlgiers(),
      activeSession?.startDate || '',
      activeSession?.endDate || ''
    )
  );
  const [mobileDay, setMobileDay] = useState<string>('');

  // Re-anchor the calendar when the selected session (range) changes
  React.useEffect(() => {
    const anchor = clampAnchorToSession(
      getTodayInAlgiers(),
      activeSession?.startDate || '',
      activeSession?.endDate || ''
    );
    setWeekAnchor(anchor);
    setMobileDay('');
  }, [activeSession?.id, activeSession?.startDate, activeSession?.endDate]);

  // Modal / Import state
  const [isImportModalOpen, setIsImportModalOpen] = useState(false);
  const [importTargetLevel, setImportTargetLevel] = useState<SupportedLevel>('A1');
  const [importTargetSessionId, setImportTargetSessionId] = useState<string>(activeSession?.id || 'sess-sept-2026');
  const [importFile, setImportFile] = useState<File | null>(null);
  const [fileContent, setFileContent] = useState<string>('');
  const [fileFormat, setFileFormat] = useState<'json' | 'csv' | null>(null);
  const [importMode, setImportMode] = useState<'REPLACE' | 'MERGE'>('REPLACE');
  const [validationResult, setValidationResult] = useState<ReturnType<typeof parseTimetableJSON> | null>(null);
  const [isProcessingFile, setIsProcessingFile] = useState(false);
  const [importSuccessNotice, setImportSuccessNotice] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);

  // Synchronize target session ID when activeSession changes
  React.useEffect(() => {
    if (activeSession?.id) {
      setImportTargetSessionId(activeSession.id);
    }
  }, [activeSession?.id]);

  // Session-isolated timetable
  const sessionTimetable = useMemo(() => {
    return timetable.filter((slot) => !activeSession || slot.schoolSessionId === activeSession.id);
  }, [timetable, activeSession?.id]);

  // Detected unique groups in current session
  const availableGroups = useMemo(() => {
    const set = new Set<string>();
    sessionTimetable.forEach((s) => {
      if (s.groupName) set.add(s.groupName);
    });
    return Array.from(set).sort();
  }, [sessionTimetable]);

  // Filtered timetable
  const filteredSlots = useMemo(() => {
    return sessionTimetable.filter((slot) => {
      if (selectedLevel !== 'ALL') {
        const slotLevel = (slot.level || '').toUpperCase();
        if (!slotLevel.startsWith(selectedLevel)) return false;
      }
      if (selectedGroup !== 'ALL' && slot.groupName !== selectedGroup) {
        return false;
      }
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase().trim();
        const matchTitle = (slot.lessonTitle || '').toLowerCase().includes(q);
        const matchTeacher = (slot.teacherName || '').toLowerCase().includes(q);
        const matchGroup = (slot.groupName || '').toLowerCase().includes(q);
        const matchDate = (slot.date || '').includes(q);
        if (!matchTitle && !matchTeacher && !matchGroup && !matchDate) return false;
      }
      return true;
    });
  }, [sessionTimetable, selectedLevel, selectedGroup, searchQuery]);

  // Dynamic week derived from the anchor (Monday..Sunday, exact ISO dates)
  const weekDays = useMemo(() => weekDaysISO(weekAnchor), [weekAnchor]);
  const lessonsByDay = useMemo(() => bucketLessonsByDate(filteredSlots, weekDays), [filteredSlots, weekDays]);
  const weekLessonCount = useMemo(
    () => weekDays.reduce((n, iso) => n + (lessonsByDay.get(iso)?.length || 0), 0),
    [weekDays, lessonsByDay]
  );
  // Cross-session hint: same level exists elsewhere (imported under another
  // session or before session switch). Display-only — never leaks data across.
  const otherSessionLevelCount = useMemo(() => {
    if (selectedLevel === 'ALL' || filteredSlots.length > 0) return 0;
    return timetable.filter(
      (slot) =>
        slot.schoolSessionId !== activeSession?.id &&
        (slot.level || '').toUpperCase().startsWith(selectedLevel)
    ).length;
  }, [timetable, activeSession?.id, selectedLevel, filteredSlots.length]);

  const todayISO = getTodayInAlgiers();
  const effectiveMobileDay = isISODate(mobileDay) && weekDays.includes(mobileDay)
    ? mobileDay
    : weekDays.includes(todayISO)
      ? todayISO
      : weekDays[0];

  // File selection & parse
  const resetFileState = () => {
    setImportFile(null);
    setFileContent('');
    setFileFormat(null);
    setValidationResult(null);
    setIsProcessingFile(false);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setImportFile(file);
    setIsProcessingFile(true);
    setValidationResult(null);

    const isJson = file.name.toLowerCase().endsWith('.json');
    const isCsv = file.name.toLowerCase().endsWith('.csv');
    const format = isJson ? 'json' : isCsv ? 'csv' : null;
    setFileFormat(format);

    const reader = new FileReader();
    reader.onload = (event) => {
      const text = event.target?.result as string;
      setFileContent(text);

      if (format === 'json') {
        const res = parseTimetableJSON(text, importTargetSessionId, importTargetLevel, file.name);
        setValidationResult(res);
      } else if (format === 'csv') {
        const res = parseTimetableCSV(text, importTargetSessionId, importTargetLevel, file.name);
        setValidationResult(res);
      }
      setIsProcessingFile(false);
    };
    reader.onerror = () => {
      setIsProcessingFile(false);
    };
    reader.readAsText(file, 'utf-8');
  };

  // Existing planning for the selected level + session drives the
  // Enregistrer vs Remplacer/Fusionner choice. Replace is only offered
  // when there is something to replace.
  const existingLevelCount = countLevelSessionLessons(timetable, importTargetSessionId, importTargetLevel);
  const hasExistingPlanning = existingLevelCount > 0;
  const effectiveMode: 'REPLACE' | 'MERGE' = hasExistingPlanning ? importMode : 'REPLACE';

  // Confirm and persist import
  const handleConfirmImport = () => {
    if (!validationResult || !validationResult.valid || !onSaveTimetable) return;

    const newLessons = validationResult.parsedLessons;
    const targetSession = importTargetSessionId;
    const targetLevel = importTargetLevel;

    let updated: TimetableSlot[] = [];

    if (effectiveMode === 'REPLACE') {
      // Remove existing lessons for this session and this level
      updated = timetable.filter(
        (slot) => !(slot.schoolSessionId === targetSession && (slot.level || '').toUpperCase().startsWith(targetLevel))
      );
      updated = [...updated, ...newLessons];
    } else {
      // Merge mode: keep existing, update matching date+group, append new
      const existingKeySet = new Set(
        timetable.map((s) => `${s.schoolSessionId}_${s.groupName}_${s.date || s.dayOfWeek}_${s.startTime}`)
      );
      const nonDuplicates = newLessons.filter(
        (l) => !existingKeySet.has(`${l.schoolSessionId}_${l.groupName}_${l.date || l.dayOfWeek}_${l.startTime}`)
      );
      updated = [...timetable, ...nonDuplicates];
    }

    onSaveTimetable(updated);
    setImportSuccessNotice(
      `${validationResult.validRecordsCount} leçons importées avec succès pour le niveau ${targetLevel}.`
    );
    setIsImportModalOpen(false);
    setImportFile(null);
    setValidationResult(null);
    setFileContent('');

    setTimeout(() => {
      setImportSuccessNotice(null);
    }, 4000);
  };

  // Download template helpers
  const handleDownloadTemplate = (format: 'json' | 'csv') => {
    const level = selectedLevel !== 'ALL' ? selectedLevel : 'A1';
    const content = format === 'json' ? generateExampleJSON(level) : generateExampleCSV(level);
    const mime = format === 'json' ? 'application/json' : 'text/csv;charset=utf-8;';
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `modele_emploi_du_temps_${level.toLowerCase()}.${format}`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  // Delete level timetable confirmation
  const handleClearLevelTimetable = (levelToClear: string) => {
    if (!onSaveTimetable) return;
    const count = sessionTimetable.filter((s) => (s.level || '').toUpperCase().startsWith(levelToClear)).length;
    if (count === 0) return;

    if (
      confirm(
        `Confirmez-vous la suppression des ${count} séances du niveau ${levelToClear} pour la session active ?`
      )
    ) {
      const remaining = timetable.filter(
        (slot) => !(slot.schoolSessionId === activeSession?.id && (slot.level || '').toUpperCase().startsWith(levelToClear))
      );
      onSaveTimetable(remaining);
    }
  };

  const lang: 'fr' | 'en' = language === 'fr' ? 'fr' : 'en';

  return (
    <PageContainer className="space-y-6 max-w-7xl mx-auto">
      {/* Toast Notification */}
      {importSuccessNotice && (
        <div className="p-4 rounded-xl bg-emerald-950/80 border border-emerald-800 text-emerald-200 text-xs font-semibold flex items-center justify-between">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-400" />
            <span>{importSuccessNotice}</span>
          </div>
          <button
            onClick={() => setImportSuccessNotice(null)}
            className="text-emerald-400 hover:text-emerald-200 text-xs"
          >
            Fermer
          </button>
        </div>
      )}

      {/* Primary Header Card (Apple Precision & High Density) */}
      <PageSection className="bg-neutral-900 border border-neutral-800 rounded-2xl p-5 text-white shadow-xl">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div>
            <div className="flex items-center gap-2 text-xs text-neutral-400 mb-1">
              <span>ODAK Akademie</span>
              <span>·</span>
              <span className="text-red-400 font-medium">Session: {activeSession?.name || 'Septembre 2026'}</span>
              <span>·</span>
              <span className="tabular-nums font-mono text-neutral-300">{sessionTimetable.length} séances enregistrées</span>
            </div>
            <h1 className="text-xl font-bold tracking-tight text-white">
              Emploi du Temps & Planning Pédagogique
            </h1>
            <p className="text-xs text-neutral-400 mt-0.5">
              Gestion centralisée des plannings officiels par niveau (A1, A2, B1, B2) et synchronisation des groupes.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <div className="flex items-center bg-neutral-800/80 p-1 rounded-xl border border-neutral-700/60">
              <button
                onClick={() => handleDownloadTemplate('json')}
                className="px-2.5 py-1.5 text-xs text-neutral-300 hover:text-white rounded-lg hover:bg-neutral-700 transition flex items-center gap-1.5"
                title="Télécharger modèle JSON"
              >
                <Download className="w-3.5 h-3.5" />
                <span>JSON</span>
              </button>
              <button
                onClick={() => handleDownloadTemplate('csv')}
                className="px-2.5 py-1.5 text-xs text-neutral-300 hover:text-white rounded-lg hover:bg-neutral-700 transition flex items-center gap-1.5"
                title="Télécharger modèle CSV"
              >
                <Download className="w-3.5 h-3.5" />
                <span>CSV</span>
              </button>
            </div>

            <button
              onClick={() => {
                resetFileState();
                setIsImportModalOpen(true);
              }}
              className="px-4 py-2 bg-red-600 hover:bg-red-500 text-white rounded-xl text-xs font-semibold shadow-sm transition flex items-center gap-2 cursor-pointer"
            >
              <Upload className="w-4 h-4" />
              <span>Importer un planning</span>
            </button>
          </div>
        </div>

        {/* Level Selector Tabs & View Controls */}
        <div className="mt-5 pt-4 border-t border-neutral-800/80 flex flex-col md:flex-row md:items-center justify-between gap-4">
          {/* Level Filter Tabs */}
          <div className="flex items-center gap-1 overflow-x-auto pb-1 md:pb-0 scrollbar-none">
            <button
              onClick={() => setSelectedLevel('ALL')}
              className={`px-3 py-1.5 text-xs font-medium rounded-lg transition ${
                selectedLevel === 'ALL'
                  ? 'bg-white text-neutral-900 shadow-sm font-semibold'
                  : 'text-neutral-400 hover:text-white hover:bg-neutral-800'
              }`}
            >
              Tous les niveaux
            </button>
            {SUPPORTED_LEVELS.map((lvl) => {
              const count = sessionTimetable.filter((s) => (s.level || '').toUpperCase().startsWith(lvl)).length;
              return (
                <button
                  key={lvl}
                  onClick={() => setSelectedLevel(lvl)}
                  className={`px-3 py-1.5 text-xs font-medium rounded-lg transition flex items-center gap-1.5 ${
                    selectedLevel === lvl
                      ? 'bg-red-600 text-white shadow-sm font-semibold'
                      : 'text-neutral-400 hover:text-white hover:bg-neutral-800'
                  }`}
                >
                  <span>{lvl}</span>
                  <span className="text-[10px] tabular-nums font-mono opacity-80">({count})</span>
                </button>
              );
            })}
          </div>

          {/* Group Selector & Search */}
          <div className="flex flex-wrap items-center gap-2">
            {availableGroups.length > 0 && (
              <select
                value={selectedGroup}
                onChange={(e) => setSelectedGroup(e.target.value)}
                className="bg-neutral-800 text-neutral-200 border border-neutral-700 rounded-lg px-2.5 py-1.5 text-xs font-medium focus:outline-none focus:ring-1 focus:ring-red-500"
              >
                <option value="ALL">Tous les groupes ({availableGroups.length})</option>
                {availableGroups.map((grp) => (
                  <option key={grp} value={grp}>
                    {grp}
                  </option>
                ))}
              </select>
            )}

            <div className="relative">
              <Search className="w-3.5 h-3.5 text-neutral-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                placeholder="Rechercher séance, prof..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="bg-neutral-800 text-neutral-200 border border-neutral-700 rounded-lg pl-8 pr-3 py-1.5 text-xs w-48 sm:w-56 focus:outline-none focus:ring-1 focus:ring-red-500 placeholder:text-neutral-500"
              />
            </div>

            {/* View toggle */}
            <div className="flex items-center bg-neutral-800 p-0.5 rounded-lg border border-neutral-700">
              <button
                onClick={() => setViewMode('WEEK')}
                className={`px-2 py-1 text-xs rounded transition ${
                  viewMode === 'WEEK' ? 'bg-neutral-700 text-white' : 'text-neutral-400 hover:text-white'
                }`}
                title="Vue Semaine"
              >
                <Calendar className="w-3.5 h-3.5" />
              </button>
              <button
                onClick={() => setViewMode('LIST')}
                className={`px-2 py-1 text-xs rounded transition ${
                  viewMode === 'LIST' ? 'bg-neutral-700 text-white' : 'text-neutral-400 hover:text-white'
                }`}
                title="Vue Liste"
              >
                <Layers className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        </div>
      </PageSection>

      {/* Main Content Area */}
      <PageSection>
      {filteredSlots.length === 0 ? (
        <div className="bg-white border border-neutral-200 rounded-2xl p-12 text-center shadow-xs">
          <Calendar className="w-10 h-10 text-neutral-300 mx-auto mb-3" />
          <h3 className="text-sm font-semibold text-neutral-800">Aucun planning trouvé</h3>
          <p className="text-xs text-neutral-500 max-w-sm mx-auto mt-1 mb-5">
            {selectedLevel !== 'ALL'
              ? `Aucune leçon enregistrée pour le niveau ${selectedLevel} dans cette session.`
              : 'Aucun emploi du temps n\'a encore été importé pour cette session.'}
          </p>
          {otherSessionLevelCount > 0 && (
            <p className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 max-w-sm mx-auto mb-5">
              {otherSessionLevelCount} séance{otherSessionLevelCount > 1 ? 's' : ''} {selectedLevel} existe
              {otherSessionLevelCount > 1 ? 'nt' : ''} dans une autre session — vérifiez la session active
              ou réimportez le planning dans cette session.
            </p>
          )}
          <button
            onClick={() => {
              if (selectedLevel !== 'ALL' && SUPPORTED_LEVELS.includes(selectedLevel as SupportedLevel)) {
                setImportTargetLevel(selectedLevel as SupportedLevel);
              }
              resetFileState();
              setIsImportModalOpen(true);
            }}
            className="px-4 py-2 bg-neutral-900 text-white hover:bg-neutral-800 text-xs font-semibold rounded-xl inline-flex items-center gap-2"
          >
            <Upload className="w-4 h-4" />
            <span>Importer le planning {selectedLevel !== 'ALL' ? selectedLevel : 'A1/A2/B1/B2'}</span>
          </button>
        </div>
      ) : viewMode === 'WEEK' ? (
        /* Dynamic week calendar — lessons keyed by exact persisted date */
        <div className="bg-white rounded-2xl border border-neutral-200 overflow-hidden shadow-2xs">
          {/* Week navigation */}
          <div className="px-4 py-3 border-b border-neutral-100 flex items-center justify-between gap-2">
            <button
              onClick={() => setWeekAnchor((a) => addDaysISO(a, -7))}
              className="p-2 rounded-lg text-neutral-600 hover:text-neutral-900 hover:bg-neutral-100 transition cursor-pointer"
              aria-label="Semaine précédente"
            >
              <ChevronLeft className="w-4 h-4" />
            </button>
            <div className="text-center min-w-0">
              <p className="text-xs font-bold text-neutral-900 tabular-nums">
                {weekRangeLabel(weekDays, lang)}
              </p>
              <p className="text-[11px] text-neutral-500 tabular-nums">
                {weekLessonCount} séance{weekLessonCount > 1 ? 's' : ''} affichée{weekLessonCount > 1 ? 's' : ''}
              </p>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                onClick={() =>
                  setWeekAnchor(
                    clampAnchorToSession(todayISO, activeSession?.startDate || '', activeSession?.endDate || '')
                  )
                }
                className="px-2.5 py-1.5 rounded-lg text-[11px] font-bold text-neutral-700 hover:bg-neutral-100 border border-neutral-200 transition cursor-pointer whitespace-nowrap"
              >
                Aujourd'hui
              </button>
              <button
                onClick={() => setWeekAnchor((a) => addDaysISO(a, 7))}
                className="p-2 rounded-lg text-neutral-600 hover:text-neutral-900 hover:bg-neutral-100 transition cursor-pointer"
                aria-label="Semaine suivante"
              >
                <ChevronRight className="w-4 h-4" />
              </button>
            </div>
          </div>

          {/* Desktop: seven weekday columns with deliberate horizontal scroll */}
          <div className="hidden lg:block overflow-x-auto">
            <div className="grid grid-cols-7 gap-px bg-neutral-200/70 min-w-[980px]">
              {weekDays.map((iso) => {
                const label = formatDayLabel(iso, lang);
                const daySlots = [...(lessonsByDay.get(iso) || [])].sort((a, b) =>
                  (a.startTime || '').localeCompare(b.startTime || '')
                );
                const isToday = iso === todayISO;
                return (
                  <div key={iso} className="bg-white flex flex-col min-h-[220px]">
                    <div className={`px-3 py-2.5 border-b text-center ${isToday ? 'bg-red-600 text-white border-red-600' : 'bg-neutral-50 border-neutral-200/70'}`}>
                      <p className={`text-[10px] font-bold uppercase tracking-wide ${isToday ? 'text-red-100' : 'text-neutral-500'}`}>
                        {label.weekday}
                      </p>
                      <p className={`text-base font-extrabold tabular-nums leading-tight ${isToday ? 'text-white' : 'text-neutral-900'}`}>
                        {label.dayNum} <span className={`text-[10px] font-semibold ${isToday ? 'text-red-100' : 'text-neutral-400'}`}>{label.month}</span>
                      </p>
                    </div>
                    <div className="p-2 space-y-2 flex-1">
                      {daySlots.length === 0 ? (
                        <p className="text-[11px] text-neutral-400 text-center py-6">—</p>
                      ) : (
                        daySlots.map((slot) => (
                          <div
                            key={slot.id}
                            className="p-2 rounded-lg border border-neutral-200/80 bg-neutral-50/70 hover:bg-neutral-50 transition space-y-1 text-[11px]"
                          >
                            <p className="font-bold text-neutral-900 tabular-nums font-mono">
                              {slot.startTime} - {slot.endTime}
                            </p>
                            <p className="font-semibold text-neutral-800 leading-snug">
                              {slot.groupName}{' '}
                              <span className="font-mono text-[10px] font-bold px-1 py-px rounded bg-neutral-200 text-neutral-700">
                                {slot.level}
                              </span>
                            </p>
                            {slot.lessonTitle && (
                              <p className="text-neutral-600 line-clamp-2 leading-snug">{slot.lessonTitle}</p>
                            )}
                            <p className="text-neutral-500 truncate">{slot.teacherName || 'Enseignant non assigné'}</p>
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Mobile/PWA: compact day strip + selected-day lessons */}
          <div className="lg:hidden">
            <div className="grid grid-cols-7 gap-1 p-2 border-b border-neutral-100" role="tablist" aria-label="Jours de la semaine">
              {weekDays.map((iso) => {
                const label = formatDayLabel(iso, lang);
                const count = lessonsByDay.get(iso)?.length || 0;
                const selected = iso === effectiveMobileDay;
                const isToday = iso === todayISO;
                return (
                  <button
                    key={iso}
                    role="tab"
                    aria-selected={selected}
                    onClick={() => setMobileDay(iso)}
                    className={`flex flex-col items-center py-1.5 rounded-lg min-h-[48px] transition cursor-pointer ${
                      selected ? 'bg-neutral-900 text-white' : 'hover:bg-neutral-100 text-neutral-700'
                    }`}
                  >
                    <span className={`text-[9px] font-bold uppercase ${selected ? 'text-neutral-300' : 'text-neutral-400'}`}>
                      {label.weekday.slice(0, 3)}
                    </span>
                    <span className={`text-sm font-extrabold tabular-nums ${isToday && !selected ? 'text-red-600' : ''}`}>
                      {label.dayNum}
                    </span>
                    {count > 0 && (
                      <span className={`text-[9px] font-bold tabular-nums ${selected ? 'text-red-300' : 'text-red-600'}`}>
                        {count}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
            <div className="p-3 space-y-2">
              {(lessonsByDay.get(effectiveMobileDay) || []).length === 0 ? (
                <div className="py-10 text-center">
                  <Calendar className="w-8 h-8 text-neutral-300 mx-auto mb-2" />
                  <p className="text-xs font-semibold text-neutral-700">Aucun cours ce jour</p>
                  <p className="text-[11px] text-neutral-500 tabular-nums">{effectiveMobileDay}</p>
                </div>
              ) : (
                [...(lessonsByDay.get(effectiveMobileDay) || [])]
                  .sort((a, b) => (a.startTime || '').localeCompare(b.startTime || ''))
                  .map((slot) => (
                    <div
                      key={slot.id}
                      className="p-3 rounded-xl border border-neutral-200/80 bg-neutral-50/70 space-y-1 text-xs"
                    >
                      <div className="flex items-center justify-between">
                        <span className="font-bold text-neutral-900 tabular-nums font-mono">
                          {slot.startTime} - {slot.endTime}
                        </span>
                        <span className="text-[10px] font-mono font-bold px-1.5 py-0.5 rounded bg-neutral-200 text-neutral-800">
                          {slot.level}
                        </span>
                      </div>
                      <p className="font-semibold text-neutral-900">{slot.groupName}</p>
                      {slot.lessonTitle && <p className="text-neutral-600">{slot.lessonTitle}</p>}
                      <p className="text-[11px] text-neutral-500">{slot.teacherName || 'Enseignant non assigné'}</p>
                    </div>
                  ))
              )}
            </div>
          </div>
        </div>
      ) : (
        /* Detailed List View (Tabular Precision) */
        <div className="bg-white border border-neutral-200 rounded-2xl overflow-hidden shadow-2xs">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-neutral-50 border-b border-neutral-200 text-neutral-600 font-semibold">
                  <th className="py-3 px-4">Date / Jour</th>
                  <th className="py-3 px-4">Horaire</th>
                  <th className="py-3 px-4">Groupe</th>
                  <th className="py-3 px-4">Niveau</th>
                  <th className="py-3 px-4">Intitulé de la Séance</th>
                  <th className="py-3 px-4">Catégorie</th>
                  <th className="py-3 px-4">Enseignant</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-neutral-100">
                {filteredSlots.map((slot) => (
                  <tr key={slot.id} className="hover:bg-neutral-50/60 transition">
                    <td className="py-3 px-4 font-medium text-neutral-900">
                      <div>{slot.dayName}</div>
                      {slot.date && (
                        <div className="text-[10px] font-mono tabular-nums text-neutral-400">{slot.date}</div>
                      )}
                    </td>
                    <td className="py-3 px-4 tabular-nums font-mono font-medium text-neutral-800">
                      {slot.startTime} - {slot.endTime}
                    </td>
                    <td className="py-3 px-4 font-semibold text-neutral-900">{slot.groupName}</td>
                    <td className="py-3 px-4">
                      <span className="px-1.5 py-0.5 rounded bg-neutral-100 text-neutral-800 font-mono text-[10px] font-bold">
                        {slot.level}
                      </span>
                    </td>
                    <td className="py-3 px-4 text-neutral-700 max-w-xs">{slot.lessonTitle || 'Cours régulier'}</td>
                    <td className="py-3 px-4 text-neutral-500">{slot.category || 'Lesson'}</td>
                    <td className="py-3 px-4 text-neutral-600">{slot.teacherName || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
      </PageSection>

      {/* IMPORT MODAL (Apple Sheet / Overlay Design) */}
      {isImportModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs">
          <div className="bg-white border border-neutral-200 rounded-2xl w-full max-w-2xl max-h-[90vh] overflow-y-auto shadow-2xl p-6 text-neutral-900">
            {/* Modal Header */}
            <div className="flex items-center justify-between pb-4 border-b border-neutral-200">
              <div>
                <h3 className="text-base font-bold text-neutral-900">Importer un Emploi du Temps Officiel</h3>
                <p className="text-xs text-neutral-500">
                  Prise en charge déterministe des fichiers JSON et CSV pour les niveaux A1, A2, B1 et B2.
                </p>
              </div>
              <button
                onClick={() => setIsImportModalOpen(false)}
                className="text-neutral-400 hover:text-neutral-600 p-1 rounded-lg"
              >
                ✕
              </button>
            </div>

            {/* Modal Form */}
            <div className="mt-5 space-y-4">
              {/* Level & Session Selection */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-semibold text-neutral-700 mb-1.5">
                    Niveau scolaire ciblé *
                  </label>
                  <div className="grid grid-cols-4 gap-1.5">
                    {SUPPORTED_LEVELS.map((lvl) => (
                      <button
                        key={lvl}
                        type="button"
                        onClick={() => {
                          setImportTargetLevel(lvl);
                          // Never validate a previous level's file as the new level.
                          resetFileState();
                        }}
                        className={`py-2 text-xs font-bold rounded-lg border transition ${
                          importTargetLevel === lvl
                            ? 'bg-neutral-900 text-white border-neutral-900 shadow-xs'
                            : 'bg-neutral-50 text-neutral-700 border-neutral-200 hover:bg-neutral-100'
                        }`}
                      >
                        {lvl}
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-neutral-700 mb-1.5">
                    Session d'affectation *
                  </label>
                  <select
                    value={importTargetSessionId}
                    onChange={(e) => {
                      setImportTargetSessionId(e.target.value);
                      resetFileState();
                    }}
                    className="w-full text-xs p-2.5 rounded-lg border border-neutral-300 font-medium bg-white focus:outline-none focus:ring-1 focus:ring-neutral-900"
                  >
                    {schoolSessions.length > 0 ? (
                      schoolSessions.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name} ({s.shortCode})
                        </option>
                      ))
                    ) : (
                      <option value="sess-sept-2026">Session Septembre 2026 (SEPT-26)</option>
                    )}
                  </select>
                </div>
              </div>

              {/* Import Mode Radio — replace only when planning exists */}
              <div className="p-3 bg-neutral-50 rounded-xl border border-neutral-200/80">
                <span className="block text-xs font-semibold text-neutral-800 mb-2">Mode d'intégration :</span>
                {hasExistingPlanning ? (
                <div className="space-y-2 text-xs">
                  <label className="flex items-start gap-2 cursor-pointer">
                    <input
                      type="radio"
                      name="importMode"
                      value="REPLACE"
                      checked={importMode === 'REPLACE'}
                      onChange={() => setImportMode('REPLACE')}
                      className="mt-0.5 text-red-600 focus:ring-red-500"
                    />
                    <div>
                      <span className="font-semibold text-neutral-900">
                        Remplacer l'emploi du temps existant pour {importTargetLevel} ({existingLevelCount} séances)
                      </span>
                      <p className="text-neutral-500 text-[11px]">
                        Supprime les anciennes séances de ce niveau pour cette session et les remplace intégralement.
                      </p>
                    </div>
                  </label>
                  <label className="flex items-start gap-2 cursor-pointer">
                    <input
                      type="radio"
                      name="importMode"
                      value="MERGE"
                      checked={importMode === 'MERGE'}
                      onChange={() => setImportMode('MERGE')}
                      className="mt-0.5 text-red-600 focus:ring-red-500"
                    />
                    <div>
                      <span className="font-semibold text-neutral-900">
                        Mettre à jour & fusionner (sans doublons)
                      </span>
                      <p className="text-neutral-500 text-[11px]">
                        Conserve les séances existantes et ajoute les nouvelles sans dupliquer le même horaire.
                      </p>
                    </div>
                  </label>
                </div>
                ) : (
                  <p className="text-xs text-neutral-600">
                    {t.timetable.importInitialNote.replace('{level}', importTargetLevel)}
                  </p>
                )}
              </div>

              {/* File Dropzone */}
              <div>
                <label className="block text-xs font-semibold text-neutral-700 mb-1.5">
                  Fichier de planning (.json ou .csv) *
                </label>
                <div
                  onClick={() => fileInputRef.current?.click()}
                  className="border-2 border-dashed border-neutral-300 hover:border-neutral-500 rounded-xl p-6 text-center cursor-pointer transition bg-neutral-50/50 hover:bg-neutral-50"
                >
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".json,.csv"
                    onChange={handleFileChange}
                    className="hidden"
                  />
                  {importFile ? (
                    <div className="flex items-center justify-center gap-3">
                      {fileFormat === 'json' ? (
                        <FileText className="w-8 h-8 text-amber-600" />
                      ) : (
                        <FileSpreadsheet className="w-8 h-8 text-emerald-600" />
                      )}
                      <div className="text-left">
                        <p className="text-xs font-bold text-neutral-900">{importFile.name}</p>
                        <p className="text-[11px] text-neutral-500 font-mono">
                          {(importFile.size / 1024).toFixed(1)} Ko · Format {fileFormat?.toUpperCase()}
                        </p>
                      </div>
                    </div>
                  ) : (
                    <div>
                      <Upload className="w-8 h-8 text-neutral-400 mx-auto mb-2" />
                      <p className="text-xs font-semibold text-neutral-800">
                        Cliquez pour sélectionner un fichier .json ou .csv
                      </p>
                      <p className="text-[11px] text-neutral-400 mt-1">
                        Encodage UTF-8 recommandé · Colonnes requises : group_name, date, lesson
                      </p>
                    </div>
                  )}
                </div>
              </div>

              {/* Validation Results Card */}
              {isProcessingFile && (
                <div className="p-4 rounded-xl bg-neutral-100 text-center text-xs text-neutral-600 flex items-center justify-center gap-2">
                  <RefreshCw className="w-4 h-4 animate-spin" />
                  <span>Validation du planning en cours...</span>
                </div>
              )}

              {validationResult && (
                <div className="space-y-3 pt-2">
                  {/* Summary Metric Chips */}
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-center text-xs">
                    <div className="p-2.5 rounded-xl bg-neutral-100 border border-neutral-200">
                      <span className="text-[10px] text-neutral-500 block uppercase font-bold">Groupes</span>
                      <span className="text-base font-bold text-neutral-900 tabular-nums">
                        {validationResult.groupsCount}
                      </span>
                    </div>
                    <div className="p-2.5 rounded-xl bg-neutral-100 border border-neutral-200">
                      <span className="text-[10px] text-neutral-500 block uppercase font-bold">Séances</span>
                      <span className="text-base font-bold text-neutral-900 tabular-nums">
                        {validationResult.lessonsCount}
                      </span>
                    </div>
                    <div className="p-2.5 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-900">
                      <span className="text-[10px] text-emerald-600 block uppercase font-bold">Valides</span>
                      <span className="text-base font-bold tabular-nums">
                        {validationResult.validRecordsCount}
                      </span>
                    </div>
                    <div className="p-2.5 rounded-xl bg-amber-50 border border-amber-200 text-amber-900">
                      <span className="text-[10px] text-amber-600 block uppercase font-bold">Alertes</span>
                      <span className="text-base font-bold tabular-nums">
                        {validationResult.warningsCount}
                      </span>
                    </div>
                  </div>

                  {/* Errors Notice */}
                  {validationResult.errors.length > 0 && (
                    <div className="p-3 bg-red-50 border border-red-200 rounded-xl space-y-1">
                      <div className="flex items-center gap-1.5 text-red-800 font-bold text-xs">
                        <XCircle className="w-4 h-4 text-red-600 shrink-0" />
                        <span>Erreurs bloquantes détectées ({validationResult.errors.length})</span>
                      </div>
                      <ul className="text-[11px] text-red-700 list-disc list-inside space-y-0.5">
                        {validationResult.errors.map((err, i) => (
                          <li key={i}>{err.message}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {/* Warnings Notice */}
                  {validationResult.warnings.length > 0 && (
                    <div className="p-3 bg-amber-50 border border-amber-200 rounded-xl space-y-1">
                      <div className="flex items-center gap-1.5 text-amber-800 font-bold text-xs">
                        <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
                        <span>Avertissements de validation ({validationResult.warnings.length})</span>
                      </div>
                      <ul className="text-[11px] text-amber-700 list-disc list-inside space-y-0.5 max-h-24 overflow-y-auto">
                        {validationResult.warnings.map((warn, i) => (
                          <li key={i}>{warn.message}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {/* Preview Table */}
                  {validationResult.parsedLessons.length > 0 && (
                    <div className="border border-neutral-200 rounded-xl overflow-hidden max-h-40 overflow-y-auto">
                      <table className="w-full text-left text-[11px]">
                        <thead className="bg-neutral-100 sticky top-0 font-semibold text-neutral-700">
                          <tr>
                            <th className="p-2">Date</th>
                            <th className="p-2">Horaire</th>
                            <th className="p-2">Groupe</th>
                            <th className="p-2">Leçon</th>
                            <th className="p-2">Enseignant</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-neutral-100">
                          {validationResult.parsedLessons.slice(0, 10).map((lesson, idx) => (
                            <tr key={idx} className="hover:bg-neutral-50">
                              <td className="p-2 font-mono tabular-nums">{lesson.date}</td>
                              <td className="p-2 font-mono tabular-nums">{lesson.startTime}</td>
                              <td className="p-2 font-semibold text-neutral-900">{lesson.groupName}</td>
                              <td className="p-2 truncate max-w-xs">{lesson.lessonTitle}</td>
                              <td className="p-2 text-neutral-500">{lesson.teacherName}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                      {validationResult.parsedLessons.length > 10 && (
                        <div className="p-1.5 text-center bg-neutral-50 text-[10px] text-neutral-500 font-medium border-t border-neutral-200">
                          + {validationResult.parsedLessons.length - 10} autres séances prêtes à être importées
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Modal Actions */}
            <div className="mt-6 pt-4 border-t border-neutral-200 flex items-center justify-end gap-3">
              <button
                type="button"
                onClick={() => setIsImportModalOpen(false)}
                className="px-4 py-2 text-xs font-semibold text-neutral-600 hover:text-neutral-800 rounded-xl"
              >
                Annuler
              </button>
              <button
                type="button"
                disabled={!validationResult || !validationResult.valid}
                onClick={handleConfirmImport}
                className={`px-5 py-2 text-xs font-semibold rounded-xl text-white transition flex items-center gap-2 ${
                  validationResult && validationResult.valid
                    ? 'bg-red-600 hover:bg-red-500 shadow-sm cursor-pointer'
                    : 'bg-neutral-300 cursor-not-allowed text-neutral-500'
                }`}
              >
                <CheckCircle2 className="w-4 h-4" />
                <span>
                  {!hasExistingPlanning
                    ? t.common.save
                    : effectiveMode === 'REPLACE'
                      ? t.timetable.importReplaceBtn
                      : t.timetable.importMergeBtn}
                </span>
              </button>
            </div>
          </div>
        </div>
      )}
    </PageContainer>
  );
};
