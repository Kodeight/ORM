import React, { useMemo, useState } from 'react';
import { Clock } from 'lucide-react';
import { MakeUpRequest, MakeUpSlot, SchoolSession, TimetableSlot } from '../../types';
import type { ResolvedTeacher } from '../../services/planningManage';
import {
  displayLessonTitle,
  distinctGroups,
  matchesLevelFilter,
  requestTreatmentDate,
  SUPPORTED_LEVELS,
} from '../../services/planningManage';
import { useLanguage } from '../../i18n/LanguageContext';
import { PageContainer, PageSection } from '../layout/PageMotion';

interface MakeUpSlotsViewProps {
  slots: MakeUpSlot[];
  teachers: ResolvedTeacher[];
  activeSession: SchoolSession | undefined;
  /**
   * Real planning lessons (JSON import) for the active session. Authoritative
   * source of the Niveau/Groupe filter options: never request text, never
   * hardcoded group names.
   */
  planningLessons?: TimetableSlot[];
  /**
   * Preserved for the still-supported backend/create path, but no longer
   * exposed here: the "Ouvrir un créneau" entry point was removed. Confirmed
   * student assignments are now derived from persisted requests below.
   */
  onAddSlot?: (newSlot: MakeUpSlot) => void;
  onToggleSlotActive: (slotId: string) => void;
  /** All requests — source of the derived confirmed make-up assignments. */
  requests?: MakeUpRequest[];
}

/**
 * Créneaux de rattrapage — dedicated make-up slot definitions PLUS the
 * students actually confirmed into them.
 *
 * Confirmed assignments are DERIVED live from persisted requests (never a
 * second store): a student appears once per request as soon as the treatment
 * is committed (confirmedSlotId or a confirmedLesson snapshot). Refresh,
 * undo, status changes and re-imports reflect automatically, and retries
 * never duplicate (idempotent by request id). No new slot is created here.
 *
 * Mobile uses the same card conventions as the Requests page; desktop keeps
 * the existing table.
 */
export const MakeUpSlotsView: React.FC<MakeUpSlotsViewProps> = ({
  slots,
  activeSession,
  planningLessons = [],
  onToggleSlotActive,
  requests = [],
}) => {
  const { t } = useLanguage();
  // Filter hierarchy: Niveau (course levels) → Groupe (groups of that level)
  // → Date de traitement (actual decision date from the audit trail).
  const [levelFilter, setLevelFilter] = useState('ALL');
  const [groupFilter, setGroupFilter] = useState('ALL');
  const [treatmentDateFilter, setTreatmentDateFilter] = useState('ALL');

  const sessionSlots = useMemo(
    () => slots.filter((s) => !activeSession || s.schoolSessionId === activeSession.id),
    [slots, activeSession]
  );

  const sessionRequests = useMemo(
    () => requests.filter((r) => !activeSession || r.schoolSessionId === activeSession.id),
    [requests, activeSession]
  );

  // Planning JSON lessons are the ONLY authoritative source for the level and
  // group filter options. Request text (possibly misspelled) is never used.
  const sessionPlanning = useMemo(
    () => planningLessons.filter((s) => !activeSession || s.schoolSessionId === activeSession.id),
    [planningLessons, activeSession]
  );

  const filteredSlots = sessionSlots.filter((s) => {
    if (levelFilter !== 'ALL' && !(s.level || '').toUpperCase().startsWith(levelFilter)) return false;
    return true;
  });

  // Real course levels only — present in the planning data for this session.
  const availableLevels = useMemo(() => {
    const present = new Set<string>();
    sessionPlanning.forEach((s) => {
      const lvl = (s.level || '').trim().toUpperCase();
      const base = SUPPORTED_LEVELS.find((supported) => lvl.startsWith(supported));
      if (base) present.add(base);
    });
    return SUPPORTED_LEVELS.filter((lvl) => present.has(lvl));
  }, [sessionPlanning]);

  // Groups come from planning lessons (exact names, exact dedupe) and belong
  // to the selected level only.
  const availableGroups = useMemo(() => {
    const inScope = sessionPlanning.filter(
      (s) => levelFilter === 'ALL' || (s.level || '').toUpperCase().startsWith(levelFilter)
    );
    return distinctGroups(inScope);
  }, [sessionPlanning, levelFilter]);

  // Confirmed make-up assignments, derived from persisted treatments. The
  // persisted assignment (confirmedSlotId / confirmedLesson + scheduledDate)
  // is the source of truth — never the status label alone. Legacy requests
  // that carry an assignment but an older status (e.g. TREATED) still appear.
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

  // Never keep a selection that no longer exists for the chosen level/group.
  React.useEffect(() => {
    if (groupFilter !== 'ALL' && !availableGroups.includes(groupFilter)) setGroupFilter('ALL');
  }, [availableGroups, groupFilter]);
  React.useEffect(() => {
    if (treatmentDateFilter !== 'ALL' && !availableTreatmentDates.includes(treatmentDateFilter)) {
      setTreatmentDateFilter('ALL');
    }
  }, [availableTreatmentDates, treatmentDateFilter]);

  const filteredAssignments = useMemo(
    () =>
      assignments.filter((a) => {
        if (levelFilter !== 'ALL' && !matchesLevelFilter(a.level, levelFilter)) return false;
        if (groupFilter !== 'ALL' && a.filterGroup !== groupFilter) return false;
        if (treatmentDateFilter !== 'ALL' && a.treatmentDate !== treatmentDateFilter) return false;
        return true;
      }),
    [assignments, levelFilter, groupFilter, treatmentDateFilter]
  );

  const hasActiveFilters =
    levelFilter !== 'ALL' || groupFilter !== 'ALL' || treatmentDateFilter !== 'ALL';

  const resetFilters = () => {
    setLevelFilter('ALL');
    setGroupFilter('ALL');
    setTreatmentDateFilter('ALL');
  };

  return (
    <PageContainer className="space-y-5 max-w-7xl mx-auto">
      {/* Header Bar */}
      <PageSection className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 bg-[#0B0B0D] p-4 rounded-xl border border-white/10">
        <div>
          <h2 className="text-base font-bold text-white">{t.slots.title}</h2>
          <p className="text-xs text-neutral-400">{t.slots.subtitle}</p>
        </div>

        <div className="grid grid-cols-1 sm:flex sm:flex-wrap items-stretch sm:items-end gap-2 w-full sm:w-auto min-w-0">
          {/* 1. Niveau — real course levels only (never group identifiers) */}
          <div className="flex flex-col gap-1 min-w-0">
            <label className="text-[10px] font-bold text-neutral-400 uppercase tracking-wider">
              {t.common.level}
            </label>
            <select
              value={levelFilter}
              onChange={(e) => setLevelFilter(e.target.value)}
              aria-label={t.common.level}
              className="odak-select w-full sm:w-auto sm:min-w-[150px] sm:max-w-[200px]"
            >
              <option value="ALL">{t.requests.allLevels}</option>
              {availableLevels.map((lvl) => (
                <option key={lvl} value={lvl}>
                  {lvl}
                </option>
              ))}
            </select>
          </div>

          {/* 2. Groupe — groups belonging to the selected level */}
          <div className="flex flex-col gap-1 min-w-0">
            <label className="text-[10px] font-bold text-neutral-400 uppercase tracking-wider">
              {t.common.group}
            </label>
            <select
              value={groupFilter}
              onChange={(e) => setGroupFilter(e.target.value)}
              aria-label={t.common.group}
              disabled={availableGroups.length === 0}
              className="odak-select w-full sm:w-auto sm:min-w-[170px] sm:max-w-[220px] disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <option value="ALL">{t.slots.allGroups}</option>
              {availableGroups.map((grp) => (
                <option key={grp} value={grp}>
                  {grp}
                </option>
              ))}
            </select>
          </div>

          {/* 3. Date de traitement — actual decision date from the audit trail */}
          <div className="flex flex-col gap-1 min-w-0">
            <label className="text-[10px] font-bold text-neutral-400 uppercase tracking-wider">
              {t.slots.treatmentDate}
            </label>
            <select
              value={treatmentDateFilter}
              onChange={(e) => setTreatmentDateFilter(e.target.value)}
              aria-label={t.slots.treatmentDate}
              disabled={availableTreatmentDates.length === 0}
              className="odak-select w-full sm:w-auto sm:min-w-[170px] sm:max-w-[220px] disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <option value="ALL">{t.slots.allTreatmentDates}</option>
              {availableTreatmentDates.map((date) => (
                <option key={date} value={date}>
                  {date}
                </option>
              ))}
            </select>
          </div>

          {hasActiveFilters && (
            <button
              type="button"
              onClick={resetFilters}
              className="px-3 py-2 rounded-lg border border-white/10 text-xs font-bold text-neutral-300 hover:text-white hover:bg-white/5 transition cursor-pointer min-h-[44px]"
            >
              {t.slots.resetFilters}
            </button>
          )}
        </div>
      </PageSection>

      {/* Confirmed make-up assignments (derived from persisted treatments) */}
      <PageSection className="bg-[#0B0B0D] border border-emerald-500/20 rounded-2xl p-4 sm:p-5 shadow-2xs">
        <div className="flex items-center justify-between gap-2 mb-3">
          <h2 className="text-sm font-bold text-white flex items-center gap-2">
            <span className="w-2 h-2 rounded-full bg-emerald-400 shrink-0" aria-hidden="true" />
            {t.slots.assignmentsTitle}
          </h2>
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
              <li key={a.id} className="py-2.5 flex flex-col sm:flex-row sm:items-center gap-1 sm:gap-3 text-xs">
                <div className="min-w-0 flex-1">
                  <span className="font-bold text-white">{a.studentName}</span>
                  <span className="text-neutral-400"> · {a.group} ({a.level})</span>
                  <span className="block text-neutral-300 truncate" title={a.missed}>
                    {t.slots.assignmentsMissed} {a.missed} ·{' '}
                    <span className="text-neutral-500 font-mono">{a.missedDate}</span>
                  </span>
                  {a.treatmentDate && (
                    <span className="block text-[10px] text-neutral-500">
                      {t.slots.treatmentDate} :{' '}
                      <span className="font-mono text-neutral-400">{a.treatmentDate}</span>
                    </span>
                  )}
                </div>
                <div className="shrink-0 text-neutral-300">
                  <span className="font-mono font-bold text-emerald-300">{a.date}</span>
                  {a.time && <span className="text-neutral-400"> · {a.time}</span>}
                </div>
                <div
                  className="shrink-0 text-neutral-400 min-w-0 sm:max-w-[260px] truncate"
                  title={`${a.lesson}${a.makeupGroup ? ` · ${a.makeupGroup}` : ''}${a.teacher ? ` · ${a.teacher}` : ''}`}
                >
                  <span className="text-neutral-500">{t.slots.assignmentsLesson} </span>
                  {a.lesson || '—'}
                  {a.makeupGroup && (
                    <span className="text-neutral-500">
                      {' '}· {t.slots.assignmentsGroup} <span className="text-neutral-300">{a.makeupGroup}</span>
                    </span>
                  )}
                  {a.teacher && <span> · {a.teacher}</span>}
                </div>
                <span className="shrink-0 text-[10px] font-bold text-emerald-300">
                  {t.statuses[a.status as keyof typeof t.statuses] || a.status}
                </span>
              </li>
            ))}
          </ul>
        )}
      </PageSection>

      {/* Slots — desktop table */}
      <PageSection className="bg-[#0B0B0D] rounded-xl border border-white/10 overflow-hidden shadow-2xs">
        <div className="overflow-x-auto hidden md:block">
          <table className="w-full text-left text-xs">
            <thead className="bg-white/5 border-b border-white/10 text-neutral-400 font-semibold uppercase text-[10px] tracking-wider">
              <tr>
                <th className="px-4 py-3">{t.slots.colSlotDate}</th>
                <th className="px-4 py-3">{t.slots.colCourse}</th>
                <th className="px-4 py-3">{t.slots.colTeacher}</th>
                <th className="px-4 py-3">{t.slots.colCapacity}</th>
                <th className="px-4 py-3">{t.slots.colStatus}</th>
                <th className="px-4 py-3 text-right">{t.slots.colAction}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/10">
              {filteredSlots.map((slot) => {
                const remaining = slot.maxCapacity - slot.bookedCount;
                return (
                  <tr key={slot.id} className="hover:bg-white/5 transition">
                    <td className="px-4 py-3 whitespace-nowrap">
                      <div className="font-bold text-white">
                        {slot.dayOfWeek} {slot.date}
                      </div>
                      <div className="flex items-center gap-1 text-[11px] text-neutral-400 mt-0.5">
                        <Clock className="w-3 h-3 text-red-600" />
                        <span>{slot.startTime} - {slot.endTime}</span>
                      </div>
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-1.5">
                        <span className="font-bold text-white px-1.5 py-0.2 rounded bg-white/10 text-[10px]">
                          {slot.level}
                        </span>
                        <span className="font-medium text-neutral-100">{slot.lessonTitle}</span>
                      </div>
                    </td>
                    <td className="px-4 py-3 whitespace-nowrap text-neutral-300">
                      <div className="font-medium">{slot.teacherName}</div>
                    </td>
                    <td className="px-4 py-3 whitespace-nowrap">
                      <div className="flex items-center gap-2">
                        <span className={`font-bold tabular-nums ${remaining === 0 ? 'text-red-600' : 'text-emerald-300'}`}>
                          {slot.bookedCount} / {slot.maxCapacity} {t.common.student.toLowerCase()}s
                        </span>
                        {remaining === 0 && (
                          <span className="text-[9px] font-bold px-1.5 py-0.2 bg-red-500/15 text-red-300 rounded">
                            {t.common.full}
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="px-4 py-3 whitespace-nowrap">
                      {slot.isActive ? (
                        <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-500/15 text-emerald-200">
                          {t.common.active}
                        </span>
                      ) : (
                        <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-white/10 text-neutral-300">
                          {t.common.inactive}
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-right whitespace-nowrap">
                      <button
                        onClick={() => onToggleSlotActive(slot.id)}
                        className="text-xs px-2.5 py-1 rounded border border-white/10 hover:bg-white/5 text-neutral-300 font-medium transition cursor-pointer"
                      >
                        {slot.isActive ? t.slots.deactivateBtn : t.slots.activateBtn}
                      </button>
                    </td>
                  </tr>
                );
              })}

              {filteredSlots.length === 0 && (
                <tr>
                  <td colSpan={6} className="py-10 text-center text-neutral-400 text-xs">
                    {t.slots.emptySlots}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>

        {/* Slots — mobile cards (same conventions as the Requests page) */}
        <div className="md:hidden divide-y divide-white/10">
          {filteredSlots.map((slot) => {
            const remaining = slot.maxCapacity - slot.bookedCount;
            return (
              <div key={slot.id} className="p-4 space-y-2">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="font-bold text-white text-sm">
                      {slot.dayOfWeek} {slot.date}
                    </div>
                    <div className="flex items-center gap-1 text-[11px] text-neutral-400 mt-0.5">
                      <Clock className="w-3 h-3 text-red-600" />
                      <span>{slot.startTime} - {slot.endTime}</span>
                    </div>
                  </div>
                  {slot.isActive ? (
                    <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-500/15 text-emerald-200 shrink-0">
                      {t.common.active}
                    </span>
                  ) : (
                    <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-white/10 text-neutral-300 shrink-0">
                      {t.common.inactive}
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="font-bold text-white px-1.5 py-0.2 rounded bg-white/10 text-[10px]">
                    {slot.level}
                  </span>
                  <span className="font-medium text-neutral-100 text-xs">{slot.lessonTitle}</span>
                </div>
                <div className="flex items-center justify-between gap-2 text-[11px] text-neutral-400">
                  <span className="truncate">{slot.teacherName}</span>
                  <span className={`font-bold tabular-nums shrink-0 ${remaining === 0 ? 'text-red-600' : 'text-emerald-300'}`}>
                    {slot.bookedCount} / {slot.maxCapacity} {t.common.student.toLowerCase()}s
                  </span>
                </div>
                <button
                  onClick={() => onToggleSlotActive(slot.id)}
                  className="w-full py-2 rounded-lg border border-white/10 bg-white/5 hover:bg-white/10 text-neutral-200 text-xs font-semibold transition cursor-pointer min-h-[44px]"
                >
                  {slot.isActive ? t.slots.deactivateBtn : t.slots.activateBtn}
                </button>
              </div>
            );
          })}
          {filteredSlots.length === 0 && (
            <p className="py-10 text-center text-neutral-400 text-xs">{t.slots.emptySlots}</p>
          )}
        </div>
      </PageSection>
    </PageContainer>
  );
};
