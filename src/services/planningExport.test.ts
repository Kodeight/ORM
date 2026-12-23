/**
 * @file planningExport.test.ts
 * Tests for live-data-only Planning export (JSON, UTF-8 BOM CSV, multi-tab Excel .xlsx).
 */
import * as fs from 'fs';
import * as path from 'path';
import * as XLSX from 'xlsx';
import type { SchoolSession, Teacher, TimetableSlot } from '../types/index.ts';
import {
  buildLevelSheetMatrix,
  buildPlanningCSV,
  buildPlanningExportFilename,
  buildPlanningExportJSON,
  buildPlanningWorkbookBytes,
  countExportRows,
  serializePlanningJSON,
} from './planningExport.ts';
import { parseTimetableJSON } from './timetableParser.ts';

export interface PlanningExportTestSummary {
  passed: number;
  failed: number;
  logs: string[];
}

function makeSlot(over: Partial<TimetableSlot>): TimetableSlot {
  return {
    id: 'tt-1',
    schoolSessionId: 'sess-dec',
    groupId: 'grp-1',
    groupName: 'A1-1',
    level: 'A1.1',
    teacherId: 't-1',
    teacherName: 'Frau Nadia',
    dayOfWeek: 1,
    dayName: 'Lundi',
    startTime: '18:00',
    endTime: '20:00',
    date: '2026-12-14',
    lessonTitle: 'Lektion 1 : Begrüßung',
    lessonNumber: 1,
    category: 'Lesson',
    status: 'VALID',
    ...over,
  };
}

export function runPlanningExportTests(): PlanningExportTestSummary {
  let passed = 0;
  let failed = 0;
  const logs: string[] = [];

  const check = (name: string, cond: boolean, detail = '') => {
    if (cond) {
      passed++;
      logs.push(`PASS: ${name}`);
    } else {
      failed++;
      logs.push(`FAIL: ${name}${detail ? ` — ${detail}` : ''}`);
    }
  };

  // 1. Zero demo/mock data in export module or TimetableView
  const exportSrc = fs.readFileSync(path.join(process.cwd(), 'src/services/planningExport.ts'), 'utf-8');
  const timetableViewSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/timetable/TimetableView.tsx'), 'utf-8');
  check(
    'Planning export module and TimetableView contain zero demo/mock/example generators',
    !/mockData|generateExampleJSON|generateExampleCSV|Dr\. Aymen|modele_emploi_du_temps/.test(exportSrc) &&
      !/mockData|generateExampleJSON|generateExampleCSV|Dr\. Aymen|modele_emploi_du_temps/.test(timetableViewSrc)
  );

  const session: SchoolSession = {
    id: 'sess-dec',
    name: 'Décembre 2026',
    shortCode: 'DEC26',
    startDate: '2026-12-01',
    endDate: '2026-12-31',
    status: 'ACTIVE',
    totalStudents: 0,
    totalRequests: 0,
  };

  const teachers: Teacher[] = [
    {
      id: 't-1',
      fullName: 'Frau Nadia',
      email: 'nadia@test.dz',
      levels: ['A1'],
      activeSessions: ['sess-dec'],
      defaultZoomLink: 'https://zoom.us/j/111222',
    },
  ];

  const liveTimetable: TimetableSlot[] = [
    // Other session — must NEVER leak into DEC26 export
    makeSlot({
      id: 'tt-other-sess',
      schoolSessionId: 'sess-sept',
      groupName: 'Group 99',
      level: 'A1',
      date: '2026-09-10',
      lessonTitle: 'Leçon Septembre',
    }),
    // A1: Group 10, Group 2, Group 1 (verify natural numeric sort: 1, 2, 10)
    makeSlot({
      id: 'tt-a1-g10-d2',
      groupName: 'Group 10',
      level: 'A1',
      date: '2026-12-20',
      startTime: '19:00',
      endTime: '21:00',
      teacherName: 'Herr "Max", PhD',
      lessonTitle: 'Lektion 2 : Familie, Beruf',
      lessonNumber: 2,
    }),
    makeSlot({
      id: 'tt-a1-g2-d1',
      groupName: 'Group 2',
      level: 'A1',
      date: '2026-12-18',
      startTime: '18:00',
      endTime: '20:00',
      teacherId: 't-1',
      teacherName: 'Frau Nadia',
      lessonTitle: 'Lektion 1 : Einführung & Café',
      lessonNumber: 1,
      manualEdit: true,
    }),
    makeSlot({
      id: 'tt-a1-g1-d1',
      groupName: 'Group 1',
      level: 'A1',
      date: '2026-12-18',
      startTime: '10:00',
      endTime: '12:00',
      teacherName: 'Frau Sarah',
      lessonTitle: 'Lektion 1 : Einführung & Café',
      lessonNumber: 1,
    }),
    // B1 lesson
    makeSlot({
      id: 'tt-b1-1',
      groupName: 'B1K',
      level: 'B1.1',
      date: '2026-12-19',
      startTime: '18:00',
      endTime: '20:00',
      teacherName: 'Herr Karim',
      lessonTitle: 'Lektion 4 : Grammatik',
      lessonNumber: 4,
      category: 'Revision',
      status: 'NEEDS_REVIEW',
      reviewWarning: 'Salle à confirmer',
    }),
  ];

  // 2. Scope ALL -> all levels (A1, A2, B1, B2), natural group sorting, chronological row order
  const allExport = buildPlanningExportJSON({
    timetable: liveTimetable,
    teachers,
    activeSession: session,
    selectedLevel: 'ALL',
    exportedAt: '2026-12-18T12:00:00.000Z',
  });

  check(
    'ALL export scopes cleanly to active session, includes A1/A2/B1/B2, and orders Group 1 < Group 2 < Group 10',
    allExport.scope === 'ALL' &&
      allExport.exportedAt === '2026-12-18T12:00:00.000Z' &&
      JSON.stringify(Object.keys(allExport.levels)) === JSON.stringify(['A1', 'A2', 'B1', 'B2']) &&
      JSON.stringify(allExport.levels.A1.groups) === JSON.stringify(['Group 1', 'Group 2', 'Group 10']) &&
      allExport.levels.A1.rows.length === 2 &&
      allExport.levels.A1.rows[0].date === '2026-12-18' &&
      allExport.levels.A1.rows[1].date === '2026-12-20' &&
      allExport.levels.A1.rows[0].schedule['Group 10'] === null &&
      allExport.levels.A2.groups.length === 0 &&
      allExport.levels.A2.rows.length === 0 &&
      !serializePlanningJSON(allExport).includes('Group 99')
  );

  // 3. Specific level scope (B1) exports ONLY B1 with exact grid headers Date | Lesson | B1K
  const b1Export = buildPlanningExportJSON({
    timetable: liveTimetable,
    teachers,
    activeSession: session,
    selectedLevel: 'B1',
    exportedAt: '2026-12-18T12:00:00.000Z',
  });
  const b1Matrix = buildLevelSheetMatrix(b1Export.levels.B1);
  check(
    'Specific level scope (B1) exports only B1 with Date | Lesson | Group headers and real cell details',
    b1Export.scope === 'B1' &&
      JSON.stringify(Object.keys(b1Export.levels)) === JSON.stringify(['B1']) &&
      JSON.stringify(b1Matrix[0]) === JSON.stringify(['Date', 'Lesson', 'B1K']) &&
      b1Matrix[1][0] === '2026-12-19' &&
      b1Matrix[1][1] === 'Lektion 4 : Grammatik' &&
      b1Matrix[1][2].includes('18:00-20:00') &&
      b1Matrix[1][2].includes('Herr Karim') &&
      b1Matrix[1][2].includes('[Revision]') &&
      b1Matrix[1][2].includes('Salle à confirmer')
  );

  // 4. Multi-tab Excel (.xlsx) workbook round-trip via SheetJS
  const xlsxAllBytes = buildPlanningWorkbookBytes(allExport);
  const wbAll = XLSX.read(xlsxAllBytes, { type: 'array' });
  const a1SheetRows = XLSX.utils.sheet_to_json<string[]>(wbAll.Sheets['A1'], { header: 1, defval: '' });
  const a2SheetRows = XLSX.utils.sheet_to_json<string[]>(wbAll.Sheets['A2'], { header: 1, defval: '' });

  check(
    'Multi-tab Excel (.xlsx) workbook creates A1/A2/B1/B2 sheets with exact Date | Lesson | Group matrix and empty-level headers',
    JSON.stringify(wbAll.SheetNames) === JSON.stringify(['A1', 'A2', 'B1', 'B2']) &&
      JSON.stringify(a1SheetRows[0]) === JSON.stringify(['Date', 'Lesson', 'Group 1', 'Group 2', 'Group 10']) &&
      a1SheetRows[1][0] === '2026-12-18' &&
      a1SheetRows[1][4] === '' &&
      JSON.stringify(a2SheetRows[0]) === JSON.stringify(['Date', 'Lesson']) &&
      a2SheetRows.length === 1
  );

  // 5. UTF-8 BOM & RFC-4180 CSV escaping for commas, quotes, and accents
  const a1Export = buildPlanningExportJSON({
    timetable: liveTimetable,
    teachers,
    activeSession: session,
    selectedLevel: 'A1',
    exportedAt: '2026-12-18T12:00:00.000Z',
  });
  const a1Csv = buildPlanningCSV(a1Export);
  const csvLines = a1Csv.slice(1).split('\r\n');
  check(
    'CSV starts with UTF-8 BOM, preserves French/German accents, and RFC-4180 escapes commas and quotes',
    a1Csv.startsWith('\uFEFF') &&
      csvLines[0] === 'Date,Lesson,Group 1,Group 2,Group 10' &&
      a1Csv.includes('"Lektion 2 : Familie, Beruf"') &&
      a1Csv.includes('""Max""') &&
      a1Csv.includes('Einführung & Café')
  );

  // 6. Empty level export cleanly produces headers only + countExportRows = 0
  const emptyA2 = buildPlanningExportJSON({
    timetable: liveTimetable,
    teachers,
    activeSession: session,
    selectedLevel: 'A2',
  });
  const emptyA2Csv = buildPlanningCSV(emptyA2);
  check(
    'Empty selected level exports clean headers without falling back to demo rows',
    countExportRows(emptyA2) === 0 &&
      emptyA2Csv === '\uFEFFDate,Lesson' &&
      emptyA2.levels.A2.rows.length === 0
  );

  // 7. Dynamic filenames
  check(
    'Dynamic filenames match ORM_Planning_<Scope>_<YYYY-MM-DD>.<ext>',
    buildPlanningExportFilename('ALL', 'xlsx', '2026-12-18') === 'ORM_Planning_All_Levels_2026-12-18.xlsx' &&
      buildPlanningExportFilename('A1', 'json', '2026-12-18') === 'ORM_Planning_A1_2026-12-18.json' &&
      buildPlanningExportFilename('b1', 'csv', '2026-12-18') === 'ORM_Planning_B1_2026-12-18.csv'
  );

  // 8. Round-trip: Export ALL levels JSON -> Import into a brand-new session (e.g. on Prisma Postgres)
  const allLevelsExport = buildPlanningExportJSON({
    timetable: liveTimetable,
    teachers,
    activeSession: session,
    selectedLevel: 'ALL',
  });
  const exportedJsonText = serializePlanningJSON(allLevelsExport);
  const reimported = parseTimetableJSON(exportedJsonText, 'sess-prisma-dec', 'A1', 'ORM_Planning_All_Levels_2026-12-18.json');
  const expectedTotal = liveTimetable.filter((s) => s.schoolSessionId === session.id).length;
  check(
    'All-levels ORM planning export JSON re-imports cleanly into every level under the new session',
    reimported.valid === true &&
      reimported.isMultiLevelExport === true &&
      reimported.lessonsCount === expectedTotal &&
      reimported.parsedLessons.every((l) => l.schoolSessionId === 'sess-prisma-dec') &&
      reimported.levelCounts?.A1 === 3 &&
      reimported.levelCounts?.B1 === 1 &&
      !reimported.levelCounts?.B2,
    `valid=${reimported.valid} count=${reimported.lessonsCount}/${expectedTotal} levels=${JSON.stringify(reimported.levelCounts)} errors=${JSON.stringify(reimported.errors)}`
  );

  return { passed, failed, logs };
}
