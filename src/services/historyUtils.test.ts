/**
 * @file historyUtils.test.ts
 * Tests for Undo/Redo safety: stale-history aborts (never overwrites newer
 * changes) and snapshot merges preserve records the entry never touched
 * (imports arriving meanwhile survive undo/redo).
 */
import { applyHistorySnapshots, historyEntryStale } from './historyUtils.ts';
import type { MakeUpRequest } from '../types/index.ts';

export interface HistoryUtilsSummary {
  passed: number;
  failed: number;
  logs: string[];
}

function req(id: string, status: MakeUpRequest['status']): MakeUpRequest {
  return {
    id,
    schoolSessionId: 'sess-h',
    studentId: 'stu-h',
    studentName: 'History Test',
    studentPhone: '',
    level: 'A1.1',
    regularGroupId: '',
    regularSchedule: '',
    regularTeacherId: '',
    regularTeacherName: '',
    missedLessonNumber: 0,
    missedLessonTitle: 'L1',
    missedDate: '2026-10-06',
    reason: '',
    submissionDate: '2026-10-06',
    status,
    priority: 'NORMAL',
    availabilityStatus: 'NOT_CHECKED',
    zoomStatus: 'MISSING',
    auditLog: [],
  } as MakeUpRequest;
}

export function runHistoryUtilsTests(): HistoryUtilsSummary {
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

  const before = [req('A', 'NEW')];
  const after = [req('A', 'CANCELLED')];
  const entry = { requestIds: ['A'], beforeRequests: before, afterRequests: after };

  // Undo expects live == after; redo expects live == before.
  check('Undo proceeds when live matches the after-snapshot', historyEntryStale(after, entry, 'undo') === false);
  check('Undo aborts when live moved on (sync/import changed it)', historyEntryStale([req('A', 'APPROVED')], entry, 'undo') === true);
  check('Redo proceeds when live matches the before-snapshot', historyEntryStale(before, entry, 'redo') === false);
  check('Redo aborts when the record vanished', historyEntryStale([], entry, 'redo') === true);

  // Merge preserves untouched records (a fresh import survives undo).
  const live = [req('A', 'CANCELLED'), req('B', 'NEW')];
  const merged = applyHistorySnapshots(live, before);
  check(
    'Snapshot merge reverts only affected records',
    merged.find((r) => r.id === 'A')!.status === 'NEW' && merged.find((r) => r.id === 'B')!.status === 'NEW'
  );

  return { passed, failed, logs };
}
