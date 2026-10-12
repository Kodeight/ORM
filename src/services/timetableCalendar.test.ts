/**
 * @file timetableCalendar.test.ts
 * Regression tests for the dynamic date-driven timetable calendar.
 */
import {
  addDaysISO,
  bucketLessonsByDate,
  clampAnchorToSession,
  formatDayLabel,
  mondayOfWeekISO,
  weekDaysISO,
  weekRangeLabel,
  weekdayIndexMondayFirst,
} from './timetableCalendar.ts';
import { parseTimetableJSON } from './timetableParser.ts';

export function runTimetableCalendarTests(): { passed: number; failed: number; logs: string[] } {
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

  // Week arithmetic (no UTC-shift bugs)
  check('Monday anchor stays Monday', mondayOfWeekISO('2026-10-12') === '2026-10-12');
  check('Wednesday anchors to Monday', mondayOfWeekISO('2026-10-14') === '2026-10-12');
  check('Sunday anchors to previous Monday', mondayOfWeekISO('2026-10-18') === '2026-10-12');
  check('weekdayIndex Monday=0 Sunday=6', weekdayIndexMondayFirst('2026-10-12') === 0 && weekdayIndexMondayFirst('2026-10-18') === 6);

  const week = weekDaysISO('2026-10-14');
  check(
    'Week always runs Monday..Sunday',
    week.length === 7 && week[0] === '2026-10-12' && week[6] === '2026-10-18',
    week.join(',')
  );

  const crossMonth = weekDaysISO('2026-10-01');
  check(
    'Week spans month boundary',
    crossMonth[0] === '2026-09-28' && crossMonth[6] === '2026-10-04',
    crossMonth.join(',')
  );

  const crossYear = weekDaysISO('2026-01-01');
  check(
    'Week spans year boundary',
    crossYear[0] === '2025-12-29' && crossYear[6] === '2026-01-04',
    crossYear.join(',')
  );

  check('addDays crosses month end', addDaysISO('2026-09-30', 1) === '2026-10-01');
  check('addDays negative across year', addDaysISO('2026-01-01', -1) === '2025-12-31');

  // Labels
  const mon = formatDayLabel('2026-10-12', 'fr');
  check('French day label', mon.weekday === 'Lundi' && mon.dayNum === '12' && mon.month === 'oct.');
  const sun = formatDayLabel('2026-10-18', 'en');
  check('English day label', sun.weekday === 'Sunday');
  check('Same-month range label', weekRangeLabel(week, 'fr') === '12 – 18 oct. 2026', weekRangeLabel(week, 'fr'));
  check('Cross-month range label', weekRangeLabel(crossMonth, 'fr') === '28 sept. – 4 oct. 2026', weekRangeLabel(crossMonth, 'fr'));

  // Session-derived anchor
  check(
    'Today inside session anchors this week',
    clampAnchorToSession('2026-10-14', '2026-09-01', '2026-11-30') === '2026-10-12'
  );
  check(
    'Today before session anchors start week',
    clampAnchorToSession('2026-08-01', '2026-09-01', '2026-11-30') === mondayOfWeekISO('2026-09-01')
  );
  check(
    'Today after session anchors end week',
    clampAnchorToSession('2027-01-05', '2026-09-01', '2026-11-30') === mondayOfWeekISO('2026-11-30')
  );

  // Bucketing incl. Sunday (regression: old layout had no Sunday column)
  const lessons = [
    { id: 'a', date: '2026-10-12' },
    { id: 'b', date: '2026-10-18' },
    { id: 'c', date: '2026-10-25' },
  ];
  const buckets = bucketLessonsByDate(lessons, week);
  check(
    'Lessons bucket by exact date incl. Sunday, out-of-week excluded',
    (buckets.get('2026-10-12') || []).length === 1 &&
      (buckets.get('2026-10-18') || []).length === 1 &&
      [...buckets.values()].every((arr) => !arr.some((l) => l.id === 'c')),
    JSON.stringify([...buckets.entries()].map(([k, v]) => [k, v.length]))
  );

  return { passed, failed, logs };
}

export function runTimetableCalendarIntegrationTests(): { passed: number; failed: number; logs: string[] } {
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

  // Real-file integration is optional: files live outside the repo.
  // Representative in-fixture week instead (deterministic, always runs).
  const fixture = JSON.stringify({
    level: 'A1',
    groups: [
      {
        group_name: 'A1-A',
        start_time: '18:00',
        lessons: [
          { date: '2026-10-12', teacher: 'T1', lesson: 'L1' },
          { date: '2026-10-14', teacher: 'T1', lesson: 'L2' },
          { date: '2026-10-18', teacher: 'T1', lesson: 'L3' },
        ],
      },
      {
        group_name: 'A1-B',
        start_time: '20:00',
        lessons: [{ date: '2026-10-13', teacher: 'T2', lesson: 'L1' }],
      },
    ],
  });
  const parsed = parseTimetableJSON(fixture, 'sess-sept-2026', 'A1', 'cal.json');
  const buckets = bucketLessonsByDate(parsed.parsedLessons, weekDaysISO('2026-10-14'));
  const total = [...buckets.values()].reduce((n, arr) => n + arr.length, 0);
  check('Calendar shows all parsed lessons in-week', parsed.valid && total === 4, `total=${total}`);
  check(
    'Sunday lessons have a column',
    (buckets.get('2026-10-18') || []).length === 1,
    `sun=${(buckets.get('2026-10-18') || []).length}`
  );

  // Group isolation: pre-filtered lists never leak across groups.
  const aOnly = parsed.parsedLessons.filter((l) => l.groupName === 'A1-A');
  const aBuckets = bucketLessonsByDate(aOnly, weekDaysISO('2026-10-14'));
  const aTotal = [...aBuckets.values()].reduce((n, arr) => n + arr.length, 0);
  check('Group filter isolates calendar content', aTotal === 3, `aTotal=${aTotal}`);

  return { passed, failed, logs };
}
