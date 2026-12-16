/**
 * @file agentSystem.test.ts
 * Comprehensive verification suite for:
 * 1. All 18 intelligent makeup-matching scenarios (constraints, preferences, conflicts, compact groups, dates, bulk).
 * 2. Server-side Agent Tools allowlist, zero SQL/delete guarantee, and user-scoped single-use confirmation gating.
 * 3. Multi-step Gemini Agent tool-calling orchestration + voice transcription (mocked provider).
 * 4. Mobile floating capsule navbar, Plus menu, AI trigger, and untouched desktop navbar checks.
 */
import fs from 'fs';
import path from 'path';
import type { AppDataPayload } from './dataStore.ts';
import type { AuthenticatedUser } from './auth.ts';
import {
  analyzeMakeupRequestsBatch,
  evaluateMakeupRequestForAgent,
  parseStudentMakeupConstraints,
} from './makeupAgentMatching.ts';
import {
  AgentToolContext,
  executeAgentTool,
  executePendingAgentAction,
  ORM_AGENT_TOOL_DECLARATIONS,
  ORM_VOICE_AGENT_TOOL_DECLARATIONS,
  resetPendingAgentActionsForTests,
} from './agentTools.ts';
import { translations } from '../i18n/translations.ts';
import {
  getGeminiTimeoutMs,
  runORMAgentTurn,
  transcribeVoiceAudio,
  validateAgentAttachments,
  GeminiError,
} from './geminiService.ts';
import { DEFAULT_SCHEDULING_CONFIG } from '../services/schedulingEngine.ts';
import type { MakeUpRequest, MakeUpSlot, SchoolSession, TimetableSlot } from '../types/index.ts';

export interface AgentSystemTestSummary {
  passed: number;
  failed: number;
  logs: string[];
}

const ADMIN_USER: AuthenticatedUser = {
  id: 'u-admin-1',
  name: 'Coordinator One',
  email: 'coord1@odak.dz',
  role: 'Administrateur',
};

const OTHER_USER: AuthenticatedUser = {
  id: 'u-admin-2',
  name: 'Coordinator Two',
  email: 'coord2@odak.dz',
  role: 'Administrateur',
};

const REF_DATE = new Date('2026-11-29T12:00:00Z'); // 2026-11-29 Africa/Algiers

function makeSession(): SchoolSession {
  return {
    id: 'sess-dec-2026',
    name: 'Session Décembre 2026',
    shortCode: 'DEC26',
    startDate: '2026-11-28',
    endDate: '2026-12-30',
    status: 'ACTIVE',
    totalStudents: 40,
    totalRequests: 10,
    spreadsheetId: '1AbCdEfGhIjKlMnOpQrStUvWxYz123456',
  };
}

function makeLesson(over: Partial<TimetableSlot>): TimetableSlot {
  return {
    id: 'tt-default',
    schoolSessionId: 'sess-dec-2026',
    groupId: 'A1A-DEC26',
    groupName: 'A1A-DEC26',
    level: 'A1',
    teacherId: 't-karim',
    teacherName: 'Karim',
    dayOfWeek: 1,
    dayName: 'Lundi',
    startTime: '18:00',
    endTime: '20:00',
    date: '2026-12-07',
    lessonTitle: 'Lektion 4 : Perfekt',
    lessonNumber: 4,
    category: 'Lesson',
    ...over,
  };
}

function makeSlot(over: Partial<MakeUpSlot>): MakeUpSlot {
  return {
    id: 'slot-default',
    schoolSessionId: 'sess-dec-2026',
    lessonId: 'tt-slot-ref',
    lessonTitle: 'Lektion 4 : Perfekt',
    level: 'A1',
    teacherId: 't-amina',
    teacherName: 'Amina',
    date: '2026-12-08',
    dayOfWeek: 'Mardi',
    startTime: '18:00',
    endTime: '20:00',
    maxCapacity: 5,
    bookedCount: 1,
    isActive: true,
    ...over,
  };
}

function makeRequest(over: Partial<MakeUpRequest>): MakeUpRequest {
  return {
    id: 'req-1',
    schoolSessionId: 'sess-dec-2026',
    studentId: 'stu-1',
    studentName: 'Yacine Benali',
    studentPhone: '0555112233',
    level: 'A1',
    regularGroupId: 'A1A-DEC26',
    submittedGroup: 'A1A-DEC26',
    regularSchedule: 'Lundi & Mercredi 18:00-20:00',
    regularTeacherId: 't-karim',
    regularTeacherName: 'Karim',
    missedLessonNumber: 4,
    missedLessonTitle: 'Lektion 4 : Perfekt',
    missedDate: '2026-11-30',
    missedDateRaw: '30/11',
    missedDates: ['2026-11-30'],
    reason: 'Absence médicale',
    submissionDate: '2026-11-29',
    status: 'NEW',
    priority: 'NORMAL',
    availabilityStatus: 'NOT_CHECKED',
    zoomStatus: 'MISSING',
    auditLog: [],
    ...over,
  };
}

function baseFixtureData(): AppDataPayload {
  const session = makeSession();
  const timetable: TimetableSlot[] = [
    // Student's own group A1A-DEC26 (misses Nov 30; ALSO has own class Dec 2 & Dec 7 & Dec 14!)
    makeLesson({
      id: 'tt-a1a-nov30',
      groupId: 'A1A-DEC26',
      groupName: 'A1A-DEC26',
      date: '2026-11-30',
      dayOfWeek: 1,
      dayName: 'Lundi',
      teacherName: 'Karim',
      lessonTitle: 'Lektion 4 : Perfekt',
      lessonNumber: 4,
    }),
    makeLesson({
      id: 'tt-a1a-dec02',
      groupId: 'A1A-DEC26',
      groupName: 'A1A-DEC26',
      date: '2026-12-02',
      dayOfWeek: 3,
      dayName: 'Mercredi',
      teacherName: 'Karim',
      lessonTitle: 'Lektion 5 : Dativ',
      lessonNumber: 5,
    }),
    makeLesson({
      id: 'tt-a1a-dec07',
      groupId: 'A1A-DEC26',
      groupName: 'A1A-DEC26',
      date: '2026-12-07',
      dayOfWeek: 1,
      dayName: 'Lundi',
      teacherName: 'Karim',
      lessonTitle: 'Lektion 6',
      lessonNumber: 6,
    }),
    // Group B (A1B-DEC26): teaches Lektion 4 on Dec 2 at 18:00-20:00 (OVERLAPS A1A's regular class at 18:00-20:00!),
    // and teaches Lektion 4 again on Saturday Dec 5 (NO conflict for A1A!) and Monday Dec 14 morning
    makeLesson({
      id: 'tt-a1b-dec02',
      groupId: 'A1B-DEC26',
      groupName: 'A1B-DEC26',
      date: '2026-12-02',
      dayOfWeek: 3,
      dayName: 'Mercredi',
      startTime: '18:00',
      endTime: '20:00',
      teacherId: 't-salma',
      teacherName: 'Salma',
      lessonTitle: 'Lektion 4 : Perfekt',
      lessonNumber: 4,
    }),
    makeLesson({
      id: 'tt-a1b-dec05',
      groupId: 'A1B-DEC26',
      groupName: 'A1B-DEC26',
      date: '2026-12-05',
      dayOfWeek: 6,
      dayName: 'Samedi',
      startTime: '10:00',
      endTime: '12:00',
      teacherId: 't-salma',
      teacherName: 'Salma',
      lessonTitle: 'Lektion 4 : Perfekt',
      lessonNumber: 4,
    }),
    // Group C (A1C-DEC26) with Karim on Sunday Dec 6 evening (NO conflict for A1A)
    makeLesson({
      id: 'tt-a1c-dec06',
      groupId: 'A1C-DEC26',
      groupName: 'A1C-DEC26',
      date: '2026-12-06',
      dayOfWeek: 7,
      dayName: 'Dimanche',
      startTime: '18:00',
      endTime: '20:00',
      teacherId: 't-karim',
      teacherName: 'Karim',
      lessonTitle: 'Lektion 4 : Perfekt',
      lessonNumber: 4,
    }),
    // Conflicting teacher lesson on Dec 10 for Amina 18:00-20:00 (to test teacher overlap rule)
    makeLesson({
      id: 'tt-amina-busy-dec10',
      groupId: 'A2A-DEC26',
      groupName: 'A2A-DEC26',
      level: 'A2',
      date: '2026-12-10',
      dayOfWeek: 4,
      dayName: 'Jeudi',
      startTime: '18:00',
      endTime: '20:00',
      teacherId: 't-amina',
      teacherName: 'Amina',
      lessonTitle: 'Lektion 2',
      lessonNumber: 2,
    }),
  ];

  const slots: MakeUpSlot[] = [
    // Slot on Dec 10 18:00 with Amina -> TEACHER CONFLICT with tt-amina-busy-dec10!
    makeSlot({
      id: 'slot-teacher-conflict',
      date: '2026-12-10',
      dayOfWeek: 'Jeudi',
      startTime: '18:00',
      endTime: '20:00',
      teacherName: 'Amina',
      lessonTitle: 'Lektion 4 : Perfekt',
    }),
    // Full slot on Dec 9
    makeSlot({
      id: 'slot-full',
      date: '2026-12-09',
      dayOfWeek: 'Mercredi',
      startTime: '10:00',
      endTime: '12:00',
      teacherName: 'Nadia',
      lessonTitle: 'Lektion 4 : Perfekt',
      maxCapacity: 2,
      bookedCount: 2,
    }),
    // Clean dedicated slot on Tuesday Dec 8 18:00-20:00
    makeSlot({
      id: 'slot-tue-dec08',
      date: '2026-12-08',
      dayOfWeek: 'Mardi',
      startTime: '18:00',
      endTime: '20:00',
      teacherName: 'Nadia',
      lessonTitle: 'Lektion 4 : Perfekt',
      maxCapacity: 4,
      bookedCount: 1,
    }),
  ];

  return {
    activeSessionId: session.id,
    schoolSessions: [session],
    teachers: [
      { id: 't-karim', fullName: 'Karim', levels: ['A1'], activeSessions: [session.id] },
      { id: 't-salma', fullName: 'Salma', levels: ['A1'], activeSessions: [session.id] },
      { id: 't-amina', fullName: 'Amina', levels: ['A1', 'A2'], activeSessions: [session.id] },
    ],
    students: [
      {
        id: 'stu-1',
        fullName: 'Yacine Benali',
        email: 'yacine@odak.dz',
        phone: '0555112233',
        level: 'A1',
        regularGroupId: 'A1A-DEC26',
        regularSchedule: 'Lundi & Mercredi 18:00-20:00',
        regularTeacherId: 't-karim',
        schoolSessionId: session.id,
      },
    ],
    timetable,
    slots,
    requests: [],
    exceptions: [],
    schedulingConfig: DEFAULT_SCHEDULING_CONFIG,
    updatedAt: new Date().toISOString(),
  };
}

export async function runAgentSystemTests(): Promise<AgentSystemTestSummary> {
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

  resetPendingAgentActionsForTests();
  const data = baseFixtureData();
  const session = data.schoolSessions[0];

  // =========================================================================
  // PART A: 18 Intelligent Makeup Matching Scenarios
  // =========================================================================

  // 1. Valid request finds eligible candidates and ranks Karim's Sunday Dec 6 class or Group B Dec 5
  const s1 = evaluateMakeupRequestForAgent(makeRequest({ id: 's1' }), data, { referenceDate: REF_DATE });
  check('1. Valid request returns Suitable with candidate', s1.status === 'Suitable' && Boolean(s1.bestCandidate));

  // 2. Bare date ("le 29" / "29") resolves dynamically to current Algiers month (2026-11-29)
  const c2 = parseStudentMakeupConstraints({ missedDateRaw: 'le 29', missedDate: '', reason: '', level: 'A1', missedLessonTitle: '', missedLessonNumber: 0 }, [], [], REF_DATE);
  check('2. Bare date "le 29" resolves to 2026-11-29', c2.interpretedMissedDates.includes('2026-11-29'), JSON.stringify(c2.interpretedMissedDates));

  // 3. Compact group code "A1A/DEC26" resolves to "A1A-DEC26"
  const s3 = evaluateMakeupRequestForAgent(
    makeRequest({ id: 's3', submittedGroup: 'A1A/DEC26', regularGroupId: 'A1A/DEC26' }),
    data,
    { referenceDate: REF_DATE }
  );
  check('3. Compact group code A1A/DEC26 resolves to A1A-DEC26', s3.resolvedGroup === 'A1A-DEC26', s3.resolvedGroup || '');

  // 4. Rule 2 CRITICAL: Student missed Nov 30, own group (A1A-DEC26) has regular lesson on Dec 2 ->
  //    candidate A1B-DEC26 on Dec 2 MUST BE REJECTED, and Dec 5 (Sat) / Dec 6 (Sun) / Dec 8 (Tue) remain eligible!
  const s4 = evaluateMakeupRequestForAgent(
    makeRequest({ id: 's4', submittedGroup: 'A1A/DEC26', reason: 'with Group B please' }),
    data,
    { referenceDate: REF_DATE }
  );
  const dec02Rejected = s4.rejectedSummary.some(
    (msg) => msg.includes('2026-12-02') && msg.toLowerCase().includes('groupe')
  );
  check(
    '4. Own-group same-date conflict (Dec 2) rejected and selects Group B Dec 5 instead',
    dec02Rejected && s4.bestCandidate?.date === '2026-12-05',
    `rec=${s4.bestCandidate?.date}; rej=${JSON.stringify(s4.rejectedSummary)}`
  );

  // 5. Rule 3 CRITICAL: Teacher overlap conflict (Amina on Dec 10 18:00-20:00) rejected
  const aminaRejected = s1.rejectedSummary.some(
    (msg) => msg.includes('2026-12-10') && msg.toLowerCase().includes('enseignant')
  );
  check('5. Teacher double-booking on Dec 10 rejected', aminaRejected, JSON.stringify(s1.rejectedSummary));

  // 6. Rule 1: Student's missed lesson occurrence itself (tt-a1a-nov30) is never proposed
  const missedProposed = [s1.bestCandidate, ...s1.alternatives]
    .filter(Boolean)
    .some((c) => c!.lessonId === 'tt-a1a-nov30');
  check('6. Missed occurrence itself never proposed', !missedProposed);

  // 7. Hard constraint "seulement le lundi" when no other group offers Lektion 4 on a Monday (except A1A's own Dec 7!) -> No suitable session found
  const s7 = evaluateMakeupRequestForAgent(
    makeRequest({ id: 's7', missedDateRaw: '30/11 — seulement le lundi' }),
    data,
    { referenceDate: REF_DATE }
  );
  check('7. Hard constraint "seulement le lundi" strictly enforced -> No suitable session found', s7.status === 'No suitable session found');

  // 8. Hard exclusion "pas mardi" excludes Dec 8 Tuesday dedicated slot
  const s8 = evaluateMakeupRequestForAgent(
    makeRequest({ id: 's8', missedDateRaw: '30/11', reason: 'pas le mardi s’il vous plaît' }),
    data,
    { referenceDate: REF_DATE }
  );
  const tueChosen = [s8.bestCandidate, ...s8.alternatives]
    .filter(Boolean)
    .some((c) => c!.date === '2026-12-08');
  check('8. Forbidden weekday "pas le mardi" excludes Dec 8 Tuesday', !tueChosen);

  // 9. Hard after-date constraint ("uniquement après le 7 décembre") excludes Dec 5 & Dec 6, picks Dec 8
  const s9 = evaluateMakeupRequestForAgent(
    makeRequest({ id: 's9', missedDateRaw: '30/11', reason: 'uniquement après le 7 décembre' }),
    data,
    { referenceDate: REF_DATE }
  );
  check('9. Hard after-date picks Dec 8 (excludes Dec 5/6)', s9.bestCandidate?.date === '2026-12-08', s9.bestCandidate?.date || '');

  // 10. Soft preference ("would prefer Thursday") keeps Friday/Saturday/Sunday fallback when Thursday unavailable
  const s10 = evaluateMakeupRequestForAgent(
    makeRequest({ id: 's10', missedDateRaw: '30/11', reason: 'I would prefer Thursday if possible' }),
    data,
    { referenceDate: REF_DATE }
  );
  check('10. Soft preference preserves Suitable fallback when preferred day unavailable', s10.status === 'Suitable' && Boolean(s10.bestCandidate));

  // 11. Group preference "with Group B" boosts A1B-DEC26 Dec 5 above same-teacher Karim Dec 6
  const s11 = evaluateMakeupRequestForAgent(
    makeRequest({ id: 's11', missedDateRaw: '30/11', reason: 'with Group B if possible' }),
    data,
    { referenceDate: REF_DATE }
  );
  check('11. Group preference "with Group B" ranks A1B-DEC26 Dec 5 #1', s11.bestCandidate?.groupName === 'A1B-DEC26', s11.bestCandidate?.groupName || '');

  // 12. Teacher preference "avec Karim" ranks Karim Dec 6 #1
  const s12 = evaluateMakeupRequestForAgent(
    makeRequest({ id: 's12', missedDateRaw: '30/11', reason: 'de préférence avec Karim' }),
    data,
    { referenceDate: REF_DATE }
  );
  check('12. Teacher preference "avec Karim" ranks Karim #1', s12.bestCandidate?.teacherName === 'Karim', s12.bestCandidate?.teacherName || '');

  // 13. Contradiction ("seulement lundi" + "pas lundi") -> Student message unclear
  const s13 = evaluateMakeupRequestForAgent(
    makeRequest({ id: 's13', missedDateRaw: '30/11 — seulement lundi mais pas lundi' }),
    data,
    { referenceDate: REF_DATE }
  );
  check('13. Contradictory weekdays -> Student message unclear', s13.status === 'Student message unclear', s13.status);

  // 14. Vague/uninterpretable message with no clear missed date/lesson -> Student message unclear
  const s14 = evaluateMakeupRequestForAgent(
    makeRequest({ id: 's14', missedDate: '', missedDateRaw: 'comme vous voulez merci', missedDates: [], missedLessonNumber: 0, missedLessonTitle: '', reason: 'je sais pas trop' }),
    data,
    { referenceDate: REF_DATE }
  );
  check('14. Vague message -> Student message unclear', s14.status === 'Student message unclear', s14.status);

  // 15. Multi-student slot (slot-full, Dec 9) remains eligible without blocking by bookedCount
  const fullSlotIncluded = [s1.bestCandidate, ...s1.alternatives]
    .filter(Boolean)
    .some((c) => c!.date === '2026-12-09');
  check('15. Shared capacity slot remains eligible for multi-student makeups', fullSlotIncluded, JSON.stringify(s1.alternatives));

  // 16. Incompatible level (B2 request against A1-only candidates) -> No suitable session found
  const s16 = evaluateMakeupRequestForAgent(
    makeRequest({ id: 's16', level: 'B2', submittedGroup: 'B2A-DEC26', regularGroupId: 'B2A-DEC26', missedDateRaw: '30/11' }),
    data,
    { referenceDate: REF_DATE }
  );
  check('16. Incompatible level / no B2 group -> Needs review or No suitable session found', s16.status === 'Needs review' || s16.status === 'No suitable session found');

  // 17. Unverified group -> Needs review with explanation & verbatim quote preserved
  const s17 = evaluateMakeupRequestForAgent(
    makeRequest({ id: 's17', submittedGroup: 'GROUPE INCONNU XYZ', regularGroupId: 'GROUPE INCONNU XYZ', missedDateRaw: '30/11' }),
    data,
    { referenceDate: REF_DATE }
  );
  check('17. Unresolved group -> Needs review with quoted message', s17.status === 'Needs review' && s17.originalStudentMessage.includes('30/11'));

  // 18. Bulk batch evaluation aggregates all outcomes faithfully
  data.requests = [
    makeRequest({ id: 'req-ok', studentName: 'Amine', submittedGroup: 'A1A/DEC26', missedDateRaw: '30/11' }),
    makeRequest({ id: 'req-none', studentName: 'Lina', submittedGroup: 'A1A/DEC26', missedDateRaw: '30/11 — seulement le lundi' }),
    makeRequest({ id: 'req-unclear', studentName: 'Sami', missedDate: '', missedDateRaw: 'n’importe quand', missedDates: [], missedLessonNumber: 0, missedLessonTitle: '', reason: 'aucune idée' }),
    makeRequest({ id: 'req-rev', studentName: 'Meriem', submittedGroup: 'MYSTERE', regularGroupId: 'MYSTERE', missedDateRaw: '30/11' }),
  ];
  const batch = analyzeMakeupRequestsBatch(data, { sessionId: session.id, onlyUntreated: false, referenceDate: REF_DATE });
  check(
    '18. Bulk batch summary counts match exact per-request statuses',
    batch.counts.total === 4 &&
      batch.counts.suitable === 1 &&
      batch.counts.noSuitable === 1 &&
      batch.counts.unclear === 1 &&
      batch.counts.needsReview === 1,
    JSON.stringify(batch.counts)
  );

  // =========================================================================
  // PART B: Agent Tool Registry Security & Confirmation-Gated Mutations
  // =========================================================================

  const toolNames = ORM_AGENT_TOOL_DECLARATIONS.map((d) => d.name || '');
  check(
    'Security: Zero delete/drop/truncate/reset/sql tools registered',
    !toolNames.some((n) => /delete|drop|truncate|reset|sql|query_db|migrate/i.test(n)) &&
      toolNames.includes('analyze_makeup_requests') &&
      toolNames.includes('propose_makeup_assignments')
  );

  const ctx: AgentToolContext = {
    user: ADMIN_USER,
    activeSessionId: session.id,
    language: 'fr',
    referenceDate: REF_DATE,
    artifacts: {},
  };

  // Read tool populates report artifact without mutating
  const ov = await executeAgentTool('get_workspace_overview', {}, ctx, data);
  check('Read tool get_workspace_overview populates report artifact', ov.ok && Boolean(ctx.artifacts.report?.metrics.length));

  // Search planning finds Group B Saturday lesson
  const sp = await executeAgentTool('search_planning', { group: 'A1B', weekday: 'Samedi' }, ctx, data);
  check('Search planning finds Group B Saturday lesson', sp.ok && Boolean(ctx.artifacts.planningResults?.some((l) => l.id === 'tt-a1b-dec05')));

  // Conflict check confirms Dec 2 conflicts for A1A-DEC26 and Amina 18:00 Dec 10 conflicts for teacher
  const ccGroup = await executeAgentTool('check_schedule_conflicts', { date: '2026-12-02', groupName: 'A1A-DEC26' }, ctx, data);
  const ccTeacher = await executeAgentTool('check_schedule_conflicts', { date: '2026-12-10', startTime: '18:00', endTime: '20:00', teacherName: 'Amina' }, ctx, data);
  check(
    'Conflict check detects both regular group same-date conflict and teacher overlap',
    (ccGroup.data as any)?.hasGroupConflict === true && (ccTeacher.data as any)?.hasTeacherConflict === true
  );

  // Mutation proposal creates confirmation token WITHOUT modifying state
  const propRes = await executeAgentTool(
    'propose_makeup_assignments',
    { items: [{ requestId: 'req-ok', lessonId: 'tt-a1b-dec05', scheduledDate: '2026-12-05' }] },
    ctx,
    data
  );
  const confToken = ctx.artifacts.pendingConfirmations?.[0]?.confirmationToken || '';
  check(
    'Mutation proposal generates token and leaves request status NEW before confirm',
    propRes.ok && Boolean(confToken) && data.requests.find((r) => r.id === 'req-ok')?.status === 'NEW'
  );

  // Wrong user cannot confirm another user's token
  const wrongUserOut = await executePendingAgentAction(confToken, OTHER_USER);
  check('Wrong user receives 403 FORBIDDEN_CONFIRMATION', wrongUserOut.status === 403 && wrongUserOut.error === 'FORBIDDEN_CONFIRMATION');

  // Unknown token returns 404
  const missingOut = await executePendingAgentAction('act-nonexistent', ADMIN_USER);
  check('Unknown confirmation token returns 404', missingOut.status === 404);

  // In-memory store adapter for isolated confirm execution (ZERO real DB touch)
  let inMem = structuredClone(data);
  const memStore = {
    get: async () => inMem,
    save: async (patch: Partial<AppDataPayload>) => {
      inMem = { ...inMem, ...patch };
      return inMem;
    },
  };

  // Correct user confirms -> saves APPROVED + updates request in memory store
  const confirmOk = await executePendingAgentAction(confToken, ADMIN_USER, {
    referenceDate: REF_DATE,
    store: memStore,
  });
  check(
    'Authorized user confirm commits APPROVED makeup assignment after revalidation',
    confirmOk.ok && confirmOk.status === 200 && inMem.requests.find((r) => r.id === 'req-ok')?.status === 'APPROVED'
  );

  // Duplicate confirm returns duplicate: true without re-executing
  const dupOut = await executePendingAgentAction(confToken, ADMIN_USER, {
    referenceDate: REF_DATE,
    store: memStore,
  });
  check(
    'Duplicate confirmation is blocked cleanly with duplicate: true',
    dupOut.ok && dupOut.results?.[0]?.duplicate === true
  );

  // Cancel flow prevents mutation
  const propSync = await executeAgentTool('propose_sheets_sync', { schoolSessionId: session.id }, ctx, data);
  const syncToken = ctx.artifacts.pendingConfirmations?.[1]?.confirmationToken || '';
  const cancelOut = await executePendingAgentAction(syncToken, ADMIN_USER, { cancel: true });
  check('Cancel pending action marks cancelled without syncing', propSync.ok && cancelOut.ok && cancelOut.cancelled === true);

  // Planning lesson update optimistic lock & commit
  const propTt = await executeAgentTool(
    'propose_planning_lesson_update',
    { lessonId: 'tt-a1b-dec05', schoolSessionId: session.id, startTime: '11:00', endTime: '13:00' },
    ctx,
    inMem
  );
  const ttToken = ctx.artifacts.pendingConfirmations?.[2]?.confirmationToken || '';
  const ttCommit = await executePendingAgentAction(ttToken, ADMIN_USER, { store: memStore });
  check(
    'Planning lesson update confirmation updates startTime cleanly',
    propTt.ok && ttCommit.ok && ttCommit.updatedLesson?.startTime === '11:00'
  );

  // =========================================================================
  // PART C: Multi-Step Gemini Agent Orchestration & Voice Transcription
  // =========================================================================

  let turnCall = 0;
  const agentTurn = await runORMAgentTurn({
    message: 'Analyse les demandes en attente',
    history: [],
    toolContext: {
      user: ADMIN_USER,
      activeSessionId: session.id,
      language: 'fr',
      referenceDate: REF_DATE,
      artifacts: {},
    },
    todayAlgiers: '2026-11-29',
    tools: [{ functionDeclarations: ORM_AGENT_TOOL_DECLARATIONS }],
    executeTool: (name, args, c) => executeAgentTool(name, args, c, data),
    agentGenerate: async () => {
      turnCall += 1;
      if (turnCall === 1) {
        return {
          functionCalls: [{ id: 'fc-1', name: 'analyze_makeup_requests', args: { onlyUntreated: true } }],
        };
      }
      return {
        text: 'Analyse terminée : 1 demande éligible, 1 aucun créneau, 1 message imprécis, 1 à vérifier.',
      };
    },
  });
  check(
    'Multi-step runORMAgentTurn executes tool loop and returns final grounded response + proposals',
    turnCall === 2 &&
      agentTurn.toolSteps.length === 1 &&
      agentTurn.toolSteps[0].status === 'done' &&
      (agentTurn.artifacts.proposals?.length || 0) === 4
  );

  // Batched multi-date makeup lookup for DEC26 B1D (single tool call resolves multiple dates)
  const decB1Data = structuredClone(data);
  decB1Data.schoolSessions[0] = {
    ...decB1Data.schoolSessions[0],
    startDate: '2026-12-01',
    endDate: '2026-12-31',
  };
  decB1Data.timetable = [
    {
      id: 'tt-b1d-dec03',
      schoolSessionId: session.id,
      groupId: 'grp-b1d',
      groupName: 'B1D-DEC26',
      level: 'B1.1',
      teacherId: 't-sami',
      teacherName: 'Herr Sami',
      dayOfWeek: 4,
      dayName: 'Jeudi',
      startTime: '18:00',
      endTime: '20:00',
      date: '2026-12-03',
      lessonTitle: 'Lektion 1',
      lessonNumber: 1,
      category: 'Lesson',
    },
    {
      id: 'tt-b1d-dec07',
      schoolSessionId: session.id,
      groupId: 'grp-b1d',
      groupName: 'B1D-DEC26',
      level: 'B1.1',
      teacherId: 't-sami',
      teacherName: 'Herr Sami',
      dayOfWeek: 1,
      dayName: 'Lundi',
      startTime: '18:00',
      endTime: '20:00',
      date: '2026-12-07',
      lessonTitle: 'Lektion 2',
      lessonNumber: 2,
      category: 'Lesson',
    },
    {
      id: 'tt-b1d-dec31',
      schoolSessionId: session.id,
      groupId: 'grp-b1d',
      groupName: 'B1D-DEC26',
      level: 'B1.1',
      teacherId: 't-sami',
      teacherName: 'Herr Sami',
      dayOfWeek: 4,
      dayName: 'Jeudi',
      startTime: '18:00',
      endTime: '20:00',
      date: '2026-12-31',
      lessonTitle: 'Lektion 3',
      lessonNumber: 3,
      category: 'Lesson',
    },
    // Own-group conflict on Dec 10 18:00 -> must be excluded from makeup options for Lektion 1
    {
      id: 'tt-b1d-dec10-own',
      schoolSessionId: session.id,
      groupId: 'grp-b1d',
      groupName: 'B1D-DEC26',
      level: 'B1.1',
      teacherId: 't-sami',
      teacherName: 'Herr Sami',
      dayOfWeek: 4,
      dayName: 'Jeudi',
      startTime: '18:00',
      endTime: '20:00',
      date: '2026-12-10',
      lessonTitle: 'Lektion 4',
      lessonNumber: 4,
      category: 'Lesson',
    },
    // Conflict candidate in B1A on Dec 10 18:00 (same time as B1D own lesson -> excluded!)
    {
      id: 'tt-b1a-dec10-conflict',
      schoolSessionId: session.id,
      groupId: 'grp-b1a',
      groupName: 'B1A-DEC26',
      level: 'B1.1',
      teacherId: 't-ines',
      teacherName: 'Frau Ines',
      dayOfWeek: 4,
      dayName: 'Jeudi',
      startTime: '18:00',
      endTime: '20:00',
      date: '2026-12-10',
      lessonTitle: 'Lektion 1',
      lessonNumber: 1,
      category: 'Lesson',
    },
    // Valid B1B candidate for Lektion 1 on Dec 12 10:00
    {
      id: 'tt-b1b-dec12-ok',
      schoolSessionId: session.id,
      groupId: 'grp-b1b',
      groupName: 'B1B-DEC26',
      level: 'B1.2',
      teacherId: 't-ines',
      teacherName: 'Frau Ines',
      dayOfWeek: 6,
      dayName: 'Samedi',
      startTime: '10:00',
      endTime: '12:00',
      date: '2026-12-12',
      lessonTitle: 'Lektion 1',
      lessonNumber: 1,
      category: 'Lesson',
    },
    // Valid B1B candidate for Lektion 2 on Dec 14 14:00
    {
      id: 'tt-b1b-dec14-ok',
      schoolSessionId: session.id,
      groupId: 'grp-b1b',
      groupName: 'B1B-DEC26',
      level: 'B1.1',
      teacherId: 't-ines',
      teacherName: 'Frau Ines',
      dayOfWeek: 1,
      dayName: 'Lundi',
      startTime: '14:00',
      endTime: '16:00',
      date: '2026-12-14',
      lessonTitle: 'Lektion 2',
      lessonNumber: 2,
      category: 'Lesson',
    },
    // Valid B1C candidate for Lektion 3 on 2027-01-02 (within session/future)
    {
      id: 'tt-b1c-dec29-ok',
      schoolSessionId: session.id,
      groupId: 'grp-b1c',
      groupName: 'B1C-DEC26',
      level: 'B1.1',
      teacherId: 't-omar',
      teacherName: 'Herr Omar',
      dayOfWeek: 2,
      dayName: 'Mardi',
      startTime: '15:00',
      endTime: '17:00',
      date: '2026-12-29',
      lessonTitle: 'Lektion 3',
      lessonNumber: 3,
      category: 'Lesson',
    },
  ];
  const decCtx: AgentToolContext = {
    user: ADMIN_USER,
    activeSessionId: session.id,
    language: 'fr',
    referenceDate: new Date('2026-11-30T12:00:00Z'),
    artifacts: {},
  };
  const batchedRes = await executeAgentTool(
    'find_makeup_slots_for_dates',
    {
      groupName: 'B1D decembre',
      missedDates: ['3 decembre', '7', '31'],
    },
    decCtx,
    decB1Data
  );
  const batchedDates = ((batchedRes.data as any)?.perDateResults || []) as Array<any>;
  const dec03Opts = batchedDates.find((x) => x.missedDate === '2026-12-03')?.options || [];
  const dec07Opts = batchedDates.find((x) => x.missedDate === '2026-12-07')?.options || [];
  const dec31Opts = batchedDates.find((x) => x.missedDate === '2026-12-31')?.options || [];
  check(
    'find_makeup_slots_for_dates resolves B1D bare/French dates in one call, excludes own-group conflicts, and populates planningResults',
    batchedRes.ok === true &&
      batchedDates.length === 3 &&
      dec03Opts.length === 1 &&
      dec03Opts[0].id === 'tt-b1b-dec12-ok' &&
      dec07Opts.length === 1 &&
      dec07Opts[0].id === 'tt-b1b-dec14-ok' &&
      dec31Opts.length === 1 &&
      dec31Opts[0].id === 'tt-b1c-dec29-ok' &&
      Boolean(decCtx.artifacts.planningResults?.some((p) => p.id === 'tt-b1b-dec12-ok'))
  );

  const spBatch = await executeAgentTool(
    'search_planning',
    { dates: ['2026-12-03', '2026-12-07'] },
    decCtx,
    decB1Data
  );
  check(
    'search_planning supports batched dates array filtering',
    spBatch.ok === true &&
      ((spBatch.data as any)?.lessons || []).length === 2
  );

  // Batch month inference when trailing month appears in last element (e.g. ["3", "7", "31 décembre"])
  const trailingMonthRes = await executeAgentTool(
    'find_makeup_slots_for_dates',
    {
      groupName: 'B1D decembre',
      missedDates: ['3', '7', '31 décembre'],
    },
    { ...decCtx, referenceDate: new Date('2026-11-30T12:00:00Z'), artifacts: {} },
    { ...decB1Data, timetable: decB1Data.timetable }
  );
  const trailingDates = ((trailingMonthRes.data as any)?.perDateResults || []) as Array<any>;
  check(
    'find_makeup_slots_for_dates infers trailing month across bare-day batch ["3", "7", "31 décembre"]',
    trailingDates.length === 3 &&
      trailingDates[0].missedDate === '2026-12-03' &&
      trailingDates[1].missedDate === '2026-12-07' &&
      trailingDates[2].missedDate === '2026-12-31'
  );

  // Cross-level exclusion in evaluateMakeupRequestForAgent: 60 A1/B1/B2 lessons overlapping A2D must yield ZERO conflict spam
  const a2DecData = structuredClone(decB1Data);
  a2DecData.timetable = [
    ...Array.from({ length: 60 }, (_, idx) => ({
      id: `tt-xlevel-${idx}`,
      schoolSessionId: session.id,
      groupId: `grp-x-${idx}`,
      groupName: `${idx % 2 === 0 ? 'A1A' : 'B2A'}-${idx}`,
      level: idx % 2 === 0 ? 'A1.1' : 'B2.1',
      teacherId: `t-x-${idx}`,
      teacherName: `Prof X ${idx}`,
      dayOfWeek: 4,
      dayName: 'Jeudi',
      startTime: '18:00',
      endTime: '20:00',
      date: '2026-12-10',
      lessonTitle: 'Lektion 4',
      lessonNumber: 4,
      category: 'Lesson',
    })),
    {
      id: 'tt-a2d-own',
      schoolSessionId: session.id,
      groupId: 'grp-a2d',
      groupName: 'A2D-DEC26',
      level: 'A2D',
      teacherId: 't-nabil',
      teacherName: 'Herr Nabil',
      dayOfWeek: 4,
      dayName: 'Jeudi',
      startTime: '18:00',
      endTime: '20:00',
      date: '2026-12-10',
      lessonTitle: 'Lektion 4',
      lessonNumber: 4,
      category: 'Lesson',
    },
  ];
  const a2DecReq = makeRequest({
    id: 'req-a2d-dec',
    level: 'A2D',
    submittedGroup: 'A2D',
    regularGroupId: 'A2D',
    missedDate: '2026-12-10',
    missedDateRaw: '10 décembre',
    missedLessonTitle: 'Lektion 4',
    missedLessonNumber: 4,
  });
  const a2Eval = evaluateMakeupRequestForAgent(a2DecReq, a2DecData, { referenceDate: new Date('2026-11-30T12:00:00Z') });
  check(
    'evaluateMakeupRequestForAgent excludes cross-level rows before conflict checks (zero Conflit x60 spam)',
    a2Eval.rejectedSummary.length <= 1 &&
      !a2Eval.rejectedSummary.some((s) => /Conflit|Niveau incompatible|A1A|B2A/i.test(s)) &&
      !a2Eval.reason.includes('Conflit') &&
      !a2Eval.reason.includes('Niveau incompatible'),
    `rej=${JSON.stringify(a2Eval.rejectedSummary)} reason=${a2Eval.reason}`
  );

  // Scoped analyze_makeup_requests (level + group + dates filter) & compact response payload
  const scopedCtx: AgentToolContext = {
    user: ADMIN_USER,
    activeSessionId: session.id,
    activeSessionCode: 'DEC26',
    language: 'fr',
    referenceDate: REF_DATE,
    artifacts: {},
  };
  const scopedAnalysis = await executeAgentTool(
    'analyze_makeup_requests',
    { level: 'A1', group: 'A1A', dates: ['2026-11-30'], limit: 10 },
    scopedCtx,
    data
  );
  const scopedProposals = ((scopedAnalysis.data as any)?.proposals || []) as Array<any>;
  check(
    'analyze_makeup_requests filters by level/group/dates before evaluation and returns compact Gemini payload',
    scopedAnalysis.ok === true &&
      scopedProposals.length === 2 &&
      scopedProposals.every((p) => typeof p.alternativesCount === 'number' && !('alternatives' in p)) &&
      (scopedCtx.artifacts.proposals?.length || 0) === 2,
    `len=${scopedProposals.length}`
  );

  // Progress events with activeSessionCode & clean AbortSignal cancellation (never classified as GEMINI_TIMEOUT)
  const progressLabels: string[] = [];
  const abortCtrl = new AbortController();
  let abortErrName = '';
  try {
    await runORMAgentTurn({
      message: 'Créneaux B1D pour 3, 7, 31 décembre',
      history: [],
      toolContext: {
        user: ADMIN_USER,
        activeSessionId: session.id,
        activeSessionCode: 'DEC26',
        language: 'fr',
        referenceDate: REF_DATE,
        artifacts: {},
      },
      todayAlgiers: '2026-11-30',
      tools: [{ functionDeclarations: ORM_AGENT_TOOL_DECLARATIONS }],
      signal: abortCtrl.signal,
      onEvent: (ev) => {
        if (ev.type === 'progress') progressLabels.push(ev.label);
      },
      executeTool: (name, args, c) => executeAgentTool(name, args, c, decB1Data),
      agentGenerate: async ({ signal }) => {
        abortCtrl.abort();
        if (signal?.aborted) {
          const e = new Error('The operation was aborted');
          e.name = 'AbortError';
          throw e;
        }
        return { text: 'should not reach' };
      },
    });
  } catch (err: any) {
    abortErrName = err?.name || '';
  }
  check(
    'runORMAgentTurn emits session-tagged progress events (DEC26) and aborts cleanly via AbortSignal without GEMINI_TIMEOUT',
    progressLabels.some((l) => l.includes('DEC26')) && abortErrName === 'AbortError'
  );

  // Default timeoutMs is 0 (no artificial short cutoff unless GEMINI_TIMEOUT_MS env is configured)
  const savedTimeoutEnv = process.env.GEMINI_TIMEOUT_MS;
  delete process.env.GEMINI_TIMEOUT_MS;
  check('getGeminiTimeoutMs defaults to 0 (uncapped unless explicitly configured)', getGeminiTimeoutMs() === 0);
  if (savedTimeoutEnv !== undefined) process.env.GEMINI_TIMEOUT_MS = savedTimeoutEnv;

  // Voice transcription validation & strict verbatim multilingual prompt
  let capturedVoicePrompt = '';
  const voiceOk = await transcribeVoiceAudio(Buffer.from('fake-webm-bytes').toString('base64'), 'audio/webm;codecs=opus', {
    generate: async (args) => {
      capturedVoicePrompt = args.prompt;
      check('Voice transcription targets gemini-3.5-transcribe', args.model === 'gemini-3.5-transcribe');
      return 'chouf liya B1D le 3 décembre please';
    },
  });
  check(
    'Voice transcription uses strict verbatim multilingual prompt and preserves mixed speech',
    voiceOk.transcript === 'chouf liya B1D le 3 décembre please' &&
      /WORD-FOR-WORD/i.test(capturedVoicePrompt) &&
      /DO NOT auto-correct/i.test(capturedVoicePrompt) &&
      /DO NOT translate/i.test(capturedVoicePrompt)
  );

  let badMimeCaught = false;
  try {
    await transcribeVoiceAudio('YWJj', 'image/png', { generate: async () => 'x' });
  } catch (err) {
    badMimeCaught = err instanceof GeminiError && err.code === 'GEMINI_BAD_RESPONSE';
  }
  check('Voice transcription rejects non-audio MIME types', badMimeCaught);

  // =========================================================================
  // PART D: Mobile Redesign + Untouched Desktop + Prohibited Token Safety
  // =========================================================================

  const srcRoot = path.resolve(process.cwd(), 'src');
  if (fs.existsSync(srcRoot)) {
    const headerSrc = fs.readFileSync(path.join(srcRoot, 'components/layout/Header.tsx'), 'utf-8');
    const sidebarSrc = fs.readFileSync(path.join(srcRoot, 'components/layout/Sidebar.tsx'), 'utf-8');
    const mobileNavSrc = fs.readFileSync(path.join(srcRoot, 'components/layout/MobileNav.tsx'), 'utf-8');
    const chatSrc = fs.readFileSync(path.join(srcRoot, 'components/ai/ORMAgentChat.tsx'), 'utf-8');

    check(
      'Desktop Header and Sidebar remain untouched (zero AI chat modal/trigger coupling inside desktop topbar)',
      !headerSrc.includes('ORMAgentChat') &&
        !headerSrc.includes('onToggleAgent') &&
        !sidebarSrc.includes('onToggleAgent') &&
        headerSrc.includes('DesktopSessionDropdown')
    );
    check(
      'MobileNav has rounded capsule pill bar, 5 items, centered circular chatbot.png trigger, and MorePage link',
      mobileNavSrc.includes('rounded-full') &&
        mobileNavSrc.includes('bottom-2.5') &&
        mobileNavSrc.includes('inset-x-3') &&
        mobileNavSrc.includes('grid-cols-5') &&
        mobileNavSrc.includes('onToggleAgent') &&
        mobileNavSrc.includes('/chatbot.png') &&
        mobileNavSrc.includes('LayoutGrid') &&
        mobileNavSrc.includes("pathForSection('more')")
    );
    check(
      'UI .tsx files contain zero forbidden tokens (Sparkles, gemini-, GEMINI_API_KEY, pink)',
      !/Sparkles|gemini-|GEMINI_API_KEY|pink/i.test(mobileNavSrc + chatSrc)
    );
    check(
      'ORMAgentChat renders assistant Markdown safely via react-markdown + remark-gfm (no rehype-raw/HTML) and uses non-truncated textarea composer',
      chatSrc.includes('react-markdown') &&
        chatSrc.includes('remark-gfm') &&
        !chatSrc.includes('rehype-raw') &&
        !chatSrc.includes('dangerouslySetInnerHTML') &&
        chatSrc.includes('<textarea') &&
        !chatSrc.includes('type="text"')
    );
  }

  // =========================================================================
  // PART E: React Hook-Order & Error #310 Regression Tests
  // =========================================================================
  {
    class NodeMock {
      nodeType: number;
      nodeName: string;
      tagName?: string;
      childNodes: any[] = [];
      parentNode: any = null;
      style: Record<string, any> = {
        setProperty() {},
        getPropertyValue: () => '',
        getPropertyPriority: () => '',
        removeProperty() {},
      };
      dataset: Record<string, any> = {};
      attributes: Record<string, string> = {};
      className = '';
      textContent = '';
      nodeValue = '';
      value = '';
      checked = false;
      type = '';
      eventListeners: Record<string, Function[]> = {};
      classList = { add() {}, remove() {}, contains: () => false };
      constructor(type: number, name: string) {
        this.nodeType = type;
        this.nodeName = name;
        if (type === 1) this.tagName = name.toUpperCase();
      }
      closest(selector: string): any {
        const parts = selector.split(',').map((s) => s.trim()).filter(Boolean);
        let cur: any = this;
        while (cur && cur.nodeType === 1) {
          for (const sel of parts) {
            if (sel === 'input[type="checkbox"]') {
              if (cur.tagName === 'INPUT' && (cur.type === 'checkbox' || cur.attributes?.type === 'checkbox')) return cur;
            } else if (sel.startsWith('[') && sel.endsWith(']')) {
              const attr = sel.slice(1, -1);
              if (cur.attributes && attr in cur.attributes) return cur;
            } else if (cur.tagName === sel.toUpperCase()) {
              return cur;
            }
          }
          cur = cur.parentNode;
        }
        return null;
      }
      compareDocumentPosition() {
        return 0;
      }
      get children() {
        return this.childNodes.filter((c) => c.nodeType === 1);
      }
      get options() {
        return this.childNodes.filter((c) => c.tagName === 'OPTION');
      }
      get selected() {
        return false;
      }
      set selected(_v: any) {}
      get ownerDocument() {
        return (globalThis as any).document;
      }
      get firstChild() {
        return this.childNodes[0] || null;
      }
      get lastChild() {
        return this.childNodes[this.childNodes.length - 1] || null;
      }
      get nextSibling() {
        if (!this.parentNode) return null;
        const i = this.parentNode.childNodes.indexOf(this);
        return this.parentNode.childNodes[i + 1] || null;
      }
      appendChild(c: any) {
        if (c.parentNode) c.parentNode.removeChild(c);
        c.parentNode = this;
        this.childNodes.push(c);
        return c;
      }
      append(...nodes: any[]) {
        for (const n of nodes) if (typeof n !== 'string') this.appendChild(n);
      }
      prepend(...nodes: any[]) {
        for (const n of [...nodes].reverse()) if (typeof n !== 'string') this.insertBefore(n, this.firstChild);
      }
      remove() {
        if (this.parentNode) this.parentNode.removeChild(this);
      }
      insertBefore(c: any, ref: any) {
        if (!ref) return this.appendChild(c);
        if (c.parentNode) c.parentNode.removeChild(c);
        const i = this.childNodes.indexOf(ref);
        c.parentNode = this;
        if (i >= 0) this.childNodes.splice(i, 0, c);
        else this.childNodes.push(c);
        return c;
      }
      removeChild(c: any) {
        const i = this.childNodes.indexOf(c);
        if (i >= 0) {
          this.childNodes.splice(i, 1);
          c.parentNode = null;
        }
        return c;
      }
      setAttribute(k: string, v: any) {
        this.attributes[k] = String(v);
      }
      removeAttribute(k: string) {
        delete this.attributes[k];
      }
      getAttribute(k: string) {
        return this.attributes[k] ?? null;
      }
      addEventListener(t: string, fn: Function) {
        (this.eventListeners[t] ||= []).push(fn);
      }
      removeEventListener(t: string, fn: Function) {
        if (this.eventListeners[t]) {
          this.eventListeners[t] = this.eventListeners[t].filter((f) => f !== fn);
        }
      }
      contains(n: any) {
        return n === this;
      }
      getBoundingClientRect() {
        return { top: 0, bottom: 40, left: 0, right: 200, width: 200, height: 40 };
      }
      getClientRects() {
        return [];
      }
      focus() {}
      scrollIntoView() {}
    }

    const prevWindow = (globalThis as any).window;
    const prevDocument = (globalThis as any).document;
    const prevActEnv = (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
    const prevErr = console.error;
    const capturedErrors: string[] = [];

    const winMock: any = {
      location: { pathname: '/dashboard', search: '' },
      history: { pushState() {} },
      innerWidth: 1280,
      innerHeight: 800,
      scrollY: 0,
      scrollTo() {},
      HTMLIFrameElement: function HTMLIFrameElement() {},
      getComputedStyle: () => ({ getPropertyValue: () => '', getPropertyPriority: () => '' }),
      addEventListener() {},
      removeEventListener() {},
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    };
    const bodyMock = new NodeMock(1, 'body');
    const docMock: any = {
      nodeType: 9,
      defaultView: winMock,
      body: bodyMock,
      activeElement: null,
      documentElement: new NodeMock(1, 'html'),
      createElement: (t: string) => new NodeMock(1, t),
      createElementNS: (_ns: string, t: string) => new NodeMock(1, t),
      createTextNode: (t: string) => {
        const n = new NodeMock(3, '#text');
        n.nodeValue = t;
        return n;
      },
      createComment: (t: string) => {
        const n = new NodeMock(8, '#comment');
        n.nodeValue = t;
        return n;
      },
      getElementById: () => null,
      querySelector: () => null,
      addEventListener: () => {},
      removeEventListener: () => {},
    };

    try {
      (globalThis as any).window = winMock;
      (globalThis as any).document = docMock;
      (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
      console.error = (...args: any[]) => {
        capturedErrors.push(args.map((a) => String((a as any)?.message || a)).join(' '));
      };

      const React = (await import('react')).default;
      const { createRoot } = await import('react-dom/client');
      const { LanguageProvider } = await import('../i18n/LanguageContext.tsx');
      const { ErrorBoundary } = await import('../components/layout/ErrorBoundary.tsx');
      const { Header } = await import('../components/layout/Header.tsx');
      const { MobileNav } = await import('../components/layout/MobileNav.tsx');
      const { ORMAgentChat } = await import('../components/ai/ORMAgentChat.tsx');

      const s1: SchoolSession = {
        id: 'sess-hook-1',
        name: 'Décembre 2026',
        shortCode: 'DEC-26',
        startDate: '2026-12-01',
        endDate: '2026-12-31',
        status: 'UPCOMING',
        spreadsheetId: '',
        worksheetName: '',
        connectionStatus: 'CONNECTED',
        totalStudents: 0,
        totalRequests: 0,
      };

      // Header transitions: empty sessions [] -> [s1] -> [] -> [s1] (previously threw React Error #310!)
      const cHeader = docMock.createElement('div');
      const rHeader = createRoot(cHeader as any);
      for (const list of [[], [s1], [], [s1]]) {
        await React.act(async () => {
          rHeader.render(
            React.createElement(
              ErrorBoundary,
              null,
              React.createElement(
                LanguageProvider,
                null,
                React.createElement(Header, {
                  currentSection: 'dashboard',
                  sessions: list,
                  activeSessionId: list[0]?.id || '',
                  onSelectSession: () => {},
                })
              )
            )
          );
        });
      }
      await React.act(async () => {
        rHeader.unmount();
      });

      // MobileNav + ORMAgentChat transitions across sections and open/close states
      const cMobileAndChat = docMock.createElement('div');
      const rMobileAndChat = createRoot(cMobileAndChat as any);
      for (const state of [
        { sec: 'dashboard' as const, open: false, sess: undefined },
        { sec: 'requests' as const, open: true, sess: s1 },
        { sec: 'timetable' as const, open: true, sess: s1 },
        { sec: 'slots' as const, open: false, sess: s1 },
      ]) {
        await React.act(async () => {
          rMobileAndChat.render(
            React.createElement(
              ErrorBoundary,
              null,
              React.createElement(
                LanguageProvider,
                null,
                React.createElement(
                  React.Fragment,
                  null,
                  React.createElement(MobileNav, {
                    currentSection: state.sec,
                    onSelectSection: () => {},
                    pendingRequestsCount: 2,
                    exceptionsCount: 1,
                    isAgentOpen: state.open,
                    onToggleAgent: () => {},
                  }),
                  React.createElement(ORMAgentChat, {
                    isOpen: state.open,
                    onOpen: () => {},
                    onClose: () => {},
                    activeSession: state.sess,
                    onMutationsCommitted: () => {},
                  })
                )
              )
            )
          );
        });
      }
      await React.act(async () => {
        rMobileAndChat.unmount();
      });

      const hookErrors = capturedErrors.filter((msg) =>
        /ErrorBoundary|hooks|310|Minified React error/i.test(msg)
      );
      check(
        'React multi-render hook stability passes across Header (empty->loaded sessions), MobileNav, and ORMAgentChat without Error #310',
        hookErrors.length === 0
      );

      // Interactive RequestsView checkbox column & propagation tests (isolated mock data, zero DB)
      {
        const { RequestsView } = await import('../components/requests/RequestsView.tsx');
        const { DEFAULT_SCHEDULING_CONFIG } = await import('../services/schedulingEngine.ts');
        const getReactProps = (node: any): Record<string, any> => {
          const k = Object.keys(node || {}).find((key) => key.startsWith('__reactProps$'));
          return k ? node[k] || {} : {};
        };
        const findAllNodes = (root: any, pred: (n: any) => boolean): any[] => {
          const out: any[] = [];
          const walk = (n: any) => {
            if (!n) return;
            if (pred(n)) out.push(n);
            for (const c of n.childNodes || []) walk(c);
          };
          walk(root);
          return out;
        };
        const simulateReactClick = async (target: any) => {
          await React.act(async () => {
            let stopped = false;
            const makeEv = (curr: any) => ({
              target,
              currentTarget: curr,
              bubbles: true,
              defaultPrevented: false,
              preventDefault() {
                this.defaultPrevented = true;
              },
              stopPropagation() {
                stopped = true;
              },
            });
            // Mimic browser checkbox click: native checked toggle + onChange, then click bubble honoring stopPropagation
            if (target.tagName === 'INPUT' && (target.type === 'checkbox' || target.attributes?.type === 'checkbox')) {
              const p = getReactProps(target);
              target.checked = !target.checked;
              if (typeof p.onChange === 'function') p.onChange(makeEv(target));
            }
            let cur = target;
            while (cur && !stopped) {
              const p = getReactProps(cur);
              if (typeof p.onClick === 'function') {
                p.onClick(makeEv(cur));
              }
              cur = cur.parentNode;
            }
          });
        };

        const mockReqs: MakeUpRequest[] = [
          makeRequest({ id: 'req-ui-1', studentName: 'Amine Checkbox', status: 'NEW', sourceStatus: 'untreated' }),
          makeRequest({ id: 'req-ui-2', studentName: 'Sara PlannedToday', status: 'APPROVED', sourceStatus: 'planned_today', confirmedSlotId: 'slot-1', scheduledDate: '2026-12-08' }),
          makeRequest({ id: 'req-ui-3', studentName: 'Nabil Rejected', status: 'CANCELLED', sourceStatus: 'rejected' }),
        ];
        const cReq = docMock.createElement('div');
        const rReq = createRoot(cReq as any);
        await React.act(async () => {
          rReq.render(
            React.createElement(
              LanguageProvider,
              null,
              React.createElement(RequestsView, {
                requests: mockReqs,
                slots: [],
                timetable: [],
                activeSession: undefined,
                schedulingConfig: DEFAULT_SCHEDULING_CONFIG,
                onUpdateRequest: () => {},
              })
            )
          );
        });

        const desktopSelectCells = findAllNodes(cReq, (n) => n.tagName === 'TD' && n.attributes?.['data-req-col'] === 'select');
        const mobileSelectCells = findAllNodes(cReq, (n) => n.attributes?.['data-mobile-select-cell'] === 'true');
        const hasOpenModal = () => findAllNodes(bodyMock, (n) => n.attributes?.role === 'dialog').length > 0;

        check(
          'RequestsView renders desktop and mobile checkbox cells on ALL 3 rows regardless of status',
          desktopSelectCells.length === 3 &&
            mobileSelectCells.length === 3 &&
            desktopSelectCells.every((td) => findAllNodes(td, (c) => c.tagName === 'INPUT').length === 1) &&
            mobileSelectCells.every((d) => findAllNodes(d, (c) => c.tagName === 'INPUT').length === 1)
        );

        // 1. Click surrounding desktop <td> cell (NOT the input) for rejected row #3 -> selects checkbox, does NOT open modal
        const rejectedTd = desktopSelectCells[2];
        const rejectedInput = findAllNodes(rejectedTd, (c) => c.tagName === 'INPUT')[0];
        await simulateReactClick(rejectedTd);
        const afterTdClickChecked = Boolean(getReactProps(rejectedInput).checked);
        const modalAfterTdClick = hasOpenModal();
        // Click cell again -> deselects cleanly
        await simulateReactClick(rejectedTd);
        const afterSecondTdClickChecked = Boolean(getReactProps(rejectedInput).checked);

        check(
          'Clicking desktop checkbox cell toggles selection without opening request modal',
          afterTdClickChecked === true && !modalAfterTdClick && afterSecondTdClickChecked === false
        );

        // 2. Click directly on checkbox <input> on row #2 (planned_today) -> toggles ONCE (no double-toggle) and no modal
        const plannedInput = findAllNodes(desktopSelectCells[1], (c) => c.tagName === 'INPUT')[0];
        await simulateReactClick(plannedInput);
        const afterDirectInputChecked = Boolean(getReactProps(plannedInput).checked);
        const modalAfterInputClick = hasOpenModal();
        check(
          'Clicking directly on checkbox toggles once without double-toggling or opening modal',
          afterDirectInputChecked === true && !modalAfterInputClick
        );

        // 3. Click mobile touch wrapper around checkbox on row #1 -> toggles cleanly and never opens modal
        const mobileCell0 = mobileSelectCells[0];
        const mobileInput0 = findAllNodes(mobileCell0, (c) => c.tagName === 'INPUT')[0];
        await simulateReactClick(mobileCell0);
        const afterMobileCellChecked = Boolean(getReactProps(mobileInput0).checked);
        const modalAfterMobileClick = hasOpenModal();
        check(
          'Clicking mobile checkbox touch container toggles selection without opening modal',
          afterMobileCellChecked === true && !modalAfterMobileClick
        );

        // 4. Click student cell on row #1 -> opens request details modal normally
        const studentCells = findAllNodes(cReq, (n) => n.tagName === 'TD' && n.attributes?.['data-req-col'] === 'student');
        await simulateReactClick(studentCells[0]);
        const modalAfterRowClick = hasOpenModal();
        check(
          'Clicking elsewhere on the desktop row retains row-click modal opening',
          modalAfterRowClick === true
        );

        await React.act(async () => {
          rReq.unmount();
        });
      }

      // Interactive TimetableView & MakeUpSlotsView strict level->group filtering + VoiceModeView & ORMAgentChat header cleanup
      {
        const { TimetableView } = await import('../components/timetable/TimetableView.tsx');
        const { MakeUpSlotsView } = await import('../components/timetable/MakeUpSlotsView.tsx');
        const { VoiceModeView } = await import('../components/ai/VoiceModeView.tsx');

        const getReactProps = (node: any): Record<string, any> => {
          const k = Object.keys(node || {}).find((key) => key.startsWith('__reactProps$'));
          return k ? node[k] || {} : {};
        };
        const findAllNodes = (root: any, pred: (n: any) => boolean): any[] => {
          const out: any[] = [];
          const walk = (n: any) => {
            if (!n) return;
            if (pred(n)) out.push(n);
            for (const c of n.childNodes || []) walk(c);
          };
          walk(root);
          return out;
        };
        const nodeText = (node: any): string => {
          if (!node) return '';
          if (node.nodeType === 3) return String(node.nodeValue || '');
          return (node.childNodes || []).map(nodeText).join('');
        };
        const simulateButtonClick = async (btn: any) => {
          await React.act(async () => {
            const p = getReactProps(btn);
            if (typeof p.onClick === 'function') {
              p.onClick({
                target: btn,
                currentTarget: btn,
                preventDefault() {},
                stopPropagation() {},
              });
            }
          });
        };
        const simulateSelectChange = async (sel: any, val: string) => {
          await React.act(async () => {
            const p = getReactProps(sel);
            if (typeof p.onChange === 'function') {
              p.onChange({
                target: { value: val },
                currentTarget: { value: val },
                preventDefault() {},
                stopPropagation() {},
              });
            }
          });
        };

        const mixedSlots: TimetableSlot[] = [
          makeLesson({ id: 'tt-f-a1', schoolSessionId: s1.id, groupName: 'A1A', level: 'A1.1', teacherName: 'Prof. A1', date: '2026-12-02' }),
          makeLesson({ id: 'tt-f-a2', schoolSessionId: s1.id, groupName: 'A2B', level: 'A2.1', teacherName: 'Prof. A2', date: '2026-12-03' }),
          makeLesson({ id: 'tt-f-b1k', schoolSessionId: s1.id, groupName: 'B1K', level: 'B1.1', teacherName: 'Prof. Karim', date: '2026-12-04' }),
          makeLesson({ id: 'tt-f-b1l', schoolSessionId: s1.id, groupName: 'L', level: 'B1.2', teacherName: 'Prof. Lina', date: '2026-12-05' }),
          makeLesson({ id: 'tt-f-bad', schoolSessionId: s1.id, groupName: 'A2Z', level: 'B1.1', teacherName: 'Prof. Mix', date: '2026-12-06' }),
          makeLesson({ id: 'tt-f-b2g', schoolSessionId: s1.id, groupName: 'B2G', level: 'B2.1', teacherName: 'Prof. B2', date: '2026-12-07' }),
        ];

        // 1) TimetableView strict group select options per level tab
        const cTt = docMock.createElement('div');
        const rTt = createRoot(cTt as any);
        await React.act(async () => {
          rTt.render(
            React.createElement(
              LanguageProvider,
              null,
              React.createElement(TimetableView, {
                timetable: mixedSlots,
                activeSession: s1,
                schoolSessions: [s1],
              })
            )
          );
        });
        const filterBtn = findAllNodes(cTt, (n) => n.tagName === 'BUTTON' && n.attributes?.['aria-label'] === 'Filtres')[0];
        if (filterBtn) await simulateButtonClick(filterBtn);

        const getTtGroupValues = () => {
          const sel = findAllNodes(cTt, (n) => n.tagName === 'SELECT' && n.attributes?.['aria-label'] === 'Filtrer par groupe')[0];
          return findAllNodes(sel, (n) => n.tagName === 'OPTION')
            .map((o) => String(getReactProps(o).value || ''))
            .filter((v) => v && v !== 'ALL');
        };
        const clickLevelTab = async (lvl: string) => {
          const btn = findAllNodes(
            cTt,
            (n) => n.tagName === 'BUTTON' && nodeText(n).trim().startsWith(lvl)
          )[0];
          if (btn) await simulateButtonClick(btn);
        };

        const ttAllGroups = getTtGroupValues();
        await clickLevelTab('B1');
        const ttB1Groups = getTtGroupValues();
        await clickLevelTab('A1');
        const ttA1Groups = getTtGroupValues();
        await clickLevelTab('A2');
        const ttA2Groups = getTtGroupValues();
        await clickLevelTab('B2');
        const ttB2Groups = getTtGroupValues();
        await clickLevelTab('Tous');
        const ttResetGroups = getTtGroupValues();

        check(
          'TimetableView strictly scopes group dropdown options to the active level tab (A1/A2/B1/B2)',
          ttAllGroups.length === 6 &&
            JSON.stringify(ttB1Groups) === JSON.stringify(['B1K', 'L']) &&
            !ttB1Groups.includes('A2B') &&
            !ttB1Groups.includes('B2G') &&
            !ttB1Groups.includes('A2Z') &&
            JSON.stringify(ttA1Groups) === JSON.stringify(['A1A']) &&
            JSON.stringify(ttA2Groups) === JSON.stringify(['A2B']) &&
            JSON.stringify(ttB2Groups) === JSON.stringify(['B2G']) &&
            ttResetGroups.length === 6
        );
        await React.act(async () => {
          rTt.unmount();
        });

        // 2) MakeUpSlotsView strict group dropdown filtering by #slots-level
        const cSlots = docMock.createElement('div');
        const rSlots = createRoot(cSlots as any);
        await React.act(async () => {
          rSlots.render(
            React.createElement(
              LanguageProvider,
              null,
              React.createElement(MakeUpSlotsView, {
                slots: [],
                teachers: [],
                requests: [],
                planningLessons: mixedSlots,
                activeSession: s1,
              })
            )
          );
        });
        const slotsLvlSel = () => findAllNodes(cSlots, (n) => n.tagName === 'SELECT' && n.attributes?.id === 'slots-level')[0];
        const slotsGrpVals = () => {
          const sel = findAllNodes(cSlots, (n) => n.tagName === 'SELECT' && n.attributes?.id === 'slots-group')[0];
          return findAllNodes(sel, (n) => n.tagName === 'OPTION')
            .map((o) => String(getReactProps(o).value || ''))
            .filter((v) => v && v !== 'ALL');
        };
        await simulateSelectChange(slotsLvlSel(), 'B1');
        const slotsB1 = slotsGrpVals();
        await simulateSelectChange(slotsLvlSel(), 'A1');
        const slotsA1 = slotsGrpVals();
        await simulateSelectChange(slotsLvlSel(), 'A2');
        const slotsA2 = slotsGrpVals();
        await simulateSelectChange(slotsLvlSel(), 'B2');
        const slotsB2 = slotsGrpVals();
        await simulateSelectChange(slotsLvlSel(), 'ALL');
        const slotsAll = slotsGrpVals();

        check(
          'MakeUpSlotsView #slots-group strictly filters options per selected level without mixing levels',
          JSON.stringify(slotsB1) === JSON.stringify(['B1K', 'L']) &&
            JSON.stringify(slotsA1) === JSON.stringify(['A1A']) &&
            JSON.stringify(slotsA2) === JSON.stringify(['A2B']) &&
            JSON.stringify(slotsB2) === JSON.stringify(['B2G']) &&
            slotsAll.length === 6
        );
        await React.act(async () => {
          rSlots.unmount();
        });

        // 3) VoiceModeView UI cleanup + ORMAgentChat header cleanup
        const cVoice = docMock.createElement('div');
        const rVoice = createRoot(cVoice as any);
        await React.act(async () => {
          rVoice.render(
            React.createElement(
              LanguageProvider,
              null,
              React.createElement(VoiceModeView, {
                callState: 'muted',
                callError: null,
                callMuted: true,
                callMicLevel: 0,
                callOutputLevel: 0,
                callUserCaption: '',
                callAssistantCaption: 'B1K modifié à 19h00.',
                callActiveTool: null,
                onToggleMute: () => {},
                onEndCall: () => {},
                onRetryCall: () => {},
              })
            )
          );
        });
        const voiceButtons = findAllNodes(cVoice, (n) => n.tagName === 'BUTTON');
        const voiceExitButtons = voiceButtons.filter((b) =>
          String(b.attributes?.['aria-label'] || '').toLowerCase().includes('discussion') ||
          String(b.attributes?.['aria-label'] || '').toLowerCase().includes('chat')
        );
        check(
          'VoiceModeView renders only bottom round Mic + Exit X controls (zero stray top-right X button)',
          voiceButtons.length === 2 &&
            voiceExitButtons.length === 1 &&
            String(getReactProps(voiceExitButtons[0]).className || '').includes('rounded-full') &&
            String(getReactProps(voiceExitButtons[0]).className || '').includes('border-0')
        );
        await React.act(async () => {
          rVoice.unmount();
        });

        const cChatHeader = docMock.createElement('div');
        const rChatHeader = createRoot(cChatHeader as any);
        await React.act(async () => {
          rChatHeader.render(
            React.createElement(
              LanguageProvider,
              null,
              React.createElement(ORMAgentChat, {
                isOpen: true,
                onOpen: () => {},
                onClose: () => {},
                activeSession: s1,
                onMutationsCommitted: () => {},
              })
            )
          );
        });
        const headerEl = findAllNodes(cChatHeader, (n) => n.tagName === 'HEADER')[0];
        const headerImgs = findAllNodes(headerEl, (n) => n.tagName === 'IMG');
        const headerTitle = findAllNodes(headerEl, (n) => n.tagName === 'H2')[0];
        check(
          'ORMAgentChat header displays strictly "ORM Assistant" with zero avatar icon before the name',
          Boolean(headerEl) &&
            headerImgs.length === 0 &&
            nodeText(headerTitle).trim() === 'ORM Assistant'
        );
        await React.act(async () => {
          rChatHeader.unmount();
        });
      }

      // Verify AIClient.streamAgentChat handles NDJSON progress + heartbeat + step + done cleanly
      const { AIClient } = await import('../services/aiClient.ts');
      const prevFetch = (globalThis as any).fetch;
      const streamedEvents: string[] = [];
      try {
        (globalThis as any).fetch = async () => {
          const encoder = new TextEncoder();
          const ndjson = [
            JSON.stringify({ type: 'progress', label: 'Consultation du planning DEC26…' }),
            JSON.stringify({ type: 'heartbeat', ts: Date.now() }),
            JSON.stringify({ type: 'step', step: { id: 's1', toolName: 'find_makeup_slots_for_dates', label: 'Créneaux multi-dates', status: 'done', summary: '3 dates' } }),
            JSON.stringify({ type: 'token', text: 'Voici les créneaux disponibles.' }),
            JSON.stringify({ type: 'done', text: 'Voici les créneaux disponibles.', model: 'm', toolSteps: [{ id: 's1', toolName: 'find_makeup_slots_for_dates', label: 'Créneaux multi-dates', status: 'done', summary: '3 dates' }], artifacts: {} }),
          ].join('\n') + '\n';
          const body = new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode(ndjson));
              controller.close();
            },
          });
          return new Response(body, {
            status: 200,
            headers: { 'Content-Type': 'application/x-ndjson' },
          });
        };
        const streamRes = await AIClient.streamAgentChat(
          { message: 'test', history: [], activeSessionId: s1.id, language: 'fr' },
          (ev) => streamedEvents.push(`${ev.type}:${ev.type === 'progress' ? ev.label : ev.type === 'step' ? ev.step.status : 'ok'}`)
        );
        check(
          'AIClient.streamAgentChat dispatches progress, skips heartbeats cleanly, and resolves done payload',
          streamedEvents.includes('progress:Consultation du planning DEC26…') &&
            streamedEvents.includes('step:done') &&
            !streamedEvents.some((e) => e.startsWith('heartbeat')) &&
            streamRes.text === 'Voici les créneaux disponibles.' &&
            streamRes.toolSteps.length === 1
        );
      } finally {
        (globalThis as any).fetch = prevFetch;
      }
    } finally {
      console.error = prevErr;
      (globalThis as any).window = prevWindow;
      (globalThis as any).document = prevDocument;
      (globalThis as any).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    }
  }

  // =========================================================================
  // PART F: Live Voice Phone Call, Audio Resampling, WAF Mic & Model Fallback
  // =========================================================================
  {
    const {
      Behavior,
    } = await import('@google/genai');
    const {
      resetModelCooldownsForTests,
    } = await import('./geminiService.ts');
    const {
      LIVE_INPUT_SAMPLE_RATE,
      LIVE_OUTPUT_SAMPLE_RATE,
      downsampleFloat32To16kPcm16,
      int16ToBase64,
      base64ToInt16,
      pcm16ToFloat32,
      computeAudioLevel,
    } = await import('../services/liveVoiceAudio.ts');
    const {
      LIVE_VOICE_WS_PATH,
      LIVE_VOICE_PRIMARY_MODEL,
      LIVE_VOICE_FALLBACK_MODEL,
      parseCookieHeader,
      resolveLiveAuthSession,
      buildLiveVoiceReadTools,
      buildLiveVoiceSystemInstruction,
    } = await import('./liveVoiceService.ts');
    const { createSession, invalidateSession } = await import('./auth.ts');

    // 1. PCM-16 audio helpers: 48kHz -> 16kHz downsampling, base64 round-trip & RMS level
    const input48k = new Float32Array(4800);
    for (let i = 0; i < input48k.length; i++) {
      input48k[i] = Math.sin((2 * Math.PI * 440 * i) / 48000) * 0.5;
    }
    const down16k = downsampleFloat32To16kPcm16(input48k, 48000);
    const same16k = downsampleFloat32To16kPcm16(new Float32Array([0.25, -0.25, 0.5, -0.5]), LIVE_INPUT_SAMPLE_RATE);
    const b64Roundtrip = int16ToBase64(same16k);
    const decoded16 = base64ToInt16(b64Roundtrip);
    const backFloat = pcm16ToFloat32(decoded16);
    const lvl = computeAudioLevel(input48k);
    check(
      'liveVoiceAudio downsamples 48kHz->16kHz (1/3 ratio), round-trips Int16/base64, and computes RMS level',
      LIVE_INPUT_SAMPLE_RATE === 16000 &&
        LIVE_OUTPUT_SAMPLE_RATE === 24000 &&
        down16k.length === 1600 &&
        decoded16.length === same16k.length &&
        decoded16.every((v, idx) => v === same16k[idx]) &&
        Math.abs(backFloat[0] - 0.25) < 0.01 &&
        lvl > 0.5 &&
        lvl <= 1
    );

    // 2. Live voice WS path, cookie parsing, and session resolution
    const testSess = createSession(ADMIN_USER);
    const parsedCookies = parseCookieHeader(`foo=bar; odak_session=${encodeURIComponent(testSess.token)}; theme=dark`);
    const resolvedByCookie = resolveLiveAuthSession(parsedCookies.odak_session, undefined);
    const resolvedByToken = resolveLiveAuthSession(undefined, testSess.token);
    const resolvedMissing = resolveLiveAuthSession('bad-token', 'other-bad');
    invalidateSession(testSess.token);
    check(
      'liveVoiceService parses cookies and enforces authenticated session lookup',
      LIVE_VOICE_WS_PATH === '/api/ai/agent/live' &&
        LIVE_VOICE_PRIMARY_MODEL === 'gemini-3.8-live-extended-thinking' &&
        LIVE_VOICE_FALLBACK_MODEL === 'gemini-3.8-live' &&
        resolvedByCookie?.user.id === ADMIN_USER.id &&
        resolvedByToken?.user.id === ADMIN_USER.id &&
        resolvedMissing === null
    );

    // 3. Read-only NON_BLOCKING Live tool declarations (excludes all propose_* mutations)
    const liveReadTools = buildLiveVoiceReadTools();
    const liveInstruction = buildLiveVoiceSystemInstruction({
      language: 'fr',
      todayAlgiers: '2026-12-01',
      activeSessionCode: 'DEC26',
      activeSessionId: session.id,
      userName: ADMIN_USER.name,
    });
    check(
      'liveVoiceService exposes strictly read-only NON_BLOCKING ORM tools and DEC26 phone-call instruction',
      liveReadTools.length > 0 &&
        liveReadTools.every((t) => !String(t.name).startsWith('propose_') && t.behavior === Behavior.NON_BLOCKING) &&
        liveInstruction.includes('DEC26') &&
        liveInstruction.includes('read-only')
    );

    // 4. Fallback & transient 504/429 resilience in runORMAgentTurn
    resetModelCooldownsForTests();
    let retryStepCount = 0;
    const retryTurn = await runORMAgentTurn({
      message: 'Combien de demandes en attente ?',
      history: [],
      toolContext: {
        user: ADMIN_USER,
        activeSessionId: session.id,
        activeSessionCode: 'DEC26',
        language: 'fr',
        referenceDate: REF_DATE,
        artifacts: {},
      },
      todayAlgiers: '2026-12-01',
      tools: [{ functionDeclarations: ORM_AGENT_TOOL_DECLARATIONS }],
      executeTool: (name, args, c) => executeAgentTool(name, args, c, data),
      agentGenerate: async () => {
        retryStepCount += 1;
        if (retryStepCount === 1) {
          throw new GeminiError('GEMINI_TIMEOUT', 'Transient upstream 504', true);
        }
        return { text: 'Réponse récupérée après bascule automatique.' };
      },
    });
    check(
      'runORMAgentTurn retries transient provider failures cleanly and succeeds on second attempt',
      retryStepCount === 2 && retryTurn.text === 'Réponse récupérée après bascule automatique.'
    );
    resetModelCooldownsForTests();

    // 5. WAF Permissions-Policy + metadata.json + ORMAgentChat Phone Call UI + prohibited tokens
    const wafPath = path.resolve(process.cwd(), 'src/server/waf.ts');
    const metaPath = path.resolve(process.cwd(), 'metadata.json');
    const chatPath = path.resolve(process.cwd(), 'src/components/ai/ORMAgentChat.tsx');
    const mobileNavPath = path.resolve(process.cwd(), 'src/components/layout/MobileNav.tsx');
    const wafSrc = fs.readFileSync(wafPath, 'utf-8');
    const metaSrc = fs.readFileSync(metaPath, 'utf-8');
    const chatSrc = fs.readFileSync(chatPath, 'utf-8');
    const mobileNavSrc = fs.readFileSync(mobileNavPath, 'utf-8');

    check(
      'WAF and metadata.json allow microphone=(self) for voice call capture',
      wafSrc.includes('microphone=(self)') &&
        !wafSrc.includes('microphone=()') &&
        metaSrc.includes('"microphone"')
    );
    check(
      'ORMAgentChat integrates real-time Voice Mode capture & playback controls with zero Phone icons or forbidden tokens',
      chatSrc.includes('sendAgentVoiceTurn') &&
        chatSrc.includes('AudioLines') &&
        !chatSrc.includes('Phone') &&
        !chatSrc.includes('PhoneOff') &&
        chatSrc.includes('unlockVoicePlaybackSync') &&
        chatSrc.includes('computeAudioLevel') &&
        !/Sparkles|gemini-|GEMINI_API_KEY|pink/i.test(chatSrc + mobileNavSrc)
    );
  }

  // =========================================================================
  // PART G: Redesigned Chatbot UI, Multimodal Attachments, Dictation & Archive
  // =========================================================================
  {
    const { spliceDictationAtCursor } = await import('../components/ai/ORMAgentChat.tsx');
    const {
      deriveConversationTitle,
      stripEphemeralAttachmentsForStorage,
    } = await import('../components/ai/chatArchive.ts');

    // 1. Magic-byte / MIME / size validation for attachments
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
    const pdfBytes = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj', 'utf-8');
    const csvBytes = Buffer.from('student,level,date\nAmine,B1.1,2026-12-03', 'utf-8');
    const validBatch = validateAgentAttachments([
      { name: 'schedule.png', mimeType: 'image/png', data: pngBytes.toString('base64') },
      { name: 'planning.pdf', mimeType: 'application/pdf', data: pdfBytes.toString('base64') },
      { name: 'students.csv', mimeType: 'text/csv', data: csvBytes.toString('base64') },
    ]);
    const textPart = validBatch[2];
    check(
      'validateAgentAttachments accepts valid PNG, PDF, and UTF-8 CSV payloads',
      validBatch.length === 3 &&
        validBatch[0]?.kind === 'inline' &&
        validBatch[1]?.kind === 'inline' &&
        textPart?.kind === 'text' &&
        Boolean(textPart.textContent?.includes('Amine,B1.1'))
    );

    let spoofCaught = false;
    try {
      validateAgentAttachments([
        {
          name: 'fake.png',
          mimeType: 'image/png',
          data: Buffer.from('<html>not a png</html>', 'utf-8').toString('base64'),
        },
      ]);
    } catch (err) {
      spoofCaught = err instanceof GeminiError && err.code === 'GEMINI_BAD_RESPONSE';
    }
    let badMimeCaught = false;
    try {
      validateAgentAttachments([
        {
          name: 'payload.exe',
          mimeType: 'application/x-msdownload',
          data: Buffer.from('MZ90', 'utf-8').toString('base64'),
        },
      ]);
    } catch (err) {
      badMimeCaught = err instanceof GeminiError && err.code === 'GEMINI_BAD_RESPONSE';
    }
    let tooManyCaught = false;
    try {
      validateAgentAttachments(
        Array.from({ length: 5 }, (_, idx) => ({
          name: `note${idx}.txt`,
          mimeType: 'text/plain',
          data: Buffer.from('hello').toString('base64'),
        }))
      );
    } catch (err) {
      tooManyCaught = err instanceof GeminiError && err.code === 'GEMINI_BAD_RESPONSE';
    }
    check(
      'validateAgentAttachments rejects spoofed magic bytes, executable MIMEs, and >4 attachments',
      spoofCaught && badMimeCaught && tooManyCaught
    );

    // 2. Attachment-only turn passes multimodal parts into runORMAgentTurn
    let sawCsvAttachmentPart = false;
    const attachmentTurn = await runORMAgentTurn({
      message: '',
      attachments: validBatch,
      history: [],
      toolContext: {
        user: ADMIN_USER,
        activeSessionId: session.id,
        activeSessionCode: 'DEC26',
        language: 'fr',
        referenceDate: REF_DATE,
        artifacts: {},
      },
      todayAlgiers: '2026-12-01',
      tools: [{ functionDeclarations: ORM_AGENT_TOOL_DECLARATIONS }],
      executeTool: (name, args, c) => executeAgentTool(name, args, c, data),
      agentGenerate: async (args) => {
        const lastTurn = args.contents[args.contents.length - 1];
        const parts = (lastTurn as any)?.parts || [];
        sawCsvAttachmentPart =
          parts.some((p: any) => p.inlineData?.mimeType === 'image/png') &&
          parts.some((p: any) => p.inlineData?.mimeType === 'application/pdf') &&
          parts.some((p: any) => typeof p.text === 'string' && p.text.includes('students.csv'));
        return { text: 'Fichiers analysés avec succès.' };
      },
    });
    check(
      'runORMAgentTurn processes attachment-only turns and forwards validated binary & text parts',
      sawCsvAttachmentPart && attachmentTurn.text === 'Fichiers analysés avec succès.'
    );

    // 3. Cursor-anchored dictation splice never deletes or overwrites typed text
    const s1Dict = spliceDictationAtCursor('Bonjour ', 'demain à 18h', ' pour A2.');
    const s2Dict = spliceDictationAtCursor(s1Dict.nextValue, 'Merci', '');
    check(
      'spliceDictationAtCursor inserts spoken text cleanly at cursor and preserves surrounding typed text across sessions',
      s1Dict.nextValue === 'Bonjour demain à 18h pour A2.' &&
        s2Dict.nextValue === 'Bonjour demain à 18h pour A2. Merci'
    );

    // 4. Archive serialization strips large base64 payloads while keeping attachment labels & titles
    const stripped = stripEphemeralAttachmentsForStorage([
      {
        id: 'u1',
        role: 'user',
        text: 'Voici la capture du planning de cette semaine',
        createdAt: 1000,
        attachments: [
          {
            id: 'att1',
            name: 'planning.png',
            mimeType: 'image/png',
            sizeBytes: 1200,
            kind: 'image',
            base64: 'AAA',
            dataUrl: 'data:image/png;base64,AAA',
          },
        ],
      },
    ]);
    check(
      'chatArchive strips ephemeral base64/dataUrl blobs and derives readable conversation titles',
      !stripped[0].attachments?.[0].base64 &&
        !stripped[0].attachments?.[0].dataUrl &&
        stripped[0].attachments?.[0].name === 'planning.png' &&
        deriveConversationTitle(stripped, 'New') === 'Voici la capture du planning de cette semaine'
    );

    // 5. All new src/components/ai/*.tsx files strictly obey zero forbidden token rules
    const aiDir = path.resolve(process.cwd(), 'src/components/ai');
    const aiSources = fs
      .readdirSync(aiDir)
      .filter((f) => f.endsWith('.tsx') || f.endsWith('.ts'))
      .map((f) => fs.readFileSync(path.join(aiDir, f), 'utf-8'))
      .join('\n');
    check(
      'All AI component files contain zero forbidden tokens (Sparkles, gemini-, GEMINI_API_KEY, pink) or type="text"',
      !/Sparkles|gemini-|GEMINI_API_KEY|pink/i.test(aiSources) && !aiSources.includes('type="text"')
    );
  }

  // =========================================================================
  // PART H: Live Voice Session Race Fix, Ephemeral Fallback & ORM Visual Audit
  // =========================================================================
  {
    const {
      establishLiveVoiceSession,
      executeLiveVoiceReadTool,
      buildLiveConnectCandidates,
      buildLiveVoiceReadTools,
      LIVE_VOICE_FALLBACK_MODEL,
    } = await import('./liveVoiceService.ts');

    // 1. Reproduce SDK behavior where onmessage({ setupComplete: {} }) runs BEFORE connectSession returns session
    let attemptCount = 0;
    const mockSession = {
      sendRealtimeInput: () => {},
      sendToolResponse: () => {},
      close: () => {},
    };
    const established = await establishLiveVoiceSession({
      systemInstruction: 'test',
      isClosed: () => false,
      onMessage: () => {},
      onRuntimeError: () => {},
      onRuntimeClose: () => {},
      connectSession: async ({ callbacks }) => {
        attemptCount += 1;
        if (attemptCount === 1) {
          throw new Error('Model unavailable on extended-thinking candidate');
        }
        // Replay setupComplete BEFORE connectSession resolves — exact @google/genai behavior
        callbacks.onmessage({ setupComplete: {} } as any);
        return mockSession;
      },
    });
    check(
      'establishLiveVoiceSession cascades candidates cleanly and resolves a non-null Session after setupComplete replay',
      attemptCount === 2 &&
        established.session === mockSession &&
        established.model === LIVE_VOICE_FALLBACK_MODEL
    );

    // 1b. Read-only live tools omit empty Type.OBJECT parameters and candidates use gemini-3.8-live without thinkingConfig
    const sanitizedLiveTools = buildLiveVoiceReadTools();
    const listSessionsDecl = sanitizedLiveTools.find((d) => d.name === 'list_sessions');
    const syncStatusDecl = sanitizedLiveTools.find((d) => d.name === 'get_sync_status');
    const liveCandidates = buildLiveConnectCandidates('test instruction');
    check(
      'buildLiveVoiceReadTools omits empty Type.OBJECT parameters and buildLiveConnectCandidates avoids thinkingConfig',
      listSessionsDecl?.parameters === undefined &&
        syncStatusDecl?.parameters === undefined &&
        liveCandidates.length >= 2 &&
        liveCandidates[0].model === LIVE_VOICE_FALLBACK_MODEL &&
        liveCandidates.every((c) => !('thinkingConfig' in c.config))
    );

    // 1c. Handshake onclose rejects promptly instead of waiting full timeoutMs
    let fastFailAttempts = 0;
    const startFastFail = Date.now();
    let fastFailMessage = '';
    try {
      await establishLiveVoiceSession({
        systemInstruction: 'test',
        timeoutMs: 4000,
        isClosed: () => false,
        onMessage: () => {},
        onRuntimeError: () => {},
        onRuntimeClose: () => {},
        connectSession: ({ callbacks }) => {
          fastFailAttempts += 1;
          setTimeout(() => {
            callbacks.onclose({ code: 1011, reason: 'Thinker delegation failed' });
          }, 15);
          return new Promise(() => {});
        },
      });
    } catch (err: any) {
      fastFailMessage = String(err?.message || '');
    }
    const elapsedFastFailMs = Date.now() - startFastFail;
    check(
      'establishLiveVoiceSession rejects immediately on handshake onclose instead of waiting timeoutMs',
      fastFailAttempts === liveCandidates.length &&
        elapsedFastFailMs < 2000 &&
        fastFailMessage.includes('Thinker delegation failed')
    );

    // 2. Auth/quota fatal error stops cascading immediately without wasting retries
    let fatalAttemptCount = 0;
    let fatalCodeCaptured = '';
    try {
      await establishLiveVoiceSession({
        systemInstruction: 'test',
        isClosed: () => false,
        onMessage: () => {},
        onRuntimeError: () => {},
        onRuntimeClose: () => {},
        connectSession: async () => {
          fatalAttemptCount += 1;
          throw new Error('403 PERMISSION_DENIED: API key not valid');
        },
      });
    } catch (err: any) {
      fatalCodeCaptured = String(err?.fatalCode || '');
    }
    check(
      'establishLiveVoiceSession aborts cascading immediately on fatal auth error',
      fatalAttemptCount === 1 && fatalCodeCaptured === 'GEMINI_AUTH_FAILED'
    );

    // 3. executeLiveVoiceReadTool strictly blocks propose_* mutation tools during live voice call
    const blockedMut = await executeLiveVoiceReadTool({
      toolName: 'propose_makeup_assignments',
      args: { items: [] },
      user: ADMIN_USER,
      language: 'fr',
    });
    check(
      'executeLiveVoiceReadTool blocks mutation tools with VOICE_READ_ONLY',
      blockedMut.ok === false && blockedMut.error === 'VOICE_READ_ONLY'
    );

    // 4. Visual & ORM brand audit across chatbot components + CSS
    const ambientSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/ai/AmbientField.tsx'),
      'utf-8'
    );
    const voiceSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/ai/VoiceModeView.tsx'),
      'utf-8'
    );
    const archiveSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/ai/ChatArchiveSidebar.tsx'),
      'utf-8'
    );
    const chatSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/ai/ORMAgentChat.tsx'),
      'utf-8'
    );
    const cssSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/index.css'), 'utf-8');
    const combinedChatbotSrc = `${ambientSrc}\n${voiceSrc}\n${archiveSrc}\n${chatSrc}`;

    check(
      'Chatbot UI components use zero off-brand blue/cyan/navy colors',
      !/#050914|#09132B|#0A1226|#060A15|#0A1020|\bsky-|\bblue-/i.test(combinedChatbotSrc)
    );
    check(
      'AmbientField anchors fluid layers in upper container and separates audio scale from CSS keyframes',
      ambientSrc.includes('h-[62%]') &&
        ambientSrc.includes('orm-ambient-layer-a') &&
        ambientSrc.includes('orm-ambient-layer-b') &&
        ambientSrc.includes('orm-ambient-layer-c') &&
        !ambientSrc.includes('rgba(5, 9, 20')
    );
    check(
      'VoiceModeView implements organic harmonic wave field with reconnecting/closing states and zero Loader2/XCircle',
      voiceSrc.includes('<svg') &&
        voiceSrc.includes('reconnecting') &&
        voiceSrc.includes('closing') &&
        !voiceSrc.includes('Loader2') &&
        !voiceSrc.includes('XCircle')
    );
    const aiClientSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/services/aiClient.ts'),
      'utf-8'
    );
    check(
      'ORMAgentChat left-aligns suggestions inside max-w-2xl, avoids double bottom safe-area on keyboard, and wires HTTP voice-turn',
      chatSrc.includes('items-start justify-start') &&
        chatSrc.includes("keyboardOffset > 0 ? 'pb-3'") &&
        chatSrc.includes('sendAgentVoiceTurn') &&
        aiClientSrc.includes('/api/ai/agent/voice-turn') &&
        aiClientSrc.includes('/agent/tts') &&
        cssSrc.includes('--orm-bg: #08080a;')
    );
    check(
      'ORMAgentChat mounts a single responsive panel, restores bottom via useLayoutEffect, anchors AI replies at start, and shows round ArrowDown button >120px',
      chatSrc.includes('useLayoutEffect(') &&
        chatSrc.includes('el.scrollTop = el.scrollHeight') &&
        chatSrc.includes("block: 'start'") &&
        chatSrc.includes('scroll-mt-4') &&
        chatSrc.includes('distFromBottom > 120') &&
        chatSrc.includes('<ArrowDown className="w-4 h-4"') &&
        chatSrc.includes('orm-scroll-bottom-btn') &&
        cssSrc.includes('.orm-scroll-bottom-btn') &&
        (chatSrc.match(/\{panelInner\}/g) || []).length === 1
    );
  }

  // =========================================================================
  // PART I: Exact Lesson Identification, Zero Hallucinated Substitutes & Chat Placeholder
  // =========================================================================
  {
    const { translations } = await import('../i18n/translations.ts');
    check(
      'ORM chat composer placeholder is localized strictly to "Demander à ORM" (FR) and "Ask ORM" (EN)',
      translations.fr.agent.inputPlaceholder === 'Demander à ORM' &&
        translations.en.agent.inputPlaceholder === 'Ask ORM'
    );

    const exactPlanData: AppDataPayload = {
      ...data,
      timetable: [
        makeLesson({ id: 'ex-l5', lessonTitle: 'Lektion 5 : Alltag', lessonNumber: 5, groupName: 'A1A-DEC26' }),
        makeLesson({ id: 'ex-l6', lessonTitle: 'Lektion 6 : Freizeit', lessonNumber: 6, groupName: 'A1B-DEC26', date: '2026-12-09' }),
        makeLesson({ id: 'ex-l7', lessonTitle: 'Lektion 7 : Arbeit', lessonNumber: 7, groupName: 'A1C-DEC26', date: '2026-12-10' }),
        makeLesson({ id: 'ex-l16', lessonTitle: 'Lektion 16 : Zukunft', lessonNumber: 16, groupName: 'A1D-DEC26', date: '2026-12-11' }),
        makeLesson({ id: 'ex-l60', lessonTitle: 'Lektion 60 : Examen', lessonNumber: 60, groupName: 'A1E-DEC26', date: '2026-12-12' }),
      ],
    };

    const toolCtx: AgentToolContext = {
      user: ADMIN_USER,
      activeSessionId: session.id,
      activeSessionCode: 'DEC26',
      language: 'en',
      referenceDate: REF_DATE,
      artifacts: {},
    };

    const resL6 = await executeAgentTool('search_planning', { query: 'Lektion 6' }, toolCtx, exactPlanData);
    const resL6Compact = await executeAgentTool('search_planning', { query: 'Lektion6' }, toolCtx, exactPlanData);
    const resNum6 = await executeAgentTool('search_planning', { query: 'lesson number 6' }, toolCtx, exactPlanData);

    const hitsA = ((resL6.data as any)?.lessons || []).map((l: any) => l.id);
    const hitsB = ((resL6Compact.data as any)?.lessons || []).map((l: any) => l.id);
    const hitsC = ((resNum6.data as any)?.lessons || []).map((l: any) => l.id);
    check(
      'search_planning exact mode ("Lektion 6", "Lektion6", "lesson number 6") returns strictly Lektion 6 (never 5/7/16/60)',
      hitsA.join(',') === 'ex-l6' && hitsB.join(',') === 'ex-l6' && hitsC.join(',') === 'ex-l6'
    );

    // No Lektion 6 present + similar mode requested -> returns exploratory nearby lessons flagged approximate
    const noL6Data: AppDataPayload = {
      ...data,
      timetable: exactPlanData.timetable.filter((l) => l.id !== 'ex-l6'),
    };
    const similarRes = await executeAgentTool(
      'search_planning',
      { query: 'Lektion 6', searchMode: 'similar' },
      toolCtx,
      noL6Data
    );
    const simData = similarRes.data as any;
    check(
      'Exploratory similar mode explicitly surfaces approximateMatches when user asks for similar lessons',
      simData?.approximateMatches === true &&
        simData?.exactMatchesCount === 0 &&
        Array.isArray(simData?.lessons) &&
        simData.lessons.some((l: any) => l.id === 'ex-l5' || l.id === 'ex-l7')
    );

    // Deterministic post-tool guard overrides hallucinated nearby lesson when user asks exact lookup with 0 matches
    let guardRound = 0;
    const guardedTurn = await runORMAgentTurn({
      message: 'Find me Lektion 6',
      history: [],
      toolContext: toolCtx,
      todayAlgiers: '2026-12-01',
      tools: [{ functionDeclarations: ORM_AGENT_TOOL_DECLARATIONS }],
      executeTool: (name, args, c) => executeAgentTool(name, args, c, noL6Data),
      agentGenerate: async () => {
        guardRound += 1;
        if (guardRound === 1) {
          return {
            text: '',
            functionCalls: [
              { id: 'fc-l6', name: 'search_planning', args: { query: 'Lektion 6' } },
            ],
          };
        }
        return {
          text: 'Here is a similar lesson: Lektion 7 : Arbeit is scheduled on 2026-12-10.',
        };
      },
    });
    check(
      'runORMAgentTurn deterministic guard suppresses hallucinated nearby lessons when exact lesson is missing',
      guardedTurn.text === 'No session matching exact Lektion 6 was found in the planning.' &&
        !guardedTurn.text.includes('Lektion 7')
    );
  }

  // =========================================================================
  // PART J: Structured Markdown Output & Docked Brand-Red Chat UI Regression
  // =========================================================================
  {
    const geminiSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/server/geminiService.ts'),
      'utf-8'
    );
    const chatSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/ai/ORMAgentChat.tsx'),
      'utf-8'
    );
    const appSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/App.tsx'),
      'utf-8'
    );
    const cssSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/index.css'),
      'utf-8'
    );

    check(
      'ORM system prompt enforces structured Markdown (headings, bullets, bold, tables, no wall of text)',
      geminiSrc.includes('RESPONSE FORMATTING (STRUCTURED, SCANNABLE MARKDOWN)') &&
        geminiSrc.includes('### ...') &&
        geminiSrc.includes('Markdown table') &&
        geminiSrc.includes('wall-of-text')
    );

    check(
      'ORMAgentChat renders as docked desktop side panel (lg:static) beside App workspace rather than centered modal',
      chatSrc.includes('lg:static') &&
        chatSrc.includes('lg:shrink-0') &&
        chatSrc.includes('h-dvh') &&
        !chatSrc.includes('lg:max-w-5xl') &&
        !chatSrc.includes('bg-black/70') &&
        appSrc.includes('currentUser={currentUser}')
    );

    check(
      'ORMAgentChat enforces ODAK brand red theme (zero amber/yellow), custom /chatbot.png & user avatar, and clean header icons',
      !/\bamber-|\byellow-|245,\s*158,\s*11/.test(chatSrc) &&
        chatSrc.includes('bg-red-600') &&
        chatSrc.includes('orm-user-bubble') &&
        chatSrc.includes('currentUser?.avatarUrl') &&
        chatSrc.includes('/chatbot.png') &&
        chatSrc.includes('SquarePen') &&
        !chatSrc.includes('<Bot') &&
        !chatSrc.includes('<User') &&
        !chatSrc.includes('<History') &&
        !chatSrc.includes('<Plus') &&
        !/>Vocal<|>Raccrocher</.test(chatSrc)
    );

    check(
      'GFM Markdown tables, headings, and lists are styled for dark and light modes',
      chatSrc.includes('odak-agent-markdown') &&
        chatSrc.includes('odak-agent-md-table-wrap') &&
        cssSrc.includes('.odak-agent-markdown h3') &&
        cssSrc.includes('.odak-agent-md-table-wrap th') &&
        cssSrc.includes('html[data-theme="light"] .odak-agent-panel .orm-user-bubble')
    );
  }

  // =========================================================================
  // PART K: PC-Only Auto-Focus & Unified Cross-Device Chat History Sync
  // =========================================================================
  {
    const os = await import('os');
    const { shouldAutoFocusComposer } = await import('../components/ai/ORMAgentChat.tsx');
    const { mergeArchivedConversations } = await import('../components/ai/chatArchive.ts');
    const {
      getUserChatHistoryAsync,
      syncUserChatHistoryAsync,
      mergeUserChatHistory,
    } = await import('./agentChatStore.ts');

    const chatSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/ai/ORMAgentChat.tsx'),
      'utf-8'
    );
    const routesSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/server/aiRoutes.ts'),
      'utf-8'
    );
    const aiClientSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/services/aiClient.ts'),
      'utf-8'
    );

    // 1. Mobile vs Desktop auto-focus behavior
    const prevWindow = (globalThis as any).window;
    let ssrFocus = true;
    let mobileFocus = true;
    let coarseTabletFocus = true;
    let desktopFocus = false;
    try {
      delete (globalThis as any).window;
      ssrFocus = shouldAutoFocusComposer();

      (globalThis as any).window = {
        innerWidth: 390,
        matchMedia: (q: string) => ({
          matches: q.includes('pointer: coarse') || q.includes('max-width: 1023px'),
        }),
      };
      mobileFocus = shouldAutoFocusComposer();

      (globalThis as any).window = {
        innerWidth: 1180,
        matchMedia: (q: string) => ({
          matches: q.includes('pointer: coarse') || q.includes('min-width: 1024px'),
        }),
      };
      coarseTabletFocus = shouldAutoFocusComposer();

      (globalThis as any).window = {
        innerWidth: 1440,
        matchMedia: (q: string) => ({
          matches: q.includes('min-width: 1024px'),
        }),
      };
      desktopFocus = shouldAutoFocusComposer();
    } finally {
      if (prevWindow === undefined) delete (globalThis as any).window;
      else (globalThis as any).window = prevWindow;
    }
    check(
      'shouldAutoFocusComposer disables auto-focus on SSR, mobile, and touch tablets while keeping it on desktop PC',
      ssrFocus === false &&
        mobileFocus === false &&
        coarseTabletFocus === false &&
        desktopFocus === true &&
        !chatSrc.includes('if (inputRef.current) {\n        inputRef.current.focus()') &&
        !chatSrc.includes('if (inputRef.current) inputRef.current.focus()')
    );

    // 2. Unified per-user disk store (PC & Mobile share exact same backend threads)
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'odak-chat-sync-'));
    const diskPath = path.join(tmpDir, 'chat-history.json');
    try {
      await syncUserChatHistoryAsync(
        'CoOrd@ODAK.dz',
        {
          conversations: [
            {
              id: 'conv-pc-1',
              title: 'Demandes A1A',
              createdAt: 1000,
              updatedAt: 2000,
              messages: [
                {
                  id: 'm1',
                  role: 'user',
                  text: 'Analyse A1A',
                  createdAt: 1000,
                  attachments: [
                    {
                      id: 'att-1',
                      name: 'capture.png',
                      mimeType: 'image/png',
                      sizeBytes: 42,
                      kind: 'image',
                      base64: 'SHOULD_STRIP',
                      dataUrl: 'data:image/png;base64,SHOULD_STRIP',
                    },
                  ],
                },
                { id: 'm2', role: 'assistant', text: 'Voici le bilan A1A.', createdAt: 2000 },
              ],
            },
          ],
          activeConversationId: 'conv-pc-1',
        },
        { diskPath, usePg: false }
      );

      // Mobile logs into same account (lowercase email) -> sees exact same thread without blobs
      const mobileRead = await getUserChatHistoryAsync('coord@odak.dz', { diskPath, usePg: false });
      const anotherUserRead = await getUserChatHistoryAsync('other@odak.dz', { diskPath, usePg: false });

      // Mobile appends a message to conv-pc-1 AND creates conv-mob-2
      const afterMobile = await syncUserChatHistoryAsync(
        'coord@odak.dz',
        {
          conversations: [
            {
              id: 'conv-pc-1',
              title: 'Demandes A1A',
              createdAt: 1000,
              updatedAt: 3500,
              messages: [
                { id: 'm1', role: 'user', text: 'Analyse A1A', createdAt: 1000 },
                { id: 'm2', role: 'assistant', text: 'Voici le bilan A1A.', createdAt: 2000 },
                { id: 'm3', role: 'user', text: 'Et A1B ?', createdAt: 3500 },
              ],
            },
            {
              id: 'conv-mob-2',
              title: 'Créneau Jeudi',
              createdAt: 4000,
              updatedAt: 4000,
              messages: [{ id: 'm4', role: 'user', text: 'Créneaux jeudi', createdAt: 4000 }],
            },
          ],
          activeConversationId: 'conv-mob-2',
        },
        { diskPath, usePg: false }
      );

      // Deleting conv-pc-1 creates tombstone so stale PC cache cannot resurrect it
      const afterDelete = mergeUserChatHistory(
        afterMobile,
        {
          conversations: afterMobile.conversations,
          deletedIds: ['conv-pc-1'],
        },
        5000
      );
      const clientMerged = mergeArchivedConversations(
        afterDelete.conversations as any,
        afterMobile.conversations as any,
        ['conv-pc-1']
      );

      check(
        'Unified per-user chat store shares exact history between PC & mobile, strips base64 blobs, isolates accounts, and respects delete tombstones',
        mobileRead.conversations.length === 1 &&
          mobileRead.conversations[0].id === 'conv-pc-1' &&
          mobileRead.conversations[0].messages.length === 2 &&
          !('base64' in (mobileRead.conversations[0].messages[0].attachments?.[0] || {})) &&
          anotherUserRead.conversations.length === 0 &&
          afterMobile.conversations.length === 2 &&
          afterMobile.conversations[0].id === 'conv-mob-2' &&
          afterDelete.conversations.length === 1 &&
          afterDelete.conversations[0].id === 'conv-mob-2' &&
          clientMerged.length === 1 &&
          clientMerged[0].id === 'conv-mob-2'
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    check(
      'Authenticated /api/ai/agent/history routes & client sync wire PC and mobile to unified store',
      routesSrc.includes("router.get('/agent/history', requireAuth") &&
        routesSrc.includes("router.put('/agent/history', requireAuth") &&
        aiClientSrc.includes('/api/ai/agent/history') &&
        chatSrc.includes('AIClient.getAgentHistory') &&
        chatSrc.includes('AIClient.saveAgentHistory')
    );

    check(
      'Assistant messages and streaming responses render unboxed directly on the chat surface while user messages keep distinct sent bubbles',
      chatSrc.includes('orm-assistant-message flex-1') &&
        chatSrc.includes('orm-user-bubble') &&
        !chatSrc.includes('bg-[#141418]')
    );

    check(
      'Closing and reopening ORM AI auto-opens a fresh New Chat and selecting an archived chat snaps immediately to the bottom',
      chatSrc.includes('prevIsOpenRef') &&
        chatSrc.includes('activeConvIdRef.current = fresh.id;') &&
        chatSrc.includes('messagesRef.current = [];') &&
        chatSrc.includes('userDraftActiveRef.current = true;') &&
        chatSrc.includes('scrollToBottomOnOpenRef.current = true;') &&
        chatSrc.includes('snapScrollToBottomImmediate') &&
        chatSrc.includes("behavior: 'auto'") &&
        chatSrc.includes('el.scrollTop = el.scrollHeight')
    );
  }

  // =========================================================================
  // PART L: Overhauled Voice Mode (Gemini-Style, Rolling 3-Line Display, TTS Pipeline)
  // =========================================================================
  {
    const {
      TTS_GEMINI_MODEL,
      formatReplyForSpeech,
      synthesizeVoiceSpeech,
    } = await import('./geminiService.ts');
    const {
      VOICE_CAPTION_MAX_LINES,
      computeRollingVoiceLines,
      sliceTextBySpeechProgress,
    } = await import('../components/ai/VoiceModeView.tsx');

    // 1. Speech text normalization from rich Markdown & tables
    const richMd = [
      '### Créneaux disponibles pour **B1D**',
      '',
      '| Date | Horaire | Enseignant |',
      '| --- | --- | --- |',
      '| 2026-12-03 | 18:00-20:00 | Prof. Amina |',
      '| 2026-12-05 | 16:00-18:00 | Prof. Karim |',
      '',
      '- Priorité au créneau de **jeudi 18h** (`B1D-R`).',
    ].join('\n');
    const spoken = formatReplyForSpeech(richMd);
    check(
      'formatReplyForSpeech strips Markdown headings, table dividers, and inline markers cleanly',
      spoken.includes('Créneaux disponibles pour B1D') &&
        spoken.includes('2026-12-03, 18:00-20:00, Prof. Amina') &&
        !spoken.includes('###') &&
        !spoken.includes('---') &&
        !spoken.includes('**') &&
        !spoken.includes('`')
    );

    // 2. TTS synthesis uses gemini-3.8-flash-lite-tts & returns WAV base64
    let seenTtsModel = '';
    let seenVoice = '';
    const ttsOut = await synthesizeVoiceSpeech(richMd, {
      language: 'fr',
      generateTts: async (args) => {
        seenTtsModel = args.model;
        seenVoice = args.voiceName;
        return {
          audioBase64: 'UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=',
          mimeType: 'audio/wav',
        };
      },
    });
    check(
      'synthesizeVoiceSpeech targets gemini-3.8-flash-lite-tts and returns clean WAV audio + speechText',
      TTS_GEMINI_MODEL === 'gemini-3.8-flash-lite-tts' &&
        seenTtsModel === 'gemini-3.8-flash-lite-tts' &&
        seenVoice === 'Kore' &&
        ttsOut.mimeType === 'audio/wav' &&
        ttsOut.audioBase64.startsWith('UklGR') &&
        ttsOut.speechText === spoken
    );

    // 3. Rolling 3-line display shifts old lines up and discards lines past line 3
    const longSpeech =
      'Première ligne expliquant les disponibilités du planning pour le groupe B1D cette semaine. ' +
      'Deuxième partie confirmant que le créneau de jeudi à dix-huit heures avec Amina reste libre sans conflit. ' +
      'Troisième phrase précisant les dernières places disponibles dans cette salle.';
    const fullLines = computeRollingVoiceLines(longSpeech, VOICE_CAPTION_MAX_LINES, 34);
    const midReveal = sliceTextBySpeechProgress(longSpeech, 0.35);
    const midLines = computeRollingVoiceLines(midReveal, VOICE_CAPTION_MAX_LINES, 34);
    check(
      'computeRollingVoiceLines caps output strictly to 3 rolling lines and discards older lines past line 3',
      VOICE_CAPTION_MAX_LINES === 3 &&
        fullLines.length === 3 &&
        midLines.length <= 3 &&
        !fullLines[0].startsWith('Première ligne expliquant') &&
        fullLines[2].includes('salle.')
    );

    // 4. UI & Pipeline audit: zero Phone/PhoneOff, zero Mode vocal/timer/pills/badges, AudioLines composer button, v1beta ttsAi
    const voiceSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/ai/VoiceModeView.tsx'),
      'utf-8'
    );
    const chatSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/ai/ORMAgentChat.tsx'),
      'utf-8'
    );
    const routesSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/server/aiRoutes.ts'),
      'utf-8'
    );
    const geminiSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/server/geminiService.ts'),
      'utf-8'
    );

    check(
      'Voice UI & chat remove ALL Phone icons, Mode vocal/timer/status pill badges, boxed caption cards, and disabled send buttons',
      !voiceSrc.includes('Phone') &&
        !voiceSrc.includes('voiceChatLabel') &&
        !voiceSrc.includes('callElapsedSec') &&
        !voiceSrc.includes('formatCallDuration') &&
        !voiceSrc.includes('callLiveReadOnlyHint') &&
        !voiceSrc.includes('rounded-2xl border border-white/12 bg-white/[0.04]') &&
        voiceSrc.includes('orm-voice-rolling-lines') &&
        !chatSrc.includes('Phone') &&
        !chatSrc.includes('disabled={!inputText.trim() && attachments.length === 0}') &&
        chatSrc.includes('<AudioLines') &&
        !chatSrc.includes('bg-emerald-500/15 text-emerald-300 border')
    );

    check(
      'Backend configures module-scoped v1beta ttsAi and end-to-end /agent/voice-turn & /agent/tts routes',
      geminiSrc.includes("apiVersion: 'v1beta'") &&
        geminiSrc.includes("'User-Agent': 'aistudio-build'") &&
        geminiSrc.includes('TTS_GEMINI_MODEL') &&
        routesSrc.includes("router.post('/agent/voice-turn'") &&
        routesSrc.includes("router.post('/agent/tts'")
    );

    // 5. Cross-browser / iOS audio capture MIME negotiation, server normalization & zero Gemini leak
    const {
      pickSupportedAudioMimeType,
      normalizeAudioMimeType,
      resolveRecordedAudioMimeType,
      sanitizeAssistantErrorMessage,
    } = await import('../services/liveVoiceAudio.ts');
    const {
      getGeminiConfigState,
      normalizeServerAudioMimeType,
      transcribeVoiceAudio,
    } = await import('./geminiService.ts');

    const iosMime = pickSupportedAudioMimeType({
      isTypeSupported: (m: string) => m === 'audio/mp4' || m === 'audio/aac',
    });
    const desktopMime = pickSupportedAudioMimeType({
      isTypeSupported: (m: string) => m === 'audio/webm;codecs=opus',
    });
    const emptyMimeFallback = pickSupportedAudioMimeType({
      isTypeSupported: () => false,
    });
    const resolvedIos = resolveRecordedAudioMimeType({
      chunkMimeType: 'audio/mp4;codecs=mp4a.40.2',
      recorderMimeType: 'audio/mp4',
      selectedMimeType: iosMime,
    });
    const resolvedXAudio = normalizeAudioMimeType('audio/x-m4a');
    const serverNormMp4 = normalizeServerAudioMimeType('video/mp4;codecs=avc1');
    const serverNormAac = normalizeServerAudioMimeType('audio/x-aac');

    check(
      'Cross-browser MediaRecorder MIME detection and iOS/desktop normalization handle audio/webm, audio/mp4, and audio/aac',
      desktopMime === 'audio/webm;codecs=opus' &&
        iosMime === 'audio/mp4' &&
        emptyMimeFallback === '' &&
        resolvedIos.uploadMimeType === 'audio/mp4' &&
        resolvedXAudio === 'audio/mp4' &&
        serverNormMp4 === 'audio/mp4' &&
        serverNormAac === 'audio/aac'
    );

    let capturedTxMime = '';
    const txOut = await transcribeVoiceAudio('dGVzdC1hdWRpbw==', 'audio/mp4;codecs=mp4a.40.2', {
      language: 'fr',
      generate: async (args) => {
        capturedTxMime = args.mimeType;
        return 'Rattrapage B1D jeudi';
      },
    });
    check(
      'transcribeVoiceAudio normalizes iOS audio/mp4 MIME cleanly and returns verbatim transcript',
      capturedTxMime === 'audio/mp4' && txOut.transcript === 'Rattrapage B1D jeudi'
    );

    // Zero provider leak check across config state, server errors, UI sanitizer & prompts
    const cfgState = getGeminiConfigState();
    const sanitizedLeak = sanitizeAssistantErrorMessage(
      'Quota Gemini épuisé (GEMINI_API_KEY)',
      'Service temporairement indisponible.'
    );
    const liveVoiceSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/server/liveVoiceService.ts'),
      'utf-8'
    );
    check(
      'Backend and frontend never expose Gemini or GEMINI_API_KEY in user-facing messages or assistant prompts',
      !/gemini/i.test(cfgState.message) &&
        !cfgState.message.includes('GEMINI_API_KEY') &&
        sanitizedLeak === 'Service temporairement indisponible.' &&
        !/Quota Gemini|Authentification Gemini|Limite de requêtes Gemini|Service Gemini|GEMINI_API_KEY non configurée/i.test(
          geminiSrc
        ) &&
        !liveVoiceSrc.includes('GEMINI_API_KEY non configurée') &&
        !routesSrc.includes('GEMINI_API_KEY non configurée') &&
        geminiSrc.includes('BRANDING & CONFIDENTIALITY RULE') &&
        geminiSrc.includes('audioAi.interactions.create')
    );
  }

  // =========================================================================
  // PART M: Assistant Naming, Full Voice Data Access (B1K / 40+ groups) & Live Execution
  // =========================================================================
  {
    const { buildLiveVoiceReadTools, executeLiveVoiceReadTool } = await import('./liveVoiceService.ts');

    check(
      'FR & EN translations set assistant title strictly to "ORM Assistant"',
      translations.fr.agent.title === 'ORM Assistant' &&
        translations.en.agent.title === 'ORM Assistant'
    );

    // 1. Build fixture with 48 groups (B1K after index 40, plus unprefixed { groupName: 'M', level: 'B1' }, plus cross-session B1K)
    const manySlots: TimetableSlot[] = [];
    for (let i = 1; i <= 46; i++) {
      manySlots.push(
        makeLesson({
          id: `slot-many-${i}`,
          schoolSessionId: 'sess-dec',
          groupName: `A1-${i}`,
          level: 'A1.1',
          teacherName: `Prof. ${i}`,
          date: '2026-11-28',
          startTime: '10:00',
          endTime: '12:00',
          lessonTitle: `Lektion ${i}`,
        })
      );
    }
    const b1kLesson = makeLesson({
      id: 'slot-b1k-1',
      schoolSessionId: 'sess-dec',
      groupName: 'B1K',
      level: 'B1.1',
      teacherName: 'Prof. Karim',
      date: '2026-11-29',
      dayOfWeek: 0,
      dayName: 'Dimanche',
      startTime: '21:00',
      endTime: '23:00',
      lessonTitle: 'Lektion 7 : Arbeit',
      lessonNumber: 7,
    });
    const b1mUnprefixed = makeLesson({
      id: 'slot-b1m-1',
      schoolSessionId: 'sess-dec',
      groupName: 'M',
      level: 'B1.2',
      teacherName: 'Prof. Lina',
      date: '2026-11-29',
      startTime: '18:00',
      endTime: '20:00',
      lessonTitle: 'Lektion 8',
      lessonNumber: 8,
    });
    const decSession: SchoolSession = {
      id: 'sess-dec',
      name: 'Décembre 2026',
      shortCode: 'DEC26',
      startDate: '2026-11-01',
      endDate: '2026-12-31',
      status: 'ACTIVE',
      spreadsheetId: '',
      worksheetName: '',
      connectionStatus: 'CONNECTED',
      totalStudents: 0,
      totalRequests: 0,
    };
    const emptySession: SchoolSession = {
      ...decSession,
      id: 'sess-empty',
      name: 'Session Vide',
      shortCode: 'VID27',
    };

    const memData: AppDataPayload = {
      users: [],
      schoolSessions: [decSession, emptySession],
      activeSessionId: 'sess-dec',
      students: [],
      teachers: [],
      timetable: [...manySlots, b1kLesson, b1mUnprefixed],
      slots: [],
      requests: [],
      exceptions: [],
      settings: {},
    } as any;

    const memStore = {
      get: async () => memData,
      save: async (patch: Partial<AppDataPayload>) => {
        if (patch.timetable) memData.timetable = patch.timetable;
        if (patch.requests) memData.requests = patch.requests;
        if (patch.slots) memData.slots = patch.slots;
        if (patch.exceptions) memData.exceptions = patch.exceptions;
        return memData;
      },
    };

    const fullCtx: AgentToolContext = {
      user: ADMIN_USER,
      activeSessionId: 'sess-dec',
      activeSessionCode: 'DEC26',
      language: 'fr',
      voiceMode: true,
      artifacts: {},
      getTurnData: async () => memData,
      store: memStore,
      onDataMutated: (fresh) => {
        memData.timetable = fresh.timetable;
      },
    };

    const overviewRes: any = (await executeAgentTool('get_workspace_overview', {}, fullCtx)).data;
    const searchB1k: any = (await executeAgentTool('search_planning', { group: 'B1K' }, fullCtx)).data;
    const searchB1Spaced: any = (await executeAgentTool('search_planning', { group: 'B1 K' }, fullCtx)).data;
    const searchB1kQuery: any = (await executeAgentTool('search_planning', { query: 'B1K' }, fullCtx)).data;
    const searchB1m: any = (await executeAgentTool('search_planning', { group: 'B1M' }, fullCtx)).data;

    const emptySessionCtx: AgentToolContext = {
      ...fullCtx,
      activeSessionId: 'sess-empty',
      activeSessionCode: 'VID27',
      artifacts: {},
    };
    const crossSessSearch: any = (await executeAgentTool('search_planning', { group: 'B1K' }, emptySessionCtx)).data;
    const crossSessSlots: any = (
      await executeAgentTool(
        'find_makeup_slots_for_dates',
        { group: 'B1K', dates: ['2026-11-29'] },
        emptySessionCtx
      )
    ).data;

    check(
      'Voice Agent sees all 48+ groups without 40-group truncation and resolves B1K / B1 K / B1M & cross-session fallbacks',
      overviewRes.planningGroups.length === 48 &&
        overviewRes.planningGroups.includes('B1K') &&
        overviewRes.planningGroupCodes.includes('B1M') &&
        searchB1k.totalMatches === 1 &&
        searchB1k.lessons[0].id === 'slot-b1k-1' &&
        searchB1Spaced.totalMatches === 1 &&
        searchB1kQuery.totalMatches === 1 &&
        searchB1m.totalMatches === 1 &&
        searchB1m.lessons[0].id === 'slot-b1m-1' &&
        crossSessSearch.totalMatches === 1 &&
        crossSessSearch.crossSessionFallback === true &&
        crossSessSlots.totalSlots === 1
    );

    // 2. End-to-end Voice Mode schedule updates via runORMAgentTurn (voiceMode: true)
    let callNum1 = 0;
    const voiceResTime = await runORMAgentTurn({
      message: "Change le cours de B1K de 21h à 19h.",
      history: [],
      toolContext: {
        ...fullCtx,
        artifacts: {},
      },
      todayAlgiers: '2026-11-29',
      tools: [{ functionDeclarations: ORM_VOICE_AGENT_TOOL_DECLARATIONS }],
      executeTool: (name, args, c) => executeAgentTool(name, args, c),
      voiceMode: true,
      agentGenerate: async () => {
        callNum1 += 1;
        if (callNum1 === 1) {
          return {
            functionCalls: [{ id: 'vc-1', name: 'search_planning', args: { group: 'B1K' } }],
          };
        }
        if (callNum1 === 2) {
          return {
            functionCalls: [
              {
                id: 'vc-2',
                name: 'update_planning_lesson',
                args: {
                  lessonId: 'slot-b1k-1',
                  startTime: '7:00 PM',
                  endTime: '9:00 PM',
                  reason: 'Modification vocale B1K',
                },
              },
            ],
          };
        }
        return {
          text: 'Le cours de B1K a bien été déplacé de 21h00 à 19h00-21h00.',
        };
      },
    });

    const savedB1kAfterTime = memData.timetable.find((s) => s.id === 'slot-b1k-1')!;
    check(
      'Voice Agent executes update_planning_lesson for time change ("7:00 PM" -> "19:00"), persists to store, and returns updatedLesson',
      savedB1kAfterTime.startTime === '19:00' &&
        savedB1kAfterTime.endTime === '21:00' &&
        savedB1kAfterTime.manualEdit === true &&
        voiceResTime.artifacts.updatedLesson?.id === 'slot-b1k-1' &&
        voiceResTime.artifacts.updatedLesson?.startTime === '19:00' &&
        (voiceResTime.artifacts.appliedMutations || []).length === 1 &&
        voiceResTime.text.includes('19h00')
    );

    // 3. Voice Mode moving teacher Karim's B1K lesson from today to tomorrow
    let callNum2 = 0;
    const voiceResDate = await runORMAgentTurn({
      message: "Déplace le cours de Prof. Karim pour B1K d'aujourd'hui à demain 2026-11-30.",
      history: [],
      toolContext: {
        ...fullCtx,
        artifacts: {},
      },
      todayAlgiers: '2026-11-29',
      tools: [{ functionDeclarations: ORM_VOICE_AGENT_TOOL_DECLARATIONS }],
      executeTool: (name, args, c) => executeAgentTool(name, args, c),
      voiceMode: true,
      agentGenerate: async () => {
        callNum2 += 1;
        if (callNum2 === 1) {
          return {
            functionCalls: [
              { id: 'vc-3', name: 'search_planning', args: { group: 'B1K', teacher: 'Karim' } },
            ],
          };
        }
        if (callNum2 === 2) {
          return {
            functionCalls: [
              {
                id: 'vc-4',
                name: 'update_planning_lesson',
                args: {
                  lessonId: 'slot-b1k-1',
                  date: '2026-11-30',
                  reason: 'Report demandé par voix',
                },
              },
            ],
          };
        }
        return {
          text: 'Le cours de Prof. Karim pour B1K a été déplacé au lundi 2026-11-30.',
        };
      },
    });

    const savedB1kAfterDate = memData.timetable.find((s) => s.id === 'slot-b1k-1')!;
    check(
      'Voice Agent moves teacher lesson date (2026-11-29 -> 2026-11-30), updates weekday, and reflects immediately via App state merger',
      savedB1kAfterDate.date === '2026-11-30' &&
        savedB1kAfterDate.dayName === 'Lundi' &&
        voiceResDate.artifacts.updatedLesson?.date === '2026-11-30' &&
        (() => {
          // Verify App.tsx-style timetable state merge applies updatedLessons / updatedLesson cleanly
          const incoming = [
            ...(voiceResDate.artifacts.updatedLessons || []),
            ...(voiceResDate.artifacts.updatedLesson ? [voiceResDate.artifacts.updatedLesson] : []),
          ];
          const byId = new Map(incoming.map((l) => [l.id, l]));
          const nextState = manySlots.concat(b1kLesson).map((l) => byId.get(l.id) || l);
          return nextState.find((l) => l.id === 'slot-b1k-1')?.date === '2026-11-30';
        })()
    );

    // 4. Text-chat confirmation gating + WebSocket read-only tool guard remain intact
    const textChatCtx: AgentToolContext = {
      ...fullCtx,
      voiceMode: false,
      artifacts: {},
    };
    const textChatProposal: any = (
      await executeAgentTool(
        'propose_planning_lesson_update',
        { lessonId: 'slot-b1k-1', startTime: '17:00' },
        textChatCtx
      )
    ).data;
    const liveReadTools = buildLiveVoiceReadTools();
    const liveBlockedUpdate = await executeLiveVoiceReadTool({
      toolName: 'update_planning_lesson',
      args: { lessonId: 'slot-b1k-1', startTime: '17:00' },
      user: ADMIN_USER,
      language: 'fr',
    });

    check(
      'Text chat preserves confirmation card gating without immediate mutation, and WebSocket live read tools block update_*',
      Boolean(textChatProposal.confirmationToken) &&
        textChatProposal.requiresConfirmation === true &&
        memData.timetable.find((s) => s.id === 'slot-b1k-1')?.startTime === '19:00' &&
        !liveReadTools.some(
          (d) => (d.name || '').startsWith('update_') || (d.name || '').startsWith('propose_')
        ) &&
        liveBlockedUpdate.error === 'VOICE_READ_ONLY'
    );
  }

  return { passed, failed, logs };
}
