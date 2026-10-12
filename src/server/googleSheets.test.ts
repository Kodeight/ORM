import {
  READONLY_SHEETS_SCOPE,
  getSheetsConfigurationState,
  testSheetsConnection,
  toA1SheetTitle,
  buildWorksheetRange,
  classifySheetsError,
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

  return { passed, failed, logs };
}
