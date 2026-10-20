/**
 * @file sheetsFormat.test.ts
 * Ensures client and server share identical spreadsheet-identifier behavior:
 * URL extraction, normalization, and placeholder detection live in one
 * client-safe module re-exported by the server.
 */
import {
  extractSpreadsheetId,
  isPlaceholderSpreadsheetId,
  normalizeSheetsConfigInput,
  classifySourceRow,
} from './sheetsFormat.ts';
import {
  extractSpreadsheetId as serverExtract,
  isPlaceholderSpreadsheetId as serverIsPlaceholder,
} from '../server/googleSheets.ts';

export interface SheetsFormatTestSummary {
  passed: number;
  failed: number;
  logs: string[];
}

const REAL_ID = '1aB2cD3eF4gH5iJ6kL7mN8oP9qR0sT1uV2wX3yZ4aB5c';
const REAL_URL = `https://docs.google.com/spreadsheets/d/${REAL_ID}/edit#gid=0`;

export function runSheetsFormatTests(): SheetsFormatTestSummary {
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

  // Normalization: pasted URLs resolve, names trim, fallback applies.
  check(
    'Pasted URL normalizes to bare ID + trimmed tab',
    (() => {
      const out = normalizeSheetsConfigInput(`  ${REAL_URL}  `, '  Demandes Sept26  ');
      return out.spreadsheetId === REAL_ID && out.worksheetName === 'Demandes Sept26';
    })()
  );
  check(
    'Bare ID passes through, blank tab stays blank (never invented)',
    (() => {
      const out = normalizeSheetsConfigInput(REAL_ID, '   ');
      return out.spreadsheetId === REAL_ID && out.worksheetName === '';
    })()
  );
  check(
    'Non-string input normalizes safely',
    (() => {
      const out = normalizeSheetsConfigInput(null, undefined);
      return out.spreadsheetId === '' && out.worksheetName === '';
    })()
  );

  // Regression: Google Drive open?id= URL extraction
  check(
    'Google Drive open?id= URL extracts bare ID',
    extractSpreadsheetId(`https://drive.google.com/open?id=${REAL_ID}`) === REAL_ID
  );
  check(
    'URL with query and hash fragments extracts bare ID',
    extractSpreadsheetId(`https://docs.google.com/spreadsheets/d/${REAL_ID}/edit?gid=12345#gid=12345`) === REAL_ID
  );
  check(
    'Quoted and bracketed ID extracts cleanly',
    extractSpreadsheetId(`  "${REAL_ID}"  `) === REAL_ID &&
      extractSpreadsheetId(`  <${REAL_ID}>  `) === REAL_ID
  );

  // Regression: Real IDs containing "example" or "xxx" are NOT rejected
  const idWithExample = '1aB2c3d4example5e6f7g8h9i0j1k2l3m4n5o6p7q8r9s0';
  const idWithXxx = '1aB2c3d4xxx5e6f7g8h9i0j1k2l3m4n5o6p7q8r9s0';
  check(
    'Real 44-char ID containing "example" is not rejected as a placeholder',
    isPlaceholderSpreadsheetId(idWithExample) === false
  );
  check(
    'Real 44-char ID containing "xxx" is not rejected as a placeholder',
    isPlaceholderSpreadsheetId(idWithXxx) === false
  );
  check(
    'Short example/demo spreadsheet labels are rejected as placeholders',
    isPlaceholderSpreadsheetId('example-spreadsheet-id') === true &&
      isPlaceholderSpreadsheetId('demo_sheet') === true &&
      isPlaceholderSpreadsheetId('sample') === true
  );

  // Server re-exports behave identically (single source of truth).
  const samples = [REAL_URL, REAL_ID, 'short', '', 'your_google_spreadsheet_id', idWithExample, idWithXxx];
  check(
    'Server extract matches client extract on all inputs',
    samples.every((s) => serverExtract(s) === extractSpreadsheetId(s))
  );
  check(
    'Server placeholder check matches client check on all inputs',
    samples.every((s) => serverIsPlaceholder(s) === isPlaceholderSpreadsheetId(s))
  );
  // Source-color classification (business rules, exact).
  const noFill = classifySourceRow([{}, { userEnteredFormat: {} }]);
  check(
    'Uncolored cells → untreated, fill none',
    noFill.sourceStatus === 'untreated' && noFill.fillKind === 'none' && noFill.isTreated === false
  );

  const whiteFill = classifySourceRow([
    { userEnteredFormat: { backgroundColor: { red: 1, green: 1, blue: 1 } } },
  ]);
  check(
    'Explicit white fill → untreated but recorded as white',
    whiteFill.sourceStatus === 'untreated' && whiteFill.fillKind === 'white' && whiteFill.isTreated === false
  );

  const yellow = classifySourceRow([
    { userEnteredFormat: { backgroundColor: { red: 1, green: 1, blue: 0.4 } } },
  ]);
  check(
    'Yellow fill → planned for another day',
    yellow.sourceStatus === 'planned_other_day' && yellow.fillKind === 'color' && yellow.isTreated === true
  );

  const green = classifySourceRow([
    { userEnteredFormat: { backgroundColor: { red: 0.3, green: 0.85, blue: 0.4 } } },
  ]);
  check(
    'Green fill → planned for today',
    green.sourceStatus === 'planned_today' && green.isTreated === true
  );

  const red = classifySourceRow([
    { userEnteredFormat: { backgroundColor: { red: 0.9, green: 0.2, blue: 0.2 } } },
  ]);
  check(
    'Red fill → rejected',
    red.sourceStatus === 'rejected' && red.isTreated === false
  );

  // Conditional formatting lives only in effectiveFormat — must win.
  const conditional = classifySourceRow([
    { effectiveFormat: { backgroundColor: { red: 1, green: 1, blue: 0.4 } } },
  ]);
  check(
    'Conditional (effective-only) yellow is interpreted',
    conditional.sourceStatus === 'planned_other_day'
  );

  // Displayed color wins over a conflicting user-entered fill.
  const conflict = classifySourceRow([
    {
      userEnteredFormat: { backgroundColor: { red: 0.9, green: 0.2, blue: 0.2 } },
      effectiveFormat: { backgroundColor: { red: 0.3, green: 0.85, blue: 0.4 } },
    },
  ]);
  check(
    'Effective displayed color overrides conflicting entered fill',
    conflict.sourceStatus === 'planned_today'
  );

  // Theme colors via backgroundColorStyle.
  const themeRed = classifySourceRow([
    { userEnteredFormat: { backgroundColorStyle: { rgbColor: { red: 0.9, green: 0.2, blue: 0.2 } } } },
  ]);
  check(
    'Theme-color red via backgroundColorStyle → rejected',
    themeRed.sourceStatus === 'rejected'
  );

  // Ambiguous color → review, never guessed.
  const purple = classifySourceRow([
    { userEnteredFormat: { backgroundColor: { red: 0.6, green: 0.3, blue: 0.8 } } },
  ]);
  check(
    'Ambiguous color → needs_review',
    purple.sourceStatus === 'needs_review' && purple.isTreated === false
  );

  // Light coordinator fills match their business color.
  const lightYellow = classifySourceRow([
    { userEnteredFormat: { backgroundColor: { red: 1, green: 0.95, blue: 0.8 } } },
  ]);
  check(
    'Light yellow fill → planned for another day',
    lightYellow.sourceStatus === 'planned_other_day' && lightYellow.isTreated === true
  );
  const lightGreen = classifySourceRow([
    { userEnteredFormat: { backgroundColor: { red: 0.71, green: 0.84, blue: 0.66 } } },
  ]);
  check(
    'Light green fill → planned for today',
    lightGreen.sourceStatus === 'planned_today' && lightGreen.isTreated === true
  );
  const lightRed = classifySourceRow([
    { userEnteredFormat: { backgroundColor: { red: 0.92, green: 0.6, blue: 0.6 } } },
  ]);
  check(
    'Light red fill → rejected',
    lightRed.sourceStatus === 'rejected' && lightRed.isTreated === false
  );

  // Voting: partial-row color wins over decorative fills; conflicts → review.
  const partialYellow = classifySourceRow([
    { userEnteredFormat: { backgroundColor: { red: 1, green: 1, blue: 0 } } },
    { userEnteredFormat: { backgroundColor: { red: 0.95, green: 0.95, blue: 0.95 } } },
    { userEnteredFormat: { backgroundColor: { red: 0.95, green: 0.95, blue: 0.95 } } },
    {},
  ]);
  check(
    'Single yellow cell beats gray striping + blanks',
    partialYellow.sourceStatus === 'planned_other_day' && partialYellow.fillKind === 'color'
  );
  const conflictRow = classifySourceRow([
    { userEnteredFormat: { backgroundColor: { red: 1, green: 1, blue: 0 } } },
    { userEnteredFormat: { backgroundColor: { red: 0.3, green: 0.85, blue: 0.4 } } },
  ]);
  check(
    'Yellow + green tie → needs_review, never guessed',
    conflictRow.sourceStatus === 'needs_review' && conflictRow.isTreated === false
  );

  // Dark Sheets palette variants match their business color.
  const darkYellow = classifySourceRow([
    { userEnteredFormat: { backgroundColor: { red: 0.95, green: 0.76, blue: 0.2 } } },
  ]);
  check(
    'Dark ochre yellow → planned for another day',
    darkYellow.sourceStatus === 'planned_other_day' && darkYellow.isTreated === true
  );
  const darkGreen = classifySourceRow([
    { userEnteredFormat: { backgroundColor: { red: 0.22, green: 0.46, blue: 0.11 } } },
  ]);
  check(
    'Dark palette green → planned for today',
    darkGreen.sourceStatus === 'planned_today' && darkGreen.isTreated === true
  );
  const darkRed = classifySourceRow([
    { userEnteredFormat: { backgroundColor: { red: 0.6, green: 0, blue: 0 } } },
  ]);
  check(
    'Dark palette red → rejected',
    darkRed.sourceStatus === 'rejected' && darkRed.isTreated === false
  );
  const orange = classifySourceRow([
    { userEnteredFormat: { backgroundColor: { red: 1, green: 0.6, blue: 0 } } },
  ]);
  check(
    'Orange is not a business color → needs_review, never forced yellow',
    orange.sourceStatus === 'needs_review' && orange.isTreated === false
  );

  return { passed, failed, logs };
}
