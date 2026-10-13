/**
 * @file sheetsPreview.test.ts
 * Locks physical source-row identity through preview mapping: filtering or
 * normalization must never renumber records (the row-224 vs rows-2/3/4 class).
 */
import { mapSheetRowsToPreview } from './sheetsPreview.ts';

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

  const header = { rowNumber: 1, values: ['Horodateur', 'Nom', 'Tél', 'Niveau', 'X', 'Séance', 'Phone'], isTreated: false } as const;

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

  // Treated source rows keep identity and EXISTING category (still imported).
  const treated = mapSheetRowsToPreview(
    [
      header,
      { rowNumber: 42, values: ['2026-10-01', 'Chloé', '0777', 'A2.1', '', '2026-10-06 L2', ''], isTreated: true, sourceStatus: 'planned_today' as const },
    ],
    'SEPT-26'
  );
  check(
    'Treated rows keep identity and importable EXISTING status',
    treated.rows[0]?.rowNumber === 42 && treated.rows[0]?.importCategory === 'EXISTING' && treated.rows[0]?.isValid === true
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

  return { passed, failed, logs };
}
