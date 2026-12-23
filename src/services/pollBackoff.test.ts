/**
 * @file pollBackoff.test.ts
 * Regression tests for polling-backoff policy and request-overlap guards.
 */
import {
  POLL_MAX_CONSECUTIVE_FAILURES,
  nextFailureCount,
  shouldPausePolling,
} from './pollBackoff.ts';
import { ApiClient, clearInflight, resetClientCircuitBreakers } from './apiClient.ts';

export interface PollBackoffTestSummary {
  passed: number;
  failed: number;
  logs: string[];
}

export async function runPollBackoffTests(): Promise<PollBackoffTestSummary> {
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

  check('Backoff threshold is 3 failures', POLL_MAX_CONSECUTIVE_FAILURES === 3);
  check('No pause before threshold', !shouldPausePolling(0) && !shouldPausePolling(2));
  check('Pause at threshold and beyond', shouldPausePolling(3) && shouldPausePolling(10));
  check(
    'Counter increments on failure, resets on success',
    nextFailureCount(0, false) === 1 && nextFailureCount(2, false) === 3 && nextFailureCount(5, true) === 0
  );

  // Overlapping data loads share one request (no polling stampede).
  {
    let calls = 0;
    const prev = (globalThis as Record<string, unknown>).fetch;
    (globalThis as Record<string, unknown>).fetch = async () => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 15));
      return {
        status: 200,
        ok: true,
        json: async () => ({
          schoolSessions: [],
          teachers: [],
          students: [],
          timetable: [],
          slots: [],
          requests: [],
          exceptions: [],
          updatedAt: 'x',
        }),
      } as unknown as Response;
    };
    try {
      clearInflight();
      const results = await Promise.all([
        ApiClient.getAppData(),
        ApiClient.getAppData(),
        ApiClient.getAppData(),
      ]);
      check(
        'Concurrent data loads perform one fetch',
        calls === 1 && results.every((d) => Array.isArray(d.schoolSessions)),
        `calls=${calls}`
      );
    } finally {
      (globalThis as Record<string, unknown>).fetch = prev;
    }
  }

  // A failed shared load rejects for every waiter, then allows retry.
  {
    let calls = 0;
    const prev = (globalThis as Record<string, unknown>).fetch;
    (globalThis as Record<string, unknown>).fetch = async () => {
      calls += 1;
      return { status: 500, ok: false, json: async () => ({}) } as unknown as Response;
    };
    try {
      clearInflight();
      const settled = await Promise.allSettled([ApiClient.getAppData(), ApiClient.getAppData()]);
      const rejected = settled.filter((s) => s.status === 'rejected').length;
      await ApiClient.getAppData({ bypassCooldown: true }).then(
        () => 'resolved',
        () => 'rejected'
      );
      check(
        'Shared failure rejects all waiters, retry re-fetches',
        rejected === 2 && calls === 2,
        `rejected=${rejected} calls=${calls}`
      );
    } finally {
      resetClientCircuitBreakers();
      (globalThis as Record<string, unknown>).fetch = prev;
    }
  }

  return { passed, failed, logs };
}
