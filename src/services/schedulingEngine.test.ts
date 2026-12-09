import {
  evaluateCandidateSlots,
  DEFAULT_SCHEDULING_CONFIG,
} from './schedulingEngine.ts';
import { MakeUpRequest, MakeUpSlot, TimetableSlot } from '../types/index.ts';

/**
 * Automated Verification Suite for ODAK Scheduling Invariants
 */
export function runSchedulingInvariantTests(): { passed: number; failed: number; logs: string[] } {
  const logs: string[] = [];
  let passed = 0;
  let failed = 0;

  function assert(condition: boolean, testName: string) {
    if (condition) {
      passed++;
      logs.push(`✅ PASS: ${testName}`);
    } else {
      failed++;
      logs.push(`❌ FAIL: ${testName}`);
    }
  }

  const baseRequest: MakeUpRequest = {
    id: 'TEST-REQ-1',
    schoolSessionId: 'sess-sept-2026',
    studentId: 'stu-test-1',
    studentName: 'Amine Benali',
    studentPhone: '+33 6 12 34 56 78',
    level: 'A1.2',
    regularGroupId: 'GRP-A12-SOIR',
    regularSchedule: 'Mardi & Jeudi 18:00 - 20:00',
    regularTeacherId: 't-weber',
    regularTeacherName: 'Herr Lukas Weber',
    missedLessonNumber: 5,
    missedLessonTitle: 'Leçon 5',
    missedDate: '2026-10-08',
    reason: 'Medical',
    submissionDate: '2026-10-09',
    status: 'NEW',
    priority: 'NORMAL',
    availabilityStatus: 'NOT_CHECKED',
    zoomStatus: 'MISSING',
    auditLog: [],
  };

  const studentTimetable: TimetableSlot[] = [
    {
      id: 'tt-reg-1',
      schoolSessionId: 'sess-sept-2026',
      groupId: 'GRP-A12-SOIR',
      groupName: 'A1.2 Soir',
      level: 'A1.2',
      teacherId: 't-weber',
      teacherName: 'Herr Lukas Weber',
      dayOfWeek: 2,
      dayName: 'Mardi',
      startTime: '18:00',
      endTime: '20:00',
      currentCapacity: 10,
      maxCapacity: 12,
      currentLessonNumber: 5,
    },
    {
      id: 'tt-reg-2',
      schoolSessionId: 'sess-sept-2026',
      groupId: 'GRP-A12-SOIR',
      groupName: 'A1.2 Soir',
      level: 'A1.2',
      teacherId: 't-weber',
      teacherName: 'Herr Lukas Weber',
      dayOfWeek: 4,
      dayName: 'Jeudi',
      startTime: '18:00',
      endTime: '20:00',
      currentCapacity: 10,
      maxCapacity: 12,
      currentLessonNumber: 5,
    },
  ];

  // TEST 1: School Session Isolation
  const diffSessionSlot: MakeUpSlot = {
    id: 'slot-diff-session',
    schoolSessionId: 'sess-nov-2026', // DIFFERENT SESSION
    lessonId: 'les-1',
    lessonTitle: 'Leçon 5',
    level: 'A1.2',
    teacherId: 't-weber',
    teacherName: 'Herr Lukas Weber',
    date: '2026-11-20',
    dayOfWeek: 'Vendredi',
    startTime: '18:00',
    endTime: '19:30',
    maxCapacity: 3,
    bookedCount: 0,
    isActive: true,
  };

  const resultsSession = evaluateCandidateSlots(baseRequest, [diffSessionSlot], studentTimetable);
  assert(
    !resultsSession[0].isEligible &&
      resultsSession[0].rejectionReasons.some((r) => r.includes('Session scolaire incompatible')),
    'Hard Constraint: Rejects candidate from a different school session'
  );

  // TEST 2: Multi-student slot booking (no capacity blocking across students)
  const fullSlot: MakeUpSlot = {
    id: 'slot-full',
    schoolSessionId: 'sess-sept-2026',
    lessonId: 'les-1',
    lessonTitle: 'Leçon 5',
    level: 'A1.2',
    teacherId: 't-weber',
    teacherName: 'Herr Lukas Weber',
    date: '2026-10-14',
    dayOfWeek: 'Mercredi',
    startTime: '18:00',
    endTime: '19:30',
    maxCapacity: 3,
    bookedCount: 3, // Already has students booked
    isActive: true,
  };

  const resultsCapacity = evaluateCandidateSlots(baseRequest, [fullSlot], studentTimetable);
  assert(
    resultsCapacity[0].isEligible && resultsCapacity[0].reasons.hasCapacity,
    'Multi-student make-up slot remains eligible without capacity blocking'
  );

  // TEST 3: Slot-Level Timetable Conflict with Student Regular Class (18:00 blocked, 21:00 same day eligible)
  const conflictSlot: MakeUpSlot = {
    id: 'slot-conflict',
    schoolSessionId: 'sess-sept-2026',
    lessonId: 'les-1',
    lessonTitle: 'Leçon 5',
    level: 'A1.2',
    teacherId: 't-weber',
    teacherName: 'Herr Lukas Weber',
    date: '2026-10-15',
    dayOfWeek: 'Mardi', // Student has regular class 18:00-20:00 on Mardi
    startTime: '18:00',
    endTime: '19:30',
    maxCapacity: 3,
    bookedCount: 0,
    isActive: true,
  };
  const sameDayLaterSlot: MakeUpSlot = {
    ...conflictSlot,
    id: 'slot-same-day-later',
    startTime: '21:00',
    endTime: '22:30',
  };

  const resultsConflict = evaluateCandidateSlots(baseRequest, [conflictSlot, sameDayLaterSlot], studentTimetable);
  assert(
    resultsConflict.some(
      (r) => r.slot.id === 'slot-conflict' && !r.isEligible && r.rejectionReasons.some((x) => x.includes("Conflit d'emploi du temps"))
    ) &&
      resultsConflict.some((r) => r.slot.id === 'slot-same-day-later' && r.isEligible),
    'Hard Constraint: Excludes overlapping 18:00 slot while keeping 21:00 slot on the same day eligible'
  );

  // TEST 4: Level Mismatch
  const levelMismatchSlot: MakeUpSlot = {
    id: 'slot-b1',
    schoolSessionId: 'sess-sept-2026',
    lessonId: 'les-b1',
    lessonTitle: 'Leçon B1',
    level: 'B1.1', // Mismatch
    teacherId: 't-weber',
    teacherName: 'Herr Lukas Weber',
    date: '2026-10-14',
    dayOfWeek: 'Mercredi',
    startTime: '18:00',
    endTime: '19:30',
    maxCapacity: 3,
    bookedCount: 0,
    isActive: true,
  };

  const resultsLevel = evaluateCandidateSlots(baseRequest, [levelMismatchSlot], studentTimetable);
  assert(
    !resultsLevel[0].isEligible &&
      resultsLevel[0].rejectionReasons.some((r) => r.includes('Niveau incompatible')),
    'Hard Constraint: Rejects candidate slot with mismatched level'
  );

  // TEST 5: Ranking preference - Usual time vs distant time
  const usualTimeSlot: MakeUpSlot = {
    id: 'slot-usual-time',
    schoolSessionId: 'sess-sept-2026',
    lessonId: 'les-1',
    lessonTitle: 'Leçon 5',
    level: 'A1.2',
    teacherId: 't-weber',
    teacherName: 'Herr Lukas Weber',
    date: '2026-10-14',
    dayOfWeek: 'Mercredi',
    startTime: '18:00', // Matches usual 18:00
    endTime: '19:30',
    maxCapacity: 3,
    bookedCount: 0,
    isActive: true,
  };

  const distantTimeSlot: MakeUpSlot = {
    id: 'slot-distant-time',
    schoolSessionId: 'sess-sept-2026',
    lessonId: 'les-1',
    lessonTitle: 'Leçon 5',
    level: 'A1.2',
    teacherId: 't-weber',
    teacherName: 'Herr Lukas Weber',
    date: '2026-10-14',
    dayOfWeek: 'Mercredi',
    startTime: '21:00', // 3 hours away
    endTime: '22:30',
    maxCapacity: 3,
    bookedCount: 0,
    isActive: true,
  };

  const resultsRanking = evaluateCandidateSlots(
    baseRequest,
    [distantTimeSlot, usualTimeSlot],
    studentTimetable
  );

  assert(
    resultsRanking[0].slot.id === 'slot-usual-time' &&
      resultsRanking[0].score > resultsRanking[1].score,
    "Ranking: Slot matching student's usual time (18h) ranks higher than distant time slot"
  );

  return { passed, failed, logs };
}
