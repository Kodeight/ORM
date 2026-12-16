/**
 * @file aiTreatmentEngine.test.ts
 * Comprehensive isolated tests for automatic multi-lesson AI treatment execution:
 * 1, 3, 6, 20 missed lessons, batch treatment across students, partial
 * availability, 0 eligible replacements, AI API failure mid-run + retry
 * idempotency, storage save failure, concurrent execution lock, ambiguous
 * partial dates ("29/11/2026 et le 12 peut-être"), and simulated reload.
 */
import type { AppDataPayload } from './dataStore.ts';
import {
  AITreatmentStore,
  AIChooseMultiLessonFn,
  treatBatchAutomatically,
  treatRequestAutomatically,
} from './aiTreatmentEngine.ts';
import { GeminiError } from './geminiService.ts';
import { DEFAULT_SCHEDULING_CONFIG } from '../services/schedulingEngine.ts';
import type {
  MakeUpRequest,
  MakeUpSlot,
  SchoolSession,
  TimetableSlot,
} from '../types/index.ts';

export interface AITreatmentEngineTestSummary {
  passed: number;
  failed: number;
  logs: string[];
}

const REF_DATE = new Date('2026-12-01T12:00:00Z'); // 2026-12-01 in Africa/Algiers

function makeSession(over: Partial<SchoolSession> = {}): SchoolSession {
  return {
    id: 'sess-dec26',
    name: 'Session Décembre 2026',
    shortCode: 'DEC26',
    startDate: '2026-11-01',
    endDate: '2026-12-30',
    status: 'ACTIVE',
    totalStudents: 40,
    totalRequests: 10,
    ...over,
  };
}

function makeLesson(over: Partial<TimetableSlot>): TimetableSlot {
  return {
    id: 'tt-default',
    schoolSessionId: 'sess-dec26',
    groupId: 'B1A-DEC26',
    groupName: 'B1A-DEC26',
    level: 'B1',
    teacherId: 't-amina',
    teacherName: 'Dr. Amina',
    dayOfWeek: 1,
    dayName: 'Lundi',
    startTime: '18:00',
    endTime: '20:00',
    date: '2026-11-29',
    lessonTitle: 'Kapitel 1 - Modul 1',
    lessonNumber: 1,
    category: 'Lesson',
    status: 'VALID',
    ...over,
  };
}

function makeSlot(over: Partial<MakeUpSlot>): MakeUpSlot {
  return {
    id: 'slot-default',
    schoolSessionId: 'sess-dec26',
    lessonId: 'tt-ref',
    lessonTitle: 'Kapitel 1 - Modul 1',
    level: 'B1',
    teacherId: 't-amina',
    teacherName: 'Dr. Amina',
    date: '2026-12-05',
    dayOfWeek: 'Samedi',
    startTime: '14:00',
    endTime: '16:00',
    maxCapacity: 5,
    bookedCount: 0,
    isActive: true,
    ...over,
  };
}

function makeReq(over: Partial<MakeUpRequest>): MakeUpRequest {
  return {
    id: 'req-1',
    schoolSessionId: 'sess-dec26',
    studentId: 'stu-1',
    studentName: 'Chaymaa Zemoura',
    studentPhone: '0555112233',
    studentEmail: 'chaymaa@example.com',
    level: 'B1.1',
    regularGroupId: 'B1A-DEC26',
    submittedGroup: 'B1A/DEC26',
    regularSchedule: 'Dim & Mar 18:00',
    regularTeacherId: 't-amina',
    regularTeacherName: 'Dr. Amina',
    missedLessonNumber: 0,
    missedLessonTitle: '',
    missedLessonFromDate: true,
    missedDate: '2026-11-29',
    missedDateRaw: '29/11/2026',
    missedDates: ['2026-11-29'],
    reason: 'Absence justifiée',
    submissionDate: '2026-12-01',
    status: 'READY_FOR_REVIEW',
    sourceStatus: 'untreated',
    priority: 'NORMAL',
    availabilityStatus: 'NOT_CHECKED',
    zoomStatus: 'MISSING',
    auditLog: [],
    ...over,
  };
}

function createMemoryStore(
  initial: Partial<AppDataPayload>,
  opts?: { failSave?: boolean }
): AITreatmentStore & { snapshot: () => AppDataPayload; setFailSave: (v: boolean) => void } {
  let failSave = Boolean(opts?.failSave);
  let state: AppDataPayload = {
    schoolSessions: initial.schoolSessions || [makeSession()],
    requests: initial.requests || [],
    slots: initial.slots || [],
    timetable: initial.timetable || [],
    teachers: initial.teachers || [],
    schedulingConfig: initial.schedulingConfig || DEFAULT_SCHEDULING_CONFIG,
    exceptions: initial.exceptions || [],
    activeSessionId: initial.activeSessionId || 'sess-dec26',
    students: initial.students || [],
    updatedAt: initial.updatedAt || '2026-12-01T12:00:00.000Z',
  };
  const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

  return {
    async get() {
      return clone(state);
    },
    async save(patch) {
      if (failSave) {
        throw new Error('Simulated storage write failure');
      }
      state = {
        ...state,
        ...clone(patch),
      };
      return clone(state);
    },
    snapshot() {
      return clone(state);
    },
    setFailSave(v: boolean) {
      failSave = v;
    },
  };
}

const deterministicMockAi: AIChooseMultiLessonFn = async (_meta, items) => ({
  summary: `Mock AI picked ${items.length} replacement slot(s).`,
  items: items.map((it) => ({
    missedIndex: it.missedIndex,
    decision: it.candidates.length > 0 ? 'SCHEDULE' : 'UNRESOLVED',
    chosenCandidateKey: it.candidates[0]?.candidateKey,
    reason: it.candidates[0]
      ? `Créneau choisi : ${it.candidates[0].date} ${it.candidates[0].startTime}`
      : 'Aucun créneau disponible',
  })),
});

export async function runAiTreatmentEngineTests(): Promise<AITreatmentEngineTestSummary> {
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

  // =========================================================================
  // 1. Single missed lesson -> TREATED (APPROVED) & persisted
  // =========================================================================
  {
    const store = createMemoryStore({
      timetable: [
        makeLesson({
          id: 'tt-missed-1',
          groupName: 'B1A-DEC26',
          date: '2026-11-29',
          lessonTitle: 'Lektion 4 : Perfekt',
          lessonNumber: 4,
        }),
        makeLesson({
          id: 'tt-future-1',
          groupName: 'B1B-DEC26',
          teacherName: 'Herr Zakaria',
          date: '2026-12-06',
          startTime: '18:00',
          endTime: '20:00',
          lessonTitle: 'Lektion 4 : Perfekt',
          lessonNumber: 4,
        }),
      ],
      requests: [
        makeReq({
          id: 'req-single',
          missedDate: '2026-11-29',
          missedDateRaw: '29/11/2026',
          missedDates: ['2026-11-29'],
        }),
      ],
    });

    const out = await treatRequestAutomatically('req-single', {
      language: 'fr',
      referenceDate: REF_DATE,
      store,
      aiChooseMultiLesson: deterministicMockAi,
    });
    const after = (await store.get()).requests[0];
    check(
      '1 missed lesson resolves from Planning and persists as TREATED / APPROVED',
      out.status === 'TREATED' &&
        out.treated === true &&
        out.assignedCount === 1 &&
        out.unresolvedCount === 0 &&
        out.confirmedLessons.length === 1 &&
        out.confirmedLessons[0].lessonId === 'tt-future-1' &&
        after.status === 'APPROVED' &&
        after.aiTreatmentState?.status === 'TREATED'
    );
  }

  // =========================================================================
  // 2. Three missed lessons in one request -> 3 distinct conflict-free slots
  // =========================================================================
  {
    const timetable: TimetableSlot[] = [
      // Student B1A missed lessons (Nov 25, 27, 29)
      makeLesson({ id: 'm1', groupName: 'B1A-DEC26', date: '2026-11-25', lessonTitle: 'Lektion 1 : Einstieg', lessonNumber: 1 }),
      makeLesson({ id: 'm2', groupName: 'B1A-DEC26', date: '2026-11-27', lessonTitle: 'Lektion 2 : Familie', lessonNumber: 2 }),
      makeLesson({ id: 'm3', groupName: 'B1A-DEC26', date: '2026-11-29', lessonTitle: 'Lektion 3 : Alltag', lessonNumber: 3 }),
      // Replacement lessons in Dec (distinct dates, same level B1, group B1B-DEC26)
      makeLesson({ id: 'r1', groupName: 'B1B-DEC26', teacherName: 'Herr Sami', date: '2026-12-03', lessonTitle: 'Lektion 1 : Einstieg', lessonNumber: 1 }),
      makeLesson({ id: 'r2', groupName: 'B1B-DEC26', teacherName: 'Herr Sami', date: '2026-12-05', lessonTitle: 'Lektion 2 : Familie', lessonNumber: 2 }),
      makeLesson({ id: 'r3', groupName: 'B1B-DEC26', teacherName: 'Herr Sami', date: '2026-12-07', lessonTitle: 'Lektion 3 : Alltag', lessonNumber: 3 }),
    ];
    const store = createMemoryStore({
      timetable,
      requests: [
        makeReq({
          id: 'req-3',
          missedDate: '2026-11-25',
          missedDateRaw: '25/11/2026, 27/11/2026 et 29/11/2026',
          missedDates: ['2026-11-25', '2026-11-27', '2026-11-29'],
        }),
      ],
    });

    const out = await treatRequestAutomatically('req-3', {
      language: 'fr',
      referenceDate: REF_DATE,
      store,
      aiChooseMultiLesson: deterministicMockAi,
    });
    const assignedDates = out.confirmedLessons.map((c) => c.date);
    check(
      '3 missed lessons in one request produce 3 persisted distinct assignments and TREATED status',
      out.status === 'TREATED' &&
        out.totalMissedCount === 3 &&
        out.assignedCount === 3 &&
        out.unresolvedCount === 0 &&
        new Set(assignedDates).size === 3 &&
        out.confirmedLessons.map((c) => c.lessonId).join(',') === 'r1,r2,r3'
    );
  }

  // =========================================================================
  // 3. Six missed lessons in one request -> 6 distinct non-overlapping slots
  // =========================================================================
  {
    const timetable: TimetableSlot[] = [];
    const missedDates: string[] = [];
    for (let i = 1; i <= 6; i++) {
      const mDate = `2026-11-${String(10 + i).padStart(2, '0')}`;
      const rDate = `2026-12-${String(2 + i).padStart(2, '0')}`;
      missedDates.push(mDate);
      timetable.push(
        makeLesson({
          id: `m6-${i}`,
          groupName: 'B1A-DEC26',
          date: mDate,
          lessonTitle: `Kapitel 1 - Modul ${i}`,
          lessonNumber: i,
        }),
        makeLesson({
          id: `r6-${i}`,
          groupName: 'B1C-DEC26',
          teacherName: 'Dr. Adel',
          date: rDate,
          lessonTitle: `Kapitel 1 - Modul ${i}`,
          lessonNumber: i,
        })
      );
    }
    const store = createMemoryStore({
      timetable,
      requests: [
        makeReq({
          id: 'req-6',
          missedDate: missedDates[0],
          missedDateRaw: missedDates.join(', '),
          missedDates,
        }),
      ],
    });

    const out = await treatRequestAutomatically('req-6', {
      language: 'fr',
      referenceDate: REF_DATE,
      store,
      aiChooseMultiLesson: deterministicMockAi,
    });
    check(
      '6 missed lessons in one request assign all 6 lessons without overlap',
      out.status === 'TREATED' &&
        out.assignedCount === 6 &&
        out.unresolvedCount === 0 &&
        new Set(out.confirmedLessons.map((c) => c.lessonId)).size === 6 &&
        (await store.get()).requests[0].status === 'APPROVED'
    );
  }

  // =========================================================================
  // 4. Batch across multiple students respecting shared slot capacity
  // =========================================================================
  {
    const tightSlot = makeSlot({
      id: 'slot-tight-1',
      lessonTitle: 'Lektion 4 : Perfekt',
      level: 'B1',
      date: '2026-12-08',
      startTime: '14:00',
      endTime: '16:00',
      maxCapacity: 1,
      bookedCount: 0,
    });
    const store = createMemoryStore({
      timetable: [
        makeLesson({ id: 'm-b1a', groupName: 'B1A-DEC26', date: '2026-11-28', lessonTitle: 'Lektion 4 : Perfekt', lessonNumber: 4 }),
        makeLesson({ id: 'm-b1b', groupName: 'B1B-DEC26', date: '2026-11-29', lessonTitle: 'Lektion 4 : Perfekt', lessonNumber: 4 }),
      ],
      slots: [tightSlot],
      requests: [
        makeReq({
          id: 'batch-stu-1',
          studentId: 'stu-b1',
          studentName: 'Student One',
          studentPhone: '0555990001',
          studentEmail: 'stu1@example.com',
          regularGroupId: 'B1A-DEC26',
          submittedGroup: 'B1A',
          missedDate: '2026-11-28',
          missedDateRaw: '28/11/2026',
          missedDates: ['2026-11-28'],
        }),
        makeReq({
          id: 'batch-stu-2',
          studentId: 'stu-b2',
          studentName: 'Student Two',
          studentPhone: '0555990002',
          studentEmail: 'stu2@example.com',
          regularGroupId: 'B1B-DEC26',
          submittedGroup: 'B1B',
          missedDate: '2026-11-29',
          missedDateRaw: '29/11/2026',
          missedDates: ['2026-11-29'],
        }),
      ],
    });

    const batchOut = await treatBatchAutomatically(['batch-stu-1', 'batch-stu-2'], {
      language: 'fr',
      referenceDate: REF_DATE,
      store,
      aiChooseMultiLesson: deterministicMockAi,
    });
    const after = await store.get();
    const s1 = after.requests.find((r) => r.id === 'batch-stu-1')!;
    const s2 = after.requests.find((r) => r.id === 'batch-stu-2')!;
    const slotAfter = after.slots.find((s) => s.id === 'slot-tight-1')!;

    check(
      'Batch sequential treatment assigns multiple students (B1A + B1B) to the same target slot without capacity blocking',
      batchOut.requestsProcessed === 2 &&
        batchOut.requestsFullyTreated === 2 &&
        batchOut.requestsFailed === 0 &&
        s1.status === 'APPROVED' &&
        s1.confirmedSlotId === 'slot-tight-1' &&
        s2.status === 'APPROVED' &&
        s2.confirmedSlotId === 'slot-tight-1' &&
        slotAfter.bookedCount === 2
    );
  }

  // =========================================================================
  // 5. Partial availability (4/6 valid + 2 unavailable) -> PARTIALLY_TREATED
  // =========================================================================
  {
    const timetable: TimetableSlot[] = [];
    const missedDates: string[] = [];
    for (let i = 1; i <= 6; i++) {
      const mDate = `2026-11-${String(10 + i).padStart(2, '0')}`;
      missedDates.push(mDate);
      timetable.push(
        makeLesson({
          id: `p-m-${i}`,
          groupName: 'B1A-DEC26',
          date: mDate,
          lessonTitle: `Kapitel 2 - Modul ${i}`,
          lessonNumber: i,
        })
      );
      if (i <= 4) {
        timetable.push(
          makeLesson({
            id: `p-r-${i}`,
            groupName: 'B1C-DEC26',
            teacherName: 'Dr. Adel',
            date: `2026-12-${String(2 + i).padStart(2, '0')}`,
            lessonTitle: `Kapitel 2 - Modul ${i}`,
            lessonNumber: i,
          })
        );
      }
    }
    const store = createMemoryStore({
      timetable,
      requests: [
        makeReq({
          id: 'req-partial-4-6',
          missedDate: missedDates[0],
          missedDateRaw: missedDates.join(', '),
          missedDates,
        }),
      ],
    });

    const out = await treatRequestAutomatically('req-partial-4-6', {
      language: 'fr',
      referenceDate: REF_DATE,
      store,
      aiChooseMultiLesson: deterministicMockAi,
    });
    const after = (await store.get()).requests[0];
    check(
      'Partial availability (4/6) yields PARTIALLY_TREATED + NEEDS_REVIEW (never APPROVED) with 4 confirmed & 2 unresolved reasons',
      out.status === 'PARTIALLY_TREATED' &&
        out.partial === true &&
        out.treated === false &&
        out.assignedCount === 4 &&
        out.unresolvedCount === 2 &&
        out.confirmedLessons.length === 4 &&
        out.unresolvedLessons.length === 2 &&
        after.status === 'NEEDS_REVIEW' &&
        after.aiTreatmentState?.status === 'PARTIALLY_TREATED'
    );
  }

  // =========================================================================
  // 6. Zero eligible replacements -> FAILED / NEEDS_REVIEW, zero invented dates
  // =========================================================================
  {
    const store = createMemoryStore({
      timetable: [
        makeLesson({ id: 'm-none', groupName: 'B1A-DEC26', date: '2026-11-29', lessonTitle: 'Lektion 9 : Rare', lessonNumber: 9 }),
      ],
      requests: [
        makeReq({
          id: 'req-zero',
          missedDate: '2026-11-29',
          missedDateRaw: '29/11/2026',
          missedDates: ['2026-11-29'],
        }),
      ],
    });

    const out = await treatRequestAutomatically('req-zero', {
      language: 'fr',
      referenceDate: REF_DATE,
      store,
      aiChooseMultiLesson: deterministicMockAi,
    });
    const after = (await store.get()).requests[0];
    check(
      '0 eligible replacements returns FAILED, preserves NEEDS_REVIEW, and invents zero slots',
      out.status === 'FAILED' &&
        out.assignedCount === 0 &&
        out.confirmedLessons.length === 0 &&
        out.unresolvedCount === 1 &&
        after.status === 'NEEDS_REVIEW' &&
        after.scheduledDate === undefined
    );
  }

  // =========================================================================
  // 7. Simulated AI API failure on 20-lesson request (chunk 2 throws) + Retry
  // =========================================================================
  {
    const timetable: TimetableSlot[] = [];
    const missedDates: string[] = [];
    for (let i = 1; i <= 20; i++) {
      const mDate = `2026-11-${String(i).padStart(2, '0')}`;
      const rDate = `2026-12-${String(2 + i).padStart(2, '0')}`;
      missedDates.push(mDate);
      timetable.push(
        makeLesson({
          id: `c20-m-${i}`,
          groupName: 'B1A-DEC26',
          date: mDate,
          lessonTitle: `Lektion ${i} : Thema ${i}`,
          lessonNumber: i,
        }),
        makeLesson({
          id: `c20-r-${i}`,
          groupName: 'B1C-DEC26',
          teacherName: 'Dr. Adel',
          date: rDate,
          lessonTitle: `Lektion ${i} : Thema ${i}`,
          lessonNumber: i,
        })
      );
    }
    const store = createMemoryStore({
      timetable,
      requests: [
        makeReq({
          id: 'req-20-chunk',
          studentName: 'Original Student Verbatim',
          missedDate: missedDates[0],
          missedDateRaw: missedDates.join(', '),
          missedDates,
        }),
      ],
    });

    let callCount = 0;
    const flakyChunkAi: AIChooseMultiLessonFn = async (meta, items) => {
      callCount += 1;
      if (callCount === 2) {
        throw new GeminiError('GEMINI_UNAVAILABLE', 'Simulated AI outage on chunk 2', true);
      }
      return deterministicMockAi(meta, items);
    };

    const failOut = await treatRequestAutomatically('req-20-chunk', {
      language: 'fr',
      referenceDate: REF_DATE,
      store,
      aiChooseMultiLesson: flakyChunkAi,
    });
    const midReq = (await store.get()).requests[0];

    const retryOut = await treatRequestAutomatically('req-20-chunk', {
      language: 'fr',
      referenceDate: REF_DATE,
      store,
      aiChooseMultiLesson: deterministicMockAi,
    });
    const finalReq = (await store.get()).requests[0];

    check(
      'AI failure mid-20-lesson request preserves chunk 1 (15 lessons) cleanly; retry completes remaining 5 without duplicates',
      failOut.success === false &&
        failOut.status === 'FAILED' &&
        failOut.retryable === true &&
        failOut.assignedCount === 15 &&
        failOut.unresolvedCount === 5 &&
        midReq.status === 'NEEDS_REVIEW' &&
        midReq.studentName === 'Original Student Verbatim' &&
        (midReq.confirmedLessons || []).length === 15 &&
        retryOut.success === true &&
        retryOut.status === 'TREATED' &&
        retryOut.assignedCount === 20 &&
        retryOut.unresolvedCount === 0 &&
        new Set(retryOut.confirmedLessons.map((c) => c.missedIndex)).size === 20 &&
        finalReq.status === 'APPROVED'
    );
  }

  // =========================================================================
  // 8. Storage save failure -> PERSISTENCE_FAILED, retryable, state untouched
  // =========================================================================
  {
    const store = createMemoryStore(
      {
        timetable: [
          makeLesson({ id: 'm-save', groupName: 'B1A-DEC26', date: '2026-11-29', lessonTitle: 'Lektion 4 : Perfekt', lessonNumber: 4 }),
          makeLesson({ id: 'r-save', groupName: 'B1B-DEC26', date: '2026-12-06', lessonTitle: 'Lektion 4 : Perfekt', lessonNumber: 4 }),
        ],
        requests: [makeReq({ id: 'req-save-fail' })],
      },
      { failSave: true }
    );

    const out = await treatRequestAutomatically('req-save-fail', {
      language: 'fr',
      referenceDate: REF_DATE,
      store,
      aiChooseMultiLesson: deterministicMockAi,
    });
    const after = (await store.get()).requests[0];
    check(
      'Storage save failure returns PERSISTENCE_FAILED, retryable=true, and never marks request treated',
      out.success === false &&
        out.error === 'PERSISTENCE_FAILED' &&
        out.retryable === true &&
        after.status === 'READY_FOR_REVIEW' &&
        (after.confirmedLessons || []).length === 0
    );
  }

  // =========================================================================
  // 9. Concurrent execution / double-click serialized lock prevents double booking
  // =========================================================================
  {
    const slowSlot = makeSlot({
      id: 'slot-race',
      lessonTitle: 'Lektion 4 : Perfekt',
      date: '2026-12-08',
      maxCapacity: 3,
      bookedCount: 0,
    });
    const store = createMemoryStore({
      timetable: [
        makeLesson({ id: 'm-race', groupName: 'B1A-DEC26', date: '2026-11-29', lessonTitle: 'Lektion 4 : Perfekt', lessonNumber: 4 }),
      ],
      slots: [slowSlot],
      requests: [makeReq({ id: 'req-race' })],
    });

    const slowAi: AIChooseMultiLessonFn = async (meta, items) => {
      await new Promise((res) => setTimeout(res, 25));
      return deterministicMockAi(meta, items);
    };

    const [first, second] = await Promise.all([
      treatRequestAutomatically('req-race', {
        language: 'fr',
        referenceDate: REF_DATE,
        store,
        aiChooseMultiLesson: slowAi,
      }),
      treatRequestAutomatically('req-race', {
        language: 'fr',
        referenceDate: REF_DATE,
        store,
        aiChooseMultiLesson: slowAi,
      }),
    ]);
    const slotAfter = (await store.get()).slots.find((s) => s.id === 'slot-race')!;
    check(
      'Concurrent double-click runs serialize cleanly: 1 booking (bookedCount=1) and duplicate=true on 2nd call',
      first.status === 'TREATED' &&
        second.alreadyTreated === true &&
        second.duplicate === true &&
        slotAfter.bookedCount === 1
    );
  }

  // =========================================================================
  // 10. Ambiguous partial date ("29/11/2026 et le 12 peut-être") + no smearing
  // =========================================================================
  {
    const store = createMemoryStore({
      timetable: [
        makeLesson({ id: 'm-amb-1', groupName: 'B1A-DEC26', date: '2026-11-29', lessonTitle: 'Lektion 4 : Perfekt', lessonNumber: 4 }),
        makeLesson({ id: 'm-amb-dec12', groupName: 'B1A-DEC26', date: '2026-12-12', lessonTitle: 'Lektion 8 : Fête', lessonNumber: 8 }),
        makeLesson({ id: 'r-amb-1', groupName: 'B1C-DEC26', date: '2026-12-06', lessonTitle: 'Lektion 4 : Perfekt', lessonNumber: 4 }),
        makeLesson({ id: 'r-amb-dec12', groupName: 'B1C-DEC26', date: '2026-12-16', lessonTitle: 'Lektion 8 : Fête', lessonNumber: 8 }),
      ],
      requests: [
        makeReq({
          id: 'req-amb-partial',
          missedDate: '2026-11-29',
          missedDateRaw: '29/11/2026 et le 12 peut-être',
          missedDates: ['2026-11-29'],
          dateValidationStatus: 'AMBIGUOUS',
        }),
      ],
    });

    const out = await treatRequestAutomatically('req-amb-partial', {
      language: 'fr',
      referenceDate: REF_DATE,
      store,
      aiChooseMultiLesson: deterministicMockAi,
    });
    const after = (await store.get()).requests[0];
    check(
      'Ambiguous partial date treats confirmed 2026-11-29 while keeping "le 12 peut-être" AMBIGUOUS (never 2026-12-12) and status PARTIALLY_TREATED',
      out.status === 'PARTIALLY_TREATED' &&
        out.assignedCount === 1 &&
        out.confirmedLessons[0].missedDate === '2026-11-29' &&
        out.unresolvedCount === 1 &&
        out.unresolvedLessons[0].reasonCode === 'AMBIGUOUS_DATE' &&
        out.unresolvedLessons[0].missedDateRaw === 'le 12 peut-être' &&
        !out.confirmedLessons.some((c) => c.lessonId === 'r-amb-dec12') &&
        after.missedDateRaw === '29/11/2026 et le 12 peut-être' &&
        after.status === 'NEEDS_REVIEW'
    );
  }

  // =========================================================================
  // 11. Simulated page reload reads exact persisted state back from store
  // =========================================================================
  {
    const reloadSlot = makeSlot({
      id: 'slot-reload',
      lessonTitle: 'Lektion 4 : Perfekt',
      date: '2026-12-09',
      maxCapacity: 4,
      bookedCount: 2,
    });
    const store = createMemoryStore({
      timetable: [
        makeLesson({ id: 'm-rel', groupName: 'B1A-DEC26', date: '2026-11-29', lessonTitle: 'Lektion 4 : Perfekt', lessonNumber: 4 }),
      ],
      slots: [reloadSlot],
      requests: [makeReq({ id: 'req-reload' })],
    });

    await treatRequestAutomatically('req-reload', {
      language: 'fr',
      referenceDate: REF_DATE,
      store,
      aiChooseMultiLesson: deterministicMockAi,
    });
    // Fresh read simulating page reload
    const reloaded = await store.get('reload-check');
    const reqReloaded = reloaded.requests.find((r) => r.id === 'req-reload')!;
    const slotReloaded = reloaded.slots.find((s) => s.id === 'slot-reload')!;
    check(
      'Simulated reload reflects persisted confirmedLessons, aiTreatmentState, and updated slot bookedCount',
      reqReloaded.status === 'APPROVED' &&
        reqReloaded.aiTreatmentState?.status === 'TREATED' &&
        reqReloaded.confirmedLessons?.length === 1 &&
        reqReloaded.confirmedLessons[0].slotId === 'slot-reload' &&
        slotReloaded.bookedCount === 3
    );
  }

  // =========================================================================
  // 12. Shared group sibling rows + linked MakeUpSlot with DD/MM/YYYY + generic title
  // =========================================================================
  {
    const store = createMemoryStore({
      timetable: [
        makeLesson({ id: 'm-shr', groupName: 'B1A-DEC26', date: '2026-11-29', teacherId: 'tch-1', teacherName: 'Prof 1', lessonTitle: 'Kapitel 2 - Modul 3-4', lessonNumber: 2 }),
        makeLesson({
          id: 'r-shr-b1b',
          groupName: 'B1B-DEC26',
          sharedGroupLabel: 'B1B+B1C',
          date: '10/12/2026' as any,
          startTime: '18:00',
          endTime: '20:00',
          teacherId: 'tch-same',
          teacherName: 'Prof 2',
          lessonTitle: 'Kapitel 2 - Modul 3-4',
          lessonNumber: 2,
        }),
        // Sibling row representing the co-taught shared group at exact same time/lesson/teacher
        makeLesson({
          id: 'r-shr-b1c',
          groupName: 'B1C-DEC26',
          sharedGroupLabel: 'B1B+B1C',
          date: '2026-12-10',
          startTime: '18:00',
          endTime: '20:00',
          teacherId: 'tch-same',
          teacherName: 'Prof 2',
          lessonTitle: 'Kapitel 2 - Modul 3-4',
          lessonNumber: 2,
        }),
      ],
      slots: [
        makeSlot({
          id: 'slot-linked-gen',
          lessonId: 'r-shr-b1b',
          lessonTitle: 'Rattrapage B1',
          date: '11/12/2026',
          startTime: '14:00',
          endTime: '16:00',
          teacherId: 'tch-same',
          teacherName: 'Prof 2',
          maxCapacity: 5,
          bookedCount: 0,
        }),
      ],
      requests: [
        makeReq({
          id: 'req-shared-linked',
          missedDate: '29/11/2026' as any,
          missedDateRaw: '29/11/2026',
          missedLessonTitle: 'Kapitel 2 - Modul 3-4 (#2)',
          missedLessonNumber: 2,
        }),
      ],
    });

    const out = await treatRequestAutomatically('req-shared-linked', {
      language: 'fr',
      referenceDate: REF_DATE,
      store,
      aiChooseMultiLesson: deterministicMockAi,
    });
    check(
      'Shared-group sibling rows, DD/MM/YYYY dates, and linked MakeUpSlot with generic title resolve & assign cleanly',
      out.status === 'TREATED' &&
        out.assignedCount === 1 &&
        Boolean(out.diagnostics) &&
        out.diagnostics!.units[0].eligibleCount >= 1
    );
  }

  // =========================================================================
  // 13. Past-absence phrasing ("absent lundi parce que ...") never blocks candidate days
  // =========================================================================
  {
    const store = createMemoryStore({
      timetable: [
        makeLesson({ id: 'm-abs', groupName: 'B1A-DEC26', date: '2026-11-30', dayOfWeek: 1, dayName: 'Lundi', lessonTitle: 'Lektion 4 : Perfekt', lessonNumber: 4 }),
        makeLesson({ id: 'r-abs-mon', groupName: 'B1C-DEC26', date: '2026-12-07', dayOfWeek: 1, dayName: 'Lundi', startTime: '18:00', endTime: '20:00', teacherId: 'tch-other', lessonTitle: 'Lektion 4 : Perfekt', lessonNumber: 4 }),
      ],
      requests: [
        makeReq({
          id: 'req-absent-phrase',
          missedDate: '2026-11-30',
          missedDateRaw: '30/11/2026',
          reason: "J'étais absent lundi parce que j'avais un rendez-vous médical",
        }),
      ],
    });

    const out = await treatRequestAutomatically('req-absent-phrase', {
      language: 'fr',
      referenceDate: REF_DATE,
      store,
      aiChooseMultiLesson: deterministicMockAi,
    });
    check(
      'Past-absence "absent lundi parce que" phrasing does not falsely exclude Monday candidates',
      out.status === 'TREATED' &&
        out.assignedCount === 1 &&
        out.confirmedLessons[0].lessonId === 'r-abs-mon'
    );
  }

  // =========================================================================
  // 14. Zero-match diagnostics expose exact filter funnel & block reasons
  // =========================================================================
  {
    const store = createMemoryStore({
      timetable: [
        makeLesson({ id: 'm-z', groupName: 'B1A-DEC26', date: '2026-11-29', lessonTitle: 'Lektion 4 : Perfekt', lessonNumber: 4 }),
        // Own-group same day/time conflict with the only matching future lesson
        makeLesson({ id: 'own-z', groupName: 'B1A-DEC26', date: '2026-12-09', startTime: '18:00', endTime: '20:00', lessonTitle: 'Lektion 9 : Beruf', lessonNumber: 9 }),
        makeLesson({ id: 'r-z-blocked', groupName: 'B1C-DEC26', date: '2026-12-09', startTime: '18:00', endTime: '20:00', teacherId: 'tch-z', lessonTitle: 'Lektion 4 : Perfekt', lessonNumber: 4 }),
      ],
      requests: [makeReq({ id: 'req-zero-diag' })],
    });

    const out = await treatRequestAutomatically('req-zero-diag', {
      language: 'fr',
      referenceDate: REF_DATE,
      store,
      aiChooseMultiLesson: deterministicMockAi,
    });
    const after = (await store.get()).requests[0];
    check(
      'Zero-match treatment populates structured diagnostics with filter funnel & conflict block count',
      out.status === 'FAILED' &&
        Boolean(out.diagnostics) &&
        out.diagnostics!.units.length === 1 &&
        out.diagnostics!.units[0].identityMatched === 1 &&
        out.diagnostics!.units[0].excludedOwnGroupConflict === 1 &&
        out.diagnostics!.units[0].eligibleCount === 0 &&
        out.diagnostics!.units[0].topBlockReasons.length > 0 &&
        after.aiTreatmentState?.diagnostics?.units?.[0]?.excludedOwnGroupConflict === 1
    );
  }

  // =========================================================================
  // 10. Slot-level overlap: 19:00 excluded while 21:00 on the same day succeeds
  // =========================================================================
  {
    const store = createMemoryStore({
      timetable: [
        makeLesson({ id: 'm-slot', groupName: 'B1A-DEC26', date: '2026-11-29', lessonTitle: 'Lektion 4 : Perfekt', lessonNumber: 4 }),
        makeLesson({ id: 'own-19', groupName: 'B1A-DEC26', date: '2026-12-09', startTime: '19:00', endTime: '21:00', lessonTitle: 'Lektion 9 : Beruf', lessonNumber: 9 }),
        makeLesson({ id: 'cand-19', groupName: 'B1C-DEC26', date: '2026-12-09', startTime: '19:00', endTime: '21:00', teacherId: 'tch-c', lessonTitle: 'Lektion 4 : Perfekt', lessonNumber: 4 }),
        makeLesson({ id: 'cand-21', groupName: 'B1E-DEC26', date: '2026-12-09', startTime: '21:00', endTime: '23:00', teacherId: 'tch-e', lessonTitle: 'Lektion 4 : Perfekt', lessonNumber: 4 }),
      ],
      requests: [makeReq({ id: 'req-same-day-21' })],
    });

    const out = await treatRequestAutomatically('req-same-day-21', {
      language: 'fr',
      referenceDate: REF_DATE,
      store,
      aiChooseMultiLesson: deterministicMockAi,
    });
    check(
      'AI treatment excludes overlapping 19:00 slot on regular-class day while selecting non-overlapping 21:00 slot on same day',
      out.status === 'TREATED' &&
        out.confirmedLessons.length === 1 &&
        out.confirmedLessons[0].lessonId === 'cand-21'
    );
  }

  // =========================================================================
  // 11. Batch AI treatment consolidates DB writes into 1 commit across N requests
  // =========================================================================
  {
    let saveCalls = 0;
    const baseStore = createMemoryStore({
      timetable: [
        makeLesson({ id: 'mb-1', groupId: 'B1A-DEC26', groupName: 'B1A-DEC26', date: '2026-11-28', lessonTitle: 'Lektion 4 : Perfekt', lessonNumber: 4 }),
        makeLesson({ id: 'mb-2', groupId: 'B1B-DEC26', groupName: 'B1B-DEC26', date: '2026-11-29', lessonTitle: 'Lektion 4 : Perfekt', lessonNumber: 4 }),
        makeLesson({ id: 'mb-c', groupId: 'B1C-DEC26', groupName: 'B1C-DEC26', date: '2026-12-08', startTime: '14:00', endTime: '16:00', teacherId: 'tch-c', teacherName: 'Prof C', lessonTitle: 'Lektion 4 : Perfekt', lessonNumber: 4 }),
        makeLesson({ id: 'mb-d', groupId: 'B1D-DEC26', groupName: 'B1D-DEC26', date: '2026-12-09', startTime: '14:00', endTime: '16:00', teacherId: 'tch-d', teacherName: 'Prof D', lessonTitle: 'Lektion 4 : Perfekt', lessonNumber: 4 }),
      ],
      requests: [
        makeReq({ id: 'rb-1', studentId: 'sb-1', studentName: 'S1', studentPhone: '0551', studentEmail: 's1@test', regularGroupId: 'B1A-DEC26', submittedGroup: 'B1A', missedDate: '2026-11-28', missedDateRaw: '28/11/2026', missedDates: ['2026-11-28'] }),
        makeReq({ id: 'rb-2', studentId: 'sb-2', studentName: 'S2', studentPhone: '0552', studentEmail: 's2@test', regularGroupId: 'B1B-DEC26', submittedGroup: 'B1B', missedDate: '2026-11-29', missedDateRaw: '29/11/2026', missedDates: ['2026-11-29'] }),
      ],
    });
    const countedStore: AITreatmentStore = {
      get: (opId?: string) => baseStore.get(opId),
      save: async (patch, opId, options) => {
        saveCalls += 1;
        return baseStore.save(patch, opId, options);
      },
    };
    const batchRes = await treatBatchAutomatically(['rb-1', 'rb-2'], {
      language: 'fr',
      referenceDate: REF_DATE,
      store: countedStore,
      aiChooseMultiLesson: deterministicMockAi,
    });
    check(
      'Batch AI treatment consolidates N request updates into a single store commit',
      batchRes.requestsFullyTreated === 2 && saveCalls === 1,
      `treated=${batchRes.requestsFullyTreated}, saveCalls=${saveCalls}`
    );
  }

  // =========================================================================
  // 12. Explicit lesson ("Lektion 7") never shifted to Lektion 6 + raw date preserved
  // =========================================================================
  {
    const store = createMemoryStore({
      timetable: [
        // Missed date has Lektion 6, NOT Lektion 7
        makeLesson({ id: 'm-l6', groupName: 'B2A-DEC26', level: 'B2', date: '2026-11-29', lessonTitle: 'Lektion 6', lessonNumber: 6 }),
        // Future has both Lektion 6 and Lektion 7
        makeLesson({ id: 'r-l6', groupName: 'B2C-DEC26', level: 'B2', date: '2026-12-08', teacherId: 'tch-b2c', teacherName: 'Prof C', lessonTitle: 'Lektion 6', lessonNumber: 6 }),
        makeLesson({ id: 'r-l7', groupName: 'B2D-DEC26', level: 'B2', date: '2026-12-10', teacherId: 'tch-b2d', teacherName: 'Prof D', lessonTitle: 'Lektion 7', lessonNumber: 7 }),
      ],
      requests: [
        makeReq({
          id: 'req-l7-unshifted',
          studentId: 'stu-l7',
          studentName: 'Kenza B2',
          studentEmail: 'kenza@test.dz',
          level: '',
          regularGroupId: 'UNMATCHED-B2X',
          submittedGroup: 'UNMATCHED-B2X',
          missedDate: '2026-11-29',
          missedDateRaw: '29/11/2026',
          missedDates: ['2026-11-29'],
          missedLessonNumber: 0,
          missedLessonTitle: 'Lektion 7',
          missedLessonFromDate: false,
        }),
      ],
    });
    const out = await treatRequestAutomatically('req-l7-unshifted', {
      language: 'fr',
      referenceDate: REF_DATE,
      store,
      aiChooseMultiLesson: deterministicMockAi,
    });
    const after = (await store.get()).requests[0];
    check(
      'AI treatment preserves explicit Lektion 7 (never shifts to Lektion 6), infers B2 on unmatched group, and keeps missedDateRaw alongside scheduledDate',
      out.status === 'TREATED' &&
        out.confirmedLessons.length === 1 &&
        out.confirmedLessons[0].lessonId === 'r-l7' &&
        after.missedDateRaw === '29/11/2026' &&
        after.scheduledDate === '2026-12-10' &&
        after.confirmedLessons?.[0]?.missedLessonNumber === 7
    );
  }

  // =========================================================================
  // 13. Batch: two students independently requesting the exact same Lektion 7
  // =========================================================================
  {
    const store = createMemoryStore({
      timetable: [
        makeLesson({ id: 'ind-r-l7', groupName: 'B1C-DEC26', level: 'B1', date: '2026-12-11', teacherId: 'tch-b1', teacherName: 'Prof B1', lessonTitle: 'Lektion 7', lessonNumber: 7 }),
      ],
      requests: [
        makeReq({
          id: 'req-ind-1',
          studentId: 'stu-ind-1',
          studentName: 'Yacine One',
          studentPhone: '0555010101',
          studentEmail: 'yacine1@test.dz',
          level: '',
          regularGroupId: 'UNKNOWN-B1A',
          submittedGroup: 'UNKNOWN-B1A',
          missedDate: '',
          missedDateRaw: '',
          missedDates: [],
          missedLessonNumber: 7,
          missedLessonTitle: 'Lektion 7',
          missedLessonFromDate: false,
        }),
        makeReq({
          id: 'req-ind-2',
          studentId: 'stu-ind-2',
          studentName: 'Yacine Two',
          studentPhone: '0555020202',
          studentEmail: 'yacine2@test.dz',
          level: 'B1',
          regularGroupId: 'UNKNOWN-B1B',
          submittedGroup: 'UNKNOWN-B1B',
          missedDate: '',
          missedDateRaw: '',
          missedDates: [],
          missedLessonNumber: 7,
          missedLessonTitle: 'Lektion 7',
          missedLessonFromDate: false,
        }),
      ],
    });
    const batchOut = await treatBatchAutomatically(['req-ind-1', 'req-ind-2'], {
      language: 'fr',
      referenceDate: REF_DATE,
      store,
      aiChooseMultiLesson: deterministicMockAi,
    });
    check(
      'Batch evaluates and assigns two students independently when both request Lektion 7 without date or planning group match',
      batchOut.requestsProcessed === 2 &&
        batchOut.requestsFullyTreated === 2 &&
        batchOut.requestsFailed === 0 &&
        batchOut.results.every((r) => r.outcome.confirmedLessons[0]?.lessonId === 'ind-r-l7')
    );
  }

  return { passed, failed, logs };
}
