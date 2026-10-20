/**
 * @file sheetsSync.test.ts
 * Unit tests for automatic-sync helpers. Live Google/DB sync is verified
 * via the sync status UI + server logs, never unit-tested with secrets.
 */
import { isSyncErrorTransient, resolveSyncTarget } from './sheetsSync.ts';

export interface SheetsSyncTestSummary {
  passed: number;
  failed: number;
  logs: string[];
}

export function runSheetsSyncTests(): SheetsSyncTestSummary {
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

  check('Rate-limit errors are retryable', isSyncErrorTransient({ code: 'SHEETS_RATE_LIMITED' }));
  check('Network blips are retryable', isSyncErrorTransient({ message: 'fetch failed' }));
  check('Timeouts are retryable', isSyncErrorTransient({ message: 'request timed out' }));
  check(
    'Auth/validation errors are NOT retried',
    !isSyncErrorTransient({ code: 'SHEETS_ACCESS_DENIED' }) &&
      !isSyncErrorTransient({ code: 'SHEETS_INVALID_RANGE' }) &&
      !isSyncErrorTransient({ code: 'MISSING_WORKSHEET' })
  );
  check('Empty errors are NOT retried', !isSyncErrorTransient(null) && !isSyncErrorTransient({}));

  const sessions = [
    { id: 'sess-a', shortCode: 'A1', spreadsheetId: '1AbCdEfGhIjKlMnOpQrStUvWxYz12345' },
    { id: 'sess-empty', shortCode: 'A2', spreadsheetId: '' },
    { id: 'sess-demo', shortCode: 'A3', spreadsheetId: 'example-spreadsheet-id' },
  ];
  const missing = resolveSyncTarget(sessions, '');
  check(
    'Manual sync rejects a missing session ID',
    !missing.ok && missing.error === 'MISSING_SESSION_ID'
  );
  const unknown = resolveSyncTarget(sessions, 'sess-other');
  check(
    'Manual sync cannot fall back to another session',
    !unknown.ok && unknown.status === 404 && unknown.error === 'SESSION_NOT_FOUND'
  );
  const unconfigured = resolveSyncTarget(sessions, 'sess-empty');
  check(
    'Manual sync fails closed when the selected session has no sheet',
    !unconfigured.ok && unconfigured.error === 'SESSION_NOT_CONFIGURED'
  );
  const placeholder = resolveSyncTarget(sessions, 'sess-demo');
  check(
    'Manual sync rejects placeholder/example spreadsheets',
    !placeholder.ok && placeholder.error === 'SHEETS_PLACEHOLDER_ID'
  );
  const urlSaved = resolveSyncTarget(
    [{ id: 'sess-url', shortCode: 'B1', spreadsheetId: 'https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz12345/edit' }],
    'sess-url'
  );
  check(
    'Manual sync resolves exactly the selected saved session',
    urlSaved.ok && urlSaved.session.id === 'sess-url' && urlSaved.session.spreadsheetId === '1AbCdEfGhIjKlMnOpQrStUvWxYz12345'
  );

  return { passed, failed, logs };
}
