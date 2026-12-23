import React, { useState, useMemo, useRef, useEffect } from 'react';
import {
  Upload,
  Download,
  Calendar,
  Layers,
  Search,
  CheckCircle2,
  AlertTriangle,
  XCircle,
  X,
  FileText,
  FileSpreadsheet,
  Filter,
  RefreshCw,
  ChevronLeft,
  ChevronRight,
  Loader2,
} from 'lucide-react';
import { MakeUpRequest, MakeUpSlot, SchoolSession, TimetableSlot } from '../../types';
import { useLanguage } from '../../i18n/LanguageContext';
import {
  parseTimetableJSON,
  parseTimetableCSV,
  countLevelSessionLessons,
} from '../../services/timetableParser';
import { ApiClient, isUnauthorizedError } from '../../services/apiClient';
import {
  buildPlanningCSV,
  buildPlanningExportFilename,
  buildPlanningExportJSON,
  buildPlanningWorkbookBytes,
  countExportRows,
  serializePlanningJSON,
  type PlanningExportFormat,
} from '../../services/planningExport';
import {
  addDaysISO,
  bucketLessonsByDate,
  clampAnchorToSession,
  formatDayLabel,
  isISODate,
  weekDaysISO,
  weekRangeLabel,
} from '../../services/timetableCalendar';
import {
  countManualEdits,
  displayLessonTitle,
  distinctGroupsForLevel,
  distinctTeachersForLevel,
  filterPlanningLessons,
  formatGroupWithLevel,
  mergePlanningLessons,
  replacePlanningLessons,
  slotBelongsToSelectedLevel,
  SUPPORTED_LEVELS,
  type SupportedLevel,
} from '../../services/planningManage';
import {
  clearSessionFilters,
  FILTER_STORAGE_KEYS,
  readSessionFilters,
  useSessionSwitchReset,
  writeSessionFilters,
} from '../../services/sessionFilterStorage';
import { getTodayInAlgiers } from '../../services/sessionService';
import { PageContainer, PageSection } from '../layout/PageMotion';
import { ModalShell } from '../layout/ModalShell';
import { LessonEditModal } from './LessonEditModal';
import { useModalScrollLock } from '../../hooks/useModalScrollLock';

interface TimetableViewProps {
  timetable: TimetableSlot[];
  teachers?: any[];
  schoolSessions?: SchoolSession[];
  activeSession: SchoolSession | undefined;
  onSelectSession?: (sessionId: string) => void;
  onSaveTimetable?: (updatedTimetable: TimetableSlot[]) => void;
  /** Merges one server-saved lesson into local state (no extra PUT). */
  onUpdateLesson?: (updated: TimetableSlot) => void;
  /** Accepted for compatibility; confirmed assignments live on Créneaux. */
  requests?: MakeUpRequest[];
  /** Accepted for compatibility; slot resolution lives on Créneaux. */
  slots?: MakeUpSlot[];
}

export const TimetableView: React.FC<TimetableViewProps> = ({
  timetable,
  schoolSessions = [],
  activeSession,
  onSelectSession,
  onSaveTimetable,
  onUpdateLesson,
  requests = [],
  slots = [],
}) => {
  const { language, t } = useLanguage();

  const sessionId = activeSession?.id;

  interface PlanningStoredFilters extends Record<string, unknown> {
    sessionId?: string;
    selectedLevel?: string;
    selectedGroup?: string;
    selectedTeacher?: string;
    dateFrom?: string;
    dateTo?: string;
    changedOnly?: boolean;
    searchQuery?: string;
    viewMode?: 'WEEK' | 'LIST';
    showFilters?: boolean;
  }

  // Active filters (combinable; session scope enforced by the shared filter)
  const [selectedLevel, setSelectedLevel] = useState<string>(() => {
    const saved = readSessionFilters<PlanningStoredFilters>(FILTER_STORAGE_KEYS.planning, sessionId);
    return typeof saved?.selectedLevel === 'string' ? saved.selectedLevel : 'ALL';
  });
  const [selectedGroup, setSelectedGroup] = useState<string>(() => {
    const saved = readSessionFilters<PlanningStoredFilters>(FILTER_STORAGE_KEYS.planning, sessionId);
    return typeof saved?.selectedGroup === 'string' ? saved.selectedGroup : 'ALL';
  });
  const [selectedTeacher, setSelectedTeacher] = useState<string>(() => {
    const saved = readSessionFilters<PlanningStoredFilters>(FILTER_STORAGE_KEYS.planning, sessionId);
    return typeof saved?.selectedTeacher === 'string' ? saved.selectedTeacher : 'ALL';
  });
  const [dateFrom, setDateFrom] = useState<string>(() => {
    const saved = readSessionFilters<PlanningStoredFilters>(FILTER_STORAGE_KEYS.planning, sessionId);
    return typeof saved?.dateFrom === 'string' ? saved.dateFrom : '';
  });
  const [dateTo, setDateTo] = useState<string>(() => {
    const saved = readSessionFilters<PlanningStoredFilters>(FILTER_STORAGE_KEYS.planning, sessionId);
    return typeof saved?.dateTo === 'string' ? saved.dateTo : '';
  });
  const [changedOnly, setChangedOnly] = useState<boolean>(() => {
    const saved = readSessionFilters<PlanningStoredFilters>(FILTER_STORAGE_KEYS.planning, sessionId);
    return typeof saved?.changedOnly === 'boolean' ? saved.changedOnly : false;
  });
  const [searchQuery, setSearchQuery] = useState<string>(() => {
    const saved = readSessionFilters<PlanningStoredFilters>(FILTER_STORAGE_KEYS.planning, sessionId);
    return typeof saved?.searchQuery === 'string' ? saved.searchQuery : '';
  });
  const [viewMode, setViewMode] = useState<'WEEK' | 'LIST'>(() => {
    const saved = readSessionFilters<PlanningStoredFilters>(FILTER_STORAGE_KEYS.planning, sessionId);
    return saved?.viewMode === 'LIST' ? 'LIST' : 'WEEK';
  });

  // Lesson editing + jump-to-lesson highlight
  const [editingLesson, setEditingLesson] = useState<TimetableSlot | null>(null);
  const [highlightId, setHighlightId] = useState<string | null>(null);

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
  useModalScrollLock(isImportModalOpen);
  useEffect(() => {
    if (!isImportModalOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setIsImportModalOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isImportModalOpen]);
  const [importTargetLevel, setImportTargetLevel] = useState<SupportedLevel>('A1');
  const [importTargetSessionId, setImportTargetSessionId] = useState<string>(activeSession?.id || 'sess-sept-2026');
  const [importFile, setImportFile] = useState<File | null>(null);
  const [fileContent, setFileContent] = useState<string>('');
  const [fileFormat, setFileFormat] = useState<'json' | 'csv' | null>(null);
  const [importMode, setImportMode] = useState<'REPLACE' | 'MERGE'>('REPLACE');
  const [validationResult, setValidationResult] = useState<ReturnType<typeof parseTimetableJSON> | null>(null);
  const [isProcessingFile, setIsProcessingFile] = useState(false);
  const [importSuccessNotice, setImportSuccessNotice] = useState<string | null>(null);
  const [exportingFormat, setExportingFormat] = useState<PlanningExportFormat | null>(null);
  const [exportErrorNotice, setExportErrorNotice] = useState<string | null>(null);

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

  // Detected unique groups/teachers in current session strictly scoped to selectedLevel
  const availableGroups = useMemo(
    () => distinctGroupsForLevel(sessionTimetable, selectedLevel),
    [sessionTimetable, selectedLevel]
  );
  const availableTeachers = useMemo(
    () => distinctTeachersForLevel(sessionTimetable, selectedLevel),
    [sessionTimetable, selectedLevel]
  );
  const groupLevelMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of sessionTimetable) {
      if (!slotBelongsToSelectedLevel(s, selectedLevel)) continue;
      if (s.groupName && s.level && !map.has(s.groupName)) map.set(s.groupName, s.level);
    }
    return map;
  }, [sessionTimetable, selectedLevel]);

  // A group/teacher selected under another level would silently empty the
  // calendar: reset each when the new level has no such value (only after data loads).
  React.useEffect(() => {
    if (sessionTimetable.length === 0) return;
    if (selectedGroup !== 'ALL' && !availableGroups.includes(selectedGroup)) {
      setSelectedGroup('ALL');
    }
    if (selectedTeacher !== 'ALL' && !availableTeachers.includes(selectedTeacher)) {
      setSelectedTeacher('ALL');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedLevel, sessionTimetable, availableGroups, availableTeachers]);

  // Filtered timetable (shared pure filter: session + level + group +
  // teacher + date range + changed flag + text query)
  const filteredSlots = useMemo(() => {
    return filterPlanningLessons(sessionTimetable, {
      level: selectedLevel,
      group: selectedGroup,
      teacher: selectedTeacher,
      dateFrom: dateFrom || undefined,
      dateTo: dateTo || undefined,
      changedOnly,
      query: searchQuery,
    });
  }, [sessionTimetable, selectedLevel, selectedGroup, selectedTeacher, dateFrom, dateTo, changedOnly, searchQuery]);

  const hasActiveFilters =
    selectedLevel !== 'ALL' ||
    selectedGroup !== 'ALL' ||
    selectedTeacher !== 'ALL' ||
    dateFrom !== '' ||
    dateTo !== '' ||
    changedOnly ||
    searchQuery.trim() !== '';

  // Badge count excludes the text query (shown separately in results line).
  const activeFilterCount =
    (selectedLevel !== 'ALL' ? 1 : 0) +
    (selectedGroup !== 'ALL' ? 1 : 0) +
    (selectedTeacher !== 'ALL' ? 1 : 0) +
    (dateFrom !== '' ? 1 : 0) +
    (dateTo !== '' ? 1 : 0) +
    (changedOnly ? 1 : 0);

  const clearAllFilters = () => {
    setSelectedLevel('ALL');
    setSelectedGroup('ALL');
    setSelectedTeacher('ALL');
    setDateFrom('');
    setDateTo('');
    setChangedOnly(false);
    setSearchQuery('');
    clearSessionFilters(FILTER_STORAGE_KEYS.planning);
  };

  const [showFilters, setShowFilters] = useState<boolean>(() => {
    const saved = readSessionFilters<PlanningStoredFilters>(FILTER_STORAGE_KEYS.planning, sessionId);
    return typeof saved?.showFilters === 'boolean' ? saved.showFilters : false;
  });

  // Persist filters across in-app tab navigation.
  useEffect(() => {
    writeSessionFilters<PlanningStoredFilters>(FILTER_STORAGE_KEYS.planning, {
      sessionId,
      selectedLevel,
      selectedGroup,
      selectedTeacher,
      dateFrom,
      dateTo,
      changedOnly,
      searchQuery,
      viewMode,
      showFilters,
    });
  }, [sessionId, selectedLevel, selectedGroup, selectedTeacher, dateFrom, dateTo, changedOnly, searchQuery, viewMode, showFilters]);

  // Reset filters when switching from one active school session to another.
  useSessionSwitchReset(sessionId, () => {
    setSelectedLevel('ALL');
    setSelectedGroup('ALL');
    setSelectedTeacher('ALL');
    setDateFrom('');
    setDateTo('');
    setChangedOnly(false);
    setSearchQuery('');
    clearSessionFilters(FILTER_STORAGE_KEYS.planning);
  });

  // Jump directly to a lesson: week anchor + highlight, no reload.
  const handleJumpToLesson = (lesson: TimetableSlot) => {
    if (lesson.date && isISODate(lesson.date)) {
      const monday = weekDaysISO(lesson.date)[0];
      setWeekAnchor(monday);
      setMobileDay(lesson.date);
    }
    setHighlightId(lesson.id);
    setViewMode('WEEK');
    setTimeout(() => setHighlightId(null), 4000);
  };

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
  const detectedImportLevels = validationResult?.detectedLevels;
  const isMultiLevelImport = Boolean(
    validationResult?.isMultiLevelExport && detectedImportLevels && detectedImportLevels.length > 1
  );
  const existingLevelCount = isMultiLevelImport && detectedImportLevels
    ? detectedImportLevels.reduce(
        (sum, lvl) => sum + countLevelSessionLessons(timetable, importTargetSessionId, lvl),
        0
      )
    : countLevelSessionLessons(timetable, importTargetSessionId, importTargetLevel);
  const hasExistingPlanning = existingLevelCount > 0;
  const effectiveMode: 'REPLACE' | 'MERGE' = hasExistingPlanning ? importMode : 'REPLACE';

  const manualEditsInScope = isMultiLevelImport && detectedImportLevels
    ? detectedImportLevels.reduce(
        (sum, lvl) => sum + countManualEdits(timetable, importTargetSessionId, lvl),
        0
      )
    : countManualEdits(timetable, importTargetSessionId, importTargetLevel);

  // Confirm and persist import (shared reconciliation: merge updates in
  // place and never overwrites manual edits; replace stays scoped)
  const handleConfirmImport = () => {
    if (!validationResult || !validationResult.valid || !onSaveTimetable) return;

    const newLessons = validationResult.parsedLessons;
    const targetSession = importTargetSessionId;
    const targetLevel =
      detectedImportLevels && detectedImportLevels.length === 1
        ? detectedImportLevels[0]
        : importTargetLevel;

    let updated: TimetableSlot[];
    let notice: string;

    if (effectiveMode === 'REPLACE') {
      if (isMultiLevelImport && detectedImportLevels) {
        let running = timetable;
        let totalLost = 0;
        for (const lvl of detectedImportLevels) {
          const lvlLessons = newLessons.filter((l) => {
            const raw = (l.level || '').toUpperCase();
            return raw === lvl || raw.startsWith(`${lvl}.`);
          });
          const res = replacePlanningLessons(running, lvlLessons, targetSession, lvl);
          running = res.merged;
          totalLost += res.manualEditsLost;
        }
        // Append any lesson whose sub-level key didn't match a detectedLevels prefix just in case.
        const placedIds = new Set(running.map((s) => s.id));
        const unplaced = newLessons.filter((l) => !placedIds.has(l.id));
        updated = unplaced.length > 0 ? [...running, ...unplaced] : running;
        const summary = detectedImportLevels
          .map((lvl) => `${lvl} (${validationResult.levelCounts?.[lvl] ?? 0})`)
          .join(', ');
        notice =
          totalLost > 0
            ? `${newLessons.length} leçons importées : ${summary} (${totalLost} modification(s) manuelle(s) remplacée(s)).`
            : `${newLessons.length} leçons importées sur ${detectedImportLevels.length} niveaux : ${summary}.`;
      } else {
        const result = replacePlanningLessons(timetable, newLessons, targetSession, targetLevel);
        updated = result.merged;
        notice =
          result.manualEditsLost > 0
            ? `${newLessons.length} leçons importées pour ${targetLevel} (${result.manualEditsLost} modification(s) manuelle(s) remplacée(s)).`
            : `${newLessons.length} leçons importées avec succès pour le niveau ${targetLevel}.`;
      }
    } else {
      const result = mergePlanningLessons(timetable, newLessons);
      updated = result.merged;
      const parts: string[] = [];
      if (result.added > 0) parts.push(`${result.added} ajoutée(s)`);
      if (result.updated > 0) parts.push(`${result.updated} mise(s) à jour`);
      if (result.skippedDuplicates > 0) parts.push(`${result.skippedDuplicates} doublon(s) ignoré(s)`);
      if (result.skippedManual > 0) parts.push(`${result.skippedManual} modification(s) manuelle(s) préservée(s)`);
      const scopeLabel = isMultiLevelImport && detectedImportLevels
        ? detectedImportLevels.join('/')
        : targetLevel;
      notice = parts.length > 0
        ? `Fusion ${scopeLabel} : ${parts.join(', ')}.`
        : `Aucun changement pour ${scopeLabel}.`;
    }

    onSaveTimetable(updated);
    setImportSuccessNotice(notice);
    setIsImportModalOpen(false);
    setImportFile(null);
    setValidationResult(null);
    setFileContent('');

    setTimeout(() => {
      setImportSuccessNotice(null);
    }, 5000);
  };

  // Live database export (JSON, Excel .xlsx multi-tab workbook, and UTF-8 BOM CSV)
  const handleExportPlanning = async (format: PlanningExportFormat) => {
    if (exportingFormat) return;
    setExportingFormat(format);
    setExportErrorNotice(null);
    setImportSuccessNotice(null);

    try {
      const liveData = await ApiClient.getAppData();
      const liveSession =
        (activeSession?.id
          ? liveData.schoolSessions.find((s) => s.id === activeSession.id)
          : undefined) || activeSession || null;

      const exportDate = getTodayInAlgiers();
      const payload = buildPlanningExportJSON({
        timetable: liveData.timetable || [],
        teachers: liveData.teachers || [],
        activeSession: liveSession,
        selectedLevel,
        exportedAt: new Date().toISOString(),
      });

      let blob: Blob;
      if (format === 'json') {
        blob = new Blob([serializePlanningJSON(payload)], { type: 'application/json;charset=utf-8;' });
      } else if (format === 'csv') {
        blob = new Blob([buildPlanningCSV(payload)], { type: 'text/csv;charset=utf-8;' });
      } else {
        const bytes = buildPlanningWorkbookBytes(payload);
        blob = new Blob([bytes.buffer as ArrayBuffer], {
          type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        });
      }

      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = buildPlanningExportFilename(payload.scope, format, exportDate);
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);

      const rowCount = countExportRows(payload);
      const scopeLabel = payload.scope === 'ALL' ? 'tous les niveaux' : `le niveau ${payload.scope}`;
      if (rowCount === 0) {
        setImportSuccessNotice(
          `Aucune séance enregistrée pour ${scopeLabel} — fichier ${format.toUpperCase()} exporté avec les en-têtes uniquement.`
        );
      } else {
        setImportSuccessNotice(
          `Export ${format.toUpperCase()} (${scopeLabel}) téléchargé (${rowCount} ligne${rowCount > 1 ? 's' : ''}).`
        );
      }
    } catch (err: any) {
      if (isUnauthorizedError(err)) {
        setExportErrorNotice('Session expirée — reconnectez-vous pour exporter les plannings.');
      } else {
        setExportErrorNotice(
          err?.serverMessage ||
            err?.message ||
            'Impossible de récupérer les plannings depuis la base de données.'
        );
      }
    } finally {
      setExportingFormat(null);
    }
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
      {/* Toast Notifications */}
      {importSuccessNotice && (
        <div className="p-4 rounded-xl bg-emerald-950/80 border border-emerald-800 text-emerald-200 text-xs font-semibold flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
            <span>{importSuccessNotice}</span>
          </div>
          <button
            onClick={() => setImportSuccessNotice(null)}
            className="text-emerald-400 hover:text-emerald-200 text-xs shrink-0 cursor-pointer"
          >
            Fermer
          </button>
        </div>
      )}
      {exportErrorNotice && (
        <div className="p-4 rounded-xl bg-red-950/80 border border-red-800 text-red-200 text-xs font-semibold flex items-center justify-between gap-2" role="alert">
          <div className="flex items-center gap-2">
            <XCircle className="w-4 h-4 text-red-400 shrink-0" />
            <span>{exportErrorNotice}</span>
          </div>
          <button
            onClick={() => setExportErrorNotice(null)}
            className="text-red-400 hover:text-red-200 text-xs shrink-0 cursor-pointer"
          >
            Fermer
          </button>
        </div>
      )}

      {/* Header Card */}
      <PageSection className="bg-[#0B0B0D] border border-white/10 rounded-2xl p-4 sm:p-5 shadow-2xs">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-neutral-400 mb-1">
              <span className="font-semibold text-neutral-300">ODAK Akademie</span>
              <span aria-hidden="true">·</span>
              <span className="text-red-600 font-semibold truncate">
                {activeSession?.name || 'Septembre 2026'}
              </span>
              <span aria-hidden="true">·</span>
              <span className="tabular-nums font-mono bg-white/10 text-neutral-300 px-1.5 py-px rounded">
                {sessionTimetable.length} séances
              </span>
            </div>
            <h1 className="text-lg sm:text-xl font-bold tracking-tight text-white">
              Emploi du Temps
            </h1>
            <p className="text-xs text-neutral-400 mt-0.5">
              Plannings A1, A2, B1, B2 — recherche, filtres et modification des séances.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <div className="odak-segmented-track flex items-center bg-white/10 p-1 rounded-xl border border-white/10">
              <button
                type="button"
                onClick={() => void handleExportPlanning('json')}
                disabled={exportingFormat !== null}
                className="px-2.5 py-1.5 text-xs text-neutral-300 hover:text-white rounded-lg hover:bg-white/5 disabled:opacity-50 transition flex items-center gap-1.5 cursor-pointer"
                title={`Exporter les plannings en JSON (${selectedLevel === 'ALL' ? 'Tous les niveaux' : selectedLevel})`}
                aria-label="Exporter le planning en JSON"
              >
                {exportingFormat === 'json' ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Download className="w-3.5 h-3.5" />
                )}
                <span>JSON</span>
              </button>
              <button
                type="button"
                onClick={() => void handleExportPlanning('xlsx')}
                disabled={exportingFormat !== null}
                className="px-2.5 py-1.5 text-xs text-neutral-300 hover:text-white rounded-lg hover:bg-white/5 disabled:opacity-50 transition flex items-center gap-1.5 cursor-pointer"
                title={`Exporter le classeur Excel (.xlsx) (${selectedLevel === 'ALL' ? 'Tous les niveaux — 1 onglet par niveau' : selectedLevel})`}
                aria-label="Exporter le planning en Excel (.xlsx)"
              >
                {exportingFormat === 'xlsx' ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <FileSpreadsheet className="w-3.5 h-3.5" />
                )}
                <span>Excel</span>
              </button>
              <button
                type="button"
                onClick={() => void handleExportPlanning('csv')}
                disabled={exportingFormat !== null}
                className="px-2.5 py-1.5 text-xs text-neutral-300 hover:text-white rounded-lg hover:bg-white/5 disabled:opacity-50 transition flex items-center gap-1.5 cursor-pointer"
                title={`Exporter le planning en CSV UTF-8 (${selectedLevel === 'ALL' ? 'Tous les niveaux' : selectedLevel})`}
                aria-label="Exporter le planning en CSV"
              >
                {exportingFormat === 'csv' ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Download className="w-3.5 h-3.5" />
                )}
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

          {/* Level Filter Tabs & View Controls */}
          <div className="mt-4 pt-4 border-t border-white/10 flex flex-col md:flex-row md:items-center justify-between gap-3">
            {/* Level Filter Tabs — scrollable on mobile, wrapped on desktop */}
            <div className="min-w-0 flex-1 w-full md:w-auto">
              <div className="flex items-center gap-1 overflow-x-auto pb-1 md:pb-0" role="tablist" aria-label="Niveaux">
                <button
                  onClick={() => setSelectedLevel('ALL')}
                  role="tab"
                  aria-selected={selectedLevel === 'ALL'}
                  className={`px-3 py-1.5 text-xs font-medium rounded-lg transition whitespace-nowrap shrink-0 ${
                    selectedLevel === 'ALL'
                      ? 'bg-white/10 border border-white/10 text-white shadow-sm font-semibold odak-segmented-active'
                      : 'text-neutral-400 hover:text-white hover:bg-white/5 odak-segmented-idle'
                  }`}
                >
                  Tous
                </button>
                {SUPPORTED_LEVELS.map((lvl) => {
                  const count = sessionTimetable.filter((s) => slotBelongsToSelectedLevel(s, lvl)).length;
                  return (
                    <button
                      key={lvl}
                      role="tab"
                      aria-selected={selectedLevel === lvl}
                      onClick={() => setSelectedLevel(lvl)}
                      className={`px-3 py-1.5 text-xs font-medium rounded-lg transition flex items-center gap-1.5 whitespace-nowrap shrink-0 ${
                        selectedLevel === lvl
                          ? 'bg-red-600 text-white shadow-sm font-semibold'
                          : 'text-neutral-400 hover:text-white hover:bg-white/5'
                      }`}
                    >
                      <span>{lvl}</span>
                      <span className="text-[10px] tabular-nums font-mono opacity-80">({count})</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="flex items-center justify-between gap-2 shrink-0 w-full md:w-auto md:justify-end">
              {/* Filters toggle with active count */}
              <button
                onClick={() => setShowFilters((v) => !v)}
                aria-expanded={showFilters}
                aria-label="Filtres"
                className={`flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold rounded-lg border transition cursor-pointer shrink-0 ${
                  showFilters || activeFilterCount > 0
                    ? 'bg-white/10 text-white border-white/10'
                    : 'text-neutral-300 border-white/10 hover:border-white/30'
                }`}
              >
                <Filter className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Filtres</span>
                {activeFilterCount > 0 && (
                  <span className="px-1.5 py-px text-[10px] font-bold rounded-full bg-red-600 text-white tabular-nums">
                    {activeFilterCount}
                  </span>
                )}
              </button>

              {/* View toggle */}
              <div className="odak-segmented-track flex items-center bg-white/10 p-0.5 rounded-lg border border-white/10 shrink-0">
                <button
                  onClick={() => setViewMode('WEEK')}
                  className={`px-2 py-1 text-xs rounded transition shrink-0 ${
                    viewMode === 'WEEK' ? 'bg-white/15 text-white shadow-xs odak-segmented-active' : 'text-neutral-400 hover:text-white odak-segmented-idle'
                  }`}
                  title="Vue Semaine"
                >
                  <Calendar className="w-3.5 h-3.5" />
                </button>
                <button
                  onClick={() => setViewMode('LIST')}
                  className={`px-2 py-1 text-xs rounded transition shrink-0 ${
                    viewMode === 'LIST' ? 'bg-white/15 text-white shadow-xs odak-segmented-active' : 'text-neutral-400 hover:text-white odak-segmented-idle'
                  }`}
                  title="Vue Liste"
                >
                  <Layers className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          </div>

        {/* Keyword search input across title, teacher, group, level, and date. */}
        <div className="mt-3 flex items-center gap-2 w-full">
          <div className="relative flex-1 w-full min-w-0">
            <Search className="w-3.5 h-3.5 text-neutral-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Rechercher : titre, prof, groupe, niveau, date…"
              aria-label="Recherche par mots-clés"
              className="w-full bg-black/60 text-neutral-100 border border-white/10 rounded-lg pl-8 pr-8 py-2 text-xs focus:outline-none focus:ring-1 focus:ring-red-500 placeholder:text-neutral-400 min-w-0"
            />
            {searchQuery.trim() && (
              <button
                onClick={() => setSearchQuery('')}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-neutral-400 hover:text-white cursor-pointer"
                aria-label="Effacer la recherche"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>
        {searchQuery.trim() && filteredSlots.length > 0 && (
          <p className="mt-2 text-[11px] text-neutral-400 tabular-nums">
            {filteredSlots.length} résultat{filteredSlots.length > 1 ? 's' : ''} —{' '}
            <button onClick={() => handleJumpToLesson(filteredSlots[0])} className="font-bold text-red-300 hover:underline cursor-pointer">
              aller au premier
            </button>
          </p>
        )}

        {/* Collapsible filter panel (group, teacher, dates, changed).
            Mobile: full-width stacked controls with the date range side by
            side. Desktop: the same controls in a single wrapping row. */}
        {showFilters && (
          <div className="mt-3 p-3 bg-white/5 rounded-xl border border-white/10 grid grid-cols-1 gap-3 sm:flex sm:flex-wrap sm:items-center sm:gap-2">
            {availableGroups.length > 0 && (
              <div className="flex flex-col gap-1.5 w-full min-w-0 sm:w-auto sm:flex-row sm:items-center">
                <label className="text-[10px] font-bold text-neutral-400 uppercase tracking-wider shrink-0">
                  Groupe
                </label>
                <select
                  value={availableGroups.includes(selectedGroup) ? selectedGroup : 'ALL'}
                  onChange={(e) => setSelectedGroup(e.target.value)}
                  aria-label="Filtrer par groupe"
                  className="odak-select w-full min-w-0 sm:w-[200px]"
                >
                  <option value="ALL">Tous les groupes ({availableGroups.length})</option>
                  {availableGroups.map((grp) => (
                    <option key={grp} value={grp}>
                      {formatGroupWithLevel(grp, groupLevelMap.get(grp))}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {availableTeachers.length > 0 && (
              <div className="flex flex-col gap-1.5 w-full min-w-0 sm:w-auto sm:flex-row sm:items-center">
                <label className="text-[10px] font-bold text-neutral-400 uppercase tracking-wider shrink-0">
                  Enseignant
                </label>
                <select
                  value={availableTeachers.includes(selectedTeacher) ? selectedTeacher : 'ALL'}
                  onChange={(e) => setSelectedTeacher(e.target.value)}
                  aria-label="Filtrer par enseignant"
                  className="odak-select w-full min-w-0 sm:w-[200px]"
                >
                  <option value="ALL">Tous les enseignants</option>
                  {availableTeachers.map((name) => (
                    <option key={name} value={name}>
                      {name}
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div className="flex flex-col gap-1.5 w-full min-w-0 sm:w-auto sm:flex-row sm:items-center">
              <span className="text-[10px] font-bold text-neutral-400 uppercase tracking-wider shrink-0">
                Dates
              </span>
              <div className="grid grid-cols-1 gap-2 w-full min-w-0 sm:flex sm:w-auto sm:items-center sm:gap-1.5">
                <div className="flex items-center gap-2 min-w-0 sm:gap-1">
                  <label htmlFor="planning-date-from" className="text-[11px] font-semibold text-neutral-400 w-7 shrink-0 sm:w-auto">
                    Du
                  </label>
                  <input
                    id="planning-date-from"
                    type="date"
                    value={dateFrom}
                    onChange={(e) => setDateFrom(e.target.value)}
                    aria-label="Date de début"
                    title="Date de début"
                    className="odak-input flex-1 w-full min-w-0 h-11 sm:h-auto sm:w-[150px]"
                  />
                </div>
                <div className="flex items-center gap-2 min-w-0 sm:gap-1">
                  <label htmlFor="planning-date-to" className="text-[11px] font-semibold text-neutral-400 w-7 shrink-0 sm:w-auto">
                    Au
                  </label>
                  <input
                    id="planning-date-to"
                    type="date"
                    value={dateTo}
                    onChange={(e) => setDateTo(e.target.value)}
                    aria-label="Date de fin"
                    title="Date de fin"
                    className="odak-input flex-1 w-full min-w-0 h-11 sm:h-auto sm:w-[150px]"
                  />
                </div>
              </div>
            </div>

            <div className="flex items-center gap-2 w-full min-w-0 sm:w-auto">
              <button
                onClick={() => setChangedOnly((v) => !v)}
                aria-pressed={changedOnly}
                title="Afficher uniquement les leçons modifiées/replanifiées"
                className={`flex-1 sm:flex-none px-3 py-2 min-h-[44px] text-xs font-bold rounded-lg border transition cursor-pointer ${
                  changedOnly
                    ? 'bg-amber-500 text-white border-amber-500'
                    : 'text-neutral-300 border-white/10 hover:border-white/30'
                }`}
              >
                Modifiées
              </button>

              {hasActiveFilters && (
                <button
                  onClick={clearAllFilters}
                  className="flex-1 sm:flex-none px-3 py-2 min-h-[44px] text-xs font-bold rounded-lg text-neutral-400 hover:text-white hover:bg-white/5 transition cursor-pointer"
                >
                  Tout effacer
                </button>
              )}
            </div>
          </div>
        )}
      </PageSection>

      {/* Main Content Area (confirmed make-up assignments live on the
          Créneaux de rattrapage page, not here — Planning stays the regular
          school timetable only). */}
      <PageSection>
      {filteredSlots.length === 0 ? (
        <div className="bg-[#0B0B0D] border border-white/10 rounded-2xl p-12 text-center shadow-xs">
          <Calendar className="w-10 h-10 text-neutral-300 mx-auto mb-3" />
          <h3 className="text-sm font-semibold text-neutral-100">Aucun planning trouvé</h3>
          <p className="text-xs text-neutral-400 max-w-sm mx-auto mt-1 mb-5">
            {selectedLevel !== 'ALL'
              ? `Aucune leçon enregistrée pour le niveau ${selectedLevel} dans cette session.`
              : 'Aucun emploi du temps n\'a encore été importé pour cette session.'}
          </p>
          {otherSessionLevelCount > 0 && (
            <p className="text-[11px] text-amber-200 bg-amber-500/15 border border-amber-500/30 rounded-lg px-3 py-2 max-w-sm mx-auto mb-5">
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
            className="px-4 py-2 bg-white/10 border border-white/10 text-white hover:bg-white/15 text-xs font-semibold rounded-xl inline-flex items-center gap-2"
          >
            <Upload className="w-4 h-4" />
            <span>Importer le planning {selectedLevel !== 'ALL' ? selectedLevel : 'A1/A2/B1/B2'}</span>
          </button>
        </div>
      ) : viewMode === 'WEEK' ? (
        /* Dynamic week calendar — lessons keyed by exact persisted date */
        <div className="bg-[#0B0B0D] rounded-2xl border border-white/10 overflow-hidden shadow-2xs">
          {/* Week navigation */}
          <div className="px-4 py-3 border-b border-white/10 flex items-center justify-between gap-2">
            <button
              onClick={() => setWeekAnchor((a) => addDaysISO(a, -7))}
              className="p-2 rounded-lg text-neutral-400 hover:text-white hover:bg-white/5 transition cursor-pointer"
              aria-label="Semaine précédente"
            >
              <ChevronLeft className="w-4 h-4" />
            </button>
            <div className="text-center min-w-0">
              <p className="text-xs font-bold text-white tabular-nums">
                {weekRangeLabel(weekDays, lang)}
              </p>
              <p className="text-[11px] text-neutral-400 tabular-nums">
                {weekLessonCount} séance{weekLessonCount > 1 ? 's' : ''} affichée{weekLessonCount > 1 ? 's' : ''}
                {weekLessonCount === 0 && filteredSlots.length > 0 && (
                  <> — {filteredSlots.length} hors de cette semaine, naviguez avec ‹ ›</>
                )}
              </p>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                onClick={() =>
                  setWeekAnchor(
                    clampAnchorToSession(todayISO, activeSession?.startDate || '', activeSession?.endDate || '')
                  )
                }
                className="px-2.5 py-1.5 rounded-lg text-[11px] font-bold text-neutral-300 hover:bg-white/5 border border-white/10 transition cursor-pointer whitespace-nowrap"
              >
                Aujourd'hui
              </button>
              <button
                onClick={() => setWeekAnchor((a) => addDaysISO(a, 7))}
                className="p-2 rounded-lg text-neutral-400 hover:text-white hover:bg-white/5 transition cursor-pointer"
                aria-label="Semaine suivante"
              >
                <ChevronRight className="w-4 h-4" />
              </button>
            </div>
          </div>

          {/* Desktop: seven weekday columns with deliberate horizontal scroll */}
          <div className="hidden lg:block overflow-x-auto">
            <div className="grid grid-cols-7 gap-px bg-white/10 min-w-[980px]">
              {weekDays.map((iso) => {
                const label = formatDayLabel(iso, lang);
                const daySlots = [...(lessonsByDay.get(iso) || [])].sort((a, b) =>
                  (a.startTime || '').localeCompare(b.startTime || '')
                );
                const isToday = iso === todayISO;
                return (
                  <div key={iso} className="bg-[#0B0B0D] flex flex-col min-h-[220px]">
                    <div className={`px-3 py-2.5 border-b text-center ${isToday ? 'bg-red-600 text-white border-red-600' : 'bg-white/5 border-white/10'}`}>
                      <p className={`text-[10px] font-bold uppercase tracking-wide ${isToday ? 'text-red-100' : 'text-neutral-400'}`}>
                        {label.weekday}
                      </p>
                      <p className={`text-base font-extrabold tabular-nums leading-tight ${isToday ? 'text-white' : 'text-white'}`}>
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
                            className={`p-2 rounded-lg border bg-white/5 hover:bg-white/10 transition space-y-1 text-[11px] ${
                              highlightId === slot.id
                                ? 'border-red-500 ring-1 ring-red-500/40'
                                : 'border-white/10'
                            }`}
                          >
                            <p className="font-bold text-white tabular-nums font-mono">
                              {slot.startTime} - {slot.endTime}
                            </p>
                            <p className="font-semibold text-neutral-100 leading-snug">
                              {formatGroupWithLevel(slot.groupName, slot.level)}{' '}
                              <span className="font-mono text-[10px] font-bold px-1 py-px rounded bg-white/10 text-neutral-300">
                                {slot.level}
                              </span>
                              {slot.manualEdit && (
                                <span className="ml-1 text-[9px] font-bold px-1 py-px rounded bg-amber-500/15 text-amber-200 border border-amber-500/30">
                                  Modifié
                                </span>
                              )}
                            </p>
                            {slot.lessonTitle && (
                              <p className="text-neutral-400 line-clamp-2 leading-snug">{slot.lessonTitle}</p>
                            )}
                            <p className="text-neutral-400 truncate">{slot.teacherName || 'Enseignant non assigné'}</p>
                            <button
                              onClick={() => setEditingLesson(slot)}
                              className="text-[10px] font-bold text-neutral-400 hover:text-red-300 underline underline-offset-2 cursor-pointer"
                            >
                              Modifier
                            </button>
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
            <div className="grid grid-cols-7 gap-1 p-2 border-b border-white/10" role="tablist" aria-label="Jours de la semaine">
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
                      selected ? 'bg-white text-black' : 'hover:bg-white/5 text-neutral-300'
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
                  <p className="text-xs font-semibold text-neutral-300">Aucun cours ce jour</p>
                  <p className="text-[11px] text-neutral-400 tabular-nums">{effectiveMobileDay}</p>
                </div>
              ) : (
                [...(lessonsByDay.get(effectiveMobileDay) || [])]
                  .sort((a, b) => (a.startTime || '').localeCompare(b.startTime || ''))
                  .map((slot) => (
                    <div
                      key={slot.id}
                      className={`p-3 rounded-xl border bg-white/5 space-y-1 text-xs ${
                        highlightId === slot.id
                          ? 'border-red-500 ring-1 ring-red-500/40'
                          : 'border-white/10'
                      }`}
                    >
                      <div className="flex items-center justify-between">
                        <span className="font-bold text-white tabular-nums font-mono">
                          {slot.startTime} - {slot.endTime}
                        </span>
                        <span className="flex items-center gap-1">
                          {slot.manualEdit && (
                            <span className="text-[9px] font-bold px-1 py-px rounded bg-amber-500/15 text-amber-200 border border-amber-500/30">
                              Modifié
                            </span>
                          )}
                          <span className="text-[10px] font-mono font-bold px-1.5 py-0.5 rounded bg-white/10 text-neutral-100">
                            {slot.level}
                          </span>
                        </span>
                      </div>
                      <p className="font-semibold text-white">{formatGroupWithLevel(slot.groupName, slot.level)}</p>
                      {slot.lessonTitle && <p className="text-neutral-400">{slot.lessonTitle}</p>}
                      <p className="text-[11px] text-neutral-400">{slot.teacherName || 'Enseignant non assigné'}</p>
                      <button
                        onClick={() => setEditingLesson(slot)}
                        className="text-[11px] font-bold text-neutral-400 hover:text-red-300 underline underline-offset-2 cursor-pointer"
                      >
                        Modifier
                      </button>
                    </div>
                  ))
              )}
            </div>
          </div>
        </div>
      ) : (
        /* Detailed List View (Tabular Precision) */
        <div className="bg-[#0B0B0D] border border-white/10 rounded-2xl overflow-hidden shadow-2xs">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-white/5 border-b border-white/10 text-neutral-400 font-semibold">
                  <th className="py-3 px-4">Date / Jour</th>
                  <th className="py-3 px-4">Horaire</th>
                  <th className="py-3 px-4">Groupe</th>
                  <th className="py-3 px-4">Niveau</th>
                  <th className="py-3 px-4">Intitulé de la Séance</th>
                  <th className="py-3 px-4">Catégorie</th>
                  <th className="py-3 px-4">Enseignant</th>
                  <th className="py-3 px-4 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/10">
                {filteredSlots.map((slot) => (
                  <tr key={slot.id} className={`hover:bg-white/5 transition ${highlightId === slot.id ? 'bg-red-500/15' : ''}`}>
                    <td className="py-3 px-4 font-medium text-white">
                      <div>{slot.dayName}</div>
                      {slot.date && (
                        <div className="text-[10px] font-mono tabular-nums text-neutral-400">{slot.date}</div>
                      )}
                      {slot.manualEdit && (
                        <span className="text-[9px] font-bold px-1 py-px rounded bg-amber-500/15 text-amber-200 border border-amber-500/30">
                          Modifié
                        </span>
                      )}
                    </td>
                    <td className="py-3 px-4 tabular-nums font-mono font-medium text-neutral-100">
                      {slot.startTime} - {slot.endTime}
                    </td>
                    <td className="py-3 px-4 font-semibold text-white">{formatGroupWithLevel(slot.groupName, slot.level)}</td>
                    <td className="py-3 px-4">
                      <span className="px-1.5 py-0.5 rounded bg-white/10 text-neutral-100 font-mono text-[10px] font-bold">
                        {slot.level}
                      </span>
                    </td>
                    <td className="py-3 px-4 text-neutral-300 max-w-xs">{slot.lessonTitle || 'Cours régulier'}</td>
                    <td className="py-3 px-4 text-neutral-400">{slot.category || 'Lesson'}</td>
                    <td className="py-3 px-4 text-neutral-400">{slot.teacherName || '—'}</td>
                    <td className="py-3 px-4 text-right whitespace-nowrap">
                      <button
                        onClick={() => setEditingLesson(slot)}
                        className="text-[11px] font-bold text-neutral-400 hover:text-red-300 underline underline-offset-2 cursor-pointer mr-3"
                      >
                        Modifier
                      </button>
                      <button
                        onClick={() => handleJumpToLesson(slot)}
                        className="text-[11px] font-bold text-neutral-400 hover:text-red-300 underline underline-offset-2 cursor-pointer"
                      >
                        Voir date
                      </button>
                    </td>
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
        <ModalShell onClose={() => setIsImportModalOpen(false)} ariaLabel="Importer un emploi du temps">
          <div className="odak-modal-surface max-w-2xl">
            <div className="odak-modal-header">
              <div className="min-w-0">
                <h3 className="text-base font-bold text-white">Importer un Emploi du Temps Officiel</h3>
                <p className="text-xs text-neutral-400">
                  Prise en charge déterministe des fichiers JSON et CSV pour les niveaux A1, A2, B1 et B2.
                </p>
              </div>
              <button
                onClick={() => setIsImportModalOpen(false)}
                aria-label="Fermer"
                className="text-neutral-400 hover:text-white p-1 rounded-lg"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="odak-modal-content space-y-4 text-white">
              {/* Level & Session Selection */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-semibold text-neutral-300 mb-1.5">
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
                            ? 'bg-white/10 text-white border-white/10 shadow-xs'
                            : 'bg-white/5 text-neutral-300 border-white/10 hover:bg-white/10'
                        }`}
                      >
                        {lvl}
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-neutral-300 mb-1.5">
                    Session d'affectation *
                  </label>
                  <select
                    value={importTargetSessionId}
                    onChange={(e) => {
                      setImportTargetSessionId(e.target.value);
                      resetFileState();
                    }}
                    className="w-full text-xs p-2.5 rounded-lg border border-white/10 font-medium bg-black/60 text-neutral-100 focus:outline-none focus:ring-1 focus:ring-red-500 [color-scheme:dark]"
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
              <div className="p-3 bg-white/5 rounded-xl border border-white/10">
                <span className="block text-xs font-semibold text-neutral-100 mb-2">Mode d'intégration :</span>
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
                      <span className="font-semibold text-white">
                        {isMultiLevelImport && detectedImportLevels
                          ? `Remplacer l'emploi du temps existant pour ${detectedImportLevels.join(', ')} (${existingLevelCount} séances)`
                          : `Remplacer l'emploi du temps existant pour ${importTargetLevel} (${existingLevelCount} séances)`}
                      </span>
                      <p className="text-neutral-400 text-[11px]">
                        {isMultiLevelImport
                          ? 'Supprime les anciennes séances de chaque niveau présent dans le fichier pour cette session et les remplace intégralement.'
                          : 'Supprime les anciennes séances de ce niveau pour cette session et les remplace intégralement.'}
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
                      <span className="font-semibold text-white">
                        Mettre à jour & fusionner (sans doublons)
                      </span>
                      <p className="text-neutral-400 text-[11px]">
                        Conserve les séances existantes et ajoute les nouvelles sans dupliquer le même horaire.
                      </p>
                    </div>
                  </label>
                </div>
                ) : (
                  <p className="text-xs text-neutral-400">
                    {t.timetable.importInitialNote.replace('{level}', importTargetLevel)}
                  </p>
                )}
                {hasExistingPlanning && effectiveMode === 'REPLACE' && manualEditsInScope > 0 && (
                  <p className="text-[11px] font-semibold text-amber-200 bg-amber-500/15 border border-amber-500/30 rounded-lg px-2.5 py-1.5 mt-2">
                    Attention : {manualEditsInScope} leçon(s) modifiée(s) manuellement sera/seront remplacée(s). Choisissez « Fusionner » pour les préserver.
                  </p>
                )}
              </div>

              {/* File Dropzone */}
              <div>
                <label className="block text-xs font-semibold text-neutral-300 mb-1.5">
                  Fichier de planning (.json ou .csv) *
                </label>
                <div
                  onClick={() => fileInputRef.current?.click()}
                  className="border-2 border-dashed border-white/10 hover:border-white/30 rounded-xl p-6 text-center cursor-pointer transition bg-white/5 hover:bg-white/10"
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
                        <p className="text-xs font-bold text-white">{importFile.name}</p>
                        <p className="text-[11px] text-neutral-400 font-mono">
                          {(importFile.size / 1024).toFixed(1)} Ko · Format {fileFormat?.toUpperCase()}
                        </p>
                      </div>
                    </div>
                  ) : (
                    <div>
                      <Upload className="w-8 h-8 text-neutral-400 mx-auto mb-2" />
                      <p className="text-xs font-semibold text-neutral-100">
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
                <div className="p-4 rounded-xl bg-white/10 text-center text-xs text-neutral-400 flex items-center justify-center gap-2">
                  <RefreshCw className="w-4 h-4 animate-spin" />
                  <span>Validation du planning en cours...</span>
                </div>
              )}

              {validationResult && (
                <div className="space-y-3 pt-2">
                  {/* Summary Metric Chips */}
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-center text-xs">
                    <div className="p-2.5 rounded-xl bg-white/10 border border-white/10">
                      <span className="text-[10px] text-neutral-400 block uppercase font-bold">Groupes</span>
                      <span className="text-base font-bold text-white tabular-nums">
                        {validationResult.groupsCount}
                      </span>
                    </div>
                    <div className="p-2.5 rounded-xl bg-white/10 border border-white/10">
                      <span className="text-[10px] text-neutral-400 block uppercase font-bold">Séances</span>
                      <span className="text-base font-bold text-white tabular-nums">
                        {validationResult.lessonsCount}
                      </span>
                    </div>
                    <div className="p-2.5 rounded-xl bg-emerald-500/15 border border-emerald-500/30 text-emerald-200">
                      <span className="text-[10px] text-emerald-300 block uppercase font-bold">Valides</span>
                      <span className="text-base font-bold tabular-nums">
                        {validationResult.validRecordsCount}
                      </span>
                    </div>
                    <div className="p-2.5 rounded-xl bg-amber-500/15 border border-amber-500/30 text-amber-200">
                      <span className="text-[10px] text-amber-300 block uppercase font-bold">Alertes</span>
                      <span className="text-base font-bold tabular-nums">
                        {validationResult.warningsCount}
                      </span>
                    </div>
                  </div>

                  {/* Multi-level ORM export breakdown */}
                  {validationResult.detectedLevels && validationResult.detectedLevels.length > 1 && (
                    <div className="p-2.5 rounded-xl bg-white/5 border border-white/10 text-[11px] text-neutral-200 flex flex-wrap items-center gap-x-3 gap-y-1">
                      <span className="font-semibold text-white">
                        Export multi-niveaux détecté :
                      </span>
                      {validationResult.detectedLevels.map((lvl) => (
                        <span key={lvl} className="font-mono tabular-nums text-neutral-300">
                          {lvl}: {validationResult.levelCounts?.[lvl] ?? 0}
                        </span>
                      ))}
                    </div>
                  )}

                  {/* Errors Notice */}
                  {validationResult.errors.length > 0 && (
                    <div className="p-3 bg-red-500/15 border border-red-500/30 rounded-xl space-y-1">
                      <div className="flex items-center gap-1.5 text-red-200 font-bold text-xs">
                        <XCircle className="w-4 h-4 text-red-600 shrink-0" />
                        <span>Erreurs bloquantes détectées ({validationResult.errors.length})</span>
                      </div>
                      <ul className="text-[11px] text-red-300 list-disc list-inside space-y-0.5">
                        {validationResult.errors.map((err, i) => (
                          <li key={i}>{err.message}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {/* Warnings Notice */}
                  {validationResult.warnings.length > 0 && (
                    <div className="p-3 bg-amber-500/15 border border-amber-500/30 rounded-xl space-y-1">
                      <div className="flex items-center gap-1.5 text-amber-200 font-bold text-xs">
                        <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
                        <span>Avertissements de validation ({validationResult.warnings.length})</span>
                      </div>
                      <ul className="text-[11px] text-amber-300 list-disc list-inside space-y-0.5 max-h-24 overflow-y-auto">
                        {validationResult.warnings.map((warn, i) => (
                          <li key={i}>{warn.message}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {/* Preview Table */}
                  {validationResult.parsedLessons.length > 0 && (
                    <div className="border border-white/10 rounded-xl overflow-hidden max-h-40 overflow-y-auto">
                      <table className="w-full text-left text-[11px]">
                        <thead className="bg-white/5 sticky top-0 font-semibold text-neutral-300">
                          <tr>
                            <th className="p-2">Date</th>
                            <th className="p-2">Horaire</th>
                            <th className="p-2">Groupe</th>
                            <th className="p-2">Leçon</th>
                            <th className="p-2">Enseignant</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-white/10">
                          {validationResult.parsedLessons.slice(0, 10).map((lesson, idx) => (
                            <tr key={idx} className="hover:bg-white/5">
                              <td className="p-2 font-mono tabular-nums">{lesson.date}</td>
                              <td className="p-2 font-mono tabular-nums">{lesson.startTime}</td>
                              <td className="p-2 font-semibold text-white">{lesson.groupName}</td>
                              <td className="p-2 truncate max-w-xs">{lesson.lessonTitle}</td>
                              <td className="p-2 text-neutral-400">{lesson.teacherName}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                      {validationResult.parsedLessons.length > 10 && (
                        <div className="p-1.5 text-center bg-white/5 text-[10px] text-neutral-400 font-medium border-t border-white/10">
                          + {validationResult.parsedLessons.length - 10} autres séances prêtes à être importées
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>

            <div className="odak-modal-footer">
              <div className="flex items-center justify-end gap-3">
                <button
                  type="button"
                  onClick={() => setIsImportModalOpen(false)}
                  className="px-4 py-2 text-xs font-semibold text-neutral-400 hover:text-white rounded-xl"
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
                      : 'bg-white/10 cursor-not-allowed text-neutral-400'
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
        </ModalShell>
      )}

      {/* Lesson edit modal (server-persisted, OCC-guarded) */}
      {editingLesson && (
        <LessonEditModal
          lesson={editingLesson}
          onClose={() => setEditingLesson(null)}
          onSaved={(updated) => {
            if (onUpdateLesson) onUpdateLesson(updated);
            setEditingLesson(null);
          }}
        />
      )}
    </PageContainer>
  );
};
