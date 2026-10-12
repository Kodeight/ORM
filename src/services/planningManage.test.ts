/**
 * @file planningManage.test.ts
 * Regression tests for planning search, filters, validation, transactional
 * updates, shared-reference independence, and import reconciliation.
 */
import {
  applyLessonUpdateToState,
  countManualEdits,
  distinctGroups,
  distinctTeachers,
  filterPlanningLessons,
  isChangedLesson,
  lessonIdentityKey,
  LessonUpdateError,
  mergePlanningLessons,
  replacePlanningLessons,
  validateLessonPatch,
} from './planningManage.ts';
import type { TimetableSlot } from '../types/index.ts';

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

  return { passed, failed, logs };
}
