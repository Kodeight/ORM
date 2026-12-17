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
  applyLessonIdentityFilter,
  baseLevel,
  buildPlanningCandidates,
  buildPlanningContext,
  computeRecommendationForRequest,
  computeStatusTransition,
  extractMentionedDates,
  isGenericLessonTitle,
  lessonIdentitiesMatch,
  lessonIdentity,
  missedIdentityForRequest,
  orderByProximityToMissed,
  parseStudentPreferredAfter,
  parseStudentPreferredDate,
  rangesOverlap,
  rankCandidatesWithPreference,
  resolveEffectiveLevel,
  resolveMissedLesson,
  scopeTimetableForConflict,
  validatePlanningConfirm,
  validateTreatmentConfirm,
} from './treatmentRoutes.ts';
import { isSameStudent, resolveGroupAgainstPlanning } from '../services/planningManage.ts';
import { hasInvalidCalendarDateMention, resolveMissedDateFields } from '../services/dateText.ts';
import type { AppDataPayload } from './dataStore.ts';
import { DEFAULT_SCHEDULING_CONFIG, evaluateCandidateSlots } from '../services/schedulingEngine.ts';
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
    'Multi-student slot booking succeeds even when bookedCount equals maxCapacity',
    full.ok === true && full.slotId === 's1'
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

  // -- Planning-derived candidates ----------------------------------------------
  const planTt = [
    { id: 'l1', date: '2026-10-20', dayName: 'Mardi', startTime: '18:00', endTime: '20:00', groupName: 'A1B', level: 'A1.2', teacherName: 'T2', lessonTitle: 'L2' },
    { id: 'l2', date: '2026-10-01', dayName: 'Jeudi', startTime: '18:00', endTime: '20:00', groupName: 'A1B', level: 'A1.1', teacherName: 'T2', lessonTitle: 'Past' },
    { id: 'l3', date: '2026-10-22', dayName: 'Jeudi', startTime: '18:00', endTime: '20:00', groupName: 'B1A', level: 'B1.1', teacherName: 'T3', lessonTitle: 'Other level' },
    { id: 'l4', date: '2026-10-21', dayName: 'Mercredi', startTime: '18:00', endTime: '20:00', groupName: 'A1A', level: 'A1.1', teacherName: 'T1', lessonTitle: 'L2', currentCapacity: 5, maxCapacity: 5 },
    { id: 'l5', date: '2026-10-06', dayName: 'Mardi', startTime: '18:00', endTime: '20:00', groupName: 'A1A', level: 'A1.1', teacherName: 'T1', lessonTitle: 'Missed itself' },
  ];
  const planInput = {
    sessionId: 'sess-acc',
    level: 'A1.1',
    sessionStart: '2026-09-01',
    sessionEnd: '2026-12-31',
    today: '2026-10-10',
    resolvedGroups: ['A1A'],
    preferredDate: null as string | null,
    preferredAfter: null as string | null,
    missedGroup: 'A1A',
    missedDate: '2026-10-06',
    missedIdentity: 'lesson:2',
    missedLabel: 'L2',
  };
  const planCands = buildPlanningCandidates(planTt, planInput);
  const eligiblePlan = planCands.filter((c) => c.eligible);
  check(
    'Planning pool yields same-level future lessons without capacity blocking',
    eligiblePlan.some((c) => c.lessonId === 'l1' && c.groupName === 'A1B') &&
      eligiblePlan.some((c) => c.lessonId === 'l4')
  );
  check(
    'Past, foreign-level, and missed-itself lessons excluded with reasons (full capacity allowed)',
    planCands.find((c) => c.lessonId === 'l2')?.eligible === false &&
      planCands.find((c) => c.lessonId === 'l3')?.eligible === false &&
      planCands.find((c) => c.lessonId === 'l4')?.eligible === true &&
      planCands.find((c) => c.lessonId === 'l5')?.eligible === false &&
      (planCands.find((c) => c.lessonId === 'l5')?.rejectionReasons.join(' ') || '').length > 0
  );
  check(
    'Candidates never invent lessons (ids subset of input)',
    planCands.every((c) => planTt.some((l) => l.id === c.lessonId))
  );
  check('Base levels group sublevels together', baseLevel('A1.2') === 'a1' && baseLevel('B1') === 'b1');

  // -- Lesson identity: the primary matching criterion --------------------------------
  check('Explicit number wins with title kind', lessonIdentity(4, 'Lektion 4 : Perfekt') === 'lesson:4');
  check('L4 equals Lektion 4 (cross-language alias)', lessonIdentity(undefined, 'L4') === lessonIdentity(undefined, 'Lektion 4'));
  check('R1 equals Revision 1', lessonIdentity(undefined, 'R1') === lessonIdentity(undefined, 'Revision 1'));
  check('Lektion 2 stays distinct from Lektion 3', lessonIdentity(undefined, 'Lektion 2') !== lessonIdentity(undefined, 'Lektion 3'));
  check('Lektion 4 stays distinct from Revision 4', lessonIdentity(undefined, 'Lektion 4') !== lessonIdentity(undefined, 'Revision 4'));
  check('Untitled lessons fall back to normalized title', lessonIdentity(undefined, 'Perfekt des verbes') === 'title:perfekt des verbes');
  check('Empty lesson yields no identity', lessonIdentity(0, '') === null && lessonIdentity(undefined, '  ') === null);

  // -- Entity separation: levels and groups are never lessons -----------------------
  check(
    'Level-derived slot title has no identity',
    isGenericLessonTitle('Leçon de rattrapage B1') === true &&
      lessonIdentity(undefined, 'Leçon de rattrapage B1') === null &&
      isGenericLessonTitle('Lektion 4') === false
  );
  check('Rattrapage placeholder has no identity', lessonIdentity(undefined, 'Rattrapage B2') === null);
  check('Import fallbacks have no identity', lessonIdentity(undefined, 'Cours raté') === null && lessonIdentity(undefined, 'Séance ratée') === null);
  check(
    'Real lesson after a generic prefix keeps its identity',
    lessonIdentity(undefined, 'Rattrapage Lektion 4') === 'lesson:4'
  );
  check(
    'German revision/test/unit aliases unify across levels',
    lessonIdentity(undefined, 'Wiederholung 1') === lessonIdentity(undefined, 'Revision 1') &&
      lessonIdentity(undefined, 'Prüfung 2') === lessonIdentity(undefined, 'Test 2') &&
      lessonIdentity(undefined, 'Leçon 5') === lessonIdentity(undefined, 'Lektion 5')
  );
  check(
    'Same-lesson filter keeps L4, drops R1 and other lessons',
    (() => {
      const items = [
        { lessonTitle: 'Lektion 4', lessonNumber: 4, eligible: true, explanation: '', rejectionReasons: [] as string[] },
        { lessonTitle: 'Revision 1', lessonNumber: 1, eligible: true, explanation: '', rejectionReasons: [] as string[] },
        { lessonTitle: 'Wiederholung 1', lessonNumber: undefined, eligible: true, explanation: '', rejectionReasons: [] as string[] },
      ];
      const out = applyLessonIdentityFilter(items, 'lesson:4', 'Lektion 4', true);
      return (
        out.find((o) => o.lessonTitle === 'Lektion 4')!.eligible === true &&
        out.find((o) => o.lessonTitle === 'Revision 1')!.eligible === false &&
        out.find((o) => o.lessonTitle === 'Wiederholung 1')!.eligible === false
      );
    })()
  );
  check('Group code is not a lesson number', lessonIdentity(undefined, 'B1G') === 'title:b1g');
  check('Bare level is not a lesson number', lessonIdentity(undefined, 'B1') === 'title:b1');
  check(
    'Identity source prefers the resolved occurrence, ignores date-derived labels',
    missedIdentityForRequest(
      { found: false },
      { missedLessonNumber: 0, missedLessonTitle: '2026-10-06', missedLessonFromDate: true }
    ) === null
  );
  check(
    'Resolved occurrence provides number and title',
    missedIdentityForRequest(
      { found: true, lessonNumber: 4, lessonTitle: 'Lektion 4' },
      { missedLessonNumber: 0, missedLessonTitle: 'whatever', missedLessonFromDate: true }
    ) === 'lesson:4'
  );
  // Acceptance: B1 group missing Lektion 4 → identity lesson:4, never B1.
  const b1Missed = resolveMissedLesson(
    { missedDate: '2026-10-06', missedLessonTitle: '', level: 'B1.1' },
    [{ date: '2026-10-06', dayName: 'Mardi', startTime: '18:00', endTime: '20:00', groupName: 'B1G', level: 'B1', teacherName: 'T', lessonTitle: 'Lektion 4', lessonNumber: 4 }],
    ['B1G']
  );
  check(
    'B1 occurrence yields Lektion 4 (never B1)',
    b1Missed.found === true &&
      b1Missed.lessonTitle === 'Lektion 4' &&
      b1Missed.lessonNumber === 4 &&
      missedIdentityForRequest(b1Missed, { missedLessonNumber: 0, missedLessonTitle: '', missedLessonFromDate: false }) === 'lesson:4'
  );

  // -- Lesson name without a date resolves against the original group ---------------
  const nameOnlyTimetable = [
    { date: '2026-10-06', dayName: 'Mardi', startTime: '18:00', endTime: '20:00', groupName: 'B1G', level: 'B1', teacherName: 'T', lessonTitle: 'Lektion 5', lessonNumber: 5 },
    { date: '2026-10-13', dayName: 'Mardi', startTime: '18:00', endTime: '20:00', groupName: 'B1G', level: 'B1', teacherName: 'T', lessonTitle: 'Lektion 5', lessonNumber: 5 },
    { date: '2026-10-07', dayName: 'Mercredi', startTime: '18:00', endTime: '20:00', groupName: 'B1H', level: 'B1', teacherName: 'U', lessonTitle: 'Lektion 5', lessonNumber: 5 },
  ];
  const singleName = resolveMissedLesson(
    { missedDate: '', missedLessonTitle: 'Lektion 4', missedLessonNumber: 4, level: 'B1.1' },
    [{ date: '2026-10-06', dayName: 'Mardi', startTime: '18:00', endTime: '20:00', groupName: 'B1G', level: 'B1', teacherName: 'T', lessonTitle: 'Lektion 4', lessonNumber: 4 }],
    ['B1G']
  );
  check(
    'Lesson name without a date resolves to the original-group occurrence',
    singleName.found === true && singleName.date === '2026-10-06' && singleName.lessonTitle === 'Lektion 4'
  );
  const ambiguousName = resolveMissedLesson(
    { missedDate: '', missedLessonTitle: 'Lektion 5', missedLessonNumber: 5, level: 'B1.1' },
    nameOnlyTimetable,
    ['B1G']
  );
  check(
    'Recurring lesson without a date stays ambiguous for review (never fabricated)',
    ambiguousName.found === false && ambiguousName.reason === 'AMBIGUOUS_LESSON' && (ambiguousName.searchedDates || []).length === 2
  );
  const genericName = resolveMissedLesson(
    { missedDate: '', missedLessonTitle: 'Cours raté', missedLessonNumber: 0, level: 'B1.1' },
    nameOnlyTimetable,
    ['B1G']
  );
  check(
    'Generic lesson label without a date reports NO_PARSEABLE_DATE (no fabrication)',
    genericName.found === false && genericName.reason === 'NO_PARSEABLE_DATE'
  );

  // -- Lesson-identity gate shared by both pools -----------------------------------------
  const gateItems = [
    { key: 'a', lessonTitle: 'Lektion 4', lessonNumber: 4, eligible: true, explanation: '', rejectionReasons: [] as string[] },
    { key: 'b', lessonTitle: 'Lektion 2', lessonNumber: 2, eligible: true, explanation: '', rejectionReasons: [] as string[] },
  ];
  const gated = applyLessonIdentityFilter(gateItems, 'lesson:4', 'Lektion 4', true);
  check(
    'Only the exact-lesson occurrence survives (nearer wrong lesson excluded)',
    gated.find((g) => g.key === 'a')!.eligible === true &&
      gated.find((g) => g.key === 'b')!.eligible === false &&
      gated.find((g) => g.key === 'b')!.rejectionReasons.join(' ').includes('Lektion 4')
  );
  const strictEmpty = applyLessonIdentityFilter(gateItems, null, 'leçon manquée', true);
  check(
    'Unknown identity empties strict pools with review reasons (no fabrication)',
    strictEmpty.every((g) => !g.eligible && g.rejectionReasons.join(' ').length > 0)
  );
  const lenient = applyLessonIdentityFilter(gateItems, null, 'leçon manquée', false);
  check('Non-strict pools pass through when identity unknown', lenient.every((g) => g.eligible));

  // -- Proximity-first ordering --------------------------------------------------------------
  const proxItems = [
    { date: '2026-10-25', teacherName: 'Other', eligible: true, matchesPreference: false, satisfiesAfter: false },
    { date: '2026-10-18', teacherName: 'Missed-Teacher', eligible: true, matchesPreference: false, satisfiesAfter: false },
    { date: '2026-10-12', teacherName: 'Other', eligible: false, matchesPreference: false, satisfiesAfter: false },
  ];
  const ordered = orderByProximityToMissed(proxItems, '2026-10-06', 'Missed-Teacher');
  check(
    'Closest valid occurrence ranks first, ineligible last',
    ordered[0].date === '2026-10-18' && ordered[2].eligible === false
  );
  const sameDay = [
    { date: '2026-10-20', teacherName: 'Other', eligible: true, matchesPreference: false, satisfiesAfter: false },
    { date: '2026-10-20', teacherName: 'Missed-Teacher', eligible: true, matchesPreference: false, satisfiesAfter: false },
  ];
  check(
    'Same teacher wins ties without overriding proximity',
    orderByProximityToMissed(sameDay, '2026-10-06', 'Missed-Teacher')[0].teacherName === 'Missed-Teacher'
  );
  check(
    'Time overlap detected honestly',
    rangesOverlap('18:00', '20:00', '19:00', '21:00') === true && rangesOverlap('18:00', '20:00', '20:00', '22:00') === false
  );

  // -- French month-name dates -------------------------------------------------------------
  check(
    'French month-name date extracted (6 octobre 2026)',
    JSON.stringify(extractMentionedDates('absent le 6 octobre 2026', 2026)) === JSON.stringify(['2026-10-06'])
  );
  check(
    'Accented/abbreviated months tolerated, year defaulted when omitted',
    extractMentionedDates('cours raté du 12 sept', 2026).includes('2026-09-12') &&
      extractMentionedDates('le 3 FÉVRIER 2027', 2026).includes('2027-02-03')
  );
  check(
    'Impossible calendar dates rejected even in month-name form',
    extractMentionedDates('31 février 2026', 2026).length === 0
  );

  // -- Unverifiable conflicts stay eligible but flagged ---------------------------------
  const timeless = buildPlanningCandidates(
    [
      { id: 't1', date: '2026-10-21', dayName: 'Mercredi', startTime: '', endTime: '', groupName: 'A1B', level: 'A1.1', teacherName: 'T', lessonTitle: 'L2' },
      { id: 't0', date: '2026-10-21', dayName: 'Mercredi', startTime: '', endTime: '', groupName: 'A1A', level: 'A1.1', teacherName: 'T', lessonTitle: 'L0' },
    ],
    {
      sessionId: 's', level: 'A1.1', today: '2026-10-10', resolvedGroups: ['A1A'],
      preferredDate: null, preferredAfter: null, missedIdentity: 'lesson:2', missedLabel: 'L2',
    }
  );
  const timelessCand = timeless.find((c) => c.lessonId === 't1')!;
  check(
    'Missing times never fabricate a conflict (eligible + flagged)',
    timelessCand.eligible === true && timelessCand.conflictUnverified === true
  );

  // -- Planning confirm validation ------------------------------------------------
  const planSlots = [{ id: 's1', schoolSessionId: 'sess-acc', level: 'A1.1', date: '2026-10-20', isActive: true, maxCapacity: 3, bookedCount: 0 }];
  const planSession = { id: 'sess-acc', startDate: '2026-09-01', endDate: '2026-12-31' };
  const planTtFull = planTt.map((l) => ({ ...l, schoolSessionId: 'sess-acc' }));
  const planOk = validatePlanningConfirm(baseRequest({ schoolSessionId: 'sess-acc' }), planTtFull, 'l1', planSession, '2026-10-10');
  check('Valid Planning lesson confirms with its own date', planOk.ok === true && planOk.scheduledDate === '2026-10-20');
  check(
    'Unknown lesson rejected',
    validatePlanningConfirm(baseRequest({ schoolSessionId: 'sess-acc' }), planTtFull, 'nope', planSession, '2026-10-10').error === 'LESSON_NOT_FOUND'
  );
  check(
    'Past lesson rejected',
    validatePlanningConfirm(baseRequest({ schoolSessionId: 'sess-acc' }), planTtFull, 'l2', planSession, '2026-10-10').error === 'DATE_PASSED'
  );
  check(
    'Identical planning confirmation is idempotent',
    validatePlanningConfirm(
      baseRequest({ schoolSessionId: 'sess-acc', status: 'APPROVED', confirmedLesson: { lessonId: 'l1', date: '2026-10-20', dayName: 'M', startTime: '18:00', endTime: '20:00', groupName: 'A1B', teacherName: 'T2', lessonTitle: 'L2' } }),
      planTtFull,
      'l1',
      planSession,
      '2026-10-10'
    ).duplicate === true
  );

  // -- Direct status transitions -----------------------------------------------------
  const treated = baseRequest({
    status: 'APPROVED',
    sourceStatus: 'planned_other_day',
    scheduledDate: '2026-10-20',
    confirmedSlotId: 's1',
    aiAnalysis: { requestId: 'x', schoolSessionId: 'sess-acc', status: 'AVAILABLE', model: 'm', schemaVersion: 1 as const, analyzedAt: 't', sourceHash: 'h', summary: 's', missingInformation: [], ambiguities: [], suggestedQuestions: [], needsManualContact: false, retryCount: 0 },
  });
  const toUntreated = computeStatusTransition(treated, 'UNTREATED', undefined, planSlots, '2026-10-10', 'admin');
  check(
    'UNTREATED resets state and releases the seat, keeps AI intact',
    toUntreated.updated?.status === 'NEW' &&
      toUntreated.updated?.sourceStatus === 'untreated' &&
      toUntreated.updated?.confirmedSlotId === undefined &&
      toUntreated.nextSlots?.find((s) => s.id === 's1')?.bookedCount === 0 &&
      toUntreated.updated?.aiAnalysis?.status === 'AVAILABLE'
  );
  const toToday = computeStatusTransition(baseRequest({}), 'PLANNED_TODAY', undefined, planSlots, '2026-10-10', 'admin');
  check(
    'PLANNED_TODAY stamps today with today color',
    toToday.updated?.status === 'APPROVED' && toToday.updated?.sourceStatus === 'planned_today' && toToday.updated?.scheduledDate === '2026-10-10'
  );
  const toOther = computeStatusTransition(baseRequest({}), 'PLANNED_OTHER', '2026-10-25', planSlots, '2026-10-10', 'admin');
  check(
    'PLANNED_OTHER stamps the given date',
    toOther.updated?.sourceStatus === 'planned_other_day' && toOther.updated?.scheduledDate === '2026-10-25'
  );
  const toRejected = computeStatusTransition(treated, 'REJECTED', undefined, [{ ...planSlots[0], bookedCount: 1 }], '2026-10-10', 'admin');
  check(
    'REJECTED cancels and releases the seat',
    toRejected.updated?.status === 'CANCELLED' && toRejected.nextSlots?.find((s) => s.id === 's1')?.bookedCount === 0
  );
  const dupStatus = computeStatusTransition(
    baseRequest({ status: 'CANCELLED', sourceStatus: 'rejected' }),
    'REJECTED',
    undefined,
    planSlots,
    '2026-10-10',
    'admin'
  );
  check('Identical status selection is idempotent', dupStatus.duplicate === true && !dupStatus.updated);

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
    'Conflict detection scoped strictly to the student own group',
    scopeTimetableForConflict(tt, 'sess-a', ['mine']).length === 1
  );
  check(
    'Unresolved group never borrows another group timetable for conflicts',
    scopeTimetableForConflict(tt, 'sess-a', []).length === 0
  );
  check(
    'Resolved group with no timetable rows returns empty conflict scope',
    scopeTimetableForConflict(tt, 'sess-a', ['GHOST']).length === 0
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

  // -- computeRecommendationForRequest (shared /recommend & /recommend-bulk) ----
  const snap: AppDataPayload = {
    activeSessionId: 'sess-dec',
    schoolSessions: [
      { id: 'sess-dec', name: 'Décembre 2026', shortCode: 'DEC26', startDate: '2026-12-01', endDate: '2099-12-31', status: 'ACTIVE' as any, totalStudents: 0, totalRequests: 0 },
    ],
    teachers: [],
    students: [],
    timetable: [
      {
        id: 'tt-dec-1',
        schoolSessionId: 'sess-dec',
        groupId: 'grp-a1a',
        groupName: 'A1A-DEC26',
        level: 'A1.1',
        teacherId: 't-1',
        teacherName: 'Frau Amina',
        dayOfWeek: 2,
        dayName: 'Mardi',
        startTime: '18:00',
        endTime: '20:00',
        date: '2099-12-02',
        lessonTitle: 'Lektion 4',
        lessonNumber: 4,
        category: 'Lesson',
      } as any,
      {
        id: 'tt-dec-2',
        schoolSessionId: 'sess-dec',
        groupId: 'grp-a1b',
        groupName: 'A1B',
        level: 'A1.1',
        teacherId: 't-2',
        teacherName: 'Frau Sara',
        dayOfWeek: 4,
        dayName: 'Jeudi',
        startTime: '18:00',
        endTime: '20:00',
        date: '2099-12-10',
        lessonTitle: 'Lektion 4',
        lessonNumber: 4,
        category: 'Lesson',
      } as any,
    ],
    slots: [
      {
        id: 'slot-ok',
        schoolSessionId: 'sess-dec',
        lessonId: 'tt-dec-1',
        lessonTitle: 'Lektion 4',
        level: 'A1.1',
        teacherId: 't-2',
        teacherName: 'Frau Sara',
        date: '2099-12-11',
        dayOfWeek: 'Vendredi',
        startTime: '18:00',
        endTime: '20:00',
        maxCapacity: 5,
        bookedCount: 0,
        isActive: true,
      },
      {
        id: 'slot-full',
        schoolSessionId: 'sess-dec',
        lessonId: 'tt-dec-1',
        lessonTitle: 'Lektion 4',
        level: 'A1.1',
        teacherId: 't-2',
        teacherName: 'Frau Sara',
        date: '2099-12-12',
        dayOfWeek: 'Samedi',
        startTime: '18:00',
        endTime: '20:00',
        maxCapacity: 2,
        bookedCount: 2,
        isActive: true,
      },
    ],
    requests: [
      baseRequest({
        id: 'REQ-COMP-1',
        schoolSessionId: 'sess-dec',
        level: 'A1.1',
        regularGroupId: 'A1A/DEC26',
        submittedGroup: 'A1A/DEC26',
        missedDate: '2099-12-02',
        missedLessonTitle: 'Lektion 4',
        missedLessonNumber: 4,
      }),
      baseRequest({
        id: 'REQ-COMP-DONE',
        schoolSessionId: 'sess-dec',
        level: 'A1.1',
        status: 'CANCELLED',
        sourceStatus: 'rejected',
      }),
    ],
    exceptions: [],
    schedulingConfig: DEFAULT_SCHEDULING_CONFIG,
    updatedAt: '2026-12-01T00:00:00Z',
  };

  const singleOutcome = computeRecommendationForRequest(snap, 'REQ-COMP-1');
  check(
    'computeRecommendationForRequest resolves A1A/DEC26 against Planning and keeps full slots eligible for multi-student makeups',
    singleOutcome.ok === true &&
      singleOutcome.payload.groupMatch.state === 'normalized' &&
      singleOutcome.payload.groupMatch.candidates[0] === 'A1A-DEC26' &&
      singleOutcome.payload.candidates.filter((c: any) => c.eligible).length === 2
  );
  const bulkOutcome = computeRecommendationForRequest(snap, 'REQ-COMP-1', { eligibleOnly: true });
  check(
    'computeRecommendationForRequest eligibleOnly keeps payload compact while retaining diagnostics',
    bulkOutcome.ok === true &&
      bulkOutcome.payload.candidates.every((c: any) => c.eligible) &&
      bulkOutcome.payload.planningCandidates.every((c: any) => c.eligible) &&
      bulkOutcome.payload.diagnostics.slotPool === 2
  );
  const missingOutcome = computeRecommendationForRequest(snap, 'REQ-NOPE');
  check(
    'computeRecommendationForRequest reports 404 on unknown request',
    missingOutcome.ok === false && missingOutcome.status === 404
  );
  const doneOutcome = computeRecommendationForRequest(snap, 'REQ-COMP-DONE');
  check(
    'computeRecommendationForRequest returns idempotent outcome for already-treated request',
    doneOutcome.ok === true && doneOutcome.payload.alreadyTreated === true
  );

  // -- Dynamic Africa/Algiers missed-lesson date interpretation ----------------
  const novRef = new Date('2026-11-15T12:00:00Z');
  const decRef = new Date('2026-12-10T12:00:00Z');
  // 2026-11-30 23:30 UTC is already 2026-12-01 00:30 in Africa/Algiers (GMT+1).
  const algiersRolloverRef = new Date('2026-11-30T23:30:00Z');

  check(
    'Day-only variations resolve dynamically to current Algiers month/year (Nov 2026)',
    extractMentionedDates('le 29', { referenceDate: novRef })[0] === '2026-11-29' &&
      extractMentionedDates('29', { allowBareDay: true, referenceDate: novRef })[0] === '2026-11-29' &&
      extractMentionedDates('le 5', { referenceDate: novRef })[0] === '2026-11-05' &&
      extractMentionedDates('le 12', { referenceDate: novRef })[0] === '2026-11-12' &&
      extractMentionedDates('cours le 29', { referenceDate: novRef })[0] === '2026-11-29'
  );
  check(
    'Day-only variations roll dynamically to December 2026 and respect Africa/Algiers GMT+1 boundary',
    extractMentionedDates('le 5', { referenceDate: decRef })[0] === '2026-12-05' &&
      extractMentionedDates('le 29', { referenceDate: decRef })[0] === '2026-12-29' &&
      extractMentionedDates('le 5', { referenceDate: algiersRolloverRef })[0] === '2026-12-05'
  );
  check(
    'Explicit month and year override dynamic current month/year defaults',
    extractMentionedDates('le 6 octobre 2026', { referenceDate: novRef }).join(',') === '2026-10-06' &&
      extractMentionedDates('le 15 janvier 2027', { referenceDate: novRef }).join(',') === '2027-01-15'
  );
  check(
    'Impossible calendar dates (31 février, le 31 avril, le 31 in Nov) are strictly rejected',
    extractMentionedDates('31 février', { referenceDate: novRef }).length === 0 &&
      extractMentionedDates('le 31 avril', { referenceDate: novRef }).length === 0 &&
      extractMentionedDates('le 31', { referenceDate: novRef }).length === 0 &&
      hasInvalidCalendarDateMention('31 février', { referenceDate: novRef }) === true &&
      hasInvalidCalendarDateMention('le 31 avril', { referenceDate: novRef }) === true
  );
  check(
    'Lesson numbers, times, and level codes never falsely parse as calendar days',
    extractMentionedDates('Leçon 5 · Lektion 4 · A1.2 · 19:00 · 18h30', { allowBareDay: false, referenceDate: novRef }).length === 0 &&
      parseStudentPreferredDate(baseRequest({ missedDate: '', reason: 'Malade à 18:00', missedLessonTitle: 'Lektion 4' }), novRef) === null
  );
  check(
    'Dedicated date fields resolve bare day while preserving raw student text verbatim',
    (() => {
      const f = resolveMissedDateFields('le 29', { referenceDate: novRef });
      return f.missedDate === '2026-11-29' && f.missedDateRaw === 'le 29' && f.missedDates.join(',') === '2026-11-29';
    })()
  );
  check(
    'parseStudentPreferredDate and parseStudentPreferredAfter honor day-only expressions dynamically',
    parseStudentPreferredDate(baseRequest({ missedDate: 'le 29', missedDateRaw: 'le 29' }), novRef) === '2026-11-29' &&
      parseStudentPreferredDate(baseRequest({ missedDate: '29', missedDateRaw: '29' }), novRef) === '2026-11-29' &&
      parseStudentPreferredAfter(baseRequest({ missedDate: '', reason: 'disponible après le 12' }), novRef) === '2026-11-12'
  );

  // Full resolveMissedLesson integration with "le 29" / bare "29" / invalid date
  const novPlanning = [
    {
      date: '2026-11-29',
      dayName: 'Dimanche',
      startTime: '18:00',
      endTime: '20:00',
      groupName: 'A1A-NOV26',
      level: 'A1.1',
      teacherName: 'Herr Nadia',
      lessonTitle: 'Lektion 6',
      lessonNumber: 6,
    },
  ];
  const resolvedLe29 = resolveMissedLesson(
    baseRequest({ level: 'A1.1', missedDate: 'le 29', missedDateRaw: 'le 29', missedLessonTitle: 'cours le 29' }),
    novPlanning,
    ['A1A-NOV26'],
    novRef
  );
  const resolvedInvalid = resolveMissedLesson(
    baseRequest({ level: 'A1.1', missedDate: '31 février', missedDateRaw: '31 février', missedLessonTitle: 'Cours raté' }),
    novPlanning,
    ['A1A-NOV26'],
    novRef
  );
  check(
    'resolveMissedLesson locates exact Planning lesson from "le 29" and flags invalid calendar dates honestly',
    resolvedLe29.found === true &&
      resolvedLe29.date === '2026-11-29' &&
      resolvedLe29.lessonTitle === 'Lektion 6' &&
      resolvedInvalid.found === false &&
      resolvedInvalid.invalidDate === true
  );

  // -- DEC26 B1D bare-day resolution + zero "Conflit x373" regression ----------
  check(
    'baseLevel normalizes DEC26 group-derived levels (B1D, A2D, B1 (Déc))',
    baseLevel('B1D') === 'b1' && baseLevel('A2D') === 'a2' && baseLevel('B1 (Déc)') === 'b1'
  );

  const nov30Ref = new Date('2026-11-30T12:00:00Z');
  const decSession = {
    id: 'sess-dec26',
    name: 'Décembre 2026',
    shortCode: 'DEC26',
    startDate: '2026-12-01',
    endDate: '2026-12-31',
    status: 'UPCOMING' as any,
    totalStudents: 0,
    totalRequests: 0,
  };
  const decPlanning = [
    {
      id: 'tt-b1d-03',
      schoolSessionId: 'sess-dec26',
      groupId: 'grp-b1d',
      groupName: 'B1D-DEC26',
      level: 'B1.1',
      teacherId: 't-b1',
      teacherName: 'Herr Sami',
      dayOfWeek: 4,
      dayName: 'Jeudi',
      startTime: '18:00',
      endTime: '20:00',
      date: '2026-12-03',
      lessonTitle: 'Lektion 3',
      lessonNumber: 3,
      category: 'Lesson',
    },
    {
      id: 'tt-b1d-31',
      schoolSessionId: 'sess-dec26',
      groupId: 'grp-b1d',
      groupName: 'B1D-DEC26',
      level: 'B1.1',
      teacherId: 't-b1',
      teacherName: 'Herr Sami',
      dayOfWeek: 4,
      dayName: 'Jeudi',
      startTime: '18:00',
      endTime: '20:00',
      date: '2026-12-31',
      lessonTitle: 'Lektion 11',
      lessonNumber: 11,
      category: 'Lesson',
    },
    // Same-level future lesson with DIFFERENT lesson number (should never trigger Conflit xN)
    {
      id: 'tt-b1a-03-other-lesson',
      schoolSessionId: 'sess-dec26',
      groupId: 'grp-b1a',
      groupName: 'B1A-DEC26',
      level: 'B1.1',
      teacherId: 't-b1a',
      teacherName: 'Frau Ines',
      dayOfWeek: 4,
      dayName: 'Jeudi',
      startTime: '18:00',
      endTime: '20:00',
      date: '2026-12-03',
      lessonTitle: 'Lektion 9',
      lessonNumber: 9,
      category: 'Lesson',
    },
    // 15 overlapping cross-level (A1/A2/B2) rows on Dec 3 & Dec 31 at 18:00
    ...Array.from({ length: 15 }, (_, idx) => ({
      id: `tt-other-lvl-${idx}`,
      schoolSessionId: 'sess-dec26',
      groupId: `grp-other-${idx}`,
      groupName: `${idx % 3 === 0 ? 'A1A' : idx % 3 === 1 ? 'A2B' : 'B2C'}-${idx}`,
      level: idx % 3 === 0 ? 'A1.1' : idx % 3 === 1 ? 'A2.1' : 'B2.1',
      teacherId: `t-o-${idx}`,
      teacherName: `Prof ${idx}`,
      dayOfWeek: 4,
      dayName: 'Jeudi',
      startTime: '18:00',
      endTime: '20:00',
      date: idx % 2 === 0 ? '2026-12-03' : '2026-12-31',
      lessonTitle: 'Lektion 3',
      lessonNumber: 3,
      category: 'Lesson',
    })),
  ];

  const decLe3 = resolveMissedLesson(
    baseRequest({ level: 'B1D', missedDate: 'le 3', missedDateRaw: 'le 3', missedLessonTitle: '' }),
    decPlanning,
    ['B1D-DEC26'],
    nov30Ref,
    decSession
  );
  const decLe31 = resolveMissedLesson(
    baseRequest({ level: 'B1D', missedDate: 'le 31', missedDateRaw: 'le 31', missedLessonTitle: '' }),
    decPlanning,
    ['B1D-DEC26'],
    nov30Ref,
    decSession
  );
  check(
    'resolveMissedLesson resolves "le 3" and "le 31" in DEC26 even when current Algiers date is Nov 30',
    decLe3.found === true &&
      decLe3.date === '2026-12-03' &&
      decLe3.lessonTitle === 'Lektion 3' &&
      decLe31.found === true &&
      decLe31.date === '2026-12-31' &&
      decLe31.lessonTitle === 'Lektion 11'
  );

  const decSnap: AppDataPayload = {
    activeSessionId: 'sess-dec26',
    schoolSessions: [decSession],
    teachers: [],
    students: [],
    timetable: decPlanning as any,
    slots: [],
    requests: [
      baseRequest({
        id: 'REQ-DEC-B1D',
        schoolSessionId: 'sess-dec26',
        level: 'B1D',
        regularGroupId: 'B1D decembre',
        submittedGroup: 'B1D decembre',
        missedDate: 'le 3',
        missedDateRaw: 'le 3',
        missedLessonTitle: 'Lektion 3',
        missedLessonNumber: 3,
      }),
    ],
    exceptions: [],
    schedulingConfig: DEFAULT_SCHEDULING_CONFIG,
    updatedAt: '2026-11-30T12:00:00Z',
  };

  const decOutcome = computeRecommendationForRequest(decSnap, 'REQ-DEC-B1D', { referenceDate: nov30Ref });
  const decExplainText = (decOutcome.ok ? decOutcome.payload.noSessionExplanation || [] : []).join(' | ');
  check(
    'DEC26 zero-result explanation filters cross-level & wrong-lesson rows (no Conflit x15 or Niveau incompatible spam)',
    decOutcome.ok === true &&
      !/Conflit/i.test(decExplainText) &&
      !/Niveau incompatible/i.test(decExplainText) &&
      decExplainText.includes('Lektion 3')
  );

  const frAgent = (translations.fr as any).agent || {};
  const enAgent = (translations.en as any).agent || {};
  for (const key of ['copyMsg', 'copiedMsg', 'retryMsg', 'editMsg', 'detailsLabel', 'hideDetailsLabel', 'editingNotice', 'cancelEdit']) {
    check(
      `agent.${key} exists in both FR and EN`,
      typeof frAgent[key] === 'string' && frAgent[key].length > 0 && typeof enAgent[key] === 'string' && enAgent[key].length > 0
    );
  }

  check(
    'baseLevel handles B1D, A2D, Niveau A2, and DEC26 suffixes without misparsing DEC26',
    baseLevel('B1D') === 'b1' &&
      baseLevel('A2D') === 'a2' &&
      baseLevel('Niveau A2') === 'a2' &&
      baseLevel('Allemand B1.1 (DEC26)') === 'b1' &&
      baseLevel('DEC26') === 'dec26'
  );

  const a2PrefixedSnap: AppDataPayload = {
    ...decSnap,
    requests: [
      baseRequest({
        id: 'REQ-DEC-A2D',
        schoolSessionId: 'sess-dec26',
        level: 'Niveau A2D',
        regularGroupId: 'A2D decembre',
        submittedGroup: 'A2D decembre',
        regularSchedule: '',
        missedDate: 'le 3',
        missedDateRaw: 'le 3',
        missedLessonTitle: 'Lektion 3',
        missedLessonNumber: 3,
      }),
    ],
  };
  const a2PrefixedOut = computeRecommendationForRequest(a2PrefixedSnap, 'REQ-DEC-A2D', { referenceDate: nov30Ref });
  const a2Explain = (a2PrefixedOut.ok ? a2PrefixedOut.payload.noSessionExplanation || [] : []).join(' | ');
  check(
    'Prefixed DEC26 A2D level excludes all B1/A1/B2 lessons without Conflit xN spam',
    a2PrefixedOut.ok === true &&
      !/Conflit/i.test(a2Explain) &&
      !/Niveau incompatible/i.test(a2Explain)
  );

  // -- Same-day candidates ALWAYS sort last (never first when alternatives exist) --
  const sameDayRanked = rankCandidatesWithPreference(
    [
      cand('s-same', '2026-10-06', 100, true),
      cand('s-next', '2026-10-08', 40, true),
      cand('s-bad', '2026-10-07', 99, false),
    ],
    '2026-10-06',
    null,
    '2026-10-06'
  );
  check(
    'rankCandidatesWithPreference puts same-day eligible after non-same-day eligible, and before ineligible',
    sameDayRanked[0].slotId === 's-next' &&
      sameDayRanked[1].slotId === 's-same' &&
      sameDayRanked[1].isSameDay === true &&
      sameDayRanked[2].slotId === 's-bad'
  );

  const proxWithSameDay = orderByProximityToMissed(
    [
      { date: '2026-10-06', teacherName: 'Missed-Teacher', eligible: true, matchesPreference: true, satisfiesAfter: true },
      { date: '2026-10-12', teacherName: 'Other', eligible: true, matchesPreference: false, satisfiesAfter: true },
    ],
    '2026-10-06',
    'Missed-Teacher'
  );
  check(
    'orderByProximityToMissed sorts same-day strictly after later dates even with matching teacher',
    proxWithSameDay[0].date === '2026-10-12' && proxWithSameDay[1].date === '2026-10-06'
  );

  const planSameDay = buildPlanningCandidates(
    [
      { id: 'tt-same', date: '2026-10-06', dayName: 'Mardi', startTime: '18:00', endTime: '20:00', groupName: 'G', level: 'B2', teacherName: 'T', lessonTitle: 'L2' },
      { id: 'tt-diff', date: '2026-10-10', dayName: 'Samedi', startTime: '18:00', endTime: '20:00', groupName: 'B2A', level: 'B2', teacherName: 'T2', lessonTitle: 'L2' },
    ],
    {
      sessionId: 's',
      level: 'B2',
      today: '2026-10-01',
      resolvedGroups: ['B2H'],
      preferredDate: '2026-10-06',
      preferredAfter: null,
      missedDate: '2026-10-06',
      missedIdentity: 'lesson:2',
      missedLabel: 'L2',
    }
  );
  const sameEntry = planSameDay.find((c) => c.lessonId === 'tt-same');
  const diffEntry = planSameDay.find((c) => c.lessonId === 'tt-diff');
  check(
    'buildPlanningCandidates strictly excludes same-date lesson and formats {Level}{Group} on eligible',
    Boolean(diffEntry?.eligible && diffEntry.explanation.includes('B2A')) &&
      sameEntry?.eligible === false &&
      sameEntry?.rejectionReasons.some((r) => r.includes('Même date que le cours manqué'))
  );

  const engineSlots = [
    slot('eng-same', { date: '2026-10-06', teacherName: 'Herr Test', startTime: '18:00', endTime: '20:00', dayOfWeek: 'Mardi', lessonTitle: 'Leçon 5 : Perfekt' }),
    slot('eng-diff', { date: '2026-10-11', teacherName: 'Other', startTime: '16:00', endTime: '18:00', dayOfWeek: 'Dimanche', lessonTitle: 'Leçon 5 : Perfekt' }),
  ];
  const engineRes = evaluateCandidateSlots(
    baseRequest({ missedDate: '2026-10-06', regularTeacherName: 'Herr Test' }),
    engineSlots as any,
    [],
    [],
    DEFAULT_SCHEDULING_CONFIG,
    '2026-10-01'
  );
  const engSame = engineRes.find((c) => c.slot.id === 'eng-same');
  const engDiff = engineRes.find((c) => c.slot.id === 'eng-diff');
  check(
    'evaluateCandidateSlots excludes missed original date as replacement and keeps future different-day slot eligible',
    engDiff?.isEligible === true &&
      engSame?.isEligible === false &&
      Boolean(engSame?.rejectionReasons.some((r) => r.includes('Même date que le cours manqué')))
  );

  // -- Bulk treat PLANNED_OTHER without date & PLANNED_TODAY --
  const bulkOtherTransition = computeStatusTransition(
    baseRequest({ id: 'REQ-BULK-OTHER', status: 'NEW', sourceStatus: 'untreated', confirmedSlotId: 'slot-1' }),
    'PLANNED_OTHER',
    undefined,
    [{ id: 'slot-1', date: '2026-10-10', bookedCount: 1, maxCapacity: 5 }],
    '2026-10-08',
    'admin@odak.dz (bulk)'
  );
  check(
    'computeStatusTransition supports PLANNED_OTHER without date and writes clean audit text',
    bulkOtherTransition.duplicate !== true &&
      bulkOtherTransition.updated?.status === 'APPROVED' &&
      bulkOtherTransition.updated?.sourceStatus === 'planned_other_day' &&
      bulkOtherTransition.updated?.scheduledDate === undefined &&
      bulkOtherTransition.updated?.confirmedSlotId === undefined &&
      bulkOtherTransition.nextSlots?.[0].bookedCount === 0 &&
      bulkOtherTransition.updated?.auditLog[0].details.includes('scheduled another day') &&
      !bulkOtherTransition.updated?.auditLog[0].details.includes('undefined')
  );
  const bulkTodayTransition = computeStatusTransition(
    baseRequest({ id: 'REQ-BULK-TODAY', status: 'NEW', sourceStatus: 'untreated' }),
    'PLANNED_TODAY',
    undefined,
    [],
    '2026-10-08',
    'admin@odak.dz (bulk)'
  );
  check(
    'computeStatusTransition supports PLANNED_TODAY with Algiers today date',
    bulkTodayTransition.duplicate !== true &&
      bulkTodayTransition.updated?.status === 'APPROVED' &&
      bulkTodayTransition.updated?.sourceStatus === 'planned_today' &&
      bulkTodayTransition.updated?.scheduledDate === '2026-10-08'
  );

  // -- Module / Kapitel canonical identity & matching --
  check(
    'lessonIdentity preserves Kapitel + Modul distinction and matches across short/full labels',
    lessonIdentity(2, 'Kapitel 2 - Modul 3-4') === 'chapter:2:modul:3-4' &&
      lessonIdentity(2, 'Kapitel 2 - Modul 1-2') === 'chapter:2:modul:1-2' &&
      lessonIdentitiesMatch('chapter:2:modul:3-4', 'modul:3-4') === true &&
      lessonIdentitiesMatch('chapter:2:modul:3-4', lessonIdentity(0, 'K2 M3-4')) === true &&
      lessonIdentitiesMatch('chapter:2:modul:3-4', 'chapter:2:modul:1-2') === false
  );

  // -- Exact Bulk Treatment screenshot scenario: B2C & B2C/DEC2026, Kapitel 2 - Modul 3-4 (#2), maxCapacity: 0 --
  const dec26Session = {
    id: 'sess-dec26',
    name: 'Session Décembre 2026',
    shortCode: 'DEC26',
    startDate: '2026-11-28',
    endDate: '2026-12-30',
    status: 'ACTIVE' as const,
    totalStudents: 20,
    totalRequests: 3,
  };
  const dec26Timetable = [
    // Missed lesson in B2C on 2026-12-08 (with maxCapacity: 0 default!)
    {
      id: 'tt-b2c-missed',
      schoolSessionId: 'sess-dec26',
      groupId: 'B2C',
      groupName: 'B2C',
      level: 'B2',
      teacherId: 't-k',
      teacherName: 'Kamel',
      dayOfWeek: 2,
      dayName: 'Mardi',
      startTime: '18:00',
      endTime: '20:00',
      date: '2026-12-08',
      lessonTitle: 'Kapitel 2 - Modul 3-4',
      lessonNumber: 2,
      category: 'Lesson',
      currentCapacity: 0,
      maxCapacity: 0,
    },
    // B2C's own future lesson on 2026-12-11 18:00-20:00 (creates own-group conflict for B2E on Dec 11)
    {
      id: 'tt-b2c-own-dec11',
      schoolSessionId: 'sess-dec26',
      groupId: 'B2C',
      groupName: 'B2C',
      level: 'B2',
      teacherId: 't-k',
      teacherName: 'Kamel',
      dayOfWeek: 5,
      dayName: 'Vendredi',
      startTime: '18:00',
      endTime: '20:00',
      date: '2026-12-11',
      lessonTitle: 'Kapitel 2 - Modul 5-6',
      lessonNumber: 2,
      category: 'Lesson',
      currentCapacity: 0,
      maxCapacity: 0,
    },
    // Same-day other group (2026-12-08) -> MUST be excluded!
    {
      id: 'tt-b2a-sameday',
      schoolSessionId: 'sess-dec26',
      groupId: 'B2A',
      groupName: 'B2A',
      level: 'B2',
      teacherId: 't-s',
      teacherName: 'Sonia',
      dayOfWeek: 2,
      dayName: 'Mardi',
      startTime: '16:00',
      endTime: '18:00',
      date: '2026-12-08',
      lessonTitle: 'Kapitel 2 - Modul 3-4',
      lessonNumber: 2,
      category: 'Lesson',
      currentCapacity: 0,
      maxCapacity: 0,
    },
    // Past session (2026-12-07) -> MUST be excluded!
    {
      id: 'tt-b2d-past',
      schoolSessionId: 'sess-dec26',
      groupId: 'B2D',
      groupName: 'B2D',
      level: 'B2',
      teacherId: 't-n',
      teacherName: 'Nadia',
      dayOfWeek: 1,
      dayName: 'Lundi',
      startTime: '18:00',
      endTime: '20:00',
      date: '2026-12-07',
      lessonTitle: 'Kapitel 2 - Modul 3-4',
      lessonNumber: 2,
      category: 'Lesson',
      currentCapacity: 0,
      maxCapacity: 0,
    },
    // Wrong module same chapter (Kapitel 2 - Modul 1-2) -> MUST be excluded!
    {
      id: 'tt-b2b-wrong-mod',
      schoolSessionId: 'sess-dec26',
      groupId: 'B2B',
      groupName: 'B2B',
      level: 'B2',
      teacherId: 't-r',
      teacherName: 'Rym',
      dayOfWeek: 3,
      dayName: 'Mercredi',
      startTime: '18:00',
      endTime: '20:00',
      date: '2026-12-09',
      lessonTitle: 'Kapitel 2 - Modul 1-2',
      lessonNumber: 2,
      category: 'Lesson',
      currentCapacity: 0,
      maxCapacity: 0,
    },
    // Own-group conflict on 2026-12-11 -> MUST be excluded!
    {
      id: 'tt-b2e-conflict',
      schoolSessionId: 'sess-dec26',
      groupId: 'B2E',
      groupName: 'B2E',
      level: 'B2',
      teacherId: 't-l',
      teacherName: 'Lina',
      dayOfWeek: 5,
      dayName: 'Vendredi',
      startTime: '18:00',
      endTime: '20:00',
      date: '2026-12-11',
      lessonTitle: 'Modul 3-4',
      lessonNumber: 0,
      category: 'Lesson',
      currentCapacity: 0,
      maxCapacity: 0,
    },
    // Eligible closest future replacement on 2026-12-09 (Modul 3-4, maxCapacity: 0)
    {
      id: 'tt-b2a-dec09',
      schoolSessionId: 'sess-dec26',
      groupId: 'B2A',
      groupName: 'B2A',
      level: 'B2',
      teacherId: 't-s',
      teacherName: 'Sonia',
      dayOfWeek: 3,
      dayName: 'Mercredi',
      startTime: '18:00',
      endTime: '20:00',
      date: '2026-12-09',
      lessonTitle: 'Modul 3-4',
      lessonNumber: 0,
      category: 'Lesson',
      currentCapacity: 0,
      maxCapacity: 0,
    },
    // Eligible second future replacement on 2026-12-10 (K2 M3-4)
    {
      id: 'tt-b2d-dec10',
      schoolSessionId: 'sess-dec26',
      groupId: 'B2D',
      groupName: 'B2D',
      level: 'B2',
      teacherId: 't-n',
      teacherName: 'Nadia',
      dayOfWeek: 4,
      dayName: 'Jeudi',
      startTime: '18:00',
      endTime: '20:00',
      date: '2026-12-10',
      lessonTitle: 'K2 M3-4',
      lessonNumber: 2,
      category: 'Lesson',
      currentCapacity: 0,
      maxCapacity: 0,
    },
  ];
  const reqB2C_1 = baseRequest({
    id: 'REQ-BULK-1',
    schoolSessionId: 'sess-dec26',
    studentId: 'stu-imp-10',
    studentName: 'Meriem Khelifi',
    studentPhone: '0551001122',
    studentEmail: 'meriem@odak.dz',
    level: 'B2',
    regularGroupId: 'B2C',
    submittedGroup: 'B2C',
    missedLessonNumber: 2,
    missedLessonTitle: 'Kapitel 2 - Modul 3-4',
    missedDate: '2026-12-08',
    missedDateRaw: '08/12/2026',
    status: 'NEW',
  });
  const reqB2C_2 = baseRequest({
    id: 'REQ-BULK-2',
    schoolSessionId: 'sess-dec26',
    studentId: 'stu-imp-11',
    studentName: 'Meriem Khelifi',
    studentPhone: '0551001122',
    studentEmail: 'meriem@odak.dz',
    level: 'B2',
    regularGroupId: 'B2C',
    submittedGroup: 'B2C',
    missedLessonNumber: 2,
    missedLessonTitle: 'Kapitel 2 - Modul 3-4',
    missedDate: '2026-12-08',
    missedDateRaw: '08/12/2026',
    status: 'NEW',
  });
  const reqB2C_DEC2026 = baseRequest({
    id: 'REQ-BULK-3',
    schoolSessionId: 'sess-dec26',
    studentId: 'stu-imp-12',
    studentName: 'Yacine Mansouri',
    studentPhone: '0552998877',
    studentEmail: 'yacine@odak.dz',
    level: 'B2',
    regularGroupId: 'B2C/DEC2026',
    submittedGroup: 'B2C/DEC2026',
    missedLessonNumber: 2,
    missedLessonTitle: 'Kapitel 2 - Modul 3-4',
    missedDate: '2026-12-08',
    missedDateRaw: '08/12/2026',
    status: 'NEW',
  });
  const dec26AppData: AppDataPayload = {
    activeSessionId: 'sess-dec26',
    schoolSessions: [dec26Session],
    teachers: [],
    students: [],
    timetable: dec26Timetable as any,
    slots: [],
    requests: [reqB2C_1, reqB2C_2, reqB2C_DEC2026],
    exceptions: [],
    schedulingConfig: DEFAULT_SCHEDULING_CONFIG,
    updatedAt: '2026-12-08T08:00:00Z',
  };
  const groupRes1 = resolveGroupAgainstPlanning(reqB2C_1, dec26Timetable as any, dec26Session as any);
  const groupRes3 = resolveGroupAgainstPlanning(reqB2C_DEC2026, dec26Timetable as any, dec26Session as any);
  const missed1 = resolveMissedLesson(reqB2C_1, dec26Timetable as any, groupRes1.candidates, new Date('2026-12-08T09:00:00Z'), dec26Session);
  const missedId1 = missedIdentityForRequest(missed1, reqB2C_1);
  const cands1 = buildPlanningCandidates(dec26Timetable as any, {
    sessionId: 'sess-dec26',
    level: 'B2',
    today: '2026-12-08',
    sessionStart: dec26Session.startDate,
    sessionEnd: dec26Session.endDate,
    resolvedGroups: groupRes1.candidates,
    preferredDate: null,
    preferredAfter: null,
    missedDate: missed1.date || reqB2C_1.missedDate,
    missedIdentity: missedId1,
    missedLabel: reqB2C_1.missedLessonTitle,
  });
  const elig1 = cands1.filter((c) => c.eligible);
  check(
    'DEC26 synchronous pipeline resolves B2C & B2C/DEC2026, ignores maxCapacity:0, excludes same-day/past/wrong-mod/conflict, returns Dec 9 & Dec 10',
    groupRes1.state === 'exact' &&
      groupRes3.state === 'normalized' &&
      groupRes3.candidates[0] === 'B2C' &&
      elig1.length === 2 &&
      elig1[0].lessonId === 'tt-b2a-dec09' &&
      elig1[1].lessonId === 'tt-b2d-dec10' &&
      cands1.some((c) => c.lessonId === 'tt-b2a-sameday' && !c.eligible) &&
      cands1.some((c) => c.lessonId === 'tt-b2e-conflict' && !c.eligible) &&
      cands1.some((c) => c.lessonId === 'tt-b2b-wrong-mod' && !c.eligible)
  );

  // -- Same-student detection across synthetic stu-imp-* IDs & Planning capacity/conflict enforcement --
  check(
    'isSameStudent matches imported stu-imp-* rows by normalized phone/email/name',
    isSameStudent(reqB2C_1, reqB2C_2) === true && isSameStudent(reqB2C_1, reqB2C_DEC2026) === false
  );
  const confirmedDec09Req = {
    ...reqB2C_1,
    id: 'REQ-BULK-1-CONFIRMED',
    status: 'APPROVED' as const,
    scheduledDate: '2026-12-09',
    confirmedLesson: {
      lessonId: 'tt-b2a-dec09',
      date: '2026-12-09',
      dayName: 'Mercredi',
      startTime: '18:00',
      endTime: '20:00',
      groupName: 'B2A',
      teacherName: 'Sonia',
      lessonTitle: 'Modul 3-4',
    },
  };
  const sameStudentConflictErr = validatePlanningConfirm(
    reqB2C_2,
    dec26Timetable as any,
    'tt-b2a-dec09',
    dec26Session as any,
    '2026-12-08',
    { allRequests: [confirmedDec09Req], resolvedGroups: ['B2C'] }
  );
  const cappedTimetable = dec26Timetable.map((l) =>
    l.id === 'tt-b2a-dec09' ? { ...l, maxCapacity: 1, currentCapacity: 0 } : l
  );
  const fullCapacityErr = validatePlanningConfirm(
    reqB2C_DEC2026,
    cappedTimetable as any,
    'tt-b2a-dec09',
    dec26Session as any,
    '2026-12-08',
    { allRequests: [confirmedDec09Req], resolvedGroups: ['B2C'] }
  );
  const sameDateConfirmErr = validatePlanningConfirm(
    reqB2C_DEC2026,
    dec26Timetable as any,
    'tt-b2a-sameday',
    dec26Session as any,
    '2026-12-08',
    { allRequests: [], resolvedGroups: ['B2C'] }
  );
  check(
    'validatePlanningConfirm enforces same-student stu-imp-* conflict and same-date rejection while allowing multi-student booking at maxCapacity',
    sameStudentConflictErr.error === 'STUDENT_CONFLICT' &&
      fullCapacityErr.ok === true &&
      sameDateConfirmErr.error === 'SAME_DATE_AS_MISSED'
  );

  // -- Full end-to-end synchronous computeRecommendationForRequest check on DEC26 bulk scenario --
  const recRef = new Date('2026-12-08T09:00:00Z');
  const out1 = computeRecommendationForRequest(dec26AppData, 'REQ-BULK-1', { referenceDate: recRef });
  const out2 = computeRecommendationForRequest(dec26AppData, 'REQ-BULK-2', { referenceDate: recRef });
  const out3 = computeRecommendationForRequest(dec26AppData, 'REQ-BULK-3', { referenceDate: recRef });
  const e1 = out1.ok ? (out1.payload.planningCandidates || []).filter((c: any) => c.eligible) : [];
  const e2 = out2.ok ? (out2.payload.planningCandidates || []).filter((c: any) => c.eligible) : [];
  const e3 = out3.ok ? (out3.payload.planningCandidates || []).filter((c: any) => c.eligible) : [];
  check(
    'computeRecommendationForRequest bulk DEC26 proposes Dec 9 & Dec 10 for all 3 requests (B2C + B2C/DEC2026) and rejects Dec 8/Dec 11',
    out1.ok &&
      out2.ok &&
      out3.ok &&
      out1.payload.groupMatch?.state === 'exact' &&
      out3.payload.groupMatch?.state === 'normalized' &&
      out3.payload.groupMatch?.candidates?.[0] === 'B2C' &&
      e1.length === 2 &&
      e1[0].lessonId === 'tt-b2a-dec09' &&
      e2.length === 2 &&
      e3.length === 2 &&
      e3[0].lessonId === 'tt-b2a-dec09' &&
      (out1.payload.planningCandidates || []).some((c: any) => c.lessonId === 'tt-b2a-sameday' && !c.eligible) &&
      (out1.payload.planningCandidates || []).some((c: any) => c.lessonId === 'tt-b2e-conflict' && !c.eligible)
  );

  // -- Slot-level own-group overlap rule (19:00 blocked, 21:00 same day stays eligible) & multi-student A1E --
  const a1Session = { id: 'sess-a1-slot', name: 'Session Décembre 2026', shortCode: 'DEC26', startDate: '2026-12-01', endDate: '2026-12-31', status: 'ACTIVE' as any, totalStudents: 0, totalRequests: 0 };
  const a1Timetable = [
    { id: 'tt-a1a-missed', schoolSessionId: 'sess-a1-slot', groupId: 'g-a1a', groupName: 'A1A', level: 'A1.1', teacherId: 't1', teacherName: 'Prof 1', date: '2026-12-10', dayOfWeek: 4, dayName: 'Jeudi', startTime: '19:00', endTime: '21:00', category: 'Lesson' as const, lessonNumber: 3, lessonTitle: 'Kapitel 1 - Modul 3' },
    { id: 'tt-a1b-missed', schoolSessionId: 'sess-a1-slot', groupId: 'g-a1b', groupName: 'A1B', level: 'A1.1', teacherId: 't2', teacherName: 'Prof 2', date: '2026-12-11', dayOfWeek: 5, dayName: 'Vendredi', startTime: '19:00', endTime: '21:00', category: 'Lesson' as const, lessonNumber: 3, lessonTitle: 'Kapitel 1 - Modul 3' },
    // On 2026-12-15 student A1A has a regular class at 19:00-21:00
    { id: 'tt-a1a-regular-19', schoolSessionId: 'sess-a1-slot', groupId: 'g-a1a', groupName: 'A1A', level: 'A1.1', teacherId: 't1', teacherName: 'Prof 1', date: '2026-12-15', dayOfWeek: 2, dayName: 'Mardi', startTime: '19:00', endTime: '21:00', category: 'Lesson' as const, lessonNumber: 4, lessonTitle: 'Kapitel 1 - Modul 4' },
    // Same day (2026-12-15) 19:00-21:00 candidate in A1C overlaps A1A's 19:00 class -> must be excluded
    { id: 'tt-a1c-1900', schoolSessionId: 'sess-a1-slot', groupId: 'g-a1c', groupName: 'A1C', level: 'A1.1', teacherId: 't3', teacherName: 'Prof 3', date: '2026-12-15', dayOfWeek: 2, dayName: 'Mardi', startTime: '19:00', endTime: '21:00', category: 'Lesson' as const, lessonNumber: 3, lessonTitle: 'Kapitel 1 - Modul 3' },
    // Same day (2026-12-15) 21:00-23:00 candidate in A1E does NOT overlap A1A's 19:00 class -> must remain eligible
    { id: 'tt-a1e-2100', schoolSessionId: 'sess-a1-slot', groupId: 'g-a1e', groupName: 'A1E', level: 'A1.1', teacherId: 't4', teacherName: 'Prof 4', date: '2026-12-15', dayOfWeek: 2, dayName: 'Mardi', startTime: '21:00', endTime: '23:00', category: 'Lesson' as const, lessonNumber: 3, lessonTitle: 'Kapitel 1 - Modul 3', currentCapacity: 1, maxCapacity: 1 },
  ];
  const a1Req1 = baseRequest({
    id: 'REQ-A1-1',
    schoolSessionId: 'sess-a1-slot',
    studentId: 'stu-a1-1',
    studentName: 'Student A1A One',
    studentPhone: '0555111001',
    level: 'A1.1',
    regularGroupId: 'A1A',
    submittedGroup: 'A1A',
    missedDate: '2026-12-10',
    missedLessonTitle: 'Kapitel 1 - Modul 3',
  });
  const a1Req2 = baseRequest({
    id: 'REQ-A1-2',
    schoolSessionId: 'sess-a1-slot',
    studentId: 'stu-a1-2',
    studentName: 'Student A1B Two',
    studentPhone: '0555111002',
    level: 'A1.1',
    regularGroupId: 'A1B',
    submittedGroup: 'A1B',
    missedDate: '2026-12-11',
    missedLessonTitle: 'Kapitel 1 - Modul 3',
  });
  const a1Data = {
    schoolSessions: [a1Session],
    teachers: [],
    students: [],
    timetable: a1Timetable as any,
    slots: [
      { id: 'slot-a1-1900', schoolSessionId: 'sess-a1-slot', lessonId: 'tt-a1c-1900', lessonTitle: 'Kapitel 1 - Modul 3', level: 'A1.1', teacherId: 't3', teacherName: 'Prof 3', date: '2026-12-15', dayOfWeek: 'Mardi', startTime: '19:00', endTime: '21:00', maxCapacity: 1, bookedCount: 1, isActive: true },
      { id: 'slot-a1-2100', schoolSessionId: 'sess-a1-slot', lessonId: 'tt-a1e-2100', lessonTitle: 'Kapitel 1 - Modul 3', level: 'A1.1', teacherId: 't4', teacherName: 'Prof 4', date: '2026-12-15', dayOfWeek: 'Mardi', startTime: '21:00', endTime: '23:00', maxCapacity: 1, bookedCount: 1, isActive: true },
    ],
    requests: [a1Req1, a1Req2],
    exceptions: [],
    schedulingConfig: DEFAULT_SCHEDULING_CONFIG,
    updatedAt: '2026-12-08T00:00:00Z',
  };
  const a1Out1 = computeRecommendationForRequest(a1Data as any, 'REQ-A1-1', { referenceDate: new Date('2026-12-12T09:00:00Z') });
  const a1Out2 = computeRecommendationForRequest(a1Data as any, 'REQ-A1-2', { referenceDate: new Date('2026-12-12T09:00:00Z') });
  check(
    'Slot-level overlap excludes 19:00 regular-class overlap while keeping 21:00 same-day A1E slot eligible for both A1A and A1B students',
    a1Out1.ok &&
      a1Out2.ok &&
      (a1Out1.payload.candidates || []).some((c: any) => c.slotId === 'slot-a1-1900' && !c.eligible) &&
      (a1Out1.payload.candidates || []).some((c: any) => c.slotId === 'slot-a1-2100' && c.eligible) &&
      (a1Out1.payload.planningCandidates || []).some((c: any) => c.lessonId === 'tt-a1c-1900' && !c.eligible) &&
      (a1Out1.payload.planningCandidates || []).some((c: any) => c.lessonId === 'tt-a1e-2100' && c.eligible) &&
      (a1Out2.payload.planningCandidates || []).some((c: any) => c.lessonId === 'tt-a1e-2100' && c.eligible)
  );

  // -- Lesson number preservation ("Lektion 7" never shifted to "Lektion 6"), CEFR A1-B2 extraction & multi-student independence --
  const regSess = { id: 'sess-reg', name: 'Session Régression', shortCode: 'REG', startDate: '2026-12-01', endDate: '2026-12-31', status: 'ACTIVE' as any, totalStudents: 0, totalRequests: 0 };
  const regTimetable = [
    // Student regular group had Lektion 6 on 2026-12-05 (different from explicit Lektion 7!)
    { id: 'tt-reg-l6', schoolSessionId: 'sess-reg', groupId: 'g-b2a', groupName: 'B2A', level: 'B2', teacherId: 't1', teacherName: 'Prof 1', date: '2026-12-05', dayOfWeek: 6, dayName: 'Samedi', startTime: '18:00', endTime: '20:00', category: 'Lesson' as const, lessonNumber: 6, lessonTitle: 'Lektion 6' },
    // Future B2 session for Lektion 7 (another group)
    { id: 'tt-reg-l7-fut', schoolSessionId: 'sess-reg', groupId: 'g-b2b', groupName: 'B2B', level: 'B2', teacherId: 't2', teacherName: 'Prof 2', date: '2026-12-18', dayOfWeek: 5, dayName: 'Vendredi', startTime: '18:00', endTime: '20:00', category: 'Lesson' as const, lessonNumber: 7, lessonTitle: 'Lektion 7 : Alltag' },
    // Future B2 session for Lektion 6 (must NOT be chosen for Lektion 7)
    { id: 'tt-reg-l6-fut', schoolSessionId: 'sess-reg', groupId: 'g-b2c', groupName: 'B2C', level: 'B2', teacherId: 't3', teacherName: 'Prof 3', date: '2026-12-17', dayOfWeek: 4, dayName: 'Jeudi', startTime: '18:00', endTime: '20:00', category: 'Lesson' as const, lessonNumber: 6, lessonTitle: 'Lektion 6' },
  ];
  const reqExplicitL7 = baseRequest({
    id: 'REQ-REG-L7',
    schoolSessionId: 'sess-reg',
    studentId: 'stu-reg-1',
    studentName: 'Samira Ali',
    studentPhone: '0555991101',
    studentEmail: 'samira1@test.dz',
    level: '',
    regularGroupId: 'UNMATCHED-B2X',
    submittedGroup: 'UNMATCHED-B2X',
    missedDate: '2026-12-05',
    missedDateRaw: '05/12/2026',
    missedDates: ['2026-12-05'],
    missedLessonNumber: 0,
    missedLessonTitle: 'Lektion 7',
    missedLessonFromDate: false,
  });
  const reqSecondSameL7 = baseRequest({
    id: 'REQ-REG-L7-B',
    schoolSessionId: 'sess-reg',
    studentId: 'stu-reg-2',
    studentName: 'Samira Ali',
    studentPhone: '0555991102',
    studentEmail: 'samira2@test.dz',
    level: 'B2',
    regularGroupId: 'B2A',
    submittedGroup: 'B2A',
    missedDate: '2026-12-05',
    missedDateRaw: '05/12/2026',
    missedDates: ['2026-12-05'],
    missedLessonNumber: 7,
    missedLessonTitle: 'Lektion 7',
    missedLessonFromDate: false,
  });
  const missedCheck = resolveMissedLesson(
    { ...reqExplicitL7, level: resolveEffectiveLevel(reqExplicitL7) },
    regTimetable as any,
    []
  );
  const explicitIdentity = missedIdentityForRequest(missedCheck, reqExplicitL7);
  check(
    'Explicit Lektion 7 is never overwritten by Lektion 6 on missed date, and effective level extracts B2 (never A1 or C1/C2)',
    resolveEffectiveLevel(reqExplicitL7) === 'B2' &&
      resolveEffectiveLevel(baseRequest({ level: 'C1', submittedGroup: 'C2A', regularGroupId: 'C2A' })) === '' &&
      missedCheck.found === false &&
      explicitIdentity === 'lesson:7'
  );
  const regData = {
    schoolSessions: [regSess],
    teachers: [],
    students: [],
    timetable: regTimetable as any,
    slots: [],
    requests: [reqExplicitL7, reqSecondSameL7],
    exceptions: [],
    schedulingConfig: DEFAULT_SCHEDULING_CONFIG,
    updatedAt: '2026-12-08T00:00:00Z',
  };
  const recL7A = computeRecommendationForRequest(regData as any, 'REQ-REG-L7', { referenceDate: new Date('2026-12-10T09:00:00Z') });
  const recL7B = computeRecommendationForRequest(regData as any, 'REQ-REG-L7-B', { referenceDate: new Date('2026-12-10T09:00:00Z') });
  check(
    'Two students (including same-name different-email & unmatched B2 group) requesting Lektion 7 both resolve Lektion 7 independently',
    !isSameStudent(reqExplicitL7, reqSecondSameL7) &&
      recL7A.ok &&
      recL7B.ok &&
      recL7A.payload.missedIdentity === 'lesson:7' &&
      (recL7A.payload.planningCandidates || []).some((c: any) => c.lessonId === 'tt-reg-l7-fut' && c.eligible) &&
      !(recL7A.payload.planningCandidates || []).some((c: any) => c.lessonId === 'tt-reg-l6-fut' && c.eligible) &&
      (recL7B.payload.planningCandidates || []).some((c: any) => c.lessonId === 'tt-reg-l7-fut' && c.eligible)
  );

  // -- Own-group schedule conflict detection (Planning + Slots + Bulk) -------
  const confSess = {
    id: 'sess-conf',
    name: 'DEC26',
    shortCode: 'DEC26',
    startDate: '2026-12-01',
    endDate: '2026-12-31',
    status: 'ACTIVE' as any,
    totalStudents: 1,
    totalRequests: 1,
  };
  const confTimetable = [
    // Student's own missed lesson (tomorrow Dec 18)
    {
      id: 'tt-conf-own-missed',
      schoolSessionId: 'sess-conf',
      groupId: 'grp-b1k',
      groupName: 'B1 K',
      level: 'B1',
      teacherId: 't-1',
      teacherName: 'Frau Amina',
      dayOfWeek: 5,
      dayName: 'Vendredi',
      startTime: '18:00',
      endTime: '20:00',
      date: '2026-12-18',
      lessonTitle: 'Lektion 4',
      lessonNumber: 4,
      category: 'Lesson',
    },
    // Student's OWN group lesson on Dec 19 at 19h-21:00
    {
      id: 'tt-conf-own-dec19',
      schoolSessionId: 'sess-conf',
      groupId: 'grp-b1k',
      groupName: 'B1 K',
      level: 'B1',
      teacherId: 't-1',
      teacherName: 'Frau Amina',
      dayOfWeek: 6,
      dayName: 'Samedi',
      startTime: '19h',
      endTime: '21:00',
      date: '2026-12-19',
      lessonTitle: 'Lektion 5',
      lessonNumber: 5,
      category: 'Lesson',
    },
    // Another group's Lektion 4 on Dec 19 at 19:00-21:00 (CONFLICTS with student's own B1 K lesson at 19h!)
    {
      id: 'tt-conf-other-dec19',
      schoolSessionId: 'sess-conf',
      groupId: 'grp-b1m',
      groupName: 'B1M',
      level: 'B1',
      teacherId: 't-2',
      teacherName: 'Herr Karim',
      dayOfWeek: 6,
      dayName: 'Samedi',
      startTime: '19:00',
      endTime: '21:00',
      date: '2026-12-19',
      lessonTitle: 'Lektion 4',
      lessonNumber: 4,
      category: 'Lesson',
    },
    // Another group's Lektion 4 on Dec 21 at 10:00-12:00 (FREE — no own-group conflict!)
    {
      id: 'tt-conf-other-dec21',
      schoolSessionId: 'sess-conf',
      groupId: 'grp-b1n',
      groupName: 'B1N',
      level: 'B1',
      teacherId: 't-3',
      teacherName: 'Frau Lina',
      dayOfWeek: 1,
      dayName: 'Lundi',
      startTime: '10:00',
      endTime: '12:00',
      date: '2026-12-21',
      lessonTitle: 'Lektion 4',
      lessonNumber: 4,
      category: 'Lesson',
    },
  ];
  const confSlots = [
    {
      id: 'slot-conf-dec19',
      schoolSessionId: 'sess-conf',
      lessonId: 'tt-conf-other-dec19',
      lessonTitle: 'Lektion 4',
      level: 'B1',
      teacherId: 't-2',
      teacherName: 'Herr Karim',
      date: '2026-12-19',
      dayOfWeek: 'Samedi',
      startTime: '19:00',
      endTime: '21:00',
      maxCapacity: 5,
      bookedCount: 0,
      isActive: true,
    },
  ];
  const confReqCanonical = baseRequest({
    id: 'REQ-CONF-1',
    schoolSessionId: 'sess-conf',
    studentId: 'stu-conf-1',
    studentName: 'Yanis B',
    studentPhone: '0555112233',
    studentEmail: 'yanis@test.dz',
    level: 'B1',
    regularGroupId: 'B1K',
    submittedGroup: 'B1K',
    missedDate: '2026-12-18',
    missedDateRaw: '18/12/2026',
    missedDates: ['2026-12-18'],
    missedLessonNumber: 4,
    missedLessonTitle: 'Lektion 4',
    missedLessonFromDate: false,
  });
  const confReqRosterFallback = baseRequest({
    id: 'REQ-CONF-ROSTER',
    schoolSessionId: 'sess-conf',
    studentId: 'stu-conf-1',
    studentName: 'Yanis B',
    studentPhone: '0555112233',
    studentEmail: 'yanis@test.dz',
    level: 'B1',
    regularGroupId: '',
    submittedGroup: 'unknown-group',
    missedDate: '2026-12-18',
    missedDateRaw: '18/12/2026',
    missedDates: ['2026-12-18'],
    missedLessonNumber: 4,
    missedLessonTitle: 'Lektion 4',
    missedLessonFromDate: false,
  });
  const confReqSchedFallback = baseRequest({
    id: 'REQ-CONF-SCHED',
    schoolSessionId: 'sess-conf',
    studentId: 'stu-conf-unmatched',
    studentName: 'Nadia S',
    studentPhone: '0555445566',
    studentEmail: 'nadia@test.dz',
    level: 'B1',
    regularGroupId: '',
    submittedGroup: 'Unlisted-B1',
    regularSchedule: 'Samedi 19:00 - 21:00',
    missedDate: '2026-12-18',
    missedDateRaw: '18/12/2026',
    missedDates: ['2026-12-18'],
    missedLessonNumber: 4,
    missedLessonTitle: 'Lektion 4',
    missedLessonFromDate: false,
  });
  const confData = {
    schoolSessions: [confSess],
    teachers: [],
    students: [
      {
        id: 'stu-conf-1',
        schoolSessionId: 'sess-conf',
        fullName: 'Yanis B',
        phone: '0555112233',
        email: 'yanis@test.dz',
        level: 'B1',
        regularGroupId: 'B1 K',
        regularTeacherId: 't-1',
        regularSchedule: 'Vendredi 18:00 & Samedi 19:00',
      },
    ],
    timetable: confTimetable as any,
    slots: confSlots as any,
    requests: [confReqCanonical, confReqRosterFallback, confReqSchedFallback],
    exceptions: [],
    schedulingConfig: DEFAULT_SCHEDULING_CONFIG,
    updatedAt: '2026-12-17T00:00:00Z',
  };
  const confRefDate = new Date('2026-12-17T09:00:00Z');

  const confBulkWithConflicts = computeRecommendationForRequest(confData as any, 'REQ-CONF-1', {
    eligibleOnly: true,
    includeGroupConflicts: true,
    referenceDate: confRefDate,
  });
  const confBulkStrictEligibleOnly = computeRecommendationForRequest(confData as any, 'REQ-CONF-1', {
    eligibleOnly: true,
    referenceDate: confRefDate,
  });
  const confRosterRes = computeRecommendationForRequest(confData as any, 'REQ-CONF-ROSTER', {
    eligibleOnly: true,
    includeGroupConflicts: true,
    referenceDate: confRefDate,
  });
  const confSchedRes = computeRecommendationForRequest(confData as any, 'REQ-CONF-SCHED', {
    eligibleOnly: true,
    includeGroupConflicts: true,
    referenceDate: confRefDate,
  });

  const dec19PlanningCand = confBulkWithConflicts.ok
    ? confBulkWithConflicts.payload.planningCandidates.find((c: any) => c.lessonId === 'tt-conf-other-dec19')
    : null;
  const dec21PlanningCand = confBulkWithConflicts.ok
    ? confBulkWithConflicts.payload.planningCandidates.find((c: any) => c.lessonId === 'tt-conf-other-dec21')
    : null;
  const dec19SlotCand = confBulkWithConflicts.ok
    ? confBulkWithConflicts.payload.candidates.find((c: any) => c.slotId === 'slot-conf-dec19')
    : null;

  check(
    'Own-group schedule conflict (19h vs 19:00 and B1K vs B1 K) flags hasGroupConflict=true, eligible=false, sorts after eligible, and is returned when includeGroupConflicts=true',
    confBulkWithConflicts.ok &&
      Boolean(dec21PlanningCand && dec21PlanningCand.eligible && !dec21PlanningCand.hasGroupConflict) &&
      Boolean(dec19PlanningCand && !dec19PlanningCand.eligible && dec19PlanningCand.hasGroupConflict) &&
      Boolean(dec19SlotCand && !dec19SlotCand.eligible && dec19SlotCand.hasGroupConflict) &&
      confBulkWithConflicts.payload.planningCandidates[0]?.lessonId === 'tt-conf-other-dec21' &&
      confBulkStrictEligibleOnly.ok &&
      confBulkStrictEligibleOnly.payload.planningCandidates.every((c: any) => c.eligible && !c.hasGroupConflict) &&
      confBulkStrictEligibleOnly.payload.candidates.length === 0
  );

  check(
    'Student roster fallback and unresolved regularSchedule fallback both detect Dec 19 own-group conflict',
    confRosterRes.ok &&
      confRosterRes.payload.planningCandidates.some((c: any) => c.lessonId === 'tt-conf-other-dec19' && !c.eligible && c.hasGroupConflict) &&
      confRosterRes.payload.candidates.some((c: any) => c.slotId === 'slot-conf-dec19' && !c.eligible && c.hasGroupConflict) &&
      confSchedRes.ok &&
      confSchedRes.payload.planningCandidates.some((c: any) => c.lessonId === 'tt-conf-other-dec19' && !c.eligible && c.hasGroupConflict) &&
      confSchedRes.payload.candidates.some((c: any) => c.slotId === 'slot-conf-dec19' && !c.eligible && c.hasGroupConflict)
  );

  return { passed, failed, logs };
}
