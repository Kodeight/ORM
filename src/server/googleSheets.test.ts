import {
  READONLY_SHEETS_SCOPE,
  getSheetsConfigurationState,
  testSheetsConnection,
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

  return { passed, failed, logs };
}
