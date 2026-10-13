/**
 * @file dashboardStats.test.ts
 * Dashboard analytics derive strictly from real records: session isolation,
 * level/teacher filter chain, honest zeros, and date bucketing.
 */
import {
  buildRequestSeries,
  computeDashboardStats,
  filterDashboardRequests,
  teacherOptionsForLevel,
} from './dashboardStats.ts';
import type { ExceptionItem, MakeUpRequest, MakeUpSlot, TimetableSlot } from '../types/index.ts';

export interface DashboardStatsTestSummary {
  passed: number;
  failed: number;
  logs: string[];
}

function req(over: Partial<MakeUpRequest> = {}): MakeUpRequest {
  return {
    id: 'REQ-1',
    schoolSessionId: 'sess-sept-2026',
    studentId: 'stu-1',
    studentName: 'Amina',
    studentPhone: '0555',
    level: 'A1.2',
    regularGroupId: 'GRP-A1',
    regularSchedule: 'Lun 18:00',
    regularTeacherId: 't-aymen',
    regularTeacherName: 'Dr. Aymen',
    missedLessonNumber: 1,
    missedLessonTitle: 'Lektion 1',
    missedDate: '2026-10-06',
    reason: 'Absence',
    submissionDate: '2026-10-07',
    status: 'NEW',
    priority: 'NORMAL',
    availabilityStatus: 'NOT_CHECKED',
    zoomStatus: 'MISSING',
    auditLog: [],
    ...over,
  } as MakeUpRequest;
}

export function runDashboardStatsTests(): DashboardStatsTestSummary {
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

  const requests = [
    req({ id: 'a', status: 'NEW', level: 'A1.1', regularTeacherName: 'Dr. Aymen', submissionDate: '2026-10-10' }),
    req({ id: 'b', status: 'READY_FOR_REVIEW', level: 'A2.1', regularTeacherName: 'Dr Romaissa', submissionDate: '2026-10-11' }),
    req({ id: 'c', status: 'AWAITING_STUDENT', level: 'A1.2', regularTeacherName: 'Dr. Aymen', submissionDate: '2026-10-11' }),
    req({ id: 'd', status: 'APPROVED', level: 'B1.1', regularTeacherName: 'Herr Zakaria', submissionDate: '2026-10-12' }),
    req({ id: 'e', status: 'CONFIRMED', level: 'B1.1', regularTeacherName: 'Herr Zakaria', submissionDate: '2026-10-12' }),
    req({ id: 'f', status: 'CANCELLED', level: 'A1.1', submissionDate: '2026-10-12', schoolSessionId: 'sess-autre' }),
  ];
  const exceptions = [
    { id: 'x1', schoolSessionId: 'sess-sept-2026', resolved: false },
    { id: 'x2', schoolSessionId: 'sess-sept-2026', resolved: true },
    { id: 'x3', schoolSessionId: 'sess-autre', resolved: false },
  ] as ExceptionItem[];
  const slots = [
    { id: 's1', schoolSessionId: 'sess-sept-2026', isActive: true },
    { id: 's2', schoolSessionId: 'sess-sept-2026', isActive: false },
    { id: 's3', schoolSessionId: 'sess-autre', isActive: true },
  ] as MakeUpSlot[];

  // Session isolation.
  const scoped = filterDashboardRequests(requests, { sessionId: 'sess-sept-2026' });
  check('Session isolation filters requests', scoped.length === 5 && scoped.every((r) => r.schoolSessionId === 'sess-sept-2026'));

  // Level + teacher chain.
  check(
    'Level filter narrows set',
    filterDashboardRequests(requests, { sessionId: 'sess-sept-2026', level: 'A1' }).length === 2
  );
  check(
    'Teacher filter narrows set',
    filterDashboardRequests(requests, { sessionId: 'sess-sept-2026', teacher: 'Herr Zakaria' }).length === 2
  );
  check(
    'Combined level+teacher chain',
    filterDashboardRequests(requests, { sessionId: 'sess-sept-2026', level: 'B1', teacher: 'Herr Zakaria' }).length === 2 &&
      filterDashboardRequests(requests, { sessionId: 'sess-sept-2026', level: 'A1', teacher: 'Herr Zakaria' }).length === 0
  );

  // Stats from real definitions, no invented statuses.
  const stats = computeDashboardStats(scoped, exceptions, slots, 'sess-sept-2026');
  check(
    'Stats match real statuses',
    stats.total === 5 && stats.pending === 2 && stats.awaitingStudent === 1 && stats.confirmed === 2 &&
      stats.exceptions === 1 && stats.activeSlots === 1,
    JSON.stringify(stats)
  );
  check(
    'Status breakdown is complete',
    Object.values(stats.byStatus).reduce((n, c) => n + c, 0) === 5
  );

  // Pending counts uncolored rows only — yellow rows never inflate "À traiter".
  const withYellow = [
    ...scoped,
    req({ id: 'g', status: 'NEW', sourceStatus: 'planned_other_day', schoolSessionId: 'sess-sept-2026', submissionDate: '2026-10-12' }),
    req({ id: 'h', status: 'READY_FOR_REVIEW', sourceStatus: 'planned_today', schoolSessionId: 'sess-sept-2026', submissionDate: '2026-10-12' }),
  ];
  const statsYellow = computeDashboardStats(withYellow, exceptions, slots, 'sess-sept-2026');
  check(
    'Colored rows excluded from pending even with NEW status',
    statsYellow.pending === 2 && statsYellow.total === 7,
    JSON.stringify({ pending: statsYellow.pending, total: statsYellow.total })
  );
  check(
    'Level breakdown uses supported prefixes only',
    stats.byLevel.every((e) => ['A1', 'A2', 'B1', 'B2'].includes(e.level)) &&
      stats.byLevel.find((e) => e.level === 'A1')?.count === 2
  );

  // Empty datasets stay honestly empty.
  const empty = computeDashboardStats([], [], [], 'sess-sept-2026');
  check(
    'Empty data yields honest zeros',
    empty.total === 0 && empty.pending === 0 && empty.confirmed === 0 && empty.byLevel.length === 0
  );

  // Teacher options come from planning records, deduped, level-aware.
  const timetable = [
    { schoolSessionId: 'sess-sept-2026', level: 'A1.1', teacherName: 'Dr. Aymen', groupName: 'A1-A' },
    { schoolSessionId: 'sess-sept-2026', level: 'A1.2', teacherName: 'Dr. Aymen', groupName: 'A1-B' },
    { schoolSessionId: 'sess-sept-2026', level: 'B1.1', teacherName: 'Herr Zakaria', groupName: 'B1A' },
    { schoolSessionId: 'sess-sept-2026', level: 'B1.1', teacherName: '', groupName: 'B1B' },
    { schoolSessionId: 'sess-autre', level: 'A1.1', teacherName: 'Intrus', groupName: 'X' },
  ] as TimetableSlot[];
  check(
    'Teacher options dedupe and isolate session',
    JSON.stringify(teacherOptionsForLevel(timetable, 'sess-sept-2026')) === JSON.stringify(['Dr. Aymen', 'Herr Zakaria'])
  );
  check(
    'Teacher options respect level',
    JSON.stringify(teacherOptionsForLevel(timetable, 'sess-sept-2026', 'A1')) === JSON.stringify(['Dr. Aymen']) &&
      JSON.stringify(teacherOptionsForLevel(timetable, 'sess-sept-2026', 'B1')) === JSON.stringify(['Herr Zakaria'])
  );

  // Date series bucketing.
  const series = buildRequestSeries(scoped, '2026-10-12', 3);
  check(
    'Series buckets real submission dates',
    series.length === 3 && series[0].date === '2026-10-10' && series[0].count === 1 &&
      series[1].count === 2 && series[2].count === 2,
    JSON.stringify(series)
  );
  const malformed = buildRequestSeries(
    [req({ submissionDate: 'not-a-date' }), req({ submissionDate: '' })],
    '2026-10-12',
    2
  );
  check('Malformed dates never counted', malformed.every((b) => b.count === 0));

  return { passed, failed, logs };
}
