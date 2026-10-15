/**
 * @file historyUtils.ts
 * Pure Undo/Redo helpers (client-safe, no storage access here).
 * - A history entry is stale when any affected live record no longer equals
 *   the snapshot the operation expects (undo expects `after`, redo expects
 *   `before`). Stale entries abort instead of overwriting newer changes
 *   from sync, imports, or another tab.
 * - Applying a snapshot merges by id, preserving records the entry never
 *   touched (imports that arrived meanwhile survive undo/redo).
 */
import type { MakeUpRequest } from '../types/index.ts';

export interface HistorySnapshots {
  requestIds: string[];
  beforeRequests: MakeUpRequest[];
  afterRequests: MakeUpRequest[];
}

export function historyEntryStale(
  live: MakeUpRequest[],
  entry: HistorySnapshots,
  direction: 'undo' | 'redo'
): boolean {
  const expected = direction === 'undo' ? entry.afterRequests : entry.beforeRequests;
  const liveById = new Map(live.map((r) => [r.id, r]));
  return entry.requestIds.some((id) => {
    const cur = liveById.get(id);
    const exp = expected.find((e) => e.id === id);
    return !cur || !exp || JSON.stringify(cur) !== JSON.stringify(exp);
  });
}

export function applyHistorySnapshots(
  live: MakeUpRequest[],
  snap: MakeUpRequest[]
): MakeUpRequest[] {
  const byId = new Map(snap.map((r) => [r.id, r]));
  return live.map((r) => byId.get(r.id) || r);
}
