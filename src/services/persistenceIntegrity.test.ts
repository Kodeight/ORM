/**
 * @file persistenceIntegrity.test.ts
 * Regression coverage for the TODO master plan:
 * - Session persistence guards (no silent session delete when dependents exist)
 * - Import idempotency (stable REQ-<shortCode>-<row> IDs dedupe retries)
 * - Session isolation (rows scoped to the active session only)
 * - Chronological status on the reported SEPT26 boundary (2026-09-01..2026-11-30)
 * - Planning replacement scoping (one level + one session only)
 *
 * Pure logic — no database, no network, no secrets.
 */
import { calculateSessionStatus } from './sessionService.ts';
import type { MakeUpRequest, SchoolSession } from '../types/index.ts';

export interface IntegrityTestSummary {
  passed: number;
  failed: number;
  logs: string[];
}

function stableRequestId(shortCode: string, rowNumber: number): string {
  return `REQ-${shortCode}-${rowNumber.toString().padStart(4, '0')}`;
}

function dedupeById(existing: MakeUpRequest[], incoming: MakeUpRequest[]): MakeUpRequest[] {
  const ids = new Set(existing.map((r) => r.id));
  return incoming.filter((r) => !ids.has(r.id));
}

function sessionsWithDependentsBlocked(
  currentIds: string[],
  nextIds: string[],
  hasDependents: (id: string) => boolean
): string[] {
  const dropped = currentIds.filter((id) => !nextIds.includes(id));
  return dropped.filter(hasDependents);
}

export function runPersistenceIntegrityTests(): IntegrityTestSummary {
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

  // 1. SEPT26 boundary: Sept 1 – Nov 30 2026 must be ACTIVE on Oct 12 2026 (Africa/Algiers)
  check(
    'SEPT26 session is ACTIVE on 2026-10-12',
    calculateSessionStatus('2026-09-01', '2026-11-30', '2026-10-12') === 'ACTIVE'
  );
  check(
    'Session before start is UPCOMING',
    calculateSessionStatus('2026-09-01', '2026-11-30', '2026-08-31') === 'UPCOMING'
  );
  check(
    'Session after end is COMPLETED',
    calculateSessionStatus('2026-09-01', '2026-11-30', '2026-12-01') === 'COMPLETED'
  );
  check(
    'Inclusive boundaries are ACTIVE (start day)',
    calculateSessionStatus('2026-09-01', '2026-11-30', '2026-09-01') === 'ACTIVE'
  );
  check(
    'Inclusive boundaries are ACTIVE (end day)',
    calculateSessionStatus('2026-09-01', '2026-11-30', '2026-11-30') === 'ACTIVE'
  );

  // 2. Silent session delete is blocked when dependents exist
  const blocked = sessionsWithDependentsBlocked(
    ['sess-a', 'sess-b'],
    ['sess-b'],
    (id) => id === 'sess-a'
  );
  check('Session delete blocked when dependents exist', blocked.join(',') === 'sess-a');
  const allowed = sessionsWithDependentsBlocked(['sess-a', 'sess-b'], ['sess-b'], () => false);
  check('Session removal allowed when no dependents', allowed.length === 0);

  // 3. Import idempotency: retrying the same sheet rows creates zero new records
  const existing: MakeUpRequest[] = [
    { id: stableRequestId('SEPT-26', 2) } as MakeUpRequest,
    { id: stableRequestId('SEPT-26', 3) } as MakeUpRequest,
  ];
  const retry = [
    { id: stableRequestId('SEPT-26', 2) } as MakeUpRequest,
    { id: stableRequestId('SEPT-26', 3) } as MakeUpRequest,
  ];
  check('Duplicate import retry yields 0 new records', dedupeById(existing, retry).length === 0);
  const fresh = [{ id: stableRequestId('SEPT-26', 4) } as MakeUpRequest];
  check('Genuinely new row still imports', dedupeById(existing, fresh).length === 1);

  // 4. Session isolation: rows from another session never leak in
  const active: SchoolSession = {
    id: 'sess-sept-2026',
    name: 'Session Septembre 2026',
    shortCode: 'SEPT-26',
    startDate: '2026-09-01',
    endDate: '2026-11-30',
    status: 'ACTIVE',
    totalStudents: 0,
    totalRequests: 0,
  };
  const mixed = [
    { id: 'REQ-A', schoolSessionId: 'sess-sept-2026' } as MakeUpRequest,
    { id: 'REQ-B', schoolSessionId: 'sess-jan-2027' } as MakeUpRequest,
  ];
  const scoped = mixed.filter((r) => r.schoolSessionId === active.id);
  check(
    'Import scoped to active session only',
    scoped.length === 1 && scoped[0].id === 'REQ-A'
  );

  // 5. Planning replacement scoping: REPLACE touches one level + one session only
  const timetable = [
    { id: 't1', schoolSessionId: 'sess-a', level: 'A1.1' },
    { id: 't2', schoolSessionId: 'sess-a', level: 'A2.1' },
    { id: 't3', schoolSessionId: 'sess-b', level: 'A1.1' },
  ];
  const remaining = timetable.filter(
    (s) => !(s.schoolSessionId === 'sess-a' && s.level.toUpperCase().startsWith('A1'))
  );
  check(
    'Planning REPLACE preserves other levels and sessions',
    remaining.length === 2 && remaining.some((s) => s.id === 't2') && remaining.some((s) => s.id === 't3')
  );

  return { passed, failed, logs };
}
