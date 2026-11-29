/**
 * @file dateText.ts
 * Pure, client-safe date extraction from free text. Shared by the server
 * treatment engine, AI context builder, and import pipeline so every layer
 * interprets student dates identically using the Africa/Algiers timezone.
 * Never throws and never invents a date: unparseable or impossible dates are
 * rejected honestly while the original raw student text stays preserved.
 */
import { getTodayInAlgiers } from './sessionService.ts';

const FRENCH_MONTHS: Record<string, string> = {
  janvier: '01', janv: '01', jan: '01',
  fevrier: '02', fevr: '02', fev: '02',
  mars: '03', mar: '03',
  avril: '04', avr: '04',
  mai: '05',
  juin: '06', jun: '06',
  juillet: '07', juil: '07',
  aout: '08', aou: '08',
  septembre: '09', sept: '09', sep: '09',
  octobre: '10', oct: '10',
  novembre: '11', nov: '11',
  decembre: '12', dec: '12',
};

export interface AlgiersDateParts {
  todayISO: string;
  year: number;
  month: number; // 1-12
  day: number;   // 1-31
}

/**
 * Dynamically determines the current calendar date (year, month, day) in
 * Algeria timezone (Africa/Algiers, GMT+1). Never hardcodes a month or year.
 */
export function getAlgiersCurrentDateParts(referenceDate: Date = new Date()): AlgiersDateParts {
  const todayISO = getTodayInAlgiers(referenceDate);
  const [y, m, d] = todayISO.split('-').map((n) => parseInt(n, 10));
  return {
    todayISO,
    year: y,
    month: m,
    day: d,
  };
}

export interface ExtractDatesOptions {
  /** Override fallback year when omitted in source text (defaults to current Algiers year). */
  defaultYear?: number;
  /** Override fallback month 1-12 when omitted in source text (defaults to current Algiers month). */
  defaultMonth?: number;
  /**
   * When true, standalone day numbers (e.g. "29", "5") without "le" are parsed
   * as days in the current Algiers month/year. Enable ONLY for dedicated date
   * fields (missedDate / missedDateRaw), NEVER for lesson titles or free text
   * where "Leçon 5" or "19:00" appears.
   */
  allowBareDay?: boolean;
  /** Optional clock override for deterministic tests across month/year boundaries. */
  referenceDate?: Date;
}

export interface DateExtractionAnalysis {
  validDates: string[];
  rejectedCount: number;
}

function isValidCalendarParts(yyyy: number, mm: number, dd: number): boolean {
  if (!Number.isInteger(yyyy) || !Number.isInteger(mm) || !Number.isInteger(dd)) return false;
  if (yyyy < 2000 || yyyy > 2099 || mm < 1 || mm > 12 || dd < 1 || dd > 31) return false;
  const d = new Date(Date.UTC(yyyy, mm - 1, dd));
  return (
    d.getUTCFullYear() === yyyy &&
    d.getUTCMonth() === mm - 1 &&
    d.getUTCDate() === dd
  );
}

/**
 * Internal core that extracts valid ISO dates in source order and counts
 * impossible calendar dates (such as "31 février" or "31/04/2026") without
 * allowing lower-priority day-only rules to reinterpret consumed spans.
 */
export function analyzeMentionedDates(
  text: string,
  options?: number | ExtractDatesOptions
): DateExtractionAnalysis {
  const opts: ExtractDatesOptions =
    typeof options === 'number' ? { defaultYear: options } : options || {};
  const algiers = getAlgiersCurrentDateParts(opts.referenceDate);
  const yearFallback = opts.defaultYear || algiers.year;
  const monthFallback = opts.defaultMonth || algiers.month;
  const mmFallbackStr = String(monthFallback).padStart(2, '0');

  const ascii = String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');

  const claimed: Array<[number, number]> = [];
  const matches: Array<{ index: number; iso: string }> = [];
  let rejectedCount = 0;

  const overlapsClaimed = (start: number, end: number) =>
    claimed.some(([cs, ce]) => start < ce && end > cs);

  const recordCandidate = (
    start: number,
    end: number,
    yyyy: number,
    mm: number,
    dd: number
  ) => {
    claimed.push([start, end]);
    if (isValidCalendarParts(yyyy, mm, dd)) {
      const iso = `${String(yyyy).padStart(4, '0')}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
      matches.push({ index: start, iso });
    } else {
      rejectedCount += 1;
    }
  };

  // 1. ISO YYYY-MM-DD
  for (const m of ascii.matchAll(/\b(20\d{2})-(\d{2})-(\d{2})\b/g)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    if (overlapsClaimed(start, end)) continue;
    recordCandidate(start, end, parseInt(m[1], 10), parseInt(m[2], 10), parseInt(m[3], 10));
  }

  // 2. Full French numeric dates: DD/MM/YYYY, DD-MM-YYYY, DD.MM.YYYY
  for (const m of ascii.matchAll(/(?<![a-z0-9])(\d{1,2})[\/.-](\d{1,2})[\/.-](20\d{2})(?![a-z0-9])/g)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    if (overlapsClaimed(start, end)) continue;
    recordCandidate(start, end, parseInt(m[3], 10), parseInt(m[2], 10), parseInt(m[1], 10));
  }

  // 2b. Compact numeric with 2-digit year: DD/MM/YY or DD-MM-YY
  for (const m of ascii.matchAll(/(?<![a-z0-9:\/.-])(\d{1,2})[\/-](\d{1,2})[\/-](\d{2})(?![a-z0-9:\/.-])/g)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    if (overlapsClaimed(start, end)) continue;
    recordCandidate(start, end, 2000 + parseInt(m[3], 10), parseInt(m[2], 10), parseInt(m[1], 10));
  }

  // 3. French named month dates: "6 octobre 2026", "1er decembre", "12 sept"
  const monthAlt = Object.keys(FRENCH_MONTHS).join('|');
  const namedMonthRe = new RegExp(
    `\\b(\\d{1,2})(?:\\s*(?:er|eme|e))?\\s+(${monthAlt})\\b\\.?` +
      `(?:\\s*(?:de|du|en|,)?\\s*(20\\d{2}))?`,
    'g'
  );
  for (const m of ascii.matchAll(namedMonthRe)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    if (overlapsClaimed(start, end)) continue;
    const mm = parseInt(FRENCH_MONTHS[m[2]], 10);
    const yyyy = m[3] ? parseInt(m[3], 10) : yearFallback;
    recordCandidate(start, end, yyyy, mm, parseInt(m[1], 10));
  }

  // 4. Short numeric dates without year: DD/MM, DD-MM, DD.MM (never A1.2 or 18:00)
  for (const m of ascii.matchAll(/(?<![a-z0-9:\/.-])(\d{1,2})[\/.-](\d{1,2})(?![a-z0-9:\/.-])/g)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    if (overlapsClaimed(start, end)) continue;
    recordCandidate(start, end, yearFallback, parseInt(m[2], 10), parseInt(m[1], 10));
  }

  // 5. French date-cued day-only expressions ("le 29", "cours le 29", "du 12",
  //    "au 5", "ce 29", "le 1er", "29 du mois", "29 de ce mois").
  const dateCueRe = new RegExp(
    `(?:^|[\\s,;:(/'"])(?:le|du|au|ce)[ \\t]+(\\d{1,2})(?:[ \\t]*(?:er))?(?![a-z0-9:]|[ \\t]*(?:h\\b|%|€|\\$|ans?\\b|mois\\b|semaines?\\b|jours?\\b|heures?\\b|minutes?\\b|sec\\b|groupes?\\b|niveaux?\\b|lecons?\\b|lektions?\\b|${monthAlt}\\b)|[\\/.-]\\d)`,
    'g'
  );
  for (const m of ascii.matchAll(dateCueRe)) {
    const fullStart = m.index ?? 0;
    const digitOffset = m[0].lastIndexOf(m[1]);
    const digitStart = fullStart + Math.max(0, digitOffset);
    const digitEnd = digitStart + m[1].length;
    if (overlapsClaimed(digitStart, digitEnd)) continue;
    recordCandidate(
      digitStart,
      digitEnd,
      yearFallback,
      parseInt(mmFallbackStr, 10),
      parseInt(m[1], 10)
    );
  }

  for (const m of ascii.matchAll(/\b(\d{1,2})(?:\s*(?:er))?\s+(?:du\s+mois|de\s+ce\s+mois|ce\s+mois(?:-ci)?)\b/g)) {
    const start = m.index ?? 0;
    const digitEnd = start + m[1].length;
    if (overlapsClaimed(start, digitEnd)) continue;
    recordCandidate(
      start,
      digitEnd,
      yearFallback,
      parseInt(mmFallbackStr, 10),
      parseInt(m[1], 10)
    );
  }

  // 6. Bare day numbers ("29", "5", "12") in dedicated date fields only.
  if (opts.allowBareDay) {
    for (const m of ascii.matchAll(/(?<![a-z0-9:\/.-])(\d{1,2})(?:[ \t]*(?:er))?(?![a-z0-9:]|[ \t]*h\b|[\/.-]\d)/g)) {
      const start = m.index ?? 0;
      const end = start + m[0].length;
      if (overlapsClaimed(start, end)) continue;
      recordCandidate(
        start,
        end,
        yearFallback,
        parseInt(mmFallbackStr, 10),
        parseInt(m[1], 10)
      );
    }
  }

  matches.sort((a, b) => a.index - b.index);
  const validDates: string[] = [];
  for (const item of matches) {
    if (!validDates.includes(item.iso)) {
      validDates.push(item.iso);
    }
  }
  return { validDates, rejectedCount };
}

/**
 * Extracts every calendar date mentioned in text (ISO, French numeric with or
 * without year, French month names, date-cued day-only forms like "le 29" /
 * "cours le 29", and bare day numbers when `allowBareDay` is enabled).
 * Missing month/year default dynamically to the current month and year in
 * Africa/Algiers. Duplicates are removed, source order preserved.
 */
export function extractMentionedDates(
  text: string,
  options?: number | ExtractDatesOptions
): string[] {
  return analyzeMentionedDates(text, options).validDates;
}

/**
 * Returns true when the text explicitly attempted a calendar date (e.g.
 * "31 février", "31/04/2026", "le 32") that fails real calendar validation
 * and yielded zero valid dates.
 */
export function hasInvalidCalendarDateMention(
  text: string,
  options?: number | ExtractDatesOptions
): boolean {
  const res = analyzeMentionedDates(text, options);
  return res.validDates.length === 0 && res.rejectedCount > 0;
}

export interface MissedDateFields {
  /** First parseable date (YYYY-MM-DD), else the raw text, else ''. */
  missedDate: string;
  /** Every parseable date, in source order. */
  missedDates: string[];
  /** Source text verbatim (trimmed); never truncated or replaced. */
  missedDateRaw: string;
}

/**
 * Resolves the missed-date fields from a dedicated date source cell. Bare day
 * numbers ("29", "5") and French expressions ("le 29") resolve to the
 * current month/year in Africa/Algiers while keeping `missedDateRaw` verbatim.
 * Invalid or empty inputs never fabricate a fallback date.
 */
export function resolveMissedDateFields(
  raw: string,
  options?: number | ExtractDatesOptions
): MissedDateFields {
  const missedDateRaw = String(raw || '').trim();
  const opts: ExtractDatesOptions =
    typeof options === 'number'
      ? { defaultYear: options, allowBareDay: true }
      : { allowBareDay: true, ...(options || {}) };
  const missedDates = extractMentionedDates(missedDateRaw, opts);
  return {
    missedDate: missedDates[0] || missedDateRaw,
    missedDates,
    missedDateRaw,
  };
}

