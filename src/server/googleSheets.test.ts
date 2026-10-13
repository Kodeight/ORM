import {
  READONLY_SHEETS_SCOPE,
  GOOGLE_SAMPLE_SPREADSHEET_ID,
  getSheetsConfigurationState,
  testSheetsConnection,
  toA1SheetTitle,
  buildWorksheetRange,
  classifySheetsError,
  extractSourceInfo,
  extractSpreadsheetId,
  extractWorksheetTitles,
  isPlaceholderSpreadsheetId,
  assertRealSpreadsheetId,
  matchWorksheet,
  SheetsError,
} from './googleSheets.ts';

export async function runGoogleSheetsSecurityTests(): Promise<{
  passed: number;
  failed: number;
  logs: string[];
}> {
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

  // TEST 1: Strict read-only scope invariant
  assert(
    READONLY_SHEETS_SCOPE === 'https://www.googleapis.com/auth/spreadsheets.readonly',
    'Scope Invariant: Integration strictly enforces spreadsheets.readonly'
  );

  // TEST 2: Graceful handling of unconfigured environment
  const state = getSheetsConfigurationState();
  assert(
    typeof state.isFullyConfigured === 'boolean' &&
      typeof state.hasSpreadsheetId === 'boolean' &&
      typeof state.hasPrivateKey === 'boolean',
    'Safety: Configuration probe returns boolean presence flags without leaking key values'
  );

  // TEST 3: Safe status response when unconfigured
  const result = await testSheetsConnection();
  assert(
    result.scope === READONLY_SHEETS_SCOPE &&
      result.connected === false &&
      (result.status === 'NOT_CONFIGURED' || result.status === 'CONNECTION_ERROR') &&
      typeof result.message === 'string' &&
      !result.message.includes('PRIVATE KEY'),
    'Non-Sensitive Response: Status probe returns clear setup message without claiming fake connection or leaking keys'
  );

  // TEST 4: A1 quoting for worksheet names with spaces (the Demandes Sept26 502)
  assert(
    toA1SheetTitle('Feuil1') === 'Feuil1',
    'Range: plain worksheet names stay unquoted'
  );
  assert(
    toA1SheetTitle('Demandes Sept26') === "'Demandes Sept26'",
    'Range: worksheet names with spaces are single-quoted'
  );
  assert(
    buildWorksheetRange('Demandes Sept26') === "'Demandes Sept26'!A:Z",
    'Range: full worksheet range is valid quoted A1 notation'
  );
  assert(
    toA1SheetTitle("L'onglet") === "'L''onglet'",
    'Range: embedded quotes are escaped by doubling'
  );
  try {
    toA1SheetTitle('   ');
    assert(false, 'Range: empty worksheet name throws');
  } catch (err: any) {
    assert(
      err instanceof SheetsError && err.httpStatus === 400,
      'Range: empty worksheet name throws a 400 error, not a Google call'
    );
  }

  // TEST 5: Upstream error classification (no blanket 502, no secret leaks)
  const cases: Array<{ err: any; http: number; code: string }> = [
    { err: { code: 400, message: 'Unable to parse range' }, http: 400, code: 'SHEETS_INVALID_RANGE' },
    { err: { code: 404, message: 'Requested entity was not found.' }, http: 404, code: 'SHEETS_NOT_FOUND' },
    { err: { code: 403, message: 'The caller does not have permission' }, http: 403, code: 'SHEETS_ACCESS_DENIED' },
    { err: { code: 429, message: 'Quota exceeded' }, http: 429, code: 'SHEETS_RATE_LIMITED' },
    { err: { code: 401, message: 'Invalid Credentials' }, http: 500, code: 'SHEETS_MISCONFIGURED' },
    { err: { message: 'ETIMEDOUT fake-secret-key-123' }, http: 502, code: 'SHEETS_FETCH_FAILED' },
    { err: { message: 'mystery failure' }, http: 502, code: 'SHEETS_FETCH_FAILED' },
  ];
  let mappingOk = true;
  for (const c of cases) {
    const out = classifySheetsError(c.err);
    if (out.httpStatus !== c.http || out.code !== c.code || out.message.includes('fake-secret-key-123')) {
      mappingOk = false;
    }
  }
  assert(mappingOk, 'Errors: Google/network failures map to distinct statuses without leaking raw text');

  // TEST 6: Worksheet inventory extraction from metadata
  const meta = {
    properties: { title: 'Demande de rattrapage de cours / Septembre 2026 (réponses)' },
    sheets: [
      { properties: { title: 'Réponses au formulaire 1' } },
      { properties: { title: 'Demandes Sept26' } },
      { properties: {} },
    ],
  };
  const inv = extractWorksheetTitles(meta);
  assert(
    inv.title === 'Demande de rattrapage de cours / Septembre 2026 (réponses)' &&
      inv.worksheets.join('|') === 'Réponses au formulaire 1|Demandes Sept26',
    'Discovery: spreadsheet title and tab inventory extracted, untitled tabs skipped'
  );
  const emptyInv = extractWorksheetTitles(null);
  assert(
    emptyInv.title === null && emptyInv.worksheets.length === 0,
    'Discovery: malformed metadata yields empty inventory, never throws'
  );

  // TEST 7: Configured-worksheet matching with rename suggestions
  const tabs = ['Réponses au formulaire 1', 'Demandes Sept26'];
  assert(matchWorksheet(tabs, 'Demandes Sept26').found === true, 'Discovery: exact tab match found');
  const renamed = matchWorksheet(tabs, 'Demandes Sept 26');
  assert(
    renamed.found === false && renamed.suggestions.includes('Demandes Sept26'),
    'Discovery: renamed tab suggests the close existing tab'
  );
  const missing = matchWorksheet(tabs, 'Inexistant');
  assert(
    missing.found === false && missing.suggestions.length === 0,
    'Discovery: unknown tab reports missing without invented suggestions'
  );
  assert(matchWorksheet(tabs, '   ').found === false, 'Discovery: blank worksheet name never matches');

  // TEST 8: Import read receipt (tab actually retrieved + headers)
  const srcRows = [
    { rowNumber: 1, values: ['Horodateur', 'Nom', 'Tél'] },
    { rowNumber: 2, values: ['2026-10-01', 'Amina', '0555'] },
  ];
  const src = extractSourceInfo(srcRows, 'Demandes Sept26');
  assert(
    src.sheetTitle === 'Demandes Sept26' &&
      src.headers.join('|') === 'Horodateur|Nom|Tél' &&
      src.totalRows === 2 &&
      src.dataRows === 1,
    'Import receipt: tab title, headers, and row counts extracted'
  );
  const emptySrc = extractSourceInfo([], 'Vide');
  assert(
    emptySrc.headers.length === 0 && emptySrc.totalRows === 0 && emptySrc.dataRows === 0,
    'Import receipt: empty tab yields empty headers, never throws'
  );

  // TEST 9: Worksheet-title battery (spaces, accents, apostrophes, punctuation).
  const battery: Array<[string, string]> = [
    ['Demandes Sept26', "'Demandes Sept26'!A:Z"],
    ['Demandes de septembre', "'Demandes de septembre'!A:Z"],
    ['Rattrapages automne', "'Rattrapages automne'!A:Z"],
    ['Session principale', "'Session principale'!A:Z"],
    ['Réponses au formulaire 1', "'Réponses au formulaire 1'!A:Z"],
    ["L'onglet d'essai", "'L''onglet d''essai'!A:Z"],
    ['Notes (2026) [final]', "'Notes (2026) [final]'!A:Z"],
    ['A/B. C-D_E', "'A/B. C-D_E'!A:Z"],
    ['Feuil1', 'Feuil1!A:Z'],
  ];
  let batteryOk = true;
  for (const [input, expected] of battery) {
    if (buildWorksheetRange(input) !== expected) batteryOk = false;
  }
  assert(batteryOk, 'Ranges: arbitrary labels/titles build valid quoted A1 ranges');

  // TEST 10: Placeholder template spreadsheet IDs never reach Google.
  assert(
    isPlaceholderSpreadsheetId('your_google_spreadsheet_id') === true,
    'Placeholders: your_google_spreadsheet_id template detected'
  );
  assert(
    isPlaceholderSpreadsheetId('your_google_spreadsheet_id_here') === true &&
      isPlaceholderSpreadsheetId('') === true &&
      isPlaceholderSpreadsheetId('short') === true,
    'Placeholders: template values, blanks, and short garbage detected'
  );
  assert(
    isPlaceholderSpreadsheetId('a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8s9t0u1v2') === false &&
      isPlaceholderSpreadsheetId('1ABCabc123-_XYZxyz78901234567890123456789012') === false,
    'Placeholders: realistic 44-char IDs pass through'
  );
  try {
    assertRealSpreadsheetId('your_google_spreadsheet_id');
    assert(false, 'Placeholders: sample ID throws');
  } catch (err: any) {
    assert(
      err instanceof SheetsError && err.code === 'SHEETS_PLACEHOLDER_ID' && err.httpStatus === 400,
      'Placeholders: placeholder template throws actionable 400 before any Google call'
    );
  }

  // TEST 11: Placeholder env ID counts as unconfigured (no fake connection).
  const savedEnv = process.env.GOOGLE_SHEETS_SPREADSHEET_ID;
  process.env.GOOGLE_SHEETS_SPREADSHEET_ID = 'your_google_spreadsheet_id';
  const placeholderState = getSheetsConfigurationState();
  assert(
    placeholderState.hasSpreadsheetId === false && placeholderState.isFullyConfigured === false,
    'Placeholders: sample env ID reports unconfigured, never connected'
  );
  if (savedEnv === undefined) {
    delete process.env.GOOGLE_SHEETS_SPREADSHEET_ID;
  } else {
    process.env.GOOGLE_SHEETS_SPREADSHEET_ID = savedEnv;
  }

  // TEST 12: Pasted spreadsheet URLs resolve to bare IDs (not placeholders).
  assert(
    extractSpreadsheetId(
      'https://docs.google.com/spreadsheets/d/1aB2cD3eF4gH5iJ6kL7mN8oP9qR0sT1uV2wX3yZ4aB5c/edit#gid=0'
    ) === '1aB2cD3eF4gH5iJ6kL7mN8oP9qR0sT1uV2wX3yZ4aB5c',
    'IDs: full Google Sheets URL resolves to its bare ID'
  );
  assert(
    extractSpreadsheetId('1aB2cD3eF4gH5iJ6kL7mN8oP9qR0sT1uV2wX3yZ4aB5c') ===
      '1aB2cD3eF4gH5iJ6kL7mN8oP9qR0sT1uV2wX3yZ4aB5c' &&
      extractSpreadsheetId('') === '' &&
      extractSpreadsheetId(null) === '',
    'IDs: bare IDs pass through, blanks stay blank'
  );
  assert(
    assertRealSpreadsheetId(
      'https://docs.google.com/spreadsheets/d/1aB2cD3eF4gH5iJ6kL7mN8oP9qR0sT1uV2wX3yZ4aB5c/edit'
    ) === '1aB2cD3eF4gH5iJ6kL7mN8oP9qR0sT1uV2wX3yZ4aB5c',
    'IDs: pasted URL validates as a real spreadsheet ID'
  );

  return { passed, failed, logs };
}
