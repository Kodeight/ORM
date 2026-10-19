/**
 * @file dateText.ts
 * Pure, client-safe date extraction from free text. Shared by the server
 * treatment engine and the import pipeline so both interpret a source date
 * identically. Never throws and never invents a date: unparseable text is
 * returned verbatim by the callers, not replaced with "today".
 */

const FRENCH_MONTHS: Record<string, string> = {
  janvier: '01', jan: '01',
  fevrier: '02', fev: '02',
  mars: '03', mar: '03',
  avril: '04', avr: '04',
  mai: '05',
  juin: '06', jun: '06',
  juillet: '07', jul: '07',
  aout: '08', aou: '08',
  septembre: '09', sept: '09', sep: '09',
  octobre: '10', oct: '10',
  novembre: '11', nov: '11',
  decembre: '12', dec: '12',
};

/**
 * Extracts every calendar date mentioned in free text (ISO, French
 * DD/MM/YYYY, and French month names like "6 octobre 2026" — accents,
 * case, and filler words tolerated). Years default to `defaultYear` (or the
 * current year) when omitted. Duplicates are removed, order preserved.
 */
export function extractMentionedDates(text: string, defaultYear?: number): string[] {
  const found: string[] = [];
  const yearFallback = defaultYear || new Date().getFullYear();
  const push = (iso: string) => {
    const parts = /^(20\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.exec(iso);
    if (!parts || found.includes(iso)) return;
    const d = new Date(Date.UTC(parseInt(parts[1], 10), parseInt(parts[2], 10) - 1, parseInt(parts[3], 10)));
    if (
      d.getUTCFullYear() === parseInt(parts[1], 10) &&
      d.getUTCMonth() === parseInt(parts[2], 10) - 1 &&
      d.getUTCDate() === parseInt(parts[3], 10)
    ) {
      found.push(iso);
    }
  };
  const src = String(text || '');
  for (const m of src.matchAll(/\b(20\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])\b/g)) push(m[0]);
  for (const m of src.matchAll(/\b(0[1-9]|[12]\d|3[01])[\/.](0[1-9]|1[0-2])[\/.](20\d{2})\b/g)) {
    push(`${m[3]}-${m[2]}-${m[1]}`);
  }
  const ascii = src
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  const monthAlt = Object.keys(FRENCH_MONTHS).join('|');
  const re = new RegExp(`\\b(0?[1-9]|[12]\\d|3[01])\\s*(?:er)?\\s+(${monthAlt})\\b(?:\\s+(20\\d{2}))?`, 'g');
  for (const m of ascii.matchAll(re)) {
    const mm = FRENCH_MONTHS[m[2]];
    const yyyy = m[3] || String(yearFallback);
    push(`${yyyy}-${mm}-${m[1].padStart(2, '0')}`);
  }
  return found;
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
 * Resolves the missed-date fields from a source cell. Multiple dates are
 * preserved as a list; the raw text is always kept for display. An empty
 * source yields empty fields — no date is ever fabricated.
 */
export function resolveMissedDateFields(raw: string, defaultYear?: number): MissedDateFields {
  const missedDateRaw = String(raw || '').trim();
  const missedDates = extractMentionedDates(missedDateRaw, defaultYear);
  return {
    missedDate: missedDates[0] || missedDateRaw,
    missedDates,
    missedDateRaw,
  };
}
