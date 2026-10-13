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

  // Server re-exports behave identically (single source of truth).
  const samples = [REAL_URL, REAL_ID, 'short', '', GOOGLE_SAMPLE_SPREADSHEET_ID];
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
