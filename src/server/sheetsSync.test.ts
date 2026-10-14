/**
 * @file sheetsSync.test.ts
 * Unit tests for automatic-sync helpers. Live Google/DB sync is verified
 * via the sync status UI + server logs, never unit-tested with secrets.
 */
import { isSyncErrorTransient } from './sheetsSync.ts';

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

  return { passed, failed, logs };
}
