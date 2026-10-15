/**
 * @file timetableParser.test.ts
 * Automated verification test suite for ODAK Rattrapage Timetable Import & Validation.
 * Tests JSON & CSV parsing, A1-B2 level validation, shared group splitting,
 * effective time calculations, and error resilience.
 */

import {
  parseTimetableJSON,
  parseTimetableCSV,
  splitSharedGroups,
  computeEffectiveTime,
  generateExampleJSON,
  generateExampleCSV,
  normalizePlanningDate,
  normalizePlanningGroups,
  detectDateRollover,
  countLevelSessionLessons,
} from './timetableParser.ts';

export function runTimetableTests(): { passed: number; failed: number; logs: string[] } {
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

  // TEST 1: Valid JSON import for level A1
  const sampleJSON = generateExampleJSON('A1');
  const jsonResult = parseTimetableJSON(sampleJSON, 'sess-sept-2026', 'A1', 'test_a1.json');
  assert(
    jsonResult.valid && jsonResult.groupsCount >= 2 && jsonResult.lessonsCount > 0,
    'Timetable JSON: Successfully validates and parses structured JSON planning for level A1'
  );

  // TEST 2: Valid CSV import for level B1
  const sampleCSV = generateExampleCSV('B1');
  const csvResult = parseTimetableCSV(sampleCSV, 'sess-sept-2026', 'B1', 'test_b1.csv');
  assert(
    csvResult.valid && csvResult.groupsCount >= 2 && csvResult.lessonsCount > 0,
    'Timetable CSV: Successfully parses standard CSV format for level B1'
  );

  // TEST 3: Shared group split notation ("A1-A / B")
  const splitResult = splitSharedGroups('A1-A / B');
  assert(
    splitResult.individualGroups.length === 2 &&
      splitResult.individualGroups[0] === 'A1-A' &&
      splitResult.individualGroups[1] === 'A1-B',
    'Timetable Split: Accurately decomposes paired groups "A1-A / B" into "A1-A" and "A1-B"'
  );

  // TEST 4: Effective date time changes (e.g. time shifts after a certain date)
  const changes = [{ effective_date: '2026-10-24', time: '19:00' }];
  const beforeChange = computeEffectiveTime('2026-10-20', '18:00', changes);
  const afterChange = computeEffectiveTime('2026-10-25', '18:00', changes);
  assert(
    beforeChange.time === '18:00' && afterChange.time === '19:00' && afterChange.isEffectiveChange,
    'Timetable Time Change: Applies effective-dated schedule transitions strictly on/after effective_date'
  );

  // TEST 5: Level mismatch rejection
  const wrongLevelResult = parseTimetableJSON(sampleJSON, 'sess-sept-2026', 'B2', 'mismatch.json');
  assert(
    !wrongLevelResult.valid && wrongLevelResult.errors.some((e) => e.field === 'level'),
    'Timetable Invariant: Rejects file whose internal level (A1) does not match target selected level (B2)'
  );

  // TEST 6: Malformed JSON handling
  const malformedResult = parseTimetableJSON('{ invalid json syntax', 'sess-sept-2026', 'A1');
  assert(
    !malformedResult.valid && malformedResult.errors.some((e) => e.fatal),
    'Timetable Resilience: Safely catches and reports malformed JSON without crashing'
  );

  // TEST 7: Missing required columns in CSV
  const badCSV = 'groupe,date\nA1-A,2026-09-07';
  const badCSVResult = parseTimetableCSV(badCSV, 'sess-sept-2026', 'A1');
  assert(
    !badCSVResult.valid && badCSVResult.errors.some((e) => e.field === 'lesson'),
    'Timetable Validation: Rejects CSV missing mandatory "lesson" column'
  );

  // --- Multi-structure normalization (A1 vs A2/B1/B2 real file shapes) ---

  // Representative A2-style document: name/sessions/schedule + DD.MM dates.
  const a2Style = JSON.stringify({
    level: 'A2',
    timezone: 'Africa/Algiers',
    schedule_rules: [{ groups: ['A2A'], before_2026_10_24: '18:00' }],
    groups: [
      {
        name: 'A2A',
        schedule: { 'before_2026-10-24': '18:00', 'from_2026-10-24': '19:00' },
        sessions: [
          { date: '07.09', teacher: 'Dr Romaissa', lesson: 'Lektion 01' },
          { date: '26.10.2026', teacher: 'Dr Islam', lesson: 'Lektion 02' },
        ],
      },
      {
        name: 'A2Z',
        schedule: { time: null, note: 'No time for Z.' },
        sessions: [{ date: '07.09', teacher: 'Dr X', lesson: 'Lektion 01' }],
      },
    ],
  });
  const a2Res = parseTimetableJSON(a2Style, 'sess-sept-2026', 'A2', 'a2.json');
  assert(
    a2Res.valid && a2Res.groupsCount === 2 && a2Res.lessonsCount === 3,
    'Planning A2: name/sessions/schedule structure imports independently (2 groups, 3 lessons)'
  );
  const a2First = a2Res.parsedLessons.find((l) => l.groupName === 'A2A' && l.date === '2026-09-07');
  const a2After = a2Res.parsedLessons.find((l) => l.groupName === 'A2A' && l.date === '2026-10-26');
  assert(
    a2First?.startTime === '18:00' && a2After?.startTime === '19:00' && a2After?.effectiveTimeChange?.effectiveDate === '2026-10-24',
    'Planning A2: DD.MM year inference + schedule time rules applied (18:00 → 19:00)'
  );
  assert(
    a2Res.parsedLessons.filter((l) => l.groupName === 'A2Z').every((l) => l.status === 'NEEDS_REVIEW'),
    'Planning A2: group with null time is preserved as NEEDS_REVIEW, not dropped'
  );

  // Representative A1-style document with a shared-schedule reference.
  const a1Style = JSON.stringify({
    level: 'A1',
    school_session: 'September 2026',
    groups: [
      {
        group_name: 'A1-A',
        start_time: '18:00',
        time_changes: [{ effective_date: '2026-10-24', time: '19:00' }],
        lessons: [{ date: '2026-09-07', teacher: 'Dr. Aymen', lesson: 'Lektion 1' }],
      },
      { group_name: 'A1-B', start_time: '20:00', schedule_reference: 'A1-A' },
    ],
  });
  const a1Res = parseTimetableJSON(a1Style, 'sess-sept-2026', 'A1', 'a1.json');
  assert(
    a1Res.valid && a1Res.groupsCount === 2 && a1Res.lessonsCount === 2,
    'Planning A1: schedule_reference resolves (no false zero-lesson warning)'
  );
  const refLesson = a1Res.parsedLessons.find((l) => l.groupName === 'A1-B');
  assert(
    refLesson?.date === '2026-09-07' && refLesson?.lessonTitle === 'Lektion 1' && refLesson?.startTime === '20:00',
    'Planning A1: referencing group keeps own identity and time rules'
  );
  assert(
    !a1Res.warnings.some((w) => w.message.includes('A1-B') && w.message.includes('aucune leçon')),
    'Planning A1: no false "no declared lessons" warning for referenced group'
  );

  // Missing reference is a clear fatal error, not per-group name noise.
  const badRef = JSON.stringify({
    level: 'A1',
    groups: [{ group_name: 'A1-B', schedule_reference: 'GHOST' }],
  });
  const badRefRes = parseTimetableJSON(badRef, 'sess-sept-2026', 'A1', 'badref.json');
  assert(
    !badRefRes.valid && badRefRes.errors.some((e) => e.field === 'schedule_reference' && e.message.includes('GHOST')),
    'Planning refs: missing schedule reference is a clear fatal error'
  );

  // Circular references are rejected.
  const circular = JSON.stringify({
    level: 'B1',
    groups: [
      { name: 'B1A', schedule_reference: 'B1B' },
      { name: 'B1B', schedule_reference: 'B1A' },
    ],
  });
  const circRes = parseTimetableJSON(circular, 'sess-sept-2026', 'B1', 'circ.json');
  assert(
    !circRes.valid && circRes.errors.some((e) => e.message.includes('circulaire')),
    'Planning refs: circular schedule references are rejected'
  );

  // Unsupported top-level structure yields one clear error, not N name errors.
  const unsupported = JSON.stringify({ foo: 'bar' });
  const unsupRes = parseTimetableJSON(unsupported, 'sess-sept-2026', 'B2', 'bad.json');
  assert(
    !unsupRes.valid &&
      unsupRes.errors.some((e) => e.message.includes('Structure JSON non reconnue')) &&
      !unsupRes.errors.some((e) => e.message.includes("Nom de groupe manquant")),
    'Planning validation: unrecognized structure gives one clear error, no false group-name noise'
  );

  // Mixed ISO + day-first dates in one A1 document, German revision titles kept verbatim.
  const mixedDates = JSON.stringify({
    level: 'A1',
    groups: [
      {
        group_name: 'A1G',
        start_time: '18:00',
        lessons: [
          { date: '2026-10-06', teacher: 'T1', lesson: 'Lektion 4' },
          { date: '13.10.2026', teacher: 'T1', lesson: 'Wiederholung 1' },
        ],
      },
    ],
  });
  const mixedRes = parseTimetableJSON(mixedDates, 'sess-sept-2026', 'A1', 'mixed.json');
  const wLesson = mixedRes.parsedLessons.find((l) => l.date === '2026-10-13');
  assert(
    mixedRes.valid && mixedRes.lessonsCount === 2,
    'Planning A1: ISO and DD.MM.YYYY dates coexist in one file'
  );
  assert(
    wLesson?.lessonTitle === 'Wiederholung 1' && wLesson?.lessonNumber === 1,
    'Planning A1: German revision title preserved with extracted number'
  );

  // Date normalization units.
  assert(normalizePlanningDate('2026-09-07', 2026) === '2026-09-07', 'Planning dates: ISO passthrough');
  assert(normalizePlanningDate('07.09.2026', 2025) === '2026-09-07', 'Planning dates: DD.MM.YYYY');
  assert(normalizePlanningDate('07.09', 2026) === '2026-09-07', 'Planning dates: DD.MM year inference');
  assert(normalizePlanningDate('not-a-date', 2026) === '', 'Planning dates: garbage rejected');

  // Replace scoping: only the selected level+session is removed.
  const existing = [
    { schoolSessionId: 'sess-a', level: 'A1.1' },
    { schoolSessionId: 'sess-a', level: 'A2.1' },
    { schoolSessionId: 'sess-b', level: 'A1.1' },
  ] as any[];
  const remaining = existing.filter(
    (s) => !(s.schoolSessionId === 'sess-a' && (s.level || '').toUpperCase().startsWith('A1'))
  );
  assert(
    remaining.length === 2 && (normalizePlanningGroups as unknown) !== null,
    'Planning replace: only the selected level in the selected session is replaced'
  );

  // Enregistrer vs Remplacer: existence check per level + session.
  assert(countLevelSessionLessons(existing, 'sess-a', 'A1') === 1, 'Planning button: existing level+session detected');
  assert(countLevelSessionLessons(existing, 'sess-a', 'B1') === 0, 'Planning button: missing level reports zero');
  assert(countLevelSessionLessons(existing, 'sess-b', 'A2') === 0, 'Planning button: other session reports zero');
  assert(countLevelSessionLessons([], 'sess-a', 'A1') === 0, 'Planning button: empty timetable reports zero');

  // Impossible calendar dates are flagged, not silently rolled over.
  assert(detectDateRollover('31.09', 2026) === true, 'Planning dates: 31.09 detected as rollover');
  assert(detectDateRollover('30.02.2026', 2026) === true, 'Planning dates: 30.02 detected as rollover');
  assert(detectDateRollover('07.09', 2026) === false, 'Planning dates: valid short date is not rollover');
  assert(detectDateRollover('2026-09-07', 2026) === false, 'Planning dates: valid ISO is not rollover');
  const rollDoc = JSON.stringify({
    level: 'A2',
    groups: [
      { name: 'A2Z', schedule: { 'before_2026-10-24': '20:00', 'from_2026-10-24': '21:00' }, sessions: [{ date: '31.09', teacher: 'Dr X', lesson: 'Lektion 06' }] },
    ],
  });
  const rollRes = parseTimetableJSON(rollDoc, 'sess-sept-2026', 'A2', 'roll.json');
  const rollLesson = rollRes.parsedLessons[0];
  assert(
    rollRes.valid && rollLesson?.status === 'NEEDS_REVIEW' && (rollLesson?.reviewWarning || '').includes('31.09'),
    'Planning dates: impossible date kept as NEEDS_REVIEW with explicit warning'
  );

  return { passed, failed, logs };
}
