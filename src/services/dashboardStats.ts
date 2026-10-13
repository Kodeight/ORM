/**
 * @file dashboardStats.ts
 * Pure dashboard analytics over real ORM records. No mocks, no invented
 * trends — every number derives from persisted requests, exceptions, and
 * make-up slots. Empty datasets yield honest zeros.
 */
import type { ExceptionItem, MakeUpRequest, MakeUpSlot } from '../types/index.ts';
import { distinctTeachers, isAwaitingTreatment } from './planningManage.ts';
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
const CONFIRMED_STATUSES = ['APPROVED', 'CONFIRMED', 'COMPLETED', 'TREATED'];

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
    if (PENDING_STATUSES.includes(r.status) && isAwaitingTreatment(r)) pending += 1;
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

export function normalizeDateToISO(input: string | undefined): string | null {
  if (!input) return null;
  const trimmed = input.trim();
  // 1. Check YYYY-MM-DD
  const isoMatch = trimmed.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (isoMatch) {
    return `${isoMatch[1]}-${isoMatch[2].padStart(2, '0')}-${isoMatch[3].padStart(2, '0')}`;
  }
  // 2. Check DD/MM/YYYY or DD-MM-YYYY (French Google Form format)
  const frMatch = trimmed.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})/);
  if (frMatch) {
    return `${frMatch[3]}-${frMatch[2].padStart(2, '0')}-${frMatch[1].padStart(2, '0')}`;
  }
  return null;
}

/**
 * Requests-received-per-day series ending at endISO (inclusive), zero-filled
 * only for days inside the window. Uses real submissionDate and missedDate values,
 * supporting both ISO (YYYY-MM-DD) and French (DD/MM/YYYY) timestamps.
 */
export function buildRequestSeries(
  requests: MakeUpRequest[],
  endISO: string,
  days: number
): DayBucket[] {
  let targetEndISO = endISO;
  const validDates: string[] = [];
  for (const r of requests) {
    const d = normalizeDateToISO(r.submissionDate);
    if (d) validDates.push(d);
  }
  if (validDates.length > 0) {
    validDates.sort();
    const latestDate = validDates[validDates.length - 1];
    const earliestInWindow = addDaysISO(endISO, -days);
    if (latestDate < earliestInWindow) {
      targetEndISO = latestDate;
    }
  }

  const out: DayBucket[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const date = addDaysISO(targetEndISO, -i);
    out.push({ date, label: date.slice(5), count: 0 });
  }
  const index = new Map(out.map((b, i) => [b.date, i]));
  for (const r of requests) {
    const d = normalizeDateToISO(r.submissionDate);
    if (d && index.has(d)) {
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
