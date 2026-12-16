import React, { useEffect, useMemo, useState } from 'react';
import { CalendarDays, Search, X } from 'lucide-react';
import { MakeUpRequest, MakeUpSlot, SchoolSession, TimetableSlot } from '../../types';
import type { ResolvedTeacher } from '../../services/planningManage';
import {
  displayLessonTitle,
  distinctGroups,
  distinctTeachers,
  formatGroupWithLevel,
  matchesLevelFilter,
  requestTreatmentDate,
  slotBelongsToSelectedLevel,
  SUPPORTED_LEVELS,
} from '../../services/planningManage';
import {
  clearSessionFilters,
  FILTER_STORAGE_KEYS,
  readSessionFilters,
  useSessionSwitchReset,
  writeSessionFilters,
} from '../../services/sessionFilterStorage';
import { useLanguage } from '../../i18n/LanguageContext';
import { PageContainer, PageSection } from '../layout/PageMotion';

interface MakeUpSlotsViewProps {
  slots: MakeUpSlot[];
  teachers: ResolvedTeacher[];
  activeSession: SchoolSession | undefined;
  /**
   * Real planning lessons (JSON import) for the active session. Authoritative
   * source of the Niveau/Groupe filter options and the planned lessons list:
   * never request text, never hardcoded group names.
   */
  planningLessons?: TimetableSlot[];
  onAddSlot?: (newSlot: MakeUpSlot) => void;
  /** All requests — source of the derived confirmed make-up assignments. */
  requests?: MakeUpRequest[];
}

interface SlotsStoredFilters extends Record<string, unknown> {
  sessionId?: string;
  levelFilter?: string;
  groupFilter?: string;
  treatmentDateFilter?: string;
  teacherFilter?: string;
  dateFilter?: string;
  searchQuery?: string;
}

/**
 * Créneaux de rattrapage — displays ALL planned lessons for the active session
 * alongside confirmed student make-up assignments, with full {Level}{Group}
 * labels and sessionStorage-persisted filters.
 */
export const MakeUpSlotsView: React.FC<MakeUpSlotsViewProps> = ({
  slots,
  activeSession,
  planningLessons = [],
  requests = [],
}) => {
  const { t } = useLanguage();
  const sessionId = activeSession?.id;

  const [levelFilter, setLevelFilter] = useState<string>(() => {
    const saved = readSessionFilters<SlotsStoredFilters>(FILTER_STORAGE_KEYS.slots, sessionId);
    return typeof saved?.levelFilter === 'string' ? saved.levelFilter : 'ALL';
  });
  const [groupFilter, setGroupFilter] = useState<string>(() => {
    const saved = readSessionFilters<SlotsStoredFilters>(FILTER_STORAGE_KEYS.slots, sessionId);
    return typeof saved?.groupFilter === 'string' ? saved.groupFilter : 'ALL';
  });
  const [treatmentDateFilter, setTreatmentDateFilter] = useState<string>(() => {
    const saved = readSessionFilters<SlotsStoredFilters>(FILTER_STORAGE_KEYS.slots, sessionId);
    return typeof saved?.treatmentDateFilter === 'string' ? saved.treatmentDateFilter : 'ALL';
  });
  const [teacherFilter, setTeacherFilter] = useState<string>(() => {
    const saved = readSessionFilters<SlotsStoredFilters>(FILTER_STORAGE_KEYS.slots, sessionId);
    return typeof saved?.teacherFilter === 'string' ? saved.teacherFilter : 'ALL';
  });
  const [dateFilter, setDateFilter] = useState<string>(() => {
    const saved = readSessionFilters<SlotsStoredFilters>(FILTER_STORAGE_KEYS.slots, sessionId);
    return typeof saved?.dateFilter === 'string' ? saved.dateFilter : 'ALL';
  });
  const [searchQuery, setSearchQuery] = useState<string>(() => {
    const saved = readSessionFilters<SlotsStoredFilters>(FILTER_STORAGE_KEYS.slots, sessionId);
    return typeof saved?.searchQuery === 'string' ? saved.searchQuery : '';
  });

  // Persist filters on every change so switching tabs preserves state cleanly.
  useEffect(() => {
    writeSessionFilters<SlotsStoredFilters>(FILTER_STORAGE_KEYS.slots, {
      sessionId,
      levelFilter,
      groupFilter,
      treatmentDateFilter,
      teacherFilter,
      dateFilter,
      searchQuery,
    });
  }, [sessionId, levelFilter, groupFilter, treatmentDateFilter, teacherFilter, dateFilter, searchQuery]);

  // Reset filters only on genuine active session switches.
  useSessionSwitchReset(sessionId, () => {
    setLevelFilter('ALL');
    setGroupFilter('ALL');
    setTreatmentDateFilter('ALL');
    setTeacherFilter('ALL');
    setDateFilter('ALL');
    setSearchQuery('');
    clearSessionFilters(FILTER_STORAGE_KEYS.slots);
  });

  const sessionSlots = useMemo(
    () => slots.filter((s) => !activeSession || s.schoolSessionId === activeSession.id),
    [slots, activeSession]
  );

  const sessionRequests = useMemo(
    () => requests.filter((r) => !activeSession || r.schoolSessionId === activeSession.id),
    [requests, activeSession]
  );

  // Planning JSON lessons sorted chronologically (all rows loaded, zero truncation).
  const sessionPlanning = useMemo(
    () =>
      planningLessons
        .filter((s) => !activeSession || s.schoolSessionId === activeSession.id)
        .slice()
        .sort((a, b) => {
          const da = (a.date || '').slice(0, 10);
          const db = (b.date || '').slice(0, 10);
          if (da && db && da !== db) return da.localeCompare(db);
          if (da && !db) return -1;
          if (!da && db) return 1;
          return (a.startTime || '').localeCompare(b.startTime || '');
        }),
    [planningLessons, activeSession]
  );

  // Map group name -> level for formatting {Level}{Group} across controls.
  const groupLevelMap = useMemo(() => {
    const map = new Map<string, string>();
    sessionPlanning.forEach((s) => {
      if (!slotBelongsToSelectedLevel(s, levelFilter)) return;
      if (s.groupName && s.level && !map.has(s.groupName)) {
        map.set(s.groupName, s.level);
      }
    });
    return map;
  }, [sessionPlanning, levelFilter]);

  // Real course levels present in the planning data for this session.
  const availableLevels = useMemo(() => {
    const present = new Set<string>();
    sessionPlanning.forEach((s) => {
      const lvl = (s.level || '').trim().toUpperCase();
      const base = SUPPORTED_LEVELS.find((supported) => lvl.startsWith(supported));
      if (base) present.add(base);
    });
    return SUPPORTED_LEVELS.filter((lvl) => present.has(lvl));
  }, [sessionPlanning]);

  // Groups belonging strictly to the selected level only.
  const availableGroups = useMemo(() => {
    const inScope = sessionPlanning.filter((s) => slotBelongsToSelectedLevel(s, levelFilter));
    return distinctGroups(inScope);
  }, [sessionPlanning, levelFilter]);

  // Teachers belonging to the selected level/group scope.
  const availableTeachers = useMemo(() => {
    const inScope = sessionPlanning.filter((s) => {
      if (!slotBelongsToSelectedLevel(s, levelFilter)) return false;
      if (groupFilter !== 'ALL' && s.groupName !== groupFilter) return false;
      return true;
    });
    return distinctTeachers(inScope);
  }, [sessionPlanning, levelFilter, groupFilter]);

  // Available lesson dates sorted chronologically.
  const availableDates = useMemo(() => {
    const dates = new Set<string>();
    sessionPlanning.forEach((s) => {
      if (!slotBelongsToSelectedLevel(s, levelFilter)) return;
      if (groupFilter !== 'ALL' && s.groupName !== groupFilter) return;
      if (teacherFilter !== 'ALL' && s.teacherName !== teacherFilter) return;
      if (s.date && /^\d{4}-\d{2}-\d{2}/.test(s.date)) {
        dates.add(s.date.slice(0, 10));
      }
    });
    return Array.from(dates).sort();
  }, [sessionPlanning, levelFilter, groupFilter, teacherFilter]);

  // Confirmed make-up assignments derived from persisted treatments.
  const assignments = useMemo(() => {
    const slotById = new Map(sessionSlots.map((s) => [s.id, s]));
    return sessionRequests
      .filter((r) => r.status !== 'CANCELLED' && r.sourceStatus !== 'rejected')
      .filter((r) => Boolean(r.scheduledDate) && Boolean(r.confirmedSlotId || r.confirmedLesson))
      .map((r) => {
        const slot = r.confirmedSlotId ? slotById.get(r.confirmedSlotId) : undefined;
        const lesson = r.confirmedLesson;
        return {
          id: r.id,
          studentName: r.studentName,
          group: r.regularGroupId || r.submittedGroup || '',
          filterGroup: lesson?.groupName || r.regularGroupId || r.submittedGroup || '',
          level: r.level,
          missed: displayLessonTitle(r.missedLessonTitle, r.missedDate) || r.missedLessonTitle,
          missedDate: r.missedDate,
          date: r.scheduledDate as string,
          time: slot
            ? `${slot.dayOfWeek} ${slot.startTime}–${slot.endTime}`
            : lesson
              ? `${lesson.dayName} ${lesson.startTime}–${lesson.endTime}`
              : '',
          lesson: slot ? slot.lessonTitle : lesson?.lessonTitle || '',
          makeupGroup: lesson?.groupName || '',
          lessonId: lesson?.lessonId || slot?.lessonId || '',
          teacher: slot ? slot.teacherName : lesson?.teacherName || '',
          status: r.status,
          treatmentDate: requestTreatmentDate(r),
        };
      })
      .sort((a, b) => (a.date || '').localeCompare(b.date || ''));
  }, [sessionRequests, sessionSlots]);

  const availableTreatmentDates = useMemo(() => {
    const set = new Set<string>();
    assignments.forEach((a) => {
      if (levelFilter !== 'ALL' && !matchesLevelFilter(a.level, levelFilter)) return;
      if (groupFilter !== 'ALL' && a.filterGroup !== groupFilter) return;
      if (a.treatmentDate) set.add(a.treatmentDate);
    });
    return Array.from(set).sort().reverse();
  }, [assignments, levelFilter, groupFilter]);

  // Count confirmed make-ups linked to each planned lesson.
  const confirmedByLessonKey = useMemo(() => {
    const byId = new Map<string, number>();
    const byComposite = new Map<string, number>();
    assignments.forEach((a) => {
      if (a.lessonId) {
        byId.set(a.lessonId, (byId.get(a.lessonId) || 0) + 1);
      }
      if (a.date && a.makeupGroup) {
        const key = `${a.date.slice(0, 10)}|${a.makeupGroup}`;
        byComposite.set(key, (byComposite.get(key) || 0) + 1);
      }
    });
    return { byId, byComposite };
  }, [assignments]);

  // Prune invalid sub-filters only after planning/assignments have loaded.
  useEffect(() => {
    if (sessionPlanning.length === 0) return;
    if (groupFilter !== 'ALL' && !availableGroups.includes(groupFilter)) setGroupFilter('ALL');
  }, [sessionPlanning.length, availableGroups, groupFilter]);

  useEffect(() => {
    if (sessionPlanning.length === 0) return;
    if (teacherFilter !== 'ALL' && !availableTeachers.includes(teacherFilter)) setTeacherFilter('ALL');
  }, [sessionPlanning.length, availableTeachers, teacherFilter]);

  useEffect(() => {
    if (sessionPlanning.length === 0) return;
    if (dateFilter !== 'ALL' && !availableDates.includes(dateFilter)) setDateFilter('ALL');
  }, [sessionPlanning.length, availableDates, dateFilter]);

  useEffect(() => {
    if (assignments.length === 0) return;
    if (treatmentDateFilter !== 'ALL' && !availableTreatmentDates.includes(treatmentDateFilter)) {
      setTreatmentDateFilter('ALL');
    }
  }, [assignments.length, availableTreatmentDates, treatmentDateFilter]);

  const filteredAssignments = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return assignments.filter((a) => {
      if (levelFilter !== 'ALL' && !matchesLevelFilter(a.level, levelFilter)) return false;
      if (groupFilter !== 'ALL' && a.filterGroup !== groupFilter) return false;
      if (teacherFilter !== 'ALL' && a.teacher !== teacherFilter) return false;
      if (dateFilter !== 'ALL' && (a.date || '').slice(0, 10) !== dateFilter) return false;
      if (treatmentDateFilter !== 'ALL' && a.treatmentDate !== treatmentDateFilter) return false;
      if (q) {
        const hay = [
          a.studentName,
          formatGroupWithLevel(a.group, a.level),
          formatGroupWithLevel(a.makeupGroup, a.level),
          a.lesson,
          a.teacher,
          a.date,
          a.level,
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [assignments, levelFilter, groupFilter, teacherFilter, dateFilter, treatmentDateFilter, searchQuery]);

  // ALL planned lessons of the active session matching the active filters (zero slice limits).
  const filteredPlanningLessons = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return sessionPlanning.filter((lesson) => {
      if (!slotBelongsToSelectedLevel(lesson, levelFilter)) return false;
      if (groupFilter !== 'ALL' && lesson.groupName !== groupFilter) return false;
      if (teacherFilter !== 'ALL' && lesson.teacherName !== teacherFilter) return false;
      if (dateFilter !== 'ALL' && (lesson.date || '').slice(0, 10) !== dateFilter) return false;
      if (q) {
        const dispGroup = formatGroupWithLevel(lesson.groupName, lesson.level);
        const hay = [
          lesson.lessonTitle,
          lesson.groupName,
          dispGroup,
          lesson.teacherName,
          lesson.date,
          lesson.dayName,
          lesson.level,
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [sessionPlanning, levelFilter, groupFilter, teacherFilter, dateFilter, searchQuery]);

  const hasActiveFilters =
    levelFilter !== 'ALL' ||
    groupFilter !== 'ALL' ||
    treatmentDateFilter !== 'ALL' ||
    teacherFilter !== 'ALL' ||
    dateFilter !== 'ALL' ||
    searchQuery.trim() !== '';

  const resetFilters = () => {
    setLevelFilter('ALL');
    setGroupFilter('ALL');
    setTreatmentDateFilter('ALL');
    setTeacherFilter('ALL');
    setDateFilter('ALL');
    setSearchQuery('');
    clearSessionFilters(FILTER_STORAGE_KEYS.slots);
  };

  return (
    <PageContainer className="space-y-5 max-w-7xl mx-auto">
      {/* Header & Filter Bar */}
      <PageSection className="bg-[#0B0B0D] p-4 rounded-xl border border-white/10 space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-bold text-white">{t.slots.title}</h2>
            <p className="text-xs text-neutral-400">{t.slots.subtitle}</p>
          </div>
          {hasActiveFilters && (
            <button
              type="button"
              onClick={resetFilters}
              className="self-start sm:self-auto px-3 py-2 rounded-lg border border-white/10 text-xs font-bold text-neutral-300 hover:text-white hover:bg-white/5 transition cursor-pointer min-h-[40px]"
            >
              {t.slots.resetFilters}
            </button>
          )}
        </div>

        {/* Search + Filter Controls */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-2 items-end">
          {/* Search */}
          <div className="flex flex-col gap-1 sm:col-span-2 lg:col-span-1 min-w-0">
            <label htmlFor="slots-search" className="text-[10px] font-bold text-neutral-400 uppercase tracking-wider">
              {t.common.search}
            </label>
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-neutral-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                id="slots-search"
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={t.slots.searchPlaceholder}
                className="odak-input odak-input-icon pr-7"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  aria-label={t.slots.resetFilters}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-neutral-400 hover:text-white cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          </div>

          {/* 1. Niveau */}
          <div className="flex flex-col gap-1 min-w-0">
            <label htmlFor="slots-level" className="text-[10px] font-bold text-neutral-400 uppercase tracking-wider">
              {t.common.level}
            </label>
            <select
              id="slots-level"
              value={levelFilter}
              onChange={(e) => setLevelFilter(e.target.value)}
              aria-label={t.common.level}
              className="odak-select w-full"
            >
              <option value="ALL">{t.requests.allLevels}</option>
              {availableLevels.map((lvl) => (
                <option key={lvl} value={lvl}>
                  {lvl}
                </option>
              ))}
            </select>
          </div>

          {/* 2. Groupe (formatted with Level prefix) */}
          <div className="flex flex-col gap-1 min-w-0">
            <label htmlFor="slots-group" className="text-[10px] font-bold text-neutral-400 uppercase tracking-wider">
              {t.common.group}
            </label>
            <select
              id="slots-group"
              value={availableGroups.includes(groupFilter) ? groupFilter : 'ALL'}
              onChange={(e) => setGroupFilter(e.target.value)}
              aria-label={t.common.group}
              disabled={availableGroups.length === 0}
              className="odak-select w-full disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <option value="ALL">{t.slots.allGroups}</option>
              {availableGroups.map((grp) => (
                <option key={grp} value={grp}>
                  {formatGroupWithLevel(grp, groupLevelMap.get(grp))}
                </option>
              ))}
            </select>
          </div>

          {/* 3. Enseignant */}
          <div className="flex flex-col gap-1 min-w-0">
            <label htmlFor="slots-teacher" className="text-[10px] font-bold text-neutral-400 uppercase tracking-wider">
              {t.common.teacher}
            </label>
            <select
              id="slots-teacher"
              value={teacherFilter}
              onChange={(e) => setTeacherFilter(e.target.value)}
              aria-label={t.common.teacher}
              disabled={availableTeachers.length === 0}
              className="odak-select w-full disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <option value="ALL">{t.slots.allTeachers}</option>
              {availableTeachers.map((teacher) => (
                <option key={teacher} value={teacher}>
                  {teacher}
                </option>
              ))}
            </select>
          </div>

          {/* 4. Date de séance */}
          <div className="flex flex-col gap-1 min-w-0">
            <label htmlFor="slots-date" className="text-[10px] font-bold text-neutral-400 uppercase tracking-wider">
              {t.slots.dateFilterLabel}
            </label>
            <select
              id="slots-date"
              value={dateFilter}
              onChange={(e) => setDateFilter(e.target.value)}
              aria-label={t.slots.dateFilterLabel}
              disabled={availableDates.length === 0}
              className="odak-select w-full disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <option value="ALL">{t.slots.allDates}</option>
              {availableDates.map((d) => (
                <option key={d} value={d}>
                  {d}
                </option>
              ))}
            </select>
          </div>

          {/* 5. Date de traitement */}
          <div className="flex flex-col gap-1 min-w-0">
            <label htmlFor="slots-treatment-date" className="text-[10px] font-bold text-neutral-400 uppercase tracking-wider">
              {t.slots.treatmentDate}
            </label>
            <select
              id="slots-treatment-date"
              value={treatmentDateFilter}
              onChange={(e) => setTreatmentDateFilter(e.target.value)}
              aria-label={t.slots.treatmentDate}
              disabled={availableTreatmentDates.length === 0}
              className="odak-select w-full disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <option value="ALL">{t.slots.allTreatmentDates}</option>
              {availableTreatmentDates.map((date) => (
                <option key={date} value={date}>
                  {date}
                </option>
              ))}
            </select>
          </div>
        </div>
      </PageSection>

      {/* All Planned Lessons of the Active Session */}
      <PageSection className="bg-[#0B0B0D] border border-white/10 rounded-2xl p-4 sm:p-5 shadow-2xs">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
          <h3 className="text-sm font-bold text-white flex items-center gap-2">
            <CalendarDays className="w-4 h-4 text-red-500 shrink-0" aria-hidden="true" />
            <span>{t.slots.planningSectionTitle}</span>
          </h3>
          <span className="text-[11px] font-bold text-neutral-300 tabular-nums px-2 py-0.5 rounded bg-white/5 border border-white/10">
            {t.slots.planningCountLabel
              .replace('{shown}', String(filteredPlanningLessons.length))
              .replace('{total}', String(sessionPlanning.length))}
          </span>
        </div>

        {filteredPlanningLessons.length === 0 ? (
          <div className="space-y-2 py-2">
            <p className="text-xs text-neutral-500">
              {sessionPlanning.length === 0 ? t.slots.planningEmpty : t.slots.planningEmptyFiltered}
            </p>
            {hasActiveFilters && sessionPlanning.length > 0 && (
              <button
                type="button"
                onClick={resetFilters}
                className="text-xs font-bold text-red-300 hover:underline cursor-pointer"
              >
                {t.slots.resetFilters}
              </button>
            )}
          </div>
        ) : (
          <ul className="divide-y divide-white/10">
            {filteredPlanningLessons.map((lesson) => {
              const displayGroup = formatGroupWithLevel(lesson.groupName, lesson.level);
              const lessonDate = (lesson.date || '').slice(0, 10);
              const linkedCount =
                confirmedByLessonKey.byId.get(lesson.id) ??
                (lessonDate && lesson.groupName
                  ? confirmedByLessonKey.byComposite.get(`${lessonDate}|${lesson.groupName}`) || 0
                  : 0);
              return (
                <li key={lesson.id} className="py-3 sm:py-2.5">
                  <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4 text-xs">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="px-1.5 py-0.5 rounded bg-white/10 text-[11px] font-bold text-white">
                          {displayGroup || '—'}
                        </span>
                        <span className="px-1.5 py-0.5 rounded bg-white/5 text-[10px] font-bold text-neutral-300">
                          {lesson.level}
                        </span>
                        {lesson.manualEdit && (
                          <span className="px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-200 border border-amber-500/30 text-[10px] font-bold">
                            {t.slots.modifiedBadge}
                          </span>
                        )}
                        {linkedCount > 0 && (
                          <span className="px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 text-[10px] font-bold tabular-nums">
                            {t.slots.confirmedCountBadge.replace('{count}', String(linkedCount))}
                          </span>
                        )}
                      </div>
                      <p className="font-semibold text-neutral-100 leading-snug">
                        {lesson.lessonTitle || 'Cours régulier'}
                      </p>
                      <p className="text-[11px] text-neutral-400">
                        {lesson.teacherName || '—'}
                        {typeof lesson.maxCapacity === 'number' && lesson.maxCapacity > 0 && (
                          <span className="ml-2 font-mono text-neutral-500">
                            · {lesson.currentCapacity ?? 0}/{lesson.maxCapacity}
                          </span>
                        )}
                      </p>
                    </div>
                    <div className="flex items-center justify-between gap-2 sm:flex-col sm:items-end sm:gap-0.5 shrink-0">
                      <span className="font-mono font-bold text-neutral-100 tabular-nums">
                        {lessonDate || lesson.dayName || '—'}
                      </span>
                      <span className="text-[11px] text-neutral-400 tabular-nums">
                        {lesson.dayName ? `${lesson.dayName} · ` : ''}
                        {lesson.startTime}–{lesson.endTime}
                      </span>
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </PageSection>

      {/* Confirmed make-up assignments (derived from persisted treatments) */}
      <PageSection className="bg-[#0B0B0D] border border-emerald-500/20 rounded-2xl p-4 sm:p-5 shadow-2xs">
        <div className="flex items-center justify-between gap-2 mb-3">
          <h3 className="text-sm font-bold text-white flex items-center gap-2">
            <span className="w-2 h-2 rounded-full bg-emerald-400 shrink-0" aria-hidden="true" />
            {t.slots.assignmentsTitle}
          </h3>
          <span className="text-[11px] font-bold text-neutral-400 tabular-nums">{filteredAssignments.length}</span>
        </div>
        {filteredAssignments.length === 0 ? (
          <div className="space-y-2">
            <p className="text-xs text-neutral-500">
              {assignments.length === 0 ? t.slots.assignmentsEmpty : t.slots.assignmentsEmptyFiltered}
            </p>
            {hasActiveFilters && assignments.length > 0 && (
              <button
                type="button"
                onClick={resetFilters}
                className="text-xs font-bold text-red-300 hover:underline cursor-pointer"
              >
                {t.slots.resetFilters}
              </button>
            )}
          </div>
        ) : (
          <ul className="divide-y divide-white/10">
            {filteredAssignments.map((a) => (
              <li key={a.id} className="py-3 sm:py-2.5">
                <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:gap-3 text-xs">
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-bold text-white text-sm sm:text-xs">{a.studentName}</span>
                      <span className="px-1.5 py-0.5 rounded bg-white/10 text-[10px] font-bold text-neutral-200">
                        {a.group ? formatGroupWithLevel(a.group, a.level) : '—'}
                      </span>
                      <span className="px-1.5 py-0.5 rounded bg-white/5 text-[10px] font-bold text-neutral-400">
                        {a.level}
                      </span>
                    </div>
                    <p className="text-[11px] text-neutral-400 leading-relaxed">
                      <span className="text-neutral-500">{t.slots.assignmentsMissed} </span>
                      <span className="text-neutral-300">{a.missed}</span>
                      <span className="font-mono text-neutral-500"> · {a.missedDate}</span>
                    </p>
                    {a.treatmentDate && (
                      <p className="text-[10px] text-neutral-500">
                        {t.slots.treatmentDate} :{' '}
                        <span className="font-mono text-neutral-400">{a.treatmentDate}</span>
                      </p>
                    )}
                    <div className="rounded-lg border border-white/10 bg-white/[0.03] p-2.5 space-y-1 sm:border-0 sm:bg-transparent sm:p-0">
                      <p className="text-[11px] leading-relaxed">
                        <span className="text-neutral-500">{t.slots.assignmentsLesson} </span>
                        <span className="font-medium text-neutral-100">{a.lesson || '—'}</span>
                      </p>
                      {a.makeupGroup && (
                        <p className="flex flex-wrap items-center gap-1.5 text-[11px]">
                          <span className="text-neutral-500">{t.slots.assignmentsGroup}</span>
                          <span className="px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-200 font-bold text-[10px]">
                            {formatGroupWithLevel(a.makeupGroup, a.level)}
                          </span>
                        </p>
                      )}
                      {a.teacher && (
                        <p className="text-[11px]">
                          <span className="text-neutral-500">{t.slots.colTeacher} : </span>
                          <span className="text-neutral-300">{a.teacher}</span>
                        </p>
                      )}
                    </div>
                  </div>
                  <div className="flex items-center justify-between gap-2 sm:flex-col sm:items-end sm:gap-1 shrink-0">
                    <span className="font-mono font-bold text-emerald-300">{a.date}</span>
                    {a.time && <span className="text-[11px] text-neutral-400">{a.time}</span>}
                    <span className="text-[10px] font-bold text-emerald-300">
                      {t.statuses[a.status as keyof typeof t.statuses] || a.status}
                    </span>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
      </PageSection>
    </PageContainer>
  );
};
