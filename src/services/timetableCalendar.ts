/**
 * @file timetableCalendar.ts
 * Pure date utilities for the dynamic timetable calendar.
 * All computation uses ISO YYYY-MM-DD calendar dates with UTC-noon math,
 * so Africa/Algiers lessons never shift weekdays through UTC conversion.
 */

const FR_WEEKDAYS = ['Lundi', 'Mardi', 'Mercredi', 'Jeudi', 'Vendredi', 'Samedi', 'Dimanche'];
const EN_WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const FR_MONTHS = ['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'];
const EN_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function isISODate(s: unknown): s is string {
  return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
}

function toUTCMillis(iso: string): number {
  const [y, m, d] = iso.split('-').map((x) => parseInt(x, 10));
  return Date.UTC(y, m - 1, d, 12, 0, 0);
}

function fromUTCMillis(ms: number): string {
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** Adds (or subtracts) calendar days to an ISO date. Invalid input echoes back. */
export function addDaysISO(iso: string, n: number): string {
  if (!isISODate(iso)) return iso;
  return fromUTCMillis(toUTCMillis(iso) + n * 24 * 3600 * 1000);
}

/** 0 = Monday … 6 = Sunday for an ISO date. */
export function weekdayIndexMondayFirst(iso: string): number {
  const jsDay = new Date(toUTCMillis(iso)).getUTCDay(); // 0 = Sunday
  return jsDay === 0 ? 6 : jsDay - 1;
}

/** Monday (ISO) of the week containing the given ISO date. */
export function mondayOfWeekISO(iso: string): string {
  if (!isISODate(iso)) return iso;
  return addDaysISO(iso, -weekdayIndexMondayFirst(iso));
}

/** Seven ISO dates, Monday through Sunday, for the week containing anchor. */
export function weekDaysISO(anchorISO: string): string[] {
  const monday = mondayOfWeekISO(anchorISO);
  return Array.from({ length: 7 }, (_, i) => addDaysISO(monday, i));
}

export interface DayLabel {
  weekday: string;
  dayNum: string;
  month: string;
  iso: string;
}

export function formatDayLabel(iso: string, language: 'fr' | 'en' = 'fr'): DayLabel {
  const idx = weekdayIndexMondayFirst(iso);
  const [, m, d] = iso.split('-').map((x) => parseInt(x, 10));
  return {
    weekday: (language === 'fr' ? FR_WEEKDAYS : EN_WEEKDAYS)[idx],
    dayNum: String(d),
    month: (language === 'fr' ? FR_MONTHS : EN_MONTHS)[m - 1],
    iso,
  };
}

/** "12 – 18 oct. 2026" style range label for a Mon..Sun week. */
export function weekRangeLabel(week: string[], language: 'fr' | 'en' = 'fr'): string {
  if (week.length !== 7) return '';
  const first = formatDayLabel(week[0], language);
  const last = formatDayLabel(week[6], language);
  const year = week[6].slice(0, 4);
  const sameMonth = week[0].slice(0, 7) === week[6].slice(0, 7);
  return sameMonth
    ? `${first.dayNum} – ${last.dayNum} ${last.month} ${year}`
    : `${first.dayNum} ${first.month} – ${last.dayNum} ${last.month} ${year}`;
}

/**
 * Initial week anchor: this week when today falls inside the session range,
 * otherwise the week containing the session start (past) or end (future).
 * Falls back to this week when session dates are missing/invalid.
 */
export function clampAnchorToSession(
  todayISO: string,
  startISO: string,
  endISO: string
): string {
  const today = isISODate(todayISO) ? todayISO : '';
  const start = isISODate(startISO) ? startISO : '';
  const end = isISODate(endISO) ? endISO : '';
  if (!today) return mondayOfWeekISO(new Date().toISOString().slice(0, 10));
  if (start && today < start) return mondayOfWeekISO(start);
  if (end && today > end) return mondayOfWeekISO(end);
  return mondayOfWeekISO(today);
}

/** Groups lessons by exact ISO date for the visible week. */
export function bucketLessonsByDate<T extends { date?: string }>(
  lessons: T[],
  week: string[]
): Map<string, T[]> {
  const inWeek = new Set(week);
  const map = new Map<string, T[]>();
  for (const iso of week) map.set(iso, []);
  for (const lesson of lessons) {
    if (lesson.date && inWeek.has(lesson.date)) {
      map.get(lesson.date)!.push(lesson);
    }
  }
  return map;
}
