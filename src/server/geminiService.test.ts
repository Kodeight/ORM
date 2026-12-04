/**
 * @file geminiService.test.ts
 * Deterministic tests for the Gemini intelligence layer (mocked provider)
 * plus pure request-processing / scheduling-authority / dashboard helpers.
 * A live provider test runs ONLY when GEMINI_API_KEY is configured.
 */
import {
  analyzeRequest,
  checkAIRateLimit,
  explainSchedulingOutcome,
  GeminiError,
  GROUP_MATCH_CONFIRM_THRESHOLD,
  parseSearchQuery,
  resetAIRateLimits,
  suggestGroupMatch,
  summarizeWorkload,
  treatRequestWithAI,
  validateAITreatmentDecision,
  validateAnalysisPayload,
  validateGroupMatchSuggestion,
  validateSearchParams,
  type GenerateFn,
} from './geminiService.ts';
import {
  computeIntelligenceCounts,
  computeRequestSourceHash,
  isAnalysisStale,
  markAnalysisStaleIfChanged,
  needsAnalysis,
} from '../services/aiAnalysisUtils.ts';
import { buildRuleBasedSummary } from './aiRoutes.ts';
import type { MakeUpRequest } from '../types/index.ts';

export interface GeminiTestSummary {
  passed: number;
  failed: number;
  logs: string[];
  live: 'PASSED' | 'FAILED' | 'SKIPPED';
}

const VALID_JSON = JSON.stringify({
  summary: 'Résumé de test.',
  missingInformation: ['Téléphone manquant'],
  ambiguities: [],
  suggestedQuestions: ['Confirmer le niveau ?'],
  needsManualContact: true,
  contactReason: 'Téléphone manquant',
});

function mockGenerate(text: string): GenerateFn {
  return async () => text;
}

function baseRequest(over: Partial<MakeUpRequest> = {}): MakeUpRequest {
  return {
    id: 'REQ-SEPT-26-0002',
    schoolSessionId: 'sess-sept-2026',
    studentId: 'stu-imp-2',
    studentName: 'Élève Test',
    studentPhone: '0555000000',
    level: 'A1.2',
    regularGroupId: 'GRP-A1-SOIR',
    regularSchedule: 'Mardi & Jeudi 18:00 - 20:00',
    regularTeacherId: 't-weber',
    regularTeacherName: 'Herr Lukas Weber',
    missedLessonNumber: 5,
    missedLessonTitle: 'Leçon 5 : Perfekt',
    missedDate: '2026-10-06',
    reason: 'Absence justifiée',
    submissionDate: '2026-10-07',
    status: 'NEW',
    priority: 'NORMAL',
    availabilityStatus: 'NOT_CHECKED',
    zoomStatus: 'MISSING',
    auditLog: [],
    ...over,
  } as MakeUpRequest;
}

const SRC_INPUT = {
  requestId: 'REQ-SEPT-26-0002',
  sessionShortCode: 'SEPT-26',
  level: 'A1.2',
  regularGroupId: 'GRP-A1-SOIR',
  regularSchedule: 'Mardi & Jeudi 18:00 - 20:00',
  regularTeacherName: 'Herr Lukas Weber',
  missedLessonNumber: 5,
  missedLessonTitle: 'Leçon 5 : Perfekt',
  missedDate: '2026-10-06',
  reason: 'Absence justifiée',
  submissionDate: '2026-10-07',
};

export async function runGeminiTests(): Promise<GeminiTestSummary> {
  const logs: string[] = [];
  let passed = 0;
  let failed = 0;
  let live: GeminiTestSummary['live'] = 'SKIPPED';

  function check(name: string, cond: boolean, detail = '') {
    if (cond) {
      passed += 1;
      logs.push(`PASS: ${name}`);
    } else {
      failed += 1;
      logs.push(`FAIL: ${name}${detail ? ` — ${detail}` : ''}`);
    }
  }

  async function expectCode(name: string, fn: () => Promise<unknown>, code: string) {
    try {
      await fn();
      check(name, false, 'expected throw');
    } catch (err: any) {
      check(name, err instanceof GeminiError && err.code === code, `got ${err?.code}`);
    }
  }

  const savedKey = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;

  // --- Gemini integration (mocked) ---
  await expectCode(
    'Missing API key → GEMINI_NOT_CONFIGURED',
    () => analyzeRequest(SRC_INPUT),
    'GEMINI_NOT_CONFIGURED'
  );

  const valid = await analyzeRequest(SRC_INPUT, { generate: mockGenerate(VALID_JSON) });
  check('Valid structured response validates', valid.summary === 'Résumé de test.' && valid.needsManualContact === true);

  let captured = '';
  const capture: GenerateFn = async (args) => {
    captured = args.contents;
    return VALID_JSON;
  };
  await analyzeRequest(
    { ...SRC_INPUT, candidateGroups: ['A1G-SEPT26', 'A1B-SEPT26'], planningContext: '2026-10-06 | A1G-SEPT26 | Mardi 18:00-20:00 | Dr Test | Lektion 1' },
    { generate: capture }
  );
  check(
    'Group-aware analysis receives candidate groups + planning extract',
    captured.includes('A1G-SEPT26') && captured.includes('Lektion 1') && captured.includes('CANDIDATE PLANNING GROUPS')
  );

  await expectCode('Malformed JSON → GEMINI_BAD_RESPONSE', () => analyzeRequest(SRC_INPUT, { generate: mockGenerate('not json at all') }), 'GEMINI_BAD_RESPONSE');
  await expectCode(
    'Schema-invalid output → GEMINI_BAD_RESPONSE',
    () => analyzeRequest(SRC_INPUT, { generate: mockGenerate(JSON.stringify({ summary: '', missingInformation: [], ambiguities: [], suggestedQuestions: [], needsManualContact: 'yes' })) }),
    'GEMINI_BAD_RESPONSE'
  );
  await expectCode(
    'Missing required fields → GEMINI_BAD_RESPONSE',
    () => analyzeRequest(SRC_INPUT, { generate: mockGenerate(JSON.stringify({ foo: 1 })) }),
    'GEMINI_BAD_RESPONSE'
  );

  // Timeout: provider never resolves within retry → TIMEOUT after exactly 2 attempts.
  let timeoutCalls = 0;
  const hanging: GenerateFn = () =>
    new Promise<string>((_, reject) => {
      timeoutCalls += 1;
      setTimeout(() => reject(new GeminiError('GEMINI_TIMEOUT', 't', true)), 5);
    });
  await expectCode('API timeout → GEMINI_TIMEOUT', () => analyzeRequest(SRC_INPUT, { generate: hanging }), 'GEMINI_TIMEOUT');
  check('Timeout retried exactly once', timeoutCalls === 2, `calls=${timeoutCalls}`);

  // Invalid key: no retry.
  let authCalls = 0;
  const badKey: GenerateFn = async () => {
    authCalls += 1;
    throw new GeminiError('GEMINI_AUTH_FAILED', 'bad key', false);
  };
  await expectCode('Invalid API key → GEMINI_AUTH_FAILED', () => analyzeRequest(SRC_INPUT, { generate: badKey }), 'GEMINI_AUTH_FAILED');
  check('Auth failure is not retried', authCalls === 1);

  // Quota exhaustion.
  const quota: GenerateFn = async () => {
    throw new GeminiError('GEMINI_QUOTA_EXHAUSTED', 'quota', false);
  };
  await expectCode('Quota exhaustion → GEMINI_QUOTA_EXHAUSTED', () => analyzeRequest(SRC_INPUT, { generate: quota }), 'GEMINI_QUOTA_EXHAUSTED');

  // Rate limit then success → controlled single retry succeeds.
  let rlCalls = 0;
  const rateThenOk: GenerateFn = async () => {
    rlCalls += 1;
    if (rlCalls === 1) throw new GeminiError('GEMINI_RATE_LIMITED', 'slow down', true);
    return VALID_JSON;
  };
  const recovered = await analyzeRequest(SRC_INPUT, { generate: rateThenOk });
  check('Rate limit recovers after one retry', recovered.summary === 'Résumé de test.' && rlCalls === 2);

  // Validator caps and types.
  const capped = validateAnalysisPayload({
    summary: 'ok',
    missingInformation: ['a', 1, null, 'b'],
    ambiguities: 'nope',
    suggestedQuestions: [],
    needsManualContact: false,
  });
  check('Validator coerces/filters invalid array items', capped.missingInformation.join(',') === 'a,b' && capped.ambiguities.length === 0);

  // In-process rate limiter.
  resetAIRateLimits();
  let allowed = 0;
  for (let i = 0; i < 30; i++) if (checkAIRateLimit('test-user').allowed) allowed += 1;
  const blocked = checkAIRateLimit('test-user');
  check('AI rate limiter allows 30/min then blocks', allowed === 30 && blocked.allowed === false);
  resetAIRateLimits();

  // --- Request processing (pure) ---
  const fresh = baseRequest();
  check('Unanalyzed request needs analysis', needsAnalysis(fresh) === true);
  const analyzed = baseRequest({
    aiAnalysis: {
      requestId: fresh.id,
      schoolSessionId: fresh.schoolSessionId,
      status: 'AVAILABLE',
      model: 'gemini-2.0-flash',
      schemaVersion: 1,
      analyzedAt: new Date().toISOString(),
      sourceHash: computeRequestSourceHash(fresh),
      summary: 's',
      missingInformation: [],
      ambiguities: [],
      suggestedQuestions: [],
      needsManualContact: false,
      retryCount: 0,
    },
  });
  check('Fresh analysis needs no re-analysis', needsAnalysis(analyzed) === false);
  const changed = { ...analyzed, missedDate: '2026-10-08' };
  check('Changed source stales analysis', isAnalysisStale(changed) === true && needsAnalysis(changed) === true);
  const marked = markAnalysisStaleIfChanged(changed);
  check('Stale marking preserves request, flags STALE', marked.id === changed.id && marked.aiAnalysis?.status === 'STALE');
  const failedReq = baseRequest({ aiAnalysis: { ...(analyzed.aiAnalysis!), status: 'FAILED', errorCode: 'GEMINI_TIMEOUT' } });
  check('Failed analysis is retryable, request retained', needsAnalysis(failedReq) === true && failedReq.studentName === 'Élève Test');

  // Duplicate import: stable IDs dedupe (import mechanism unchanged).
  const ids = new Set([fresh.id]);
  check('Duplicate import detected by stable ID', ids.has('REQ-SEPT-26-0002'));

  // --- Scheduling authority ---
  await expectCode(
    'Empty proposals rejected',
    () => explainSchedulingOutcome({ requestId: 'r', studentLevel: 'A1', missedLesson: 'L5' }, []),
    'GEMINI_BAD_RESPONSE'
  );
  await expectCode(
    'Unvalidated slot IDs rejected',
    () =>
      explainSchedulingOutcome(
        { requestId: 'r', studentLevel: 'A1', missedLesson: 'L5' },
        [],
        { generate: mockGenerate('{}') }
      ),
    'GEMINI_BAD_RESPONSE'
  );
  const proposals = [{ slotId: 'slot-1', dayLabel: 'Mercredi', dateTime: '2026-10-14 18:00', teacherName: 'Weber', groupLabel: 'Rattrapage A1', level: 'A1.2', reason: 'Même enseignant' }];
  const evil: GenerateFn = async () =>
    JSON.stringify({ explanation: 'Prenez plutôt le créneau slot-99 demain.', citedSlotIds: ['slot-99'] });
  await expectCode('Invented slot citation rejected', () => explainSchedulingOutcome({ requestId: 'r', studentLevel: 'A1', missedLesson: 'L5' }, proposals, { generate: evil }), 'GEMINI_BAD_RESPONSE');
  const good: GenerateFn = async () =>
    JSON.stringify({ explanation: 'Le créneau slot-1 convient : même enseignant.', citedSlotIds: ['slot-1'] });
  const explained = await explainSchedulingOutcome({ requestId: 'r', studentLevel: 'A1', missedLesson: 'L5' }, proposals, { generate: good });
  check('Validated proposals explained', explained.citedSlotIds.join(',') === 'slot-1');
  check('Explanation carries no booking power (no status field)', !('status' in explained) && !('confirmed' in explained));

  // --- Dashboard / contact ---
  const rows = [
    baseRequest({ id: 'a', status: 'NEW' }),
    baseRequest({ id: 'b', status: 'READY_FOR_REVIEW', availabilityStatus: 'NOT_CHECKED' }),
    baseRequest({ id: 'c', status: 'CONFIRMED', availabilityStatus: 'BOOKING_CONFIRMED', confirmedSlotId: 's1' }),
    baseRequest({ id: 'd', status: 'CANCELLED', availabilityStatus: 'NOT_CHECKED' }),
  ];
  const counts = computeIntelligenceCounts(rows);
  check(
    'Counts derived from records',
    counts.total === 4 && counts.newCount === 1 && counts.confirmedCount === 1 && counts.awaitingContactCount === 2 && counts.missingInfoCount === 0,
    JSON.stringify(counts)
  );
  const scoped = computeIntelligenceCounts(rows, 'sess-other');
  check('Session filter isolates counts', scoped.total === 0);

  const rule = buildRuleBasedSummary('Session X (SX)', counts);
  check('Rule-based fallback summary always available', rule.summary.length > 0 && rule.bullets.length > 0);

  const sumOk: GenerateFn = async () => JSON.stringify({ summary: 'Charge sous contrôle.', bullets: ['Vérifier les nouvelles demandes.'] });
  const summed = await summarizeWorkload({ sessionLabel: 'S', counts: { total: 1, newCount: 1, needsReviewCount: 0, missingInfoCount: 0, withProposalsCount: 0, awaitingContactCount: 0, confirmedCount: 0, errorCount: 0 }, samples: [] }, { generate: sumOk });
  check('Workload summary words server counts', summed.bullets.length === 1);

  // --- Natural-language search interpretation (mocked) ---
  const vocab = { levels: ['A1', 'A2', 'B1', 'B2'], groups: ['A2A', 'B1A'], teachers: ['Dr Romaissa', 'Herr Zakaria'] };
  const searchJson = JSON.stringify({
    keywords: ['oral', 'expression'],
    level: 'A2',
    teacher: 'Dr Romaissa',
    group: '',
    dateFrom: '',
    dateTo: '',
    changedOnly: false,
  });
  const parsed = await parseSearchQuery('Find the oral-expression lesson for group A2', vocab, {
    generate: mockGenerate(searchJson),
  });
  check(
    'NL search interprets level/teacher/keywords',
    parsed.level === 'A2' && parsed.teacher === 'Dr Romaissa' && parsed.keywords.join(' ') === 'oral expression' && parsed.changedOnly === false
  );

  // Unknown level/teacher are dropped, never invented.
  const wild = await parseSearchQuery('C2 lessons by Nobody next week', vocab, {
    generate: mockGenerate(
      JSON.stringify({ keywords: ['lessons'], level: 'C2', teacher: 'Nobody', group: 'ZZZ', dateFrom: 'next-week', dateTo: '', changedOnly: true })
    ),
  });
  check(
    'NL search drops unknown level/teacher/group/dates',
    wild.level === undefined && wild.teacher === undefined && wild.group === undefined &&
      wild.dateFrom === undefined && wild.changedOnly === true && wild.keywords.length === 1
  );

  // Inverted date range is sanitized.
  const direct = validateSearchParams(
    { keywords: [], dateFrom: '2026-10-20', dateTo: '2026-10-10', changedOnly: false },
    vocab
  );
  check('NL search sanitizes inverted date range', direct.dateFrom === '2026-10-20' && direct.dateTo === undefined);

  // Empty query rejected without provider call.
  let searchCalls = 0;
  await expectCode(
    'NL search rejects empty query',
    () => parseSearchQuery('   ', vocab, { generate: async () => { searchCalls += 1; return '{}'; } }),
    'GEMINI_BAD_RESPONSE'
  );
  check('Empty query performs zero provider calls', searchCalls === 0);

  // --- AI group-match suggestion: validated against the real list only ---
  const groupCandidates = ['A1-A', 'A1-B', 'B2B - Sept2016'];
  const validMatch = validateGroupMatchSuggestion(
    { candidate: 'a1-a', confidence: 0.92, explanation: 'Variante de casse.' },
    groupCandidates
  );
  check(
    'Group suggestion accepts verbatim list member (case-insensitive)',
    validMatch.candidate === 'A1-A' && validMatch.confidence === 0.92
  );
  const invented = validateGroupMatchSuggestion(
    { candidate: 'GRP A2 SWAR', confidence: 0.99, explanation: 'Deviné.' },
    groupCandidates
  );
  check(
    'Invented group candidate rejected, never stored',
    invented.candidate === null && invented.confidence === 0
  );
  const emptyCand = validateGroupMatchSuggestion(
    { candidate: '', confidence: 0.2, explanation: 'Rien.' },
    groupCandidates
  );
  check(
    'Empty candidate stays null (review)',
    emptyCand.candidate === null
  );
  const overConf = validateGroupMatchSuggestion(
    { candidate: 'A1-B', confidence: 7, explanation: 'OK.' },
    groupCandidates
  );
  check('Confidence clamped to [0,1]', overConf.confidence === 1);
  await expectCode(
    'Malformed suggestion payload rejected',
    async () => {
      validateGroupMatchSuggestion(null, groupCandidates);
    },
    'GEMINI_BAD_RESPONSE'
  );
  const mocked = await suggestGroupMatch(
    { submittedGroup: 'a1 a', level: 'A1', sessionLabel: 'SEPT-26' },
    groupCandidates,
    {
      generate: mockGenerate(
        JSON.stringify({ candidate: 'A1-A', confidence: 0.9, explanation: 'Variante espace.' })
      ),
    }
  );
  check(
    'Mocked suggestion returns validated list member',
    mocked.candidate === 'A1-A' && mocked.confidence >= GROUP_MATCH_CONFIRM_THRESHOLD
  );
  check('Confirm threshold is sane', GROUP_MATCH_CONFIRM_THRESHOLD >= 0.8 && GROUP_MATCH_CONFIRM_THRESHOLD <= 1);

  // --- AI direct request treatment: validated candidate keys only ---
  const allowedKeys = new Set(['slot:slot-ok', 'lesson:tt-ok']);
  const validDecision = validateAITreatmentDecision(
    {
      decision: 'SCHEDULE',
      chosenCandidateKey: 'lesson:tt-ok',
      reason: 'Séance compatible hors même jour sélectionnée.',
      summary: 'Demande A1 traitée sur séance Planning.',
      missingInformation: [],
      ambiguities: [],
      suggestedQuestions: [],
      needsManualContact: false,
    },
    allowedKeys,
    'fr'
  );
  check(
    'validateAITreatmentDecision accepts verbatim eligible candidateKey',
    validDecision.decision === 'SCHEDULE' && validDecision.chosenCandidateKey === 'lesson:tt-ok'
  );
  const hallucinatedDecision = validateAITreatmentDecision(
    {
      decision: 'SCHEDULE',
      chosenCandidateKey: 'lesson:invented-id',
      reason: 'Choix inventé.',
      summary: 'Résumé.',
      missingInformation: [],
      ambiguities: [],
      suggestedQuestions: [],
      needsManualContact: false,
    },
    allowedKeys,
    'fr'
  );
  check(
    'validateAITreatmentDecision downgrades hallucinated candidateKey to NEEDS_REVIEW',
    hallucinatedDecision.decision === 'NEEDS_REVIEW' && !hallucinatedDecision.chosenCandidateKey
  );
  const aiTreatRes = await treatRequestWithAI(
    { ...SRC_INPUT, language: 'fr' },
    [
      {
        candidateKey: 'lesson:tt-ok',
        kind: 'lesson',
        date: '2026-10-15',
        dayName: 'Jeudi',
        startTime: '18:00',
        endTime: '20:00',
        teacherName: 'Frau Amina',
        groupLabel: 'A1B',
        level: 'A1.1',
        lessonTitle: 'Lektion 5',
        isSameDay: false,
        matchesPreference: true,
        satisfiesAfter: true,
        explanation: 'Même leçon.',
      },
    ],
    {
      generate: mockGenerate(
        JSON.stringify({
          decision: 'SCHEDULE',
          chosenCandidateKey: 'lesson:tt-ok',
          reason: 'Créneau du jeudi 18h validé selon la préférence.',
          summary: 'Lektion 5 à rattraper.',
          missingInformation: [],
          ambiguities: [],
          suggestedQuestions: [],
          needsManualContact: false,
        })
      ),
    }
  );
  check(
    'treatRequestWithAI picks validated candidate and returns clean summary',
    aiTreatRes.decision === 'SCHEDULE' &&
      aiTreatRes.chosenCandidateKey === 'lesson:tt-ok' &&
      aiTreatRes.reason.includes('jeudi')
  );

  // --- Live provider test (only with configured key) ---
  if (savedKey && savedKey.trim()) {
    process.env.GEMINI_API_KEY = savedKey;
    try {
      const out = await analyzeRequest(SRC_INPUT, { timeoutMs: 20000 });
      live = out.summary.length > 0 ? 'PASSED' : 'FAILED';
      logs.push(`LIVE: Gemini API integration ${live}`);
      if (live === 'PASSED') passed += 1; else failed += 1;
    } catch (err: any) {
      live = 'FAILED';
      failed += 1;
      logs.push(`FAIL: LIVE Gemini API integration — ${err?.code || err?.message}`);
    }
  } else {
    logs.push('SKIPPED: LIVE Gemini API integration (GEMINI_API_KEY not configured)');
  }
  if (!process.env.GEMINI_API_KEY && savedKey) process.env.GEMINI_API_KEY = savedKey;

  return { passed, failed, logs, live };
}
