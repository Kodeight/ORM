/**
 * @file sheetsPreview.test.ts
 * Locks physical source-row identity through preview mapping: filtering or
 * normalization must never renumber records (the row-224 vs rows-2/3/4 class).
 */
import {
  extractCefrLevel,
  extractExplicitLessonNumber,
  mapSheetRowsToPreview,
  previewRowToRequest,
} from './sheetsPreview.ts';

export interface SheetsPreviewTestSummary {
  passed: number;
  failed: number;
  logs: string[];
}

export function runSheetsPreviewTests(): SheetsPreviewTestSummary {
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

  const header = { rowNumber: 1, values: ['Horodateur', 'Nom', 'Tél', 'Niveau', 'X', 'Séance', 'Phone'], isTreated: false };

  // Distant physical rows keep their numbers; header is consumed, not shown.
  const far = mapSheetRowsToPreview(
    [
      header,
      { rowNumber: 224, values: ['2026-10-01', 'Amina', '0555', 'A1.2', '', '2026-10-06 L4', ''], isTreated: false },
      { rowNumber: 225, values: ['2026-10-01', 'Bilal', '0666', 'B1.1', '', '2026-10-07 L5', ''], isTreated: false },
    ],
    'SEPT-26'
  );
  check(
    'Physical row numbers survive preview (224, 225 — never renumbered)',
    far.rows.map((r) => r.rowNumber).join(',') === '224,225' && far.totalRead === 2 && far.newCount === 2
  );

  // A date column without a lesson column flags the label as date-derived
  // (a date is not a lesson) while keeping the real missed date.
  const dateless = mapSheetRowsToPreview(
    [
      { rowNumber: 1, values: ['Horodateur', 'Nom', 'Tél', 'Niveau', 'X', 'Date du cours manqué', 'Phone'], isTreated: false },
      { rowNumber: 60, values: ['2026-10-01', 'Dounia', '0555', 'B1.1', '', '2026-10-06', ''], isTreated: false },
    ],
    'SEPT-26'
  );
  check(
    'Date-derived lesson labels are flagged, never lesson content',
    dateless.rows[0]?.lessonFromDate === true &&
      dateless.rows[0]?.missedDate === '2026-10-06' &&
      previewRowToRequest(dateless.rows[0], {
        sessionId: 'sess-x',
        sessionShortCode: 'SEPT-26',
        performedBy: 'test',
        tabLabel: 'tab',
      }).missedLessonFromDate === true
  );
  const withLesson = mapSheetRowsToPreview(
    [
      header,
      { rowNumber: 61, values: ['2026-10-01', 'Elias', '0555', 'A1.1', '', 'Lektion 4', ''], isTreated: false },
    ],
    'SEPT-26'
  );
  check(
    'Real lesson columns are not flagged as date-derived',
    withLesson.rows[0]?.lessonFromDate !== true &&
      withLesson.rows[0]?.missedLesson === 'Lektion 4'
  );

  // Source dates are preserved, never truncated or replaced with today.
  const dateHeader = {
    rowNumber: 1,
    values: ['Horodateur', 'Nom', 'Tél', 'Niveau', 'Groupe', 'Date du cours manqué', 'Email'],
    isTreated: false,
  };
  const frenchDate = mapSheetRowsToPreview(
    [
      dateHeader,
      { rowNumber: 90, values: ['2026-10-01', 'Ines', '0555', 'A1.1', 'A1G', '6 septembre 2026', ''], isTreated: false },
    ],
    'SEPT-26'
  );
  check(
    'French month dates are normalized, not truncated',
    frenchDate.rows[0]?.missedDate === '2026-09-06' &&
      frenchDate.rows[0]?.missedDateRaw === '6 septembre 2026' &&
      frenchDate.rows[0]?.missedDates?.join(',') === '2026-09-06'
  );

  const multiDate = mapSheetRowsToPreview(
    [
      dateHeader,
      {
        rowNumber: 91,
        values: ['2026-10-01', 'Yacine', '0555', 'A2.1', 'A2G', '6 septembre 2026, 13 septembre 2026', ''],
        isTreated: false,
      },
    ],
    'SEPT-26'
  );
  check(
    'Multiple requested dates are preserved in source order',
    multiDate.rows[0]?.missedDates?.join(',') === '2026-09-06,2026-09-13' &&
      multiDate.rows[0]?.missedDate === '2026-09-06' &&
      multiDate.rows[0]?.missedDateRaw === '6 septembre 2026, 13 septembre 2026'
  );
  const multiBuilt = previewRowToRequest(multiDate.rows[0], {
    sessionId: 'sess-x',
    sessionShortCode: 'SEPT-26',
    performedBy: 'test',
    tabLabel: 'tab',
  });
  check(
    'Multi-date requests persist every date through the builder',
    multiBuilt.missedDates?.join(',') === '2026-09-06,2026-09-13' &&
      multiBuilt.missedDateRaw === '6 septembre 2026, 13 septembre 2026'
  );

  const unparseable = mapSheetRowsToPreview(
    [
      dateHeader,
      { rowNumber: 92, values: ['2026-10-01', 'Samir', '0555', 'B1.1', 'B1G', 'à confirmer', ''], isTreated: false },
    ],
    'SEPT-26'
  );
  check(
    'Unparseable dates stay verbatim (never replaced with today)',
    unparseable.rows[0]?.missedDate === 'à confirmer' &&
      unparseable.rows[0]?.missedDateRaw === 'à confirmer' &&
      (unparseable.rows[0]?.missedDates || []).length === 0
  );

  const missingDate = mapSheetRowsToPreview(
    [
      { ...dateHeader, values: ['Horodateur', 'Nom', 'Tél', 'Niveau', 'Groupe', 'Leçon manquée', 'Date du cours manqué'] },
      { rowNumber: 93, values: ['2026-10-01', 'Nadia', '0555', 'A1.1', 'A1G', 'Lektion 8', ''], isTreated: false },
    ],
    'SEPT-26'
  );
  check(
    'Empty date cells stay empty (no fabricated date)',
    missingDate.rows[0]?.missedDate === '' &&
      missingDate.rows[0]?.missedDateRaw === '' &&
      (missingDate.rows[0]?.missedDates || []).length === 0
  );

  // Entity separation: name/group/level/lesson land in their own fields.
  const mapped = mapSheetRowsToPreview(
    [
      { rowNumber: 1, values: ['Horodateur', 'Nom', 'Tél', 'Niveau', 'Groupe', 'Leçon manquée', 'Email'], isTreated: false },
      { rowNumber: 70, values: ['2026-10-01', 'Farid', '0555', 'A1.1', 'A1G', 'Lektion 4', 'f@x.com'], isTreated: false },
    ],
    'SEPT-26'
  );
  const built = previewRowToRequest(mapped.rows[0], {
    sessionId: 'sess-x',
    sessionShortCode: 'SEPT-26',
    performedBy: 'test',
    tabLabel: 'tab',
  });
  check(
    'Group, level, lesson, and contact map to distinct fields (no cross-wiring)',
    built.studentName === 'Farid' &&
      built.regularGroupId === 'A1G' &&
      built.submittedGroup === 'A1G' &&
      built.level === 'A1.1' &&
      built.missedLessonTitle === 'Lektion 4' &&
      built.studentPhone === '0555' &&
      built.studentEmail === 'f@x.com' &&
      built.missedLessonFromDate !== true &&
      built.sourceRowNumber === 70
  );

  // Group-header variants across per-level forms map to the group field.
  const variantHeaders = ['Horodateur', 'Nom', 'Tél', 'Niveau', 'Votre classe', 'Séance', 'Phone'];
  const variant = mapSheetRowsToPreview(
    [
      { rowNumber: 1, values: variantHeaders, isTreated: false },
      { rowNumber: 80, values: ['2026-10-01', 'Gaya', '0555', 'A1.1', 'A1G', 'Lektion 4', ''], isTreated: false },
    ],
    'SEPT-26'
  );
  check(
    'Class/group header variants resolve to the submitted group',
    variant.rows[0]?.submittedGroup === 'A1G' && variant.rows[0]?.isValid === true
  );
  const unknownHeader = mapSheetRowsToPreview(
    [
      { rowNumber: 1, values: ['Horodateur', 'Nom', 'Tél', 'Niveau', 'Section', 'Séance', 'Phone'], isTreated: false },
      { rowNumber: 81, values: ['2026-10-01', 'Hiba', '0555', 'A1.1', 'A1G', 'Lektion 4', ''], isTreated: false },
    ],
    'SEPT-26'
  );
  check(
    'Unrecognized group headers stay unmapped and reported (never guessed)',
    unknownHeader.rows[0]?.submittedGroup === '' &&
      unknownHeader.headersUnrecognized.some((h) => h === 'Section')
  );

  // Source cell colors/treated flags are ignored — rows always enter ORM untreated.
  const treated = mapSheetRowsToPreview(
    [
      header,
      { rowNumber: 42, values: ['2026-10-01', 'Chloé', '0777', 'A2.1', '', '2026-10-06 L2', ''], isTreated: true, sourceStatus: 'planned_today' as const },
    ],
    'SEPT-26'
  );
  const builtTreated = previewRowToRequest(treated.rows[0], {
    sessionId: 'sess-sept-26',
    sessionShortCode: 'SEPT-26',
    performedBy: 'test@odak.tn',
    tabLabel: 'Test',
  });
  check(
    'Source sheet colors are ignored and rows enter ORM untreated',
    treated.rows[0]?.rowNumber === 42 &&
      treated.rows[0]?.isTreated === false &&
      treated.rows[0]?.sourceStatus === 'untreated' &&
      treated.rows[0]?.importCategory === 'NEW' &&
      treated.rows[0]?.isValid === true &&
      builtTreated.status === 'READY_FOR_REVIEW' &&
      builtTreated.sourceStatus === 'untreated'
  );

  // Invalid rows are flagged, never dropped silently.
  const invalid = mapSheetRowsToPreview(
    [header, { rowNumber: 7, values: ['', '', '', '', '', '', ''], isTreated: false }],
    'SEPT-26'
  );
  check(
    'Invalid rows flagged REJECTED with reasons, identity kept',
    invalid.rows[0]?.rowNumber === 7 &&
      invalid.rows[0]?.importCategory === 'REJECTED' &&
      invalid.flaggedExceptions === 1 &&
      invalid.rows[0].validationErrors.length > 0
  );

  // Session short code scoping.
  check('Session short code applied', far.rows[0]?.schoolSession === 'SEPT-26');

  // Unknown header cells are reported, never silently ignored.
  check(
    'Unrecognized headers reported (X)',
    Array.isArray((far as unknown as { headersUnrecognized: string[] }).headersUnrecognized) &&
      (far as unknown as { headersUnrecognized: string[] }).headersUnrecognized.includes('X')
  );

  // (A) Mixed column orders resolve by header name: 7 genuinely-new rows.
  const mixedHeader = {
    rowNumber: 1,
    values: ['Niveau', 'Email', 'Nom', 'Groupe', 'Horodateur', 'Motif', 'Cours manqué', 'Téléphone'],
    isTreated: false,
  };
  const mixedNames = ['Amina', 'Bilal', 'Chloe', 'Dounia', 'Elias', 'Farah', 'Ghani'];
  const mixed = mapSheetRowsToPreview(
    [
      mixedHeader,
      ...mixedNames.map((n, i) => ({
        rowNumber: i + 2,
        values: [
          `A1.${i}`,
          `${n.toLowerCase()}@exemple.com`,
          n,
          `GRP A${i} SOIR`,
          `2026-10-0${i + 1} 10:00`,
          `Motif ${i}`,
          `2026-10-1${i} Lecon ${i}`,
          `0555000${i}`,
        ],
        isTreated: false,
      })),
    ],
    'SEPT-26'
  );
  check(
    'Header-alias mapping: 7 genuinely-new rows across mixed column order',
    mixed.totalRead === 7 &&
      mixed.newCount === 7 &&
      mixed.rows.every((r) => r.importCategory === 'NEW' && r.isValid)
  );
  check(
    'Header-alias mapping: identities/fields exact for first row',
    mixed.rows[0]?.rowNumber === 2 &&
      mixed.rows[0]?.studentName === 'Amina' &&
      mixed.rows[0]?.level === 'A1.0' &&
      mixed.rows[0]?.studentEmail === 'amina@exemple.com' &&
      mixed.rows[0]?.submittedGroup === 'GRP A0 SOIR' &&
      mixed.rows[0]?.reason === 'Motif 0' &&
      mixed.rows[0]?.phone === '05550000' &&
      mixed.rows[0]?.horodateur === '2026-10-01 10:00' &&
      mixed.rows[0]?.missedLesson === '2026-10-10 Lecon 0' &&
      mixed.rows[0]?.usedPositionalFallback === false
  );

  // (B) Group label preserved verbatim, never normalized.
  const grp = mapSheetRowsToPreview(
    [
      { rowNumber: 1, values: ['Nom', 'Niveau', 'Groupe'], isTreated: false },
      { rowNumber: 2, values: ['Sara', 'A2.1', 'GRP A2 SOIR'], isTreated: false },
    ],
    'SEPT-26'
  );
  check(
    'Group GRP A2 SOIR preserved verbatim (never normalized)',
    grp.rows[0]?.submittedGroup === 'GRP A2 SOIR' && grp.rows[0]?.importCategory === 'NEW'
  );

  // (C) Email preserved verbatim; empty email stays ''.
  const mail = mapSheetRowsToPreview(
    [
      { rowNumber: 1, values: ['Nom', 'Niveau', 'Email'], isTreated: false },
      { rowNumber: 2, values: ['Lina', 'B1.1', 'Lina.Benali@Exemple.COM'], isTreated: false },
      { rowNumber: 3, values: ['Omar', 'B1.1', ''], isTreated: false },
    ],
    'SEPT-26'
  );
  check(
    'Email preserved verbatim, empty email stays empty',
    mail.rows[0]?.studentEmail === 'Lina.Benali@Exemple.COM' &&
      mail.rows[1]?.studentEmail === '' &&
      mail.newCount === 2
  );

  // (D) Positional fallback flagged when headers are absent.
  const fb = mapSheetRowsToPreview(
    [
      { rowNumber: 1, values: [], isTreated: false },
      {
        rowNumber: 2,
        values: ['2026-10-01', 'Yasmine', '0555', 'A2.2', '', '2026-10-06 L4', ''],
        isTreated: false,
      },
    ],
    'SEPT-26',
    []
  );
  check(
    'Positional fallback flagged when headers absent',
    fb.rows[0]?.usedPositionalFallback === true &&
      fb.rows[0]?.studentName === 'Yasmine' &&
      fb.rows[0]?.level === 'A2.2' &&
      fb.rows[0]?.importCategory === 'NEW'
  );

  // (E) Malformed row (missing name) REJECTED with a named reason; valid rows pass.
  const mix = mapSheetRowsToPreview(
    [
      { rowNumber: 1, values: ['Nom', 'Niveau', 'Cours manqué'], isTreated: false },
      { rowNumber: 2, values: ['Valid Name', 'A1.1', '2026-10-06 L1'], isTreated: false },
      { rowNumber: 3, values: ['', 'A1.1', '2026-10-06 L1'], isTreated: false },
    ],
    'SEPT-26'
  );
  check(
    'Malformed row REJECTED with named reason while valid rows pass',
    mix.rows[0]?.importCategory === 'NEW' &&
      mix.rows[1]?.rowNumber === 3 &&
      mix.rows[1]?.importCategory === 'REJECTED' &&
      mix.rows[1]?.validationErrors.some((e) => /nom/i.test(e)) &&
      mix.flaggedExceptions === 1 &&
      mix.newCount === 1
  );

  // (F) Retrieval independent of cell colors/statuses: all rows returned.
  const colors = mapSheetRowsToPreview(
    [
      { rowNumber: 1, values: ['Nom', 'Niveau'], isTreated: false },
      { rowNumber: 10, values: ['A', 'A1.1'], isTreated: false, sourceStatus: 'planned_today' as const },
      { rowNumber: 11, values: ['B', 'A1.1'], isTreated: true, sourceStatus: 'rejected' as const },
      { rowNumber: 12, values: ['C', 'A1.1'], isTreated: false, sourceStatus: 'needs_review' as const },
    ],
    'SEPT-26'
  );
  check(
    'Retrieval independent of cell colors/statuses (all rows returned)',
    colors.totalRead === 3 && colors.rows.map((r) => r.rowNumber).join(',') === '10,11,12'
  );

  // (G) Real form layout: exact French headers incl. group + contact columns.
  const real = mapSheetRowsToPreview(
    [
      {
        rowNumber: 1,
        values: ['Horodateur', 'Nom et prénom', 'Email', 'Niveau', "Nom de votre groupe d'étude", 'Date du cours raté', 'Contact'],
        isTreated: false,
      },
      {
        rowNumber: 2,
        values: ['2026-10-13 09:12:44', 'Djouhra Ammouchas', 'djouhra@exemple.com', 'A2', 'B2B - Sept2016', '2026-10-10', '0555123456'],
        isTreated: false,
      },
    ],
    'SEPT-26'
  );
  check(
    'Real form columns map exactly, group verbatim',
    real.rows[0]?.studentName === 'Djouhra Ammouchas' &&
      real.rows[0]?.studentEmail === 'djouhra@exemple.com' &&
      real.rows[0]?.level === 'A2' &&
      real.rows[0]?.submittedGroup === 'B2B - Sept2016' &&
      real.rows[0]?.phone === '0555123456' &&
      real.rows[0]?.horodateur === '2026-10-13 09:12:44' &&
      real.rows[0]?.usedPositionalFallback === false &&
      real.rows[0]?.importCategory === 'NEW'
  );

  // (H) Short day-only dates resolve dynamically in Africa/Algiers while keeping missedDateRaw verbatim.
  const shortDateReport = mapSheetRowsToPreview(
    [
      dateHeader,
      { rowNumber: 120, values: ['2026-11-29', 'Karim', '0555', 'A1.1', 'A1A', 'le 29', ''], isTreated: false },
      { rowNumber: 121, values: ['2026-11-29', 'Lina', '0555', 'A1.1', 'A1B', '29', ''], isTreated: false },
      { rowNumber: 122, values: ['2026-11-29', 'Meriem', '0555', 'A1.1', 'A1C', '31 février', ''], isTreated: false },
    ],
    'NOV-26'
  );
  const le29Req = previewRowToRequest(shortDateReport.rows[0], {
    sessionId: 'sess-nov',
    sessionShortCode: 'NOV-26',
    performedBy: 'test',
    tabLabel: 'tab',
  });
  check(
    'Day-only date inputs ("le 29", "29") resolve to valid ISO date while preserving original raw text',
    /^\d{4}-\d{2}-29$/.test(shortDateReport.rows[0]?.missedDate || '') &&
      shortDateReport.rows[0]?.missedDateRaw === 'le 29' &&
      /^\d{4}-\d{2}-29$/.test(shortDateReport.rows[1]?.missedDate || '') &&
      shortDateReport.rows[1]?.missedDateRaw === '29' &&
      le29Req.missedDateRaw === 'le 29' &&
      /^\d{4}-\d{2}-29$/.test(le29Req.missedDate) &&
      shortDateReport.rows[2]?.missedDate === '31 février' &&
      (shortDateReport.rows[2]?.missedDates || []).length === 0
  );

  // (I) Uncertain & mixed date inputs preserve verbatim text and never invent dates.
  const integrityRows = mapSheetRowsToPreview(
    [
      dateHeader,
      { rowNumber: 130, values: ['2026-11-29', 'Sami', '0555', 'A1.1', 'A1A', 'le 12 peut-être', ''], isTreated: false },
      { rowNumber: 131, values: ['2026-11-29', 'Ines', '0555', 'A1.1', 'A1A', '', ''], isTreated: false },
      { rowNumber: 132, values: ['2026-11-29', 'Amel', '0555', 'A1.1', 'A1A', '31 février', ''], isTreated: false },
      { rowNumber: 133, values: ['2026-11-29', 'Rayan', '0555', 'B1.1', 'B1A', '29/11/2026 et le 12 peut-être', ''], isTreated: false },
    ],
    'DEC26'
  );
  const builtMaybe = previewRowToRequest(integrityRows.rows[0], {
    sessionId: 'sess-dec',
    sessionShortCode: 'DEC26',
    performedBy: 'test',
    tabLabel: 'tab',
  });
  const builtMixed = previewRowToRequest(integrityRows.rows[3], {
    sessionId: 'sess-dec',
    sessionShortCode: 'DEC26',
    performedBy: 'test',
    tabLabel: 'tab',
  });
  check(
    'Uncertain ("le 12 peut-être"), empty, invalid ("31 février"), and mixed ("29/11/2026 et le 12 peut-être") dates stay faithful without inventing dates or smearing',
    integrityRows.rows[0]?.missedDateRaw === 'le 12 peut-être' &&
      integrityRows.rows[0]?.missedDate === 'le 12 peut-être' &&
      (integrityRows.rows[0]?.missedDates || []).length === 0 &&
      integrityRows.rows[0]?.dateValidationStatus === 'AMBIGUOUS' &&
      builtMaybe.missedDateRaw === 'le 12 peut-être' &&
      (builtMaybe.missedDates || []).length === 0 &&
      integrityRows.rows[1]?.missedDateRaw === '' &&
      integrityRows.rows[1]?.missedDate === '' &&
      integrityRows.rows[1]?.dateValidationStatus === 'EMPTY' &&
      integrityRows.rows[2]?.dateValidationStatus === 'INVALID' &&
      (integrityRows.rows[2]?.missedDates || []).length === 0 &&
      integrityRows.rows[3]?.missedDateRaw === '29/11/2026 et le 12 peut-être' &&
      integrityRows.rows[3]?.missedDates?.join(',') === '2026-11-29' &&
      integrityRows.rows[3]?.dateValidationStatus === 'AMBIGUOUS' &&
      builtMixed.missedDates?.join(',') === '2026-11-29'
  );

  // (J) CEFR extraction (A1-B2 only, no C1/C2, no A1 default) & direct lesson number parsing.
  check(
    'extractCefrLevel extracts A1-B2 from raw level or unmatched group, excludes C1/C2, and never defaults to A1',
    extractCefrLevel('', 'UNMATCHED-B2G') === 'B2' &&
      extractCefrLevel('A 2.1', '') === 'A2.1' &&
      extractCefrLevel('C1', 'C2-GRP') === '' &&
      extractCefrLevel('', 'UnknownGroup') === ''
  );
  check(
    'extractExplicitLessonNumber parses explicit lesson number ("Lektion 7" -> 7) without shifting',
    extractExplicitLessonNumber('Lektion 7') === 7 &&
      extractExplicitLessonNumber('2026-10-06 L4') === 4 &&
      extractExplicitLessonNumber('B2G') === 0
  );
  const explicitNumReport = mapSheetRowsToPreview(
    [
      { rowNumber: 1, values: ['Nom', 'Niveau', 'Groupe', 'Cours manqué', 'Date du cours raté'], isTreated: false },
      { rowNumber: 2, values: ['Amine', '', 'UNMATCHED-B2X', 'Lektion 7', '29/11/2026'], isTreated: false },
      { rowNumber: 3, values: ['Nour', 'C1', 'C1-GRP', 'Lektion 3', '29/11/2026'], isTreated: false },
    ],
    'DEC26'
  );
  const builtAmine = previewRowToRequest(explicitNumReport.rows[0], {
    sessionId: 'sess-dec',
    sessionShortCode: 'DEC26',
    performedBy: 'test',
    tabLabel: 'tab',
  });
  check(
    'Preview + previewRowToRequest preserve missedLessonNumber=7, raw date, and inferred B2 level on unmatched group',
    explicitNumReport.rows[0]?.level === 'B2' &&
      builtAmine.level === 'B2' &&
      builtAmine.missedLessonNumber === 7 &&
      builtAmine.missedDateRaw === '29/11/2026' &&
      explicitNumReport.rows[1]?.level === ''
  );

  return { passed, failed, logs };
}
