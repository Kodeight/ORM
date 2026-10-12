/**
 * @file pollBackoff.ts
 * Pure polling-backoff policy for background data refresh.
 * After MAX_CONSECUTIVE_FAILURES failed loads, polling pauses so a broken
 * backend is not flooded; any manual refresh, focus retry, or success
 * resets the counter and resumes polling.
 */
export const POLL_MAX_CONSECUTIVE_FAILURES = 3;

/** True when polling must pause after repeated failures. */
export function shouldPausePolling(consecutiveFailures: number): boolean {
  return consecutiveFailures >= POLL_MAX_CONSECUTIVE_FAILURES;
}

/** Next failure count: increments on failure, resets to zero on success. */
export function nextFailureCount(current: number, ok: boolean): number {
  return ok ? 0 : current + 1;
}
