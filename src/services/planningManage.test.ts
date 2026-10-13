/**
 * @file planningManage.test.ts
 * Regression tests for planning search, filters, validation, transactional
 * updates, shared-reference independence, and import reconciliation.
 */
import {
  applyLessonUpdateToState,
  categorizeRequest,
  countManualEdits,
  distinctGroups,
  distinctTeachers,
  explainNeedsReview,
  filterPlanningLessons,
  findLikelyDuplicate,
  isAwaitingTreatment,
  isChangedLesson,
  lessonIdentityKey,
  LessonUpdateError,
  mergePlanningLessons,
  reconcileImport,
  replacePlanningLessons,
  resolveTeachers,
  validateLessonPatch,
  validateManualRequest,
} from './planningManage.ts';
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

  // --- "À traiter" = uncolored source rows only (never yellow) ---
  check('Uncolored NEW row awaits treatment', isAwaitingTreatment(req({ status: 'NEW', sourceStatus: 'untreated' })) === true);
  check('Legacy row without source color still awaits treatment', isAwaitingTreatment(req({ status: 'READY_FOR_REVIEW' })) === true);
  check('Yellow row never awaits treatment, even with NEW status', isAwaitingTreatment(req({ status: 'NEW', sourceStatus: 'planned_other_day' })) === false);
  check('Green row never awaits treatment', isAwaitingTreatment(req({ status: 'READY_FOR_REVIEW', sourceStatus: 'planned_today' })) === false);
  check('Red row never awaits treatment', isAwaitingTreatment(req({ status: 'NEW', sourceStatus: 'rejected' })) === false);
  check('Ambiguous color never awaits treatment (goes to review)', isAwaitingTreatment(req({ status: 'NEW', sourceStatus: 'needs_review' })) === false);

  // --- Single teacher source: records + Planning names, nothing invented ---
  const recs = [
    { id: 't-1', fullName: 'Dr. Aymen', email: 'a@odak.dz', levels: ['A1'], activeSessions: ['sess-sept-2026'] },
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
  // Source color change vs ORM decision: preserved + conflict flagged.
  const conflicted = reconcileImport(
    stored,
    [{ ...stored[1], sourceStatus: 'rejected' }],
    []
  );
  const kept = conflicted.nextRequests.find((r) => r.id === 'REQ-B')!;
  check(
    'Color conflict preserves ORM status, slot, and session',
    conflicted.conflictCount === 1 &&
      kept.status === 'APPROVED' &&
      kept.confirmedSlotId === 'slot-1' &&
      kept.schoolSessionId === 'sess-sept-2026' &&
      kept.sourceStatus === 'rejected'
  );
  check(
    'Color conflict opens one reviewable exception',
    conflicted.nextExceptions.length === 1 &&
      conflicted.nextExceptions[0].type === 'SOURCE_CONFLICT' &&
      conflicted.nextExceptions[0].resolved === false &&
      conflicted.nextExceptions[0].requestId === 'REQ-B'
  );
  // Repeat conflict does not duplicate the open exception.
  const again = reconcileImport(
    conflicted.nextRequests,
    [{ ...stored[1], sourceStatus: 'rejected' }],
    conflicted.nextExceptions
  );
  check(
    'Repeated conflict never duplicates the open exception',
    again.conflictCount === 0 && again.nextExceptions.length === 1
  );
  // Fresh rows still import alongside conflicts.
  const mixed = reconcileImport(
    stored,
    [{ ...stored[1], sourceStatus: 'rejected' }, req({ id: 'REQ-NEW', status: 'READY_FOR_REVIEW' })],
    []
  );
  check(
    'Fresh rows import while conflicts flag separately',
    mixed.freshCount === 1 && mixed.conflictCount === 1 && mixed.nextRequests.length === 4
  );

  // --- Manual request validation: reject, never fabricate ---
  const validManual = {
    studentName: 'Amina Benali',
    level: 'A1.2',
    missedLessonTitle: 'Lektion 3',
    missedDate: '2026-10-05',
    schoolSessionId: 'sess-sept-2026',
  };
  check(
    'Valid manual input passes',
    validateManualRequest(validManual, ['sess-sept-2026']).length === 0
  );
  check(
    'Missing name rejected',
    validateManualRequest({ ...validManual, studentName: '  ' }, ['sess-sept-2026']).includes('name')
  );
  check(
    'Unknown level rejected, never coerced',
    validateManualRequest({ ...validManual, level: 'C3' }, ['sess-sept-2026']).includes('level')
  );
  check(
    'Missing lesson rejected',
    validateManualRequest({ ...validManual, missedLessonTitle: '' }, ['sess-sept-2026']).includes('lesson')
  );
  check(
    'Impossible date rejected (no rollover invention)',
    validateManualRequest({ ...validManual, missedDate: '2026-02-30' }, ['sess-sept-2026']).includes('date')
  );
  check(
    'Unknown session rejected',
    validateManualRequest(validManual, ['sess-autre']).includes('session')
  );

  // --- Likely-duplicate guard ---
  const dupPool = [
    req({ id: 'REQ-A', studentName: 'Amina Benali', level: 'A1.2', missedDate: '2026-10-05', schoolSessionId: 'sess-sept-2026' }),
    req({ id: 'REQ-B', studentName: 'Bilal X', level: 'B1.1', missedDate: '2026-10-05', schoolSessionId: 'sess-sept-2026' }),
  ];
  check(
    'Same student+level+date+session flags duplicate (case-insensitive)',
    findLikelyDuplicate(dupPool, { ...validManual, studentName: '  amina benali ' })?.id === 'REQ-A'
  );
  check(
    'Different student is not a duplicate',
    findLikelyDuplicate(dupPool, { ...validManual, studentName: 'Chloé Y' }) === undefined
  );
  check(
    'Different session is not a duplicate',
    findLikelyDuplicate(dupPool, { ...validManual, schoolSessionId: 'sess-autre' }) === undefined
  );

  return { passed, failed, logs };
}
