/**
 * @file dashboardStats.ts
 * Pure dashboard analytics over real ORM records. No mocks, no invented
 * trends — every number derives from persisted requests, exceptions, and
 * make-up slots. Empty datasets yield honest zeros.
 */
import type { ExceptionItem, MakeUpRequest, MakeUpSlot } from '../types/index.ts';
import { distinctTeachers } from './planningManage.ts';
import type { TimetableSlot } from '../types/index.ts';

export const SUPPORTED_DASHBOARD_LEVELS = ['A1', 'A2', 'B1', 'B2'] as const;

export interface DashboardFilter {
  sessionId?: string;
  level?: string; // 'ALL' | 'A1' | 'A2' | 'B1' | 'B2'
  teacher?: string; // 'ALL' | regularTeacherName
}

export interface DashboardStats {
  total: number;
  pending: number;
  awaitingStudent: number;
  confirmed: number;
  exceptions: number;
  activeSlots: number;
  byStatus: Record<string, number>;
  byLevel: Array<{ level: string; count: number }>;
}

const PENDING_STATUSES = ['NEW', 'READY_FOR_REVIEW', 'NEEDS_REVIEW'];
const CONFIRMED_STATUSES = ['APPROVED', 'CONFIRMED', 'COMPLETED'];

/** Strict session isolation + level/teacher chain. Teacher matches the
 * request's recorded regular teacher; options themselves come from planning. */
export function filterDashboardRequests(
  requests: MakeUpRequest[],
  f: DashboardFilter
): MakeUpRequest[] {
  return requests.filter((r) => {
    if (f.sessionId && r.schoolSessionId !== f.sessionId) return false;
    if (f.level && f.level !== 'ALL' && !(r.level || '').toUpperCase().startsWith(f.level.toUpperCase())) {
      return false;
    }
    if (f.teacher && f.teacher !== 'ALL' && r.regularTeacherName !== f.teacher) return false;
    return true;
  });
}

export function computeDashboardStats(
  requests: MakeUpRequest[],
  exceptions: ExceptionItem[],
  slots: MakeUpSlot[],
  sessionId?: string
): DashboardStats {
  const scopedExceptions = sessionId
    ? exceptions.filter((e) => e.schoolSessionId === sessionId)
    : exceptions;
  const scopedSlots = sessionId
    ? slots.filter((s) => s.schoolSessionId === sessionId)
    : slots;

  const byStatus: Record<string, number> = {};
  let pending = 0;
  let awaitingStudent = 0;
  let confirmed = 0;
  for (const r of requests) {
    byStatus[r.status] = (byStatus[r.status] || 0) + 1;
    if (PENDING_STATUSES.includes(r.status)) pending += 1;
    if (r.status === 'AWAITING_STUDENT') awaitingStudent += 1;
    if (CONFIRMED_STATUSES.includes(r.status)) confirmed += 1;
  }

  const byLevelMap: Record<string, number> = {};
  for (const r of requests) {
    const prefix = (r.level || '').toUpperCase().slice(0, 2);
    if (SUPPORTED_DASHBOARD_LEVELS.includes(prefix as (typeof SUPPORTED_DASHBOARD_LEVELS)[number])) {
      byLevelMap[prefix] = (byLevelMap[prefix] || 0) + 1;
    }
  }

  return {
    total: requests.length,
    pending,
    awaitingStudent,
    confirmed,
    exceptions: scopedExceptions.filter((e) => !e.resolved).length,
    activeSlots: scopedSlots.filter((s) => s.isActive !== false).length,
    byStatus,
    byLevel: SUPPORTED_DASHBOARD_LEVELS.filter((l) => byLevelMap[l] > 0).map((level) => ({
      level,
      count: byLevelMap[level],
    })),
  };
}

export interface DayBucket {
  date: string;
  label: string;
  count: number;
}

function addDaysISO(iso: string, n: number): string {
  const [y, m, d] = iso.split('-').map((x) => parseInt(x, 10));
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0) + n * 86400000);
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

/**
 * Requests-received-per-day series ending at endISO (inclusive), zero-filled
 * only for days inside the window. Uses real submissionDate values.
 */
export function buildRequestSeries(
  requests: MakeUpRequest[],
  endISO: string,
  days: number
): DayBucket[] {
  const out: DayBucket[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const date = addDaysISO(endISO, -i);
    out.push({ date, label: date.slice(5), count: 0 });
  }
  const index = new Map(out.map((b, i) => [b.date, i]));
  for (const r of requests) {
    const d = (r.submissionDate || '').slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(d) && index.has(d)) {
      out[index.get(d)!].count += 1;
    }
  }
  return out;
}

/**
 * Teacher options derived from PLANNING records (timetable), scoped to the
 * session and level. Deduplicated; malformed names dropped.
 */
export function teacherOptionsForLevel(
  timetable: TimetableSlot[],
  sessionId?: string,
  level: string = 'ALL'
): string[] {
  const scoped = timetable.filter((t) => {
    if (sessionId && t.schoolSessionId !== sessionId) return false;
    if (level !== 'ALL' && !(t.level || '').toUpperCase().startsWith(level.toUpperCase())) return false;
    return true;
  });
  return distinctTeachers(scoped);
}
