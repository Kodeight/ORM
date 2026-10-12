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

  return { passed, failed, logs };
}
