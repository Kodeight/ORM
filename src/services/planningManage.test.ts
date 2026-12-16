/**
 * @file planningManage.test.ts
 * Regression tests for planning search, filters, validation, transactional
 * updates, shared-reference independence, and import reconciliation.
 */
import {
  applyLessonUpdateToState,
  auditTimestampToISODate,
  categorizeRequest,
  collapseExactDuplicateIds,
  countManualEdits,
  displayLessonTitle,
  displaySourceNumber,
  levelsCompatible,
  matchesLevelFilter,
  distinctGroups,
  distinctGroupsForLevel,
  distinctTeachers,
  distinctTeachersForLevel,
  explainNeedsReview,
  filterPlanningLessons,
  formatGroupWithLevel,
  isAwaitingTreatment,
  lessonMatchesQuery,
  slotBelongsToSelectedLevel,
  requestMatchesSearchQuery,
  isChangedLesson,
  isFabricatedImportRecord,
  lessonIdentityKey,
  LessonUpdateError,
  matchSubmittedGroup,
  matchSubmittedGroupWithLevel,
  mergePlanningLessons,
  normalizeGroupName,
  parseGroupCode,
  partitionBulkStatusResults,
  reconcileImport,
  requestTreatmentDate,
  repairFabricatedImportFields,
  replacePlanningLessons,
  resolveGroupAgainstPlanning,
  restoreAutoReleasedRejections,
  resolveTeachers,
  sessionCodeMatches,
  sortRequests,
  sourceRowNumberOf,
  stripSessionLabel,
  validateLessonPatch,
} from './planningManage.ts';
import {
  clearSessionFilters,
  FILTER_STORAGE_KEYS,
  readSessionFilters,
  writeSessionFilters,
} from './sessionFilterStorage.ts';
import type { TimetableSlot } from '../types/index.ts';
import type { ExceptionItem, MakeUpRequest } from '../types/index.ts';

function req(over: Partial<MakeUpRequest> = {}): MakeUpRequest {
  return {
    id: 'REQ-1',
    schoolSessionId: 'sess-sept-2026',
    studentId: 'stu-1',
    studentName: 'Test Élève',
    studentPhone: '0555000000',
    level: 'A1.1',
    regularGroupId: 'GRP-A1',
    regularSchedule: 'Lun 18:00',
    regularTeacherId: 't-1',
    regularTeacherName: 'Dr. Aymen',
    missedLessonNumber: 1,
    missedLessonTitle: 'Lektion 1',
    missedDate: '2026-10-01',
    reason: 'Absence',
    submissionDate: '2026-10-02',
    status: 'NEW',
    priority: 'NORMAL',
    availabilityStatus: 'NOT_CHECKED',
    zoomStatus: 'MISSING',
    auditLog: [],
    ...over,
  };
}

export interface PlanningManageSummary {
  passed: number;
  failed: number;
  logs: string[];
}

function slot(over: Partial<TimetableSlot> = {}): TimetableSlot {
  return {
    id: 'tt-1',
    schoolSessionId: 'sess-sept-2026',
    groupId: 'grp-a1-a',
    groupName: 'A1-A',
    level: 'A1',
    teacherId: 't-aymen',
    teacherName: 'Dr. Aymen',
    dayOfWeek: 1,
    dayName: 'Lundi',
    startTime: '18:00',
    endTime: '20:00',
    date: '2026-09-07',
    lessonTitle: 'Lektion 1 : Einführung',
    lessonNumber: 1,
    category: 'Lesson',
    status: 'VALID',
    ...over,
  };
}

export function runPlanningManageTests(): PlanningManageSummary {
  const logs: string[] = [];
  let passed = 0;
  let failed = 0;

  function check(name: string, cond: boolean, detail = '') {
    if (cond) {
      passed += 1;
      logs.push(`PASS: ${name}`);
    } else {
      failed += 1;
      logs.push(`FAIL: ${name}${detail ? ` — ${detail}` : ''}`);
    }
  }

  const rows: TimetableSlot[] = [
    slot({ id: 'tt-1', groupName: 'A1-A', level: 'A1', teacherName: 'Dr. Aymen', date: '2026-09-07', lessonTitle: 'Lektion 1 : Einführung' }),
    slot({ id: 'tt-2', groupName: 'A1-B', level: 'A1', teacherName: 'Dr. Amani', date: '2026-09-08', lessonTitle: 'Lektion 2 : Verben', effectiveTimeChange: { effectiveDate: '2026-10-24', newTime: '19:00' } }),
    slot({ id: 'tt-3', groupName: 'A2A', level: 'A2', teacherName: 'Dr Romaissa', date: '2026-09-07', lessonTitle: 'Lektion 01' }),
    slot({ id: 'tt-4', groupName: 'B1A', level: 'B1', teacherName: 'Herr Zakaria', date: '2026-09-07', lessonTitle: 'Kapitel 1', schoolSessionId: 'sess-jan-2027' }),
  ];

  // --- Search across levels/groups ---
  check(
    'Search matches title across levels',
    filterPlanningLessons(rows, { schoolSessionId: 'sess-sept-2026', query: 'lektion' }).length === 3
  );
  check(
    'Search matches teacher name',
    filterPlanningLessons(rows, { schoolSessionId: 'sess-sept-2026', query: 'aymen' }).map((s) => s.id).join(',') === 'tt-1'
  );
  check(
    'Search matches group + date tokens',
    filterPlanningLessons(rows, { schoolSessionId: 'sess-sept-2026', query: 'A1-B 2026-09-08' }).length === 1
  );
  check('Empty query returns scoped set', filterPlanningLessons(rows, { schoolSessionId: 'sess-sept-2026' }).length === 3);

  // --- Filter combos ---
  check(
    'Level + teacher combo',
    filterPlanningLessons(rows, { schoolSessionId: 'sess-sept-2026', level: 'A1', teacher: 'Dr. Amani' }).length === 1
  );
  check(
    'Date range combo',
    filterPlanningLessons(rows, { schoolSessionId: 'sess-sept-2026', dateFrom: '2026-09-08', dateTo: '2026-09-08' }).length === 1
  );
  check(
    'Changed-only filter uses stored evidence',
    filterPlanningLessons(rows, { schoolSessionId: 'sess-sept-2026', changedOnly: true }).length === 1 &&
      isChangedLesson(rows[1]) && !isChangedLesson(rows[0])
  );
  check('Session isolation in filters', filterPlanningLessons(rows, {}).length === 4 && filterPlanningLessons(rows, { schoolSessionId: 'sess-jan-2027' }).length === 1);
  check(
    'Vocabularies from real data',
    distinctTeachers(rows.filter((r) => r.schoolSessionId === 'sess-sept-2026')).length === 3 &&
      distinctGroups(rows).includes('A2A')
  );

  // --- Patch validation ---
  check('Valid patch passes', validateLessonPatch({ date: '2026-10-05', startTime: '19:00' }).errors.length === 0);
  check('Protected fields rejected', validateLessonPatch({ groupName: 'X' } as any).errors.length > 0);
  check('Bad date rejected', validateLessonPatch({ date: '05/10/2026' }).errors.length > 0);
  check('Bad time rejected', validateLessonPatch({ startTime: '25:00' }).errors.length > 0);
  check('End-before-start rejected', validateLessonPatch({ startTime: '20:00', endTime: '18:00' }).errors.length > 0);
  check('Empty patch rejected', validateLessonPatch({}).errors.length > 0);

  // --- Transactional update ---
  const base = slot({ id: 'tt-9', updatedAt: '2026-10-01T00:00:00.000Z', updatedBy: 'admin@x' });
  const { lesson: edited } = applyLessonUpdateToState([base], {
    lessonId: 'tt-9',
    schoolSessionId: 'sess-sept-2026',
    baseUpdatedAt: '2026-10-01T00:00:00.000Z',
    patch: { date: '2026-10-06', startTime: '19:00', teacherName: 'Dr. Amani' },
    performedBy: 'coord@odak',
    nowIso: '2026-10-02T00:00:00.000Z',
  });
  check(
    'Reschedule persists with recomputed weekday + history',
    edited.date === '2026-10-06' &&
      edited.dayName === 'Mardi' &&
      edited.startTime === '19:00' &&
      edited.endTime === '21:00' &&
      edited.teacherId === 't-dr--amani' &&
      edited.manualEdit === true &&
      edited.updatedBy === 'coord@odak' &&
      (edited.history || []).length === 1 &&
      edited.history![0].action === 'LESSON_EDITED'
  );
  check(
    'IDs and session preserved, history bounded input kept',
    edited.id === 'tt-9' && edited.schoolSessionId === 'sess-sept-2026' && edited.level === 'A1'
  );

  // Stale overwrite blocked.
  try {
    applyLessonUpdateToState([{ ...base, updatedAt: '2026-10-05T00:00:00.000Z' }], {
      lessonId: 'tt-9',
      schoolSessionId: 'sess-sept-2026',
      baseUpdatedAt: '2026-10-01T00:00:00.000Z',
      patch: { teacherName: 'Dr. X' },
      performedBy: 'coord@odak',
    });
    check('Stale overwrite blocked', false, 'no throw');
  } catch (err: any) {
    check('Stale overwrite blocked', err instanceof LessonUpdateError && err.code === 'STALE_CONFLICT' && Boolean(err.current));
  }

  // Cross-session update blocked.
  try {
    applyLessonUpdateToState([base], {
      lessonId: 'tt-9',
      schoolSessionId: 'sess-other',
      patch: { teacherName: 'Dr. X' },
      performedBy: 'coord@odak',
    });
    check('Cross-session update blocked', false, 'no throw');
  } catch (err: any) {
    check('Cross-session update blocked', err instanceof LessonUpdateError && err.code === 'SESSION_MISMATCH');
  }

  // Shared-reference independence: editing one expansion leaves siblings alone.
  const shared = [
    slot({ id: 'tt-s1', groupName: 'A1-A', lessonTitle: 'Shared L1', date: '2026-09-07', sharedGroupLabel: 'A1-A / B' }),
    slot({ id: 'tt-s2', groupName: 'A1-B', lessonTitle: 'Shared L1', date: '2026-09-07', sharedGroupLabel: 'A1-A / B', startTime: '20:00', endTime: '22:00' }),
  ];
  const { timetable: sharedNext } = applyLessonUpdateToState(shared, {
    lessonId: 'tt-s1',
    schoolSessionId: 'sess-sept-2026',
    patch: { startTime: '19:00' },
    performedBy: 'coord@odak',
  });
  check(
    'Shared expansion edit is group-local',
    sharedNext.find((s) => s.id === 'tt-s1')!.startTime === '19:00' &&
      sharedNext.find((s) => s.id === 'tt-s2')!.startTime === '20:00'
  );

  // --- Merge reconciliation ---
  const existing = [slot({ id: 'tt-e1', date: '2026-09-07', startTime: '18:00', lessonTitle: 'Lektion 1 : Einführung' })];
  const identical = [{ ...existing[0], history: undefined }];
  const m1 = mergePlanningLessons(existing, identical as TimetableSlot[]);
  check('Repeat import deduplicates', m1.added === 0 && m1.updated === 0 && m1.skippedDuplicates === 1 && m1.merged.length === 1);

  const moved = [{ ...existing[0], id: 'tt-new', startTime: '19:00', endTime: '21:00' }];
  const m2 = mergePlanningLessons(existing, moved as TimetableSlot[]);
  check(
    'Rescheduled lesson updates in place (no duplicate)',
    m2.added === 0 && m2.updated === 1 && m2.merged.length === 1 && m2.merged[0].id === 'tt-e1' && m2.merged[0].startTime === '19:00'
  );

  const manual = [{ ...existing[0], manualEdit: true, updatedAt: 't', startTime: '19:30', endTime: '21:30' }];
  const m3 = mergePlanningLessons(manual as TimetableSlot[], moved as TimetableSlot[]);
  check(
    'Manual edits survive merge imports',
    m3.skippedManual === 1 && m3.merged[0].startTime === '19:30' && m3.merged.length === 1
  );

  const fresh = [{ ...existing[0], id: 'tt-new2', date: '2026-09-09', lessonTitle: 'Lektion 2' }];
  const m4 = mergePlanningLessons(existing, fresh as TimetableSlot[]);
  check('Genuinely new lessons append', m4.added === 1 && m4.merged.length === 2);

  // --- Replace scoping ---
  const multi = [
    slot({ id: 'a1', level: 'A1', manualEdit: true }),
    slot({ id: 'a2', level: 'A2' }),
    slot({ id: 'b1', level: 'A1', schoolSessionId: 'sess-other' }),
  ];
  const r = replacePlanningLessons(multi, [slot({ id: 'n1', level: 'A1' })], 'sess-sept-2026', 'A1');
  check(
    'Replace scoped to level+session with manual-loss count',
    r.merged.length === 3 && r.replaced === 1 && r.manualEditsLost === 1 && r.merged.some((s) => s.id === 'b1')
  );
  check('Manual-edit counter', countManualEdits(multi, 'sess-sept-2026', 'A1') === 1 && countManualEdits(multi, 'sess-sept-2026', 'A2') === 0);

  // Identity key stability.
  check(
    'Identity key stable',
    lessonIdentityKey(slot({})) === lessonIdentityKey(slot({ id: 'other', lessonTitle: 'Different' }))
  );

  // --- Treatment categories (single shared interpretation) ---
  check('Untreated stays untreated', categorizeRequest(req(), [], '2026-10-12') === 'UNTREATED');
  check(
    'Cancelled workflow status → rejected even with planned source',
    categorizeRequest(req({ status: 'CANCELLED', sourceStatus: 'planned_today' }), [], '2026-10-12') === 'REJECTED'
  );
  check(
    'Rejected source → rejected',
    categorizeRequest(req({ status: 'READY_FOR_REVIEW', sourceStatus: 'rejected' }), [], '2026-10-12') === 'REJECTED'
  );
  check(
    'Planned-today source → planned today',
    categorizeRequest(req({ sourceStatus: 'planned_today' }), [], '2026-10-12') === 'PLANNED_TODAY'
  );
  check(
    'Planned-other-day source → planned other',
    categorizeRequest(req({ sourceStatus: 'planned_other_day' }), [], '2026-10-12') === 'PLANNED_OTHER'
  );
  check(
    'Completed terminal record never untreated',
    categorizeRequest(req({ status: 'COMPLETED' }), [], '2026-10-12') === 'PLANNED_OTHER'
  );
  check(
    'Assigned date matching today → planned today (no invented slot)',
    categorizeRequest(req({ scheduledDate: '2026-10-12' }), [], '2026-10-12') === 'PLANNED_TODAY'
  );
  check(
    'Future assigned date → planned other',
    categorizeRequest(req({ scheduledDate: '2026-10-20' }), [], '2026-10-12') === 'PLANNED_OTHER'
  );
  check(
    'Overdue assignment → review, not silent',
    categorizeRequest(req({ scheduledDate: '2026-10-01' }), [], '2026-10-12') === 'NEEDS_REVIEW'
  );
  check(
    'Confirmed slot date resolves scope from real slot data',
    categorizeRequest(
      req({ confirmedSlotId: 'slot-today' }),
      [slot({ id: 'slot-today', date: '2026-10-12' })],
      '2026-10-12'
    ) === 'PLANNED_TODAY'
  );
  check(
    'Unknown slot reference is not invented',
    categorizeRequest(req({ confirmedSlotId: 'slot-ghost' }), [], '2026-10-12') === 'UNTREATED'
  );
  check(
    'Ambiguous source → review',
    categorizeRequest(req({ sourceStatus: 'needs_review' }), [], '2026-10-12') === 'NEEDS_REVIEW'
  );
  check(
    'Review cause: ambiguous sheet color',
    explainNeedsReview(req({ sourceStatus: 'needs_review' }), [], '2026-10-12') === 'ambiguous-source'
  );
  check(
    'Review cause: overdue assignment, not hidden',
    explainNeedsReview(req({ scheduledDate: '2026-10-01' }), [], '2026-10-12') === 'overdue-assignment'
  );
  check(
    'Review cause: workflow status without other evidence',
    explainNeedsReview(req({ status: 'NEEDS_REVIEW' }), [], '2026-10-12') === 'review-status'
  );
  check(
    'Non-review request has no review cause',
    explainNeedsReview(req(), [], '2026-10-12') === null
  );
  check(
    'Approved manual booking without source color stays untreated, not scheduled',
    categorizeRequest(req({ status: 'APPROVED' }), [], '2026-10-12') === 'UNTREATED'
  );

  // --- "À traiter" = uncolored source rows only (never yellow/red) ---
  check('Uncolored NEW row awaits treatment', isAwaitingTreatment(req({ status: 'NEW', sourceStatus: 'untreated' })) === true);
  check('Legacy row without source color still awaits treatment', isAwaitingTreatment(req({ status: 'READY_FOR_REVIEW' })) === true);
  check('Yellow row never awaits treatment, even with NEW status', isAwaitingTreatment(req({ status: 'NEW', sourceStatus: 'planned_other_day' })) === false);
  check('Green row never awaits treatment', isAwaitingTreatment(req({ status: 'READY_FOR_REVIEW', sourceStatus: 'planned_today' })) === false);
  check('Red row never awaits treatment', isAwaitingTreatment(req({ status: 'NEW', sourceStatus: 'rejected' })) === false);
  check('Ambiguous color never awaits treatment (goes to review)', isAwaitingTreatment(req({ status: 'NEW', sourceStatus: 'needs_review' })) === false);



  // --- Bulk-status result partition (partial failures keep only failed rows) ---
  const part = partitionBulkStatusResults([
    { requestId: 'A', ok: true },
    { requestId: 'B', ok: false },
    { requestId: 'C', ok: true },
    { requestId: 'D', ok: false },
  ]);
  check(
    'Bulk-status partition separates confirmed from failed ids',
    part.okIds.join(',') === 'A,C' && part.failedIds.join(',') === 'B,D'
  );
  check('Bulk-status partition of an all-ok batch has no failures', (() => {
    const p = partitionBulkStatusResults([{ requestId: 'X', ok: true }]);
    return p.failedIds.length === 0 && p.okIds.length === 1;
  })());

  // --- Single teacher source: records + Planning names, nothing invented ---
  const recs = [
    { id: 't-1', fullName: 'Dr. Aymen', levels: ['A1'], activeSessions: ['sess-sept-2026'] },
  ];
  const planRows = [
    slot({ id: 'tt-1', teacherName: 'Dr. Aymen', level: 'A1' }),
    slot({ id: 'tt-2', teacherName: 'Dr. Amani', level: 'A1' }),
    slot({ id: 'tt-3', teacherName: 'Dr Romaissa', level: 'A2', schoolSessionId: 'sess-jan-2027' }),
    slot({ id: 'tt-4', teacherName: 'Non assigné', level: 'B1' }),
    slot({ id: 'tt-5', teacherName: '', level: 'B1' }),
  ];
  const resolved = resolveTeachers(recs, planRows);
  check(
    'Authoritative record wins and gains planning levels',
    resolved.some((t) => t.id === 't-1' && t.fromPlanning === false)
  );
  check(
    'Planning-only name appears once, flagged, with derived level+session',
    (() => {
      const amani = resolved.find((t) => t.fullName === 'Dr. Amani');
      return !!amani && amani.fromPlanning === true && amani.id.startsWith('t-planning-') &&
        amani.levels.includes('A1') && amani.activeSessions.includes('sess-sept-2026');
    })()
  );
  check(
    'Unassigned/blank planning names are never teachers',
    !resolved.some((t) => t.fullName === 'Non assigné' || t.fullName === '')
  );
  check(
    'Session scope isolates planning names',
    resolveTeachers([], planRows, 'sess-sept-2026').length === 2 &&
      resolveTeachers([], planRows, 'sess-jan-2027').length === 1
  );
  check(
    'Empty records + empty planning yields empty list, never fallbacks',
    resolveTeachers([], []).length === 0
  );
  check(
    'Absent teacher is not invented',
    !resolveTeachers(recs, planRows).some((t) => t.fullName === 'Herr Lukas Weber')
  );

  // --- Import reconciliation: decisions survive re-imports ---
  const stored = [
    req({ id: 'REQ-A', status: 'CANCELLED', sourceStatus: 'rejected', confirmedSlotId: undefined }),
    req({ id: 'REQ-B', status: 'APPROVED', sourceStatus: 'planned_today', confirmedSlotId: 'slot-1' }),
    req({ id: 'REQ-C', status: 'READY_FOR_REVIEW' }),
  ];
  // Identical re-import: pure no-op (idempotent).
  const same = reconcileImport(
    stored,
    stored.map((r) => ({ ...r })),
    []
  );
  check(
    'Identical re-import changes nothing',
    same.freshCount === 0 && same.conflictCount === 0 &&
      same.nextRequests.length === 3 && same.nextExceptions.length === 0
  );
  // Rejected request re-imported: rejection + assignment preserved.
  const stillRejected = reconcileImport(
    stored,
    [{ ...stored[0] }],
    []
  );
  check(
    'Existing rejection preserved on re-import',
    stillRejected.conflictCount === 0 &&
      stillRejected.nextRequests.find((r) => r.id === 'REQ-A')!.status === 'CANCELLED'
  );
  // Source color change vs ORM decision: sheet color is ignored — ORM decisions and sourceStatus stay intact with zero conflicts.
  const conflicted = reconcileImport(
    stored,
    [{ ...stored[1], sourceStatus: 'rejected' }],
    []
  );
  const kept = conflicted.nextRequests.find((r) => r.id === 'REQ-B')!;
  check(
    'Sheet color difference preserves ORM status, slot, session, and sourceStatus without conflict',
    conflicted.conflictCount === 0 &&
      conflicted.unchangedCount === 1 &&
      kept.status === 'APPROVED' &&
      kept.confirmedSlotId === 'slot-1' &&
      kept.schoolSessionId === 'sess-sept-2026' &&
      kept.sourceStatus === 'planned_today'
  );
  check(
    'Sheet color difference opens zero exceptions',
    conflicted.nextExceptions.length === 0
  );
  // Repeat re-import with a different sheet color stays a clean no-op.
  const again = reconcileImport(
    conflicted.nextRequests,
    [{ ...stored[1], sourceStatus: 'rejected' }],
    conflicted.nextExceptions
  );
  check(
    'Repeated re-import with ignored sheet color creates no exceptions',
    again.conflictCount === 0 && again.unchangedCount === 1 && again.nextExceptions.length === 0
  );
  // Fresh rows still import cleanly when existing rows differ only by sheet color.
  const mixed = reconcileImport(
    stored,
    [{ ...stored[1], sourceStatus: 'rejected' }, req({ id: 'REQ-NEW', status: 'READY_FOR_REVIEW' })],
    []
  );
  check(
    'Fresh rows import cleanly while sheet color differences on existing rows are ignored',
    mixed.freshCount === 1 && mixed.conflictCount === 0 && mixed.nextRequests.length === 4
  );
  // Row shift in the sheet (same stable ID, different identity): stored
  // values are never overwritten with another row's data — flagged instead.
  const shifted = reconcileImport(
    stored,
    [{ ...stored[1], studentName: 'Autre Élève', sourceStatus: 'planned_today' }],
    []
  );
  const keptShifted = shifted.nextRequests.find((r) => r.id === 'REQ-B')!;
  check(
    'Row shift never overwrites stored originals',
    keptShifted.studentName !== 'Autre Élève' &&
      keptShifted.status === 'APPROVED' &&
      keptShifted.confirmedSlotId === 'slot-1' &&
      shifted.nextExceptions.length === 1 &&
      shifted.nextExceptions[0].type === 'SOURCE_CONFLICT'
  );
  // Same shift reported once: open conflict is refreshed, never duplicated.
  const shiftedAgain = reconcileImport(
    shifted.nextRequests,
    [{ ...stored[1], studentName: 'Autre Élève', sourceStatus: 'planned_today' }],
    shifted.nextExceptions
  );
  check(
    'Repeated shift flag never duplicates the open exception',
    shiftedAgain.nextExceptions.length === 1
  );

  // --- Request sorting: newest submission first by default ---
  const sortPool = [
    req({ id: 'R1', studentName: 'Zoe', level: 'B1.1', status: 'NEW', submissionDate: '2026-10-01' }),
    req({ id: 'R2', studentName: 'Amina', level: 'A1.2', status: 'APPROVED', submissionDate: '2026-10-09' }),
    req({ id: 'R3', studentName: 'Bilal', level: 'A2.1', status: 'CANCELLED', submissionDate: '2026-10-05', scheduledDate: '2026-10-20' }),
  ];
  check(
    'Default sort is newest submission first',
    sortRequests(sortPool, 'newest').map((r) => r.id).join(',') === 'R2,R3,R1'
  );
  check(
    'Oldest first reverses submission order',
    sortRequests(sortPool, 'oldest').map((r) => r.id).join(',') === 'R1,R3,R2'
  );
  check(
    'Name A-Z sorts students',
    sortRequests(sortPool, 'name-asc').map((r) => r.id).join(',') === 'R2,R3,R1'
  );
  check(
    'Level sort orders by level code',
    sortRequests(sortPool, 'level').map((r) => r.id).join(',') === 'R2,R3,R1'
  );
  check(
    'Requested-date sort puts undated last',
    sortRequests(sortPool, 'requested-date')[0].id === 'R3'
  );
  check(
    'Sorting never drops or duplicates rows',
    sortRequests(sortPool, 'status').length === 3
  );

  // --- Deterministic group matching: submitted value never rewritten ---
  const groups = ['A1-A', 'A1-B', 'A2A'];
  check(
    'Exact group matches as-is',
    matchSubmittedGroup('A1-A', groups).state === 'exact'
  );
  check(
    'Separator/case variants match deterministically',
    (() => {
      const m = matchSubmittedGroup('a1 - a', groups);
      return m.state === 'normalized' && m.candidates[0] === 'A1-A';
    })()
  );
  check(
    'Numeric group identifiers stay significant (A1-A 1 is not A1-A)',
    matchSubmittedGroup('A1-A 1', groups).state === 'unmatched'
  );
  check(
    'Unknown group stays unmatched (never invented)',
    matchSubmittedGroup('GRP A2 SOIR', groups).state === 'unmatched'
  );
  check(
    'Empty group is missing, not matched',
    matchSubmittedGroup('', groups).state === 'missing'
  );
  check(
    'Short input never substring-matches distinct numbered groups',
    matchSubmittedGroup('A', ['A-1', 'A.1']).state === 'unmatched'
  );

  // --- Group-prefix / separator / identifier recognition (regression) ---
  check(
    'GROUPE prefix is ignored when comparing group names',
    matchSubmittedGroup('GROUPE A1 D', ['A1 D']).state === 'normalized' &&
      matchSubmittedGroup('GROUPE_A1_D', ['A1 D']).state === 'normalized' &&
      matchSubmittedGroup('GROUP-A1-D', ['A1_D']).state === 'normalized'
  );
  check(
    'Space/underscore/hyphen/dot variants of the same identifier match',
    matchSubmittedGroup('A1 SEPT26', ['A1_SEPT26']).state === 'normalized' &&
      matchSubmittedGroup('A2_4', ['A2-4']).state === 'normalized' &&
      matchSubmittedGroup('A2.4', ['A2 4']).state === 'normalized'
  );
  check(
    'Mixed capitalization resolves (A2b / a2B / A2B)',
    matchSubmittedGroup('A2b', ['A2B']).state === 'normalized' &&
      matchSubmittedGroup('a2B', ['A2B']).state === 'normalized'
  );
  check(
    'Different numeric identifiers remain distinct',
    matchSubmittedGroup('A2-5', ['A2-4']).state === 'unmatched' &&
      matchSubmittedGroup('A2 4', ['A2-5']).state === 'unmatched' &&
      matchSubmittedGroup('A2 26', ['A2']).state === 'unmatched' &&
      matchSubmittedGroup('A2-26', ['A2-26']).state === 'exact'
  );
  check(
    'Explicit session labels still collapse to the group core',
    matchSubmittedGroup('A1 SEP 26', ['A1-SEPT26']).state === 'normalized' &&
      matchSubmittedGroup('A1 2026', ['A1-SEPT26']).state === 'normalized'
  );
  check(
    'Unknown groups remain unverified',
    matchSubmittedGroup('A9-Z', ['A1-A', 'A2-B']).state === 'unmatched'
  );
  check(
    'Ambiguous normalized identifiers are never auto-accepted',
    matchSubmittedGroup('A2_4', ['A2-4', 'A2.4']).state === 'ambiguous'
  );
  check(
    'Empty or malformed names are handled safely',
    matchSubmittedGroup('', ['A1-A']).state === 'missing' &&
      matchSubmittedGroup('   ', ['A1-A']).state === 'missing' &&
      matchSubmittedGroup('GROUPE', ['A1-A']).state === 'missing'
  );
  check(
    'Confusable I/1 spellings resolve against real planning groups',
    matchSubmittedGroup('BIY-sep2026', ['B1Y-SEPT26']).state === 'normalized' &&
      matchSubmittedGroup('BIY-sep2026', ['B1Y-SEPT26']).candidates[0] === 'B1Y-SEPT26' &&
      matchSubmittedGroup('AIE sept26', ['A1E-SEPT26']).candidates[0] === 'A1E-SEPT26' &&
      matchSubmittedGroup('BIF_SEPT26', ['B1F-SEPT26']).candidates[0] === 'B1F-SEPT26'
  );
  check(
    'Ambiguous confusable spellings stay flagged',
    matchSubmittedGroup('BIY', ['B1Y-SEPT26', 'B1Y-SEPT27']).state === 'ambiguous'
  );

  // §10 — group-name normalization across all levels (case / separators /
  // spacing). Submitted value is compared, never rewritten.
  const levelGroups = ['A1B', 'A2-B', 'B1C', 'B2-D'];
  check(
    'Uppercase/lowercase resolve to the same group',
    matchSubmittedGroup('a1b', levelGroups).candidates[0] === 'A1B' &&
      matchSubmittedGroup('b2-d', levelGroups).candidates[0] === 'B2-D'
  );
  check(
    'Separator variants resolve (A1-B ≡ A1B across levels)',
    matchSubmittedGroup('A1-B', levelGroups).candidates[0] === 'A1B' &&
      matchSubmittedGroup('a2 b', levelGroups).candidates[0] === 'A2-B'
  );
  check(
    'Numeric-identifier + spacing variants resolve (A1 - 1 ≡ A1-1, b1 c ≡ B1C)',
    matchSubmittedGroup('A1 - 1', ['A1-1']).candidates[0] === 'A1-1' &&
      matchSubmittedGroup('b1 c', levelGroups).candidates[0] === 'B1C'
  );
  check(
    'Distinct groups that normalize alike stay ambiguous (admin review)',
    matchSubmittedGroup('A1 1', ['A1-1', 'A1.1']).state === 'ambiguous'
  );
  // --- Session-label stripping: valid names written differently resolve ---
  const septGroups = ['A1G-SEPT26', 'A1B-SEPT26'];
  check(
    'Bare group code resolves against session-suffixed planning name',
    matchSubmittedGroup('A1G', septGroups).candidates[0] === 'A1G-SEPT26'
  );
  check(
    'Spaced variant resolves',
    matchSubmittedGroup('A1 G', septGroups).candidates[0] === 'A1G-SEPT26'
  );
  check(
    'Session-suffixed variant resolves',
    matchSubmittedGroup('A1G - SEP 26', septGroups).candidates[0] === 'A1G-SEPT26'
  );
  check(
    'Level-only input stays unresolved for review (never silently chosen)',
    matchSubmittedGroup('A1', ['A1G-SEPT26', 'A1B-SEPT26']).state === 'unmatched'
  );
  // --- A1 recognition parity: same principles as every other level ---
  const a1Pool = ['A1G-SEPT26', 'A1B-SEPT26'];
  check(
    'A1 bare code resolves like B1 codes do',
    matchSubmittedGroup('A1G', a1Pool).candidates[0] === 'A1G-SEPT26'
  );
  check(
    'A1 spaced variant resolves',
    matchSubmittedGroup('A1 G', a1Pool).candidates[0] === 'A1G-SEPT26'
  );
  check(
    'A1 underscore variant resolves',
    matchSubmittedGroup('A1G_SEPT26', a1Pool).candidates[0] === 'A1G-SEPT26'
  );
  check(
    'A1 lowercase session suffix resolves',
    matchSubmittedGroup('a1g - sept 26', a1Pool).candidates[0] === 'A1G-SEPT26'
  );
  check(
    'A1 sublevel-only input stays reviewable (ambiguous group, not level)',
    matchSubmittedGroup('A1.1', a1Pool).state === 'unmatched'
  );
  for (const [submitted, pool, want] of [
    ['A2A', ['A2A-SEPT26', 'A2B-SEPT26'], 'A2A-SEPT26'],
    ['B1G - SEP 26', ['B1G-SEPT26', 'B1H-SEPT26'], 'B1G-SEPT26'],
    ['B2 A', ['B2A-SEPT26', 'B2B-SEPT26'], 'B2A-SEPT26'],
  ] as Array<[string, string[], string]>) {
    check(
      `${submitted} resolves uniformly across levels`,
      matchSubmittedGroup(submitted, pool).candidates[0] === want
    );
  }
  check(
    'Short level codes are never mutilated by stripping',
    stripSessionLabel(normalizeGroupName('A2')) === 'A2'
  );

  // --- Group ordering: start date, never hardcoded names ---
  check(
    'Groups order by earliest lesson date, dateless last',
    JSON.stringify(
      distinctGroups([
        slot({ id: 'g1', groupName: 'Zulu', date: '2026-10-01' }),
        slot({ id: 'g2', groupName: 'Alpha', date: '2026-09-01' }),
        slot({ id: 'g3', groupName: 'NoDate', date: '' }),
      ])
    ) === JSON.stringify(['Alpha', 'Zulu', 'NoDate'])
  );

  // --- Legacy fabrication repair: full signature only, audited ---
  const fabricated = req({
    id: 'REQ-OLD',
    regularTeacherId: 't-weber',
    regularTeacherName: 'Herr Lukas Weber',
    regularSchedule: 'Mardi & Jeudi 18:00 - 20:00',
    regularGroupId: 'GRP-A2-SOIR',
    level: 'A2',
    status: 'APPROVED',
  });
  check(
    'Full fabrication signature detected',
    isFabricatedImportRecord(fabricated) === true
  );
  check(
    'Partial match (group only) is never flagged',
    isFabricatedImportRecord(req({ regularGroupId: 'GRP-A2-SOIR', level: 'A2' })) === false
  );
  const repaired = repairFabricatedImportFields([fabricated, req({ id: 'REQ-OK' })]);
  const repairedRec = repaired.requests.find((r) => r.id === 'REQ-OLD')!;
  check(
    'Repair clears fabricated fields, preserves decisions',
    repaired.repairedCount === 1 &&
      repairedRec.regularGroupId === '' &&
      repairedRec.regularTeacherName === '' &&
      repairedRec.regularSchedule === '' &&
      repairedRec.status === 'APPROVED' &&
      repairedRec.auditLog.some((a) => a.action === 'REPAIR_FABRICATED_DEFAULTS')
  );
  check(
    'Clean records pass through untouched',
    repaired.requests.find((r) => r.id === 'REQ-OK')!.auditLog.length === 0
  );

  // --- Shared level compatibility: identical for every level ---
  check(
    'Space/case variants interoperate (A 1 ≡ A1 ≡ A1.1)',
    levelsCompatible('A 1', 'A1') === true &&
      levelsCompatible('a1', 'A1.1') === true &&
      levelsCompatible('A1.1', 'A1.2') === false &&
      levelsCompatible('A1', 'B1') === false
  );
  check(
    'Empty levels never match anything',
    levelsCompatible('', 'A1') === false && levelsCompatible('A1', '') === false
  );

  // --- Canonical level filter: four options cover all sublevels ---
  check(
    'A1 matches base and sublevels, never siblings',
    matchesLevelFilter('A1', 'A1') === true &&
      matchesLevelFilter('A1.1', 'A1') === true &&
      matchesLevelFilter('A1.2', 'A1') === true &&
      matchesLevelFilter('A2', 'A1') === false &&
      matchesLevelFilter('B1.1', 'A1') === false
  );
  check(
    'ALL passes everything, empty level never matches a filter',
    matchesLevelFilter('B2.2', 'ALL') === true && matchesLevelFilter('', 'B2') === false
  );

  // --- Original source-row numbering: stable, never positional ---
  check(
    'Explicit source number wins over any ID parsing',
    sourceRowNumberOf({ id: 'REQ-SEPT-0042', sourceRowNumber: 247 }) === 247
  );
  check(
    'Row-based stable IDs yield their source number',
    sourceRowNumberOf({ id: 'REQ-SEPT-0042' }) === 42 &&
      sourceRowNumberOf({ id: 'REQ-TST-0002' }) === 2 &&
      displaySourceNumber({ id: 'REQ-TST-0002' }) === '2'
  );
  check(
    'Non-row IDs display honestly instead of inventing a number',
    sourceRowNumberOf({ id: 'REQ-LEGACY-XYZ' }) === null &&
      displaySourceNumber({ id: 'REQ-LEGACY-XYZ' }) === '—' &&
      displaySourceNumber({ id: '' }) === '—'
  );
  check(
    'Position in a sorted list never leaks into the source number',
    displaySourceNumber({ id: 'REQ-SEPT-0247', sourceRowNumber: 247 }) === '247'
  );

  // --- Source-field refresh: old requests import exactly like new ones ---
  const stale = req({
    id: 'REQ-OLD-1',
    status: 'NEW',
    sourceStatus: 'untreated',
    regularGroupId: '',
    submittedGroup: '',
    studentPhone: '',
    missedLessonTitle: 'Lektion 1',
    auditLog: [],
  });
  const refreshed = reconcileImport(
    [stale],
    [{ ...stale, regularGroupId: 'A1G-SEPT26', submittedGroup: 'A1G Sept26', studentPhone: '0555111111' }],
    []
  );
  const backfilled = refreshed.nextRequests.find((r) => r.id === 'REQ-OLD-1')!;
  check(
    'Missing group backfilled from the sheet on re-import',
    refreshed.refreshedCount === 1 &&
      backfilled.regularGroupId === 'A1G-SEPT26' &&
      backfilled.submittedGroup === 'A1G Sept26' &&
      backfilled.studentPhone === '0555111111'
  );
  check(
    'Refresh preserves workflow state and appends an audit entry',
    backfilled.status === 'NEW' &&
      refreshed.nextExceptions.length === 0 &&
      backfilled.auditLog.some((a) => a.action === 'SOURCE_REFRESH')
  );
  const keptBlank = reconcileImport(
    [req({ id: 'REQ-OLD-2', studentPhone: '0555000000', regularGroupId: 'KEEP-ME', auditLog: [] })],
    [{ ...req({ id: 'REQ-OLD-2', studentPhone: '', regularGroupId: '', auditLog: [] }) }],
    []
  );
  const keptBlankRec = keptBlank.nextRequests.find((r) => r.id === 'REQ-OLD-2')!;
  check(
    'Empty sheet cells never blank stored values',
    keptBlank.refreshedCount === 0 &&
      keptBlank.unchangedCount === 1 &&
      keptBlankRec.studentPhone === '0555000000' &&
      keptBlankRec.regularGroupId === 'KEEP-ME'
  );
  const colorOnly = reconcileImport(
    [req({ id: 'REQ-OLD-3', sourceStatus: 'untreated', auditLog: [] })],
    [{ ...req({ id: 'REQ-OLD-3', sourceStatus: 'rejected', auditLog: [] }) }],
    []
  );
  check(
    'Color-only change is ignored cleanly without conflict or audit spam',
    colorOnly.conflictCount === 0 &&
      colorOnly.refreshedCount === 0 &&
      colorOnly.unchangedCount === 1 &&
      colorOnly.nextRequests.find((r) => r.id === 'REQ-OLD-3')!.sourceStatus === 'untreated' &&
      colorOnly.nextRequests.find((r) => r.id === 'REQ-OLD-3')!.auditLog.length === 0
  );
  const numbered = reconcileImport(
    [req({ id: 'REQ-N-247', sourceRowNumber: 247, regularGroupId: '', auditLog: [] })],
    [{ ...req({ id: 'REQ-N-247', auditLog: [] }), regularGroupId: 'A1G', sourceRowNumber: undefined }],
    []
  );
  const numberedRec = numbered.nextRequests.find((r) => r.id === 'REQ-N-247')!;
  check(
    'Re-import refreshes fields but never renumbers the source row',
    numberedRec.regularGroupId === 'A1G' && numberedRec.sourceRowNumber === 247
  );

  // --- Stable-key merge: same submission under a changed ID never duplicates ---
  const shiftedIds = reconcileImport(
    [req({ id: 'REQ-OLD-9', studentName: 'Same Student', submittedAtRaw: '06/10/2026 08:00:00', missedDate: '2026-10-06', missedLessonTitle: 'Lektion 4', status: 'NEW', sourceStatus: 'untreated', auditLog: [] })],
    [{ ...req({ id: 'REQ-NEW-9', studentName: 'Same Student', submittedAtRaw: '06/10/2026 08:00:00', missedDate: '2026-10-06', missedLessonTitle: 'Lektion 4', status: 'NEW', sourceStatus: 'untreated', auditLog: [] }) }],
    []
  );
  check(
    'Row-shifted re-import merges by submission key instead of duplicating',
    shiftedIds.freshCount === 0 &&
      shiftedIds.nextRequests.length === 1 &&
      shiftedIds.nextRequests[0].id === 'REQ-OLD-9'
  );
  const editedIdentity = reconcileImport(
    [req({ id: 'REQ-OLD-8', studentName: 'Student A', submittedAtRaw: '06/10/2026 08:00:00', auditLog: [] })],
    [{ ...req({ id: 'REQ-NEW-8', studentName: 'Student B', submittedAtRaw: '06/10/2026 08:00:00', auditLog: [] }) }],
    []
  );
  check(
    'Same-stamp conflicting identity flags review instead of duplicating or overwriting',
    editedIdentity.freshCount === 0 &&
      editedIdentity.nextRequests.length === 1 &&
      editedIdentity.nextRequests[0].studentName === 'Student A' &&
      editedIdentity.nextExceptions.length === 1
  );
  const staleSuggestion = reconcileImport(
    [
      req({
        id: 'REQ-OLD-4',
        regularGroupId: 'OLD-GROUP',
        auditLog: [],
        groupMatchSuggestion: { candidate: 'OLD-GROUP', confidence: 1, explanation: 'x', suggestedAt: 't', source: 'deterministic' },
      }),
    ],
    [{ ...req({ id: 'REQ-OLD-4', regularGroupId: 'NEW-GROUP', auditLog: [] }) }],
    []
  );
  check(
    'Group change drops the stale group suggestion (submitted text preserved)',
    staleSuggestion.nextRequests.find((r) => r.id === 'REQ-OLD-4')!.groupMatchSuggestion === undefined
  );

  // --- Legacy sync-merge duplicate repair (exact copies only) ---
  const exactA = req({ id: 'REQ-DUP-1', auditLog: [] });
  const duplicate = collapseExactDuplicateIds([exactA, { ...exactA }, exactA]);
  check(
    'Exact same-ID duplicates collapse to one record',
    duplicate.collapsedCount === 2 && duplicate.requests.length === 1
  );
  const divergent = collapseExactDuplicateIds([
    exactA,
    { ...exactA, status: 'CONFIRMED' as const },
  ]);
  check(
    'Divergent same-ID records are preserved for review (never deleted)',
    divergent.collapsedCount === 0 && divergent.requests.length === 2
  );
  const multiRefresh = reconcileImport(
    [
      req({
        id: 'REQ-DATES',
        missedDate: '2026-09-06',
        missedDates: ['2026-09-06'],
        missedDateRaw: '6 septembre 2026',
        auditLog: [],
      }),
    ],
    [
      {
        ...req({
          id: 'REQ-DATES',
          missedDate: '2026-09-06',
          missedDates: ['2026-09-06', '2026-09-13'],
          missedDateRaw: '6 septembre 2026, 13 septembre 2026',
          auditLog: [],
        }),
      },
    ],
    []
  );
  check(
    'Re-import refreshes the full requested-date list',
    multiRefresh.nextRequests.find((r) => r.id === 'REQ-DATES')?.missedDates?.join(',') ===
      '2026-09-06,2026-09-13'
  );

  // --- Targeted correction of the historical auto-release ---
  const released = req({
    id: 'REQ-RELEASED-1',
    status: 'READY_FOR_REVIEW',
    sourceStatus: 'untreated',
    availabilityStatus: 'NOT_CHECKED',
    zoomStatus: 'MISSING',
    auditLog: [
      {
        id: 'aud-release-1',
        timestamp: '01/01/2026',
        action: 'RELEASE_AUTO_REJECT',
        performedBy: 'Pipeline ODAK',
        details: 'historical',
      },
    ],
  });
  const restored = restoreAutoReleasedRejections([released]);
  check(
    'Auto-released red imports return to rejected with an audit entry',
    restored.restoredCount === 1 &&
      restored.requests[0].status === 'CANCELLED' &&
      restored.requests[0].sourceStatus === 'rejected' &&
      restored.requests[0].auditLog?.[0].action === 'RESTORE_AUTO_REJECT'
  );
  const laterDecision = restoreAutoReleasedRejections([
    {
      ...released,
      auditLog: [
        { id: 'aud-later', timestamp: '02/01/2026', action: 'TREATMENT_STATUS', performedBy: 'Admin', details: '' },
        ...(released.auditLog || []),
      ],
    },
  ]);
  check(
    'A later manual treatment decision is never overwritten',
    laterDecision.restoredCount === 0 && laterDecision.requests[0].status === 'READY_FOR_REVIEW'
  );
  const unknownStatus = categorizeRequest(
    req({ id: 'REQ-UNKNOWN', status: 'BROKEN' as MakeUpRequest['status'], sourceStatus: 'mystery' as never })
  );
  check('Unknown persisted statuses surface as needs review', unknownStatus === 'NEEDS_REVIEW');

  // --- Level-aware group matching (§1.2: letter-only input uses student level) ---
  const a2Groups = ['A2-F', 'A2-G', 'A2-3', 'A2A-SEPT26'];
  const b1Groups = ['B1-I', 'B1-H', 'B1C-SEPT26'];
  const mixedLevels = [...a2Groups, ...b1Groups];

  check(
    'Bare letter F matches A2-F with level A2',
    matchSubmittedGroupWithLevel('F', 'A2', a2Groups).state === 'normalized' &&
      matchSubmittedGroupWithLevel('F', 'A2', a2Groups).candidates[0] === 'A2-F'
  );
  check(
    'Lowercase bare letter f matches A2-F with level A2',
    matchSubmittedGroupWithLevel('f', 'A2', a2Groups).state === 'normalized' &&
      matchSubmittedGroupWithLevel('f', 'A2', a2Groups).candidates[0] === 'A2-F'
  );
  check(
    'Bare letter I matches B1-I with level B1',
    matchSubmittedGroupWithLevel('I', 'B1', b1Groups).state === 'normalized' &&
      matchSubmittedGroupWithLevel('I', 'B1', b1Groups).candidates[0] === 'B1-I'
  );
  check(
    'Level-prefixed B1I matches B1-I with level B1',
    matchSubmittedGroupWithLevel('B1I', 'B1', b1Groups).state === 'normalized' &&
      matchSubmittedGroupWithLevel('B1I', 'B1', b1Groups).candidates[0] === 'B1-I'
  );
  check(
    'Pipe B1| interpreted as B1-I when unambiguous',
    matchSubmittedGroupWithLevel('B1|', 'B1', b1Groups).state === 'normalized' &&
      matchSubmittedGroupWithLevel('B1|', 'B1', b1Groups).candidates[0] === 'B1-I'
  );
  check(
    'Pipe with session suffix B1|-SEPT26 resolves',
    matchSubmittedGroupWithLevel('B1|-SEPT26', 'B1', b1Groups).state === 'normalized' &&
      matchSubmittedGroupWithLevel('B1|-SEPT26', 'B1', b1Groups).candidates[0] === 'B1-I'
  );
  check(
    'Bare letter without level stays unresolved (no level context)',
    matchSubmittedGroupWithLevel('F', undefined, a2Groups).state !== 'normalized'
  );
  check(
    'Empty level string falls back to direct match only',
    matchSubmittedGroupWithLevel('F', '', a2Groups).state !== 'normalized'
  );
  check(
    'Bare letter with level resolves to the lettered group',
    matchSubmittedGroupWithLevel('A', 'A1', ['A1-A', 'A1-B']).state === 'normalized' &&
      matchSubmittedGroupWithLevel('A', 'A1', ['A1-A', 'A1-B']).candidates[0] === 'A1-A'
  );
  check(
    'Direct match still works with level context',
    matchSubmittedGroupWithLevel('A2-3', 'A2', a2Groups).state === 'exact' &&
      matchSubmittedGroupWithLevel('A2-3', 'A2', a2Groups).candidates[0] === 'A2-3'
  );
  check(
    'Separator variants with level context resolve',
    matchSubmittedGroupWithLevel('a2_3', 'A2', a2Groups).state === 'normalized' &&
      matchSubmittedGroupWithLevel('A2.3', 'A2', a2Groups).state === 'normalized' &&
      matchSubmittedGroupWithLevel('A2 3', 'A2', a2Groups).state === 'normalized'
  );
  check(
    'Session-suffixed variant with level resolves',
    matchSubmittedGroupWithLevel('A2A-SEPT26', 'A2', mixedLevels).state === 'exact' &&
      matchSubmittedGroupWithLevel('A2A-SEPT26', 'A2', mixedLevels).candidates[0] === 'A2A-SEPT26'
  );
  check(
    'Unknown group with level stays unmatched (never invented)',
    matchSubmittedGroupWithLevel('ZZZ', 'A2', a2Groups).state === 'unmatched'
  );
  check(
    'Empty submitted group with level is missing',
    matchSubmittedGroupWithLevel('', 'A2', a2Groups).state === 'missing'
  );
  check(
    'Bare letter matches across mixed-level pool when unambiguous',
    matchSubmittedGroupWithLevel('F', 'A2', mixedLevels).state === 'normalized' &&
      matchSubmittedGroupWithLevel('F', 'A2', mixedLevels).candidates[0] === 'A2-F'
  );
  check(
    'Bare letter uses the known level even when the letter exists elsewhere',
    matchSubmittedGroupWithLevel('F', 'A2', [...a2Groups, 'B1-F']).state === 'normalized' &&
      matchSubmittedGroupWithLevel('F', 'A2', [...a2Groups, 'B1-F']).candidates[0] === 'A2-F'
  );

  // --- Créneaux: treatment date comes from the actual decision audit trail ---
  const auditReq = (auditLog: MakeUpRequest['auditLog']) => ({ auditLog });
  check(
    'Treatment date prefers the machine-readable atISO field',
    requestTreatmentDate(
      auditReq([
        {
          id: 'aud-1',
          timestamp: '10/23/2026, 4:05:00 PM',
          atISO: '2026-10-23T16:05:00.000Z',
          action: 'TREATMENT_DECISION',
          performedBy: 'admin',
          details: '',
        },
      ])
    ) === '2026-10-23'
  );
  check(
    'Treatment date ignores the missed lesson date',
    requestTreatmentDate(
      auditReq([
        {
          id: 'aud-2',
          timestamp: '2026-10-01 09:00:00',
          action: 'SOURCE_REFRESH',
          performedBy: 'admin',
          details: '',
        },
      ])
    ) === null
  );
  check(
    'Treatment date is null without any decision audit entry',
    requestTreatmentDate(auditReq([])) === null
  );
  check(
    'Legacy locale timestamp (day-first) parses to the decision date',
    auditTimestampToISODate('23/10/2026 16:05:00') === '2026-10-23'
  );
  check(
    'Legacy ISO display timestamp parses directly',
    auditTimestampToISODate('2026-10-23T16:05:00.000Z') === '2026-10-23'
  );
  check(
    'Unparseable audit timestamp yields no invented date',
    auditTimestampToISODate('not a date') === null
  );

  // --- Dynamic group parser & Planning-aware resolution -----------------------
  const parsedA1A = parseGroupCode('A1A/DEC26', 'A1');
  check(
    'parseGroupCode extracts level, identifier, and session dynamically for A1A/DEC26',
    parsedA1A.level === 'A1' && parsedA1A.groupIdentifier === 'A' && parsedA1A.sessionCode === 'DEC26' && parsedA1A.explicitLevel
  );
  const parsedDynamic = parseGroupCode('B1Z/DEC26', 'B1');
  check(
    'parseGroupCode handles arbitrary group letters beyond A-K (B1Z/DEC26)',
    parsedDynamic.level === 'B1' && parsedDynamic.groupIdentifier === 'Z' && parsedDynamic.sessionCode === 'DEC26'
  );
  const parsedNum = parseGroupCode('A2-12 SEPT26', 'A2');
  check(
    'parseGroupCode handles multi-digit group identifiers (A2-12 SEPT26)',
    parsedNum.level === 'A2' && parsedNum.groupIdentifier === '12' && parsedNum.sessionCode === 'SEPT26'
  );
  check(
    'sessionCodeMatches compares month and year dynamically',
    sessionCodeMatches('DEC26', { shortCode: 'DEC26' }) === true &&
      sessionCodeMatches('december 2026', { shortCode: 'DEC26' }) === true &&
      sessionCodeMatches('DEC26', { shortCode: 'SEPT26' }) === false
  );

  const decSession = { id: 'sess-dec', shortCode: 'DEC26', name: 'Décembre 2026' };
  const decTimetable = [
    { groupName: 'A1A-DEC26', level: 'A1.1', date: '2026-12-10' },
    { groupName: 'A1B', level: 'A1.2', date: '2026-12-11' },
    { groupName: 'C', level: 'A1.1', date: '2026-12-12' },
    { groupName: 'B1D', level: 'B1.1', date: '2026-12-12' },
    { groupName: 'B2-G', level: 'B2.1', date: '2026-12-13' },
    { groupName: 'B1Z', level: 'B1.2', date: '2026-12-14' },
    { groupName: 'A2-12', level: 'A2.1', date: '2026-12-15' },
    { groupName: 'A2-A', level: 'A2.1', date: '2026-12-15' },
  ];

  check(
    'A1A/DEC26 resolves to A1A-DEC26 against DEC26 planning',
    resolveGroupAgainstPlanning({ submittedGroup: 'A1A/DEC26', level: 'A1.1' }, decTimetable, decSession).candidates[0] === 'A1A-DEC26'
  );
  check(
    'A1B/DEC26 resolves to A1B against DEC26 planning',
    resolveGroupAgainstPlanning({ submittedGroup: 'A1B/DEC26', level: 'A1.2' }, decTimetable, decSession).candidates[0] === 'A1B'
  );
  check(
    'A1C/DEC26 resolves to short Planning group C at compatible level A1',
    resolveGroupAgainstPlanning({ submittedGroup: 'A1C/DEC26', level: 'A1.1' }, decTimetable, decSession).candidates[0] === 'C'
  );
  check(
    'B1D/DEC26 resolves to B1D',
    resolveGroupAgainstPlanning({ submittedGroup: 'B1D/DEC26', level: 'B1.1' }, decTimetable, decSession).candidates[0] === 'B1D'
  );
  check(
    'B2G/DEC26 resolves to B2-G',
    resolveGroupAgainstPlanning({ submittedGroup: 'B2G/DEC26', level: 'B2.1' }, decTimetable, decSession).candidates[0] === 'B2-G'
  );
  check(
    'Separator forms (A1 A, A1-A, A1 / A) resolve dynamically to A1A-DEC26',
    ['A1 A', 'A1-A', 'A1 / A'].every(
      (input) => resolveGroupAgainstPlanning({ submittedGroup: input, level: 'A1' }, decTimetable, decSession).candidates[0] === 'A1A-DEC26'
    )
  );
  check(
    'Dynamic group outside A-K (B1Z/DEC26) and numeric group (A2-12) resolve',
    resolveGroupAgainstPlanning({ submittedGroup: 'B1Z/DEC26', level: 'B1' }, decTimetable, decSession).candidates[0] === 'B1Z' &&
      resolveGroupAgainstPlanning({ submittedGroup: 'A2-12', level: 'A2' }, decTimetable, decSession).candidates[0] === 'A2-12'
  );
  check(
    'Cross-session mismatch (DEC26 group in SEPT26 session) stays unmatched for manual review',
    resolveGroupAgainstPlanning(
      { submittedGroup: 'A1A/DEC26', level: 'A1.1' },
      decTimetable,
      { id: 'sess-sept', shortCode: 'SEPT26', name: 'Septembre 2026' }
    ).state === 'unmatched'
  );
  check(
    'Cross-level mismatch (A1A/DEC26 on B1 request) stays unmatched for manual review',
    resolveGroupAgainstPlanning({ submittedGroup: 'A1A/DEC26', level: 'B1' }, decTimetable, decSession).state === 'unmatched'
  );
  check(
    'Unknown group A1Q/DEC26 stays unmatched (never misassigned or invented)',
    resolveGroupAgainstPlanning({ submittedGroup: 'A1Q/DEC26', level: 'A1' }, decTimetable, decSession).state === 'unmatched'
  );
  check(
    'Persisted admin groupCorrection overrides noisy submitted text',
    resolveGroupAgainstPlanning(
      { submittedGroup: 'typo-xxx', level: 'A1', groupCorrection: { correctedGroup: 'A1B', resolvedGroup: 'A1B' } },
      decTimetable,
      decSession
    ).candidates[0] === 'A1B'
  );

  // --- Shared {Level}{Group} display formatter ---
  check(
    'formatGroupWithLevel prefixes bare letters/numbers and avoids double-prefixing',
    formatGroupWithLevel('G', 'B2') === 'B2G' &&
      formatGroupWithLevel('A', 'A1.1') === 'A1A' &&
      formatGroupWithLevel('Groupe C', 'A2') === 'A2C' &&
      formatGroupWithLevel('B2G', 'B2') === 'B2G' &&
      formatGroupWithLevel('B1D-DEC26', 'B1') === 'B1D-DEC26' &&
      formatGroupWithLevel('', 'A1') === ''
  );

  // --- Session filter storage persistence across navigation ---
  const prevWin = (globalThis as any).window;
  const mem = new Map<string, string>();
  (globalThis as any).window = {
    sessionStorage: {
      getItem: (k: string) => (mem.has(k) ? mem.get(k)! : null),
      setItem: (k: string, v: string) => {
        mem.set(k, v);
      },
      removeItem: (k: string) => {
        mem.delete(k);
      },
    },
  };
  try {
    writeSessionFilters(FILTER_STORAGE_KEYS.dashboard, {
      sessionId: 'sess-a',
      levelFilter: 'B1',
      teacherFilter: 'Herr Sami',
    });
    const sameSess = readSessionFilters<{ levelFilter?: string; teacherFilter?: string }>(
      FILTER_STORAGE_KEYS.dashboard,
      'sess-a'
    );
    const otherSess = readSessionFilters<{ levelFilter?: string }>(
      FILTER_STORAGE_KEYS.dashboard,
      'sess-b'
    );
    clearSessionFilters(FILTER_STORAGE_KEYS.dashboard);
    const afterClear = readSessionFilters(FILTER_STORAGE_KEYS.dashboard, 'sess-a');
    check(
      'sessionFilterStorage persists within the same session, rejects mismatched sessions, and clears cleanly',
      sameSess?.levelFilter === 'B1' &&
        sameSess?.teacherFilter === 'Herr Sami' &&
        otherSess === null &&
        afterClear === null
    );
  } finally {
    if (prevWin === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = prevWin;
  }

  // --- Exact deterministic search across Timetable & Requests (Courmonkey) ---
  const searchPool: TimetableSlot[] = [
    slot({ id: 'l5', lessonTitle: 'Lektion 5 : Alltag', lessonNumber: 5 }),
    slot({ id: 'l6', lessonTitle: 'Lektion 6 : Freizeit', lessonNumber: 6 }),
    slot({ id: 'l7', lessonTitle: 'Lektion 7 : Arbeit', lessonNumber: 7 }),
    slot({ id: 'l16', lessonTitle: 'Lektion 16 : Zukunft', lessonNumber: 16 }),
    slot({ id: 'l60', lessonTitle: 'Lektion 60 : Examen', lessonNumber: 60 }),
  ];
  for (const q of ['lektion6', 'lektion 6', 'LEKTION 6']) {
    const matchedIds = filterPlanningLessons(searchPool, { schoolSessionId: 'sess-sept-2026', query: q }).map((s) => s.id);
    check(
      `Timetable exact search "${q}" matches strictly Lektion 6 and rejects 5/7/16/60`,
      matchedIds.length === 1 && matchedIds[0] === 'l6' && lessonMatchesQuery(searchPool[1], q) && !lessonMatchesQuery(searchPool[3], q) && !lessonMatchesQuery(searchPool[4], q)
    );
  }
  const reqSearchPool = [
    req({ id: 'R-L5', missedLessonTitle: 'Lektion 5' }),
    req({ id: 'R-L6', missedLessonTitle: 'Lektion 6 : Freizeit' }),
    req({ id: 'R-L16', missedLessonTitle: 'Lektion 16' }),
    req({ id: 'R-L60', missedLessonTitle: 'Lektion 60' }),
  ];
  check(
    'Requests exact search matches strictly Lektion 6 and rejects 5/16/60',
    reqSearchPool.filter((r) => requestMatchesSearchQuery(r, 'lektion6')).map((r) => r.id).join(',') === 'R-L6' &&
      reqSearchPool.filter((r) => requestMatchesSearchQuery(r, 'LEKTION 6')).map((r) => r.id).join(',') === 'R-L6'
  );

  // --- PARTIALLY_TREATED & FAILED requests categorize as NEEDS_REVIEW ---
  check(
    'categorizeRequest keeps PARTIALLY_TREATED & FAILED under NEEDS_REVIEW even with stale dates/flags',
    categorizeRequest(
      req({
        status: 'APPROVED',
        scheduledDate: '2026-10-20',
        aiTreatmentState: {
          status: 'PARTIALLY_TREATED',
          totalMissedCount: 6,
          assignedCount: 4,
          unresolvedCount: 2,
          retryable: true,
          summary: 'Partial test',
        },
      }),
      [],
      '2026-10-12'
    ) === 'NEEDS_REVIEW' &&
      categorizeRequest(
        req({
          status: 'NEW',
          scheduledDate: '2026-10-20',
          aiTreatmentState: {
            status: 'FAILED',
            totalMissedCount: 2,
            assignedCount: 0,
            unresolvedCount: 2,
            retryable: true,
            summary: 'Failed test',
          },
        }),
        [],
        '2026-10-12'
      ) === 'NEEDS_REVIEW'
  );

  // --- Strict Level-to-Group Dropdown Filtering (A1/A2/B1/B2 never mix) ---
  const strictMix: TimetableSlot[] = [
    slot({ id: 'm-a1', schoolSessionId: 'sess-dec', groupName: 'A1A', level: 'A1.1', teacherName: 'Prof. A1', date: '2026-12-01' }),
    slot({ id: 'm-a2', schoolSessionId: 'sess-dec', groupName: 'A2B', level: 'A2.1', teacherName: 'Prof. A2', date: '2026-12-02' }),
    slot({ id: 'm-b1k', schoolSessionId: 'sess-dec', groupName: 'B1K', level: 'B1.1', teacherName: 'Prof. Karim', date: '2026-12-03' }),
    slot({ id: 'm-b1l', schoolSessionId: 'sess-dec', groupName: 'L', level: 'B1.2', teacherName: 'Prof. Lina', date: '2026-12-04' }),
    slot({ id: 'm-bad', schoolSessionId: 'sess-dec', groupName: 'A2Z', level: 'B1.1', teacherName: 'Prof. Mix', date: '2026-12-05' }),
    slot({ id: 'm-b2g', schoolSessionId: 'sess-dec', groupName: 'B2G', level: 'B2.1', teacherName: 'Prof. B2', date: '2026-12-06' }),
  ];
  const groupsAll = distinctGroupsForLevel(strictMix, 'ALL');
  const groupsA1 = distinctGroupsForLevel(strictMix, 'A1');
  const groupsA2 = distinctGroupsForLevel(strictMix, 'A2');
  const groupsB1 = distinctGroupsForLevel(strictMix, 'B1');
  const groupsB2 = distinctGroupsForLevel(strictMix, 'B2');
  const teachersB1 = distinctTeachersForLevel(strictMix, 'B1');

  check(
    'distinctGroupsForLevel filters strictly per level (no cross-level leakage into B1/A1/A2/B2)',
    groupsAll.length === 6 &&
      JSON.stringify(groupsA1) === JSON.stringify(['A1A']) &&
      JSON.stringify(groupsA2) === JSON.stringify(['A2B']) &&
      JSON.stringify(groupsB1) === JSON.stringify(['B1K', 'L']) &&
      JSON.stringify(groupsB2) === JSON.stringify(['B2G']) &&
      !groupsB1.includes('A2B') &&
      !groupsB1.includes('B2G') &&
      !groupsB1.includes('A2Z') &&
      JSON.stringify(teachersB1) === JSON.stringify(['Prof. Karim', 'Prof. Lina']) &&
      !slotBelongsToSelectedLevel({ groupName: 'A2Z', level: 'B1' }, 'B1') &&
      slotBelongsToSelectedLevel({ groupName: 'L', level: 'B1.2' }, 'B1') &&
      filterPlanningLessons(strictMix, { schoolSessionId: 'sess-dec', level: 'B1' }).every(
        (s) => s.groupName === 'B1K' || s.groupName === 'L'
      )
  );
  check(
    'lessonMatchesQuery resolves formatted {Level}{Group} tokens like B1L for unprefixed group L',
    lessonMatchesQuery(strictMix[3], 'B1L') &&
      lessonMatchesQuery(strictMix[2], 'B1K') &&
      !lessonMatchesQuery(strictMix[1], 'B1K')
  );

  return { passed, failed, logs };
}
