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
  GOOGLE_SAMPLE_SPREADSHEET_ID,
} from './sheetsFormat.ts';
import {
  extractSpreadsheetId as serverExtract,
  isPlaceholderSpreadsheetId as serverIsPlaceholder,
  GOOGLE_SAMPLE_SPREADSHEET_ID as serverSample,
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
    'Bare ID passes through, blank tab falls back',
    (() => {
      const out = normalizeSheetsConfigInput(REAL_ID, '   ');
      return out.spreadsheetId === REAL_ID && out.worksheetName === 'Form Responses 1';
    })()
  );
  check(
    'Non-string input normalizes safely',
    (() => {
      const out = normalizeSheetsConfigInput(null, undefined);
      return out.spreadsheetId === '' && out.worksheetName === 'Form Responses 1';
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

  // Server re-exports behave identically (single source of truth).
  const samples = [REAL_URL, REAL_ID, 'short', '', GOOGLE_SAMPLE_SPREADSHEET_ID, idWithExample, idWithXxx];
  check(
    'Server extract matches client extract on all inputs',
    samples.every((s) => serverExtract(s) === extractSpreadsheetId(s))
  );
  check(
    'Server placeholder check matches client check on all inputs',
    samples.every((s) => serverIsPlaceholder(s) === isPlaceholderSpreadsheetId(s))
  );
  check('Sample constant identical on both sides', serverSample === GOOGLE_SAMPLE_SPREADSHEET_ID);

  return { passed, failed, logs };
}
