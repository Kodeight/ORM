/**
 * @file treatmentRoutes.test.ts
 * Tests for the real treatment workflow core (pure functions):
 * - Student-preference extraction (explicit dates honored when valid).
 * - Preference-priority ranking (preferred session first, closest eligible
 *   otherwise, never fabricated, ineligible last).
 * - Confirmation validation (idempotent retries, capacity/session/level
 *   revalidation at commit time).
 */
import {
  buildPlanningContext,
  parseStudentPreferredAfter,
  parseStudentPreferredDate,
  rankCandidatesWithPreference,
  scopeTimetableForConflict,
  validateTreatmentConfirm,
} from './treatmentRoutes.ts';
import type { MakeUpRequest } from '../types/index.ts';
import { translations } from '../i18n/translations.ts';

export interface TreatmentTestSummary {
  passed: number;
  failed: number;
  logs: string[];
}

function baseRequest(over: Partial<MakeUpRequest> = {}): MakeUpRequest {
  return {
    id: 'REQ-TEST-0001',
    schoolSessionId: 'sess-sept-2026',
    studentId: 'stu-1',
    studentName: 'Test Student',
    studentPhone: '0555000000',
    level: 'A1.2',
    regularGroupId: 'GRP-A1-SOIR',
    regularSchedule: 'Mardi & Jeudi 18:00 - 20:00',
    regularTeacherId: 't-1',
    regularTeacherName: 'Herr Test',
    missedLessonNumber: 5,
    missedLessonTitle: 'Leçon 5 : Perfekt',
    missedDate: '2026-10-06',
    reason: '',
    submissionDate: '2026-10-07',
    status: 'NEW',
    priority: 'NORMAL',
    availabilityStatus: 'NOT_CHECKED',
    zoomStatus: 'MISSING',
    auditLog: [],
    ...over,
  } as MakeUpRequest;
}

function cand(slotId: string, date: string, score: number, eligible: boolean) {
  return {
    slot: {
      id: slotId,
      date,
      dayOfWeek: 'Mardi',
      startTime: '18:00',
      endTime: '20:00',
      teacherName: 'Herr Test',
      lessonTitle: 'Rattrapage',
      level: 'A1.2',
    },
    score,
    isEligible: eligible,
    explanation: eligible ? 'ok' : 'rejected',
    rejectionReasons: eligible ? [] : ['Capacité maximale atteinte'],
  };
}

function slot(id: string, over: Record<string, unknown> = {}) {
  return {
    id,
    schoolSessionId: 'sess-sept-2026',
    level: 'A1.2',
    date: '2026-10-20',
    isActive: true,
    maxCapacity: 3,
    bookedCount: 0,
    ...over,
  };
}

export function runTreatmentTests(): TreatmentTestSummary {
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

  // -- Preference extraction -------------------------------------------------
  check(
    'ISO missed date is honored as the explicit preference',
    parseStudentPreferredDate(baseRequest({ missedDate: '2026-10-20' })) === '2026-10-20'
  );
  check(
    'French free-text date in reason is normalized to ISO',
    parseStudentPreferredDate(baseRequest({ missedDate: '', reason: 'Je préfère le 22/10/2026 si possible' })) === '2026-10-22'
  );
  check(
    'No usable date yields no preference (closest eligible fallback applies)',
    parseStudentPreferredDate(baseRequest({ missedDate: '', reason: 'Absent malade', missedLessonTitle: 'Leçon 5' })) === null
  );

  // -- Ranking ---------------------------------------------------------------
  const ranked = rankCandidatesWithPreference(
    [cand('s1', '2026-10-18', 90, true), cand('s2', '2026-10-20', 40, true), cand('s3', '2026-10-20', 99, false)],
    '2026-10-20'
  );
  check(
    'Explicit student preference wins over higher engine score',
    ranked[0].slotId === 's2' && ranked[0].matchesPreference === true
  );
  check(
    'Ineligible candidates sort last even with top scores (never fabricated)',
    ranked[ranked.length - 1].slotId === 's3' && ranked[ranked.length - 1].eligible === false
  );
  const closest = rankCandidatesWithPreference(
    [cand('s1', '2026-10-25', 50, true), cand('s2', '2026-10-18', 60, true)],
    null
  );
  check(
    'Without preference the best engine-ranked (closest eligible) session leads',
    closest[0].slotId === 's2'
  );

  // -- Confirmation validation ----------------------------------------------
  const req = baseRequest();
  const ok = validateTreatmentConfirm(req, [slot('s1')], 'scheduled', 's1');
  check('Valid scheduling decision passes with resolved date', ok.ok === true && ok.scheduledDate === '2026-10-20');

  const dup = validateTreatmentConfirm(
    baseRequest({ confirmedSlotId: 's1', status: 'APPROVED' }),
    [slot('s1', { bookedCount: 3 })],
    'scheduled',
    's1'
  );
  check('Idempotent retry of the identical decision succeeds without a seat', dup.ok === true && dup.duplicate === true);

  const full = validateTreatmentConfirm(req, [slot('s1', { bookedCount: 3 })], 'scheduled', 's1');
  check(
    'Full slot is rejected at commit time (no overbooking)',
    full.ok === false && full.error === 'SLOT_FULL'
  );

  const wrongSession = validateTreatmentConfirm(req, [slot('s1', { schoolSessionId: 'sess-autre' })], 'scheduled', 's1');
  check(
    'Cross-session slot is rejected (session isolation)',
    wrongSession.ok === false && wrongSession.error === 'SESSION_MISMATCH'
  );

  const wrongLevel = validateTreatmentConfirm(req, [slot('s1', { level: 'B2.1' })], 'scheduled', 's1');
  check(
    'Level-mismatched slot is rejected',
    wrongLevel.ok === false && wrongLevel.error === 'LEVEL_MISMATCH'
  );

  const rejected = validateTreatmentConfirm(req, [slot('s1')], 'rejected');
  check('Rejection decision validates without a slot', rejected.ok === true);

  const dupReject = validateTreatmentConfirm(
    baseRequest({ status: 'CANCELLED', sourceStatus: 'rejected' }),
    [slot('s1')],
    'rejected'
  );
  check('Duplicate rejection is idempotent', dupReject.ok === true && dupReject.duplicate === true);

  // -- "After date" preference ------------------------------------------------
  check(
    'French after-date preference extracted',
    parseStudentPreferredAfter(baseRequest({ missedDate: '', reason: 'préférablement après le 15/10/2026' })) === '2026-10-15'
  );
  check(
    'ISO after-date preference extracted',
    parseStudentPreferredAfter(baseRequest({ missedDate: '', reason: 'à partir du 2026-10-20, merci' })) === '2026-10-20'
  );
  check(
    'Unrelated missed-lesson date never becomes a lower bound',
    parseStudentPreferredAfter(baseRequest({ missedDate: '2026-10-06', reason: 'Absent malade' })) === null
  );
  check(
    'Marker without a nearby date yields no bound',
    parseStudentPreferredAfter(baseRequest({ missedDate: '', reason: 'après les vacances' })) === null
  );
  const afterRanked = rankCandidatesWithPreference(
    [cand('s1', '2026-10-18', 90, true), cand('s2', '2026-10-25', 40, true)],
    null,
    '2026-10-20'
  );
  check(
    'Slots before the after-date bound are demoted (closest valid kept first)',
    afterRanked[0].slotId === 's2' && afterRanked[0].satisfiesAfter === true && afterRanked[1].satisfiesAfter === false
  );

  // -- Own-group conflict scoping ---------------------------------------------
  const tt = [
    { schoolSessionId: 'sess-a', groupName: 'MINE' },
    { schoolSessionId: 'sess-a', groupName: 'OTHER' },
    { schoolSessionId: 'sess-b', groupName: 'MINE' },
  ];
  check(
    'Conflict detection scoped to the student own group',
    scopeTimetableForConflict(tt, 'sess-a', ['mine']).length === 1
  );
  check(
    'Unresolved group falls back to the full session timetable',
    scopeTimetableForConflict(tt, 'sess-a', []).length === 2
  );
  check(
    'Resolved group with no entries falls back safely',
    scopeTimetableForConflict(tt, 'sess-a', ['GHOST']).length === 2
  );

  // -- Planning extract for Gemini ----------------------------------------------
  const ctxLessons = [
    { date: '2026-10-06', dayName: 'Mardi', startTime: '18:00', endTime: '20:00', groupName: 'MINE', level: 'A1.1', teacherName: 'T', lessonTitle: 'L1' },
    { date: '2026-10-13', dayName: 'Mardi', startTime: '18:00', endTime: '20:00', groupName: 'OTHER', level: 'A1.1', teacherName: 'T', lessonTitle: 'L2' },
    { date: '2026-09-01', dayName: 'Lundi', startTime: '18:00', endTime: '20:00', groupName: 'MINE', level: 'A1.1', teacherName: 'T', lessonTitle: 'L0' },
  ];
  const ctx = buildPlanningContext(ctxLessons, ['MINE'], 'A1.1', '2026-10-01');
  check(
    'Planning extract lists real own-group lessons chronologically',
    ctx.includes('2026-10-06 | MINE') && ctx.indexOf('2026-10-06') < ctx.indexOf('2026-10-13')
  );
  check(
    'Planning extract excludes lessons before the anchor',
    !ctx.includes('2026-09-01')
  );

  // -- Translation parity (Phase 8): every new treatment/bulk/sync key exists
  // in both locales so language switching never renders blanks ------------
  const fr = (translations.fr as any).treatment || {};
  const en = (translations.en as any).treatment || {};
  const frBulk = (translations.fr as any).bulk || {};
  const enBulk = (translations.en as any).bulk || {};
  const frSync = (translations.fr as any).sync || {};
  const enSync = (translations.en as any).sync || {};
  for (const key of Object.keys(fr)) {
    check(`treatment.${key} translated (fr→en)`, typeof en[key] === 'string' && en[key].length > 0);
  }
  for (const key of Object.keys(frBulk)) {
    check(`bulk.${key} translated (fr→en)`, typeof enBulk[key] === 'string' && enBulk[key].length > 0);
  }
  for (const key of Object.keys(frSync)) {
    check(`sync.${key} translated (fr→en)`, typeof enSync[key] === 'string' && enSync[key].length > 0);
  }
  check(
    'No empty treatment/bulk/sync strings in either locale',
    [...Object.values(fr), ...Object.values(en), ...Object.values(frBulk), ...Object.values(enBulk), ...Object.values(frSync), ...Object.values(enSync)].every(
      (v) => typeof v === 'string' && (v as string).trim().length > 0
    )
  );

  return { passed, failed, logs };
}
