/**
 * @file treatmentRoutes.ts
 * Server-only Express router for the real request-treatment workflow.
 * Mounted by both server.ts (local dev) and api/index.ts (Vercel).
 *
 * - POST /api/treatment/recommend — loads the original submission, resolves
 *   the session + Planning candidates via the scheduling engine, asks Gemini
 *   (best-effort, advisory) to interpret the student's stated preference,
 *   then ranks VALID engine candidates with explicit-preference priority and
 *   proximity fallback. Never invents sessions. AI failure never blocks the
 *   engine ranking — it is reported honestly via `aiUnavailable`.
 * - POST /api/treatment/confirm — idempotent, revalidates capacity/conflicts
 *   at commit time, persists the decision + slot booking atomically through
 *   the transactional data store.
 * - POST /api/treatment/bulk — per-request sequential confirmation so one
 *   failure never wipes out sibling successes; partial results reported.
 *
 * Group handling (Phase 4): the original submitted group text is always
 * preserved and returned verbatim. Matching is internal/advisory only and is
 * never required to open or treat a request.
 */

import express from 'express';
import { AppDataPayload, getAppDataAsync, saveAppDataAsync } from './dataStore.ts';
import {
  DEFAULT_SCHEDULING_CONFIG,
  evaluateCandidateSlots,
} from '../services/schedulingEngine.ts';
import { computeRequestSourceHash } from '../services/aiAnalysisUtils.ts';
import {
  distinctGroups,
  extractCefrLevel,
  extractExplicitLessonNumber,
  formatGroupWithLevel,
  isSameStudent,
  levelsCompatible,
  parseLessonQuery,
  resolveGroupAgainstPlanning,
} from '../services/planningManage.ts';
import { getTodayInAlgiers } from '../services/sessionService.ts';
import { treatmentBulkLimit, treatmentLimit } from './rateLimit.ts';
import {
  MakeUpRequest,
  MakeUpSlot,
  RequestAIAnalysis,
} from '../types/index.ts';

if (typeof window !== 'undefined') {
  throw new Error('FATAL: src/server/treatmentRoutes.ts is server-only and must never be loaded in browser bundles.');
}

// ---------------------------------------------------------------------------
// Student-preference extraction (pure, testable)
// ---------------------------------------------------------------------------

import { analyzeMissedDateSegments, extractMentionedDates, hasInvalidCalendarDateMention, hasUncertainDateLanguage } from '../services/dateText.ts';
export { extractMentionedDates };

/** An explicit date the student asked for, as YYYY-MM-DD, or null. */
export function parseStudentPreferredDate(
  req: Pick<MakeUpRequest, 'missedDate' | 'reason' | 'missedLessonTitle'> & { missedDateRaw?: string },
  referenceDate?: Date
): string | null {
  const dedicatedDates = [req.missedDateRaw || '', req.missedDate || ''];
  for (const field of dedicatedDates) {
    const found = extractMentionedDates(field, { allowBareDay: true, referenceDate });
    if (found.length > 0) return found[0];
  }
  const freeText = [req.reason || '', req.missedLessonTitle || ''];
  for (const hay of freeText) {
    const found = extractMentionedDates(hay, { allowBareDay: false, referenceDate });
    if (found.length > 0) return found[0];
  }
  return null;
}

export interface ResolvedMissedLesson {
  found: boolean;
  date?: string;
  dayName?: string;
  startTime?: string;
  endTime?: string;
  groupName?: string;
  teacherName?: string;
  lessonTitle?: string;
  lessonNumber?: number;
  searchedDates?: string[];
  reason?: string;
  invalidDate?: boolean;
  lessons?: Array<{
    date?: string;
    dayName?: string;
    startTime?: string;
    endTime?: string;
    groupName?: string;
    teacherName?: string;
    lessonTitle?: string;
    lessonNumber?: number;
  }>;
}

export function resolveEffectiveLevel(
  req: Partial<Pick<MakeUpRequest, 'level' | 'submittedGroup' | 'regularGroupId'>>
): string {
  const extracted = extractCefrLevel(req.level, req.submittedGroup || req.regularGroupId);
  if (extracted) return extracted;
  const raw = (req.level || '').trim();
  if (/^c[12](?:\.\d+)?(?:\b|$)/i.test(raw)) return '';
  return raw;
}

/**
 * Locates the actual missed lesson in real Planning records (Step 3).
 * Searches the resolved groups first, then all same-level groups when the
 * group is unresolved. Never invents or overwrites an explicit lesson
 * requested by the student: reports found/ambiguous/missing/invalid
 * honestly with the searched dates preserved.
 */
export function resolveMissedLesson(
  req: Pick<MakeUpRequest, 'missedDate' | 'missedLessonTitle' | 'level'> & {
    missedDateRaw?: string;
    missedDates?: string[];
    missedLessonNumber?: number;
    missedLessonFromDate?: boolean;
    submittedGroup?: string;
    regularGroupId?: string;
  },
  timetableScoped: Array<{ date?: string; dayName: string; startTime: string; endTime: string; groupName: string; level: string; teacherName: string; lessonTitle?: string; lessonNumber?: number }>,
  resolvedGroups: string[],
  referenceDate?: Date,
  session?: { startDate?: string; endDate?: string }
): ResolvedMissedLesson {
  // Dedicated date inputs (raw text, missedDate, missedDates) accept bare day
  // numbers ("29", "5") and "le 29" using dynamic Africa/Algiers month/year;
  // lesson titles only accept explicit or date-cued forms (so "Leçon 5" never
  // turns into day 5).
  const dedicatedRaw = [req.missedDateRaw || '', req.missedDate || ''].filter(Boolean).join(' ').trim();
  const segs = analyzeMissedDateSegments(dedicatedRaw, { allowBareDay: true, referenceDate });
  const fromDedicated: string[] = [];
  for (const seg of segs) {
    for (const d of seg.validatedDates) {
      if (!fromDedicated.includes(d)) fromDedicated.push(d);
    }
  }
  for (const d of req.missedDates || []) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(d) && !fromDedicated.includes(d)) {
      fromDedicated.push(d);
    }
  }
  const fromTitle = extractMentionedDates(req.missedLessonTitle || '', { allowBareDay: false, referenceDate });
  let dates: string[] = [];
  for (const d of [...fromDedicated, ...fromTitle]) {
    if (!dates.includes(d)) dates.push(d);
  }
  const resolveSessionBestYm = (): string => {
    if (!session) return '';
    const ymCounts = new Map<string, number>();
    for (const l of timetableScoped) {
      if (l.date && /^\d{4}-\d{2}-\d{2}$/.test(l.date)) {
        const ym = l.date.slice(0, 7);
        ymCounts.set(ym, (ymCounts.get(ym) || 0) + 1);
      }
    }
    let bestYm = '';
    let bestN = 0;
    for (const [ym, n] of ymCounts.entries()) {
      if (n > bestN) {
        bestN = n;
        bestYm = ym;
      }
    }
    if (!bestYm && session.endDate && /^\d{4}-\d{2}-\d{2}$/.test(session.endDate)) {
      bestYm = session.endDate.slice(0, 7);
    }
    return /^\d{4}-\d{2}$/.test(bestYm) ? bestYm : '';
  };

  const asciiDed = dedicatedRaw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  const hasExplicitMonthOrYear =
    /\b(?:janvier|janv|jan|fevrier|fevr|fev|mars|mar|avril|avr|mai|juin|jun|juillet|juil|aout|aou|septembre|sept|sep|octobre|oct|novembre|nov|decembre|dec)\b|\d{1,2}[\/.-]\d{1,2}|\b20\d{2}\b/.test(
      asciiDed
    );

  if (dates.length === 0 && session && !hasExplicitMonthOrYear && !hasUncertainDateLanguage(dedicatedRaw)) {
    const bestYm = resolveSessionBestYm();
    if (bestYm) {
      const altSegs = analyzeMissedDateSegments(dedicatedRaw, {
        allowBareDay: true,
        defaultYear: parseInt(bestYm.slice(0, 4), 10),
        defaultMonth: parseInt(bestYm.slice(5, 7), 10),
        referenceDate,
      });
      const altDates = altSegs.flatMap((s) => s.validatedDates);
      if (altDates.length > 0) {
        dates = [...new Set(altDates)];
      }
    }
  }

  if (dates.length === 0) {
    const invalidDate =
      hasInvalidCalendarDateMention(dedicatedRaw, { allowBareDay: true, referenceDate }) ||
      hasInvalidCalendarDateMention(req.missedLessonTitle || '', { allowBareDay: false, referenceDate });
    if (invalidDate) {
      return {
        found: false,
        reason: 'NO_PARSEABLE_DATE',
        invalidDate: true,
        searchedDates: [],
      };
    }
    // Lesson name without a date: identify the occurrence directly from the
    // student's original-group Planning records (by lesson identity). A single
    // occurrence resolves; several distinct occurrences stay ambiguous for the
    // administrator to review. Never fabricate a date.
    const byName = resolveLessonOccurrenceByName(req, timetableScoped, resolvedGroups);
    if (byName) return byName;
    return {
      found: false,
      reason: 'NO_PARSEABLE_DATE',
      searchedDates: [],
    };
  }
  const effectiveLevel = resolveEffectiveLevel(req);
  const reqForLookup = { ...req, level: effectiveLevel };
  let inScope = timetableScoped.filter((l) => l.date && dates.includes(l.date!) && levelsCompatible(l.level, effectiveLevel));

  // Session-month fallback for bare day numbers submitted before a new session starts (e.g. "le 3" in DEC26 on Nov 30).
  if (inScope.length === 0 && session && !hasExplicitMonthOrYear) {
    const bestYm = resolveSessionBestYm();
    if (bestYm) {
      const altDedicated = extractMentionedDates(dedicatedRaw, {
        allowBareDay: true,
        defaultYear: parseInt(bestYm.slice(0, 4), 10),
        defaultMonth: parseInt(bestYm.slice(5, 7), 10),
        referenceDate,
      });
      const altInScope = timetableScoped.filter(
        (l) => l.date && altDedicated.includes(l.date!) && levelsCompatible(l.level, effectiveLevel)
      );
      if (altInScope.length > 0) {
        dates = altDedicated;
        inScope = altInScope;
      }
    }
  }

  if (inScope.length === 0) {
    return { found: false, reason: 'NO_LESSON_ON_DATE', searchedDates: dates };
  }
  const inGroup = resolvedGroups.length > 0
    ? inScope.filter((l) => resolvedGroups.some((g) => g.toLowerCase() === (l.groupName || '').toLowerCase()))
    : inScope;
  const scopedPool = resolvedGroups.length > 0 ? inGroup : inScope;
  const titleText = (req.missedLessonTitle || '').trim();
  const parsedTitleQuery = !req.missedLessonFromDate && titleText ? parseLessonQuery(titleText) : null;
  const parsedTitleNum = !req.missedLessonFromDate && titleText ? extractExplicitLessonNumber(titleText) : 0;
  const titleIsDateOnly =
    Boolean(titleText) &&
    !parsedTitleQuery?.isLessonQuery &&
    parsedTitleNum === 0 &&
    extractMentionedDates(titleText, { allowBareDay: true, referenceDate }).length > 0;
  const hasExplicitLesson =
    !req.missedLessonFromDate &&
    !titleIsDateOnly &&
    (Boolean(parsedTitleQuery?.isLessonQuery) ||
      parsedTitleNum > 0 ||
      (!titleText && typeof req.missedLessonNumber === 'number' && req.missedLessonNumber > 0) ||
      (Boolean(titleText) && !isGenericLessonTitle(titleText)));
  const explicitIdentity = hasExplicitLesson
    ? lessonIdentity(parsedTitleNum > 0 ? parsedTitleNum : req.missedLessonNumber, titleText)
    : null;
  const pool = explicitIdentity
    ? scopedPool.filter((l) =>
        lessonIdentitiesMatch(
          lessonIdentity(typeof (l as { lessonNumber?: unknown }).lessonNumber === 'number' ? (l as { lessonNumber: number }).lessonNumber : undefined, l.lessonTitle || ''),
          explicitIdentity
        )
      )
    : scopedPool;
  if (pool.length >= 1) {
    const primary = pool[0];
    return {
      found: true,
      date: primary.date,
      dayName: primary.dayName,
      startTime: primary.startTime,
      endTime: primary.endTime,
      groupName: primary.groupName,
      teacherName: primary.teacherName,
      lessonTitle: primary.lessonTitle,
      lessonNumber: typeof (primary as { lessonNumber?: unknown }).lessonNumber === 'number' ? (primary as { lessonNumber: number }).lessonNumber : undefined,
      searchedDates: dates,
      lessons: pool.map((l) => ({
        date: l.date || '',
        dayName: l.dayName,
        startTime: l.startTime,
        endTime: l.endTime,
        groupName: l.groupName,
        teacherName: l.teacherName,
        lessonTitle: l.lessonTitle,
        lessonNumber: typeof (l as { lessonNumber?: unknown }).lessonNumber === 'number' ? (l as { lessonNumber: number }).lessonNumber : undefined,
      })),
    };
  }
  if (explicitIdentity && scopedPool.length > 0) {
    // Student requested a specific lesson (e.g. Lektion 7) that differs from the lesson scheduled on that date (e.g. Lektion 6).
    // Never overwrite the student's requested lesson with the unrelated lesson on that date.
    return { found: false, reason: 'NO_LESSON_ON_DATE', searchedDates: dates };
  }
  if (!reqForLookup.missedLessonFromDate && reqForLookup.missedLessonTitle) {
    const byName = resolveLessonOccurrenceByName(reqForLookup, timetableScoped, resolvedGroups);
    if (byName) return byName;
  }
  return { found: false, reason: 'NO_LESSON_ON_DATE', searchedDates: dates };
}

/**
 * Lesson-name-without-date resolution (Step 3 fallback). Uses the submitted
 * lesson name/number and the student's original group to locate the matching
 * Planning occurrence(s). Returns null when the lesson identity is unusable
 * (generic or absent) so the caller can report NO_PARSEABLE_DATE. Distinct
 * occurrences that cannot be ordered stay AMBIGUOUS_LESSON — never fabricated.
 */
function resolveLessonOccurrenceByName(
  req: Pick<MakeUpRequest, 'missedLessonTitle' | 'level'> & { missedLessonNumber?: number },
  timetableScoped: Array<{ date?: string; dayName: string; startTime: string; endTime: string; groupName: string; level: string; teacherName: string; lessonTitle?: string; lessonNumber?: number }>,
  resolvedGroups: string[]
): ResolvedMissedLesson | null {
  const identity = lessonIdentity(req.missedLessonNumber, req.missedLessonTitle || '');
  if (!identity) return null;
  const levelScoped = timetableScoped.filter((l) => levelsCompatible(l.level, req.level));
  const pool = resolvedGroups.length > 0
    ? levelScoped.filter((l) => resolvedGroups.some((g) => g.toLowerCase() === (l.groupName || '').toLowerCase()))
    : levelScoped;
  const matches = pool.filter((l) => lessonIdentitiesMatch(lessonIdentity(l.lessonNumber, l.lessonTitle || ''), identity));
  if (matches.length === 0) return null;
  const distinctDates = Array.from(new Set(matches.map((m) => m.date).filter((d): d is string => Boolean(d))));
  if (distinctDates.length > 1) {
    return { found: false, reason: 'AMBIGUOUS_LESSON', searchedDates: distinctDates };
  }
  const l = matches.find((m) => m.date) || matches[0];
  return {
    found: true,
    date: l.date,
    dayName: l.dayName,
    startTime: l.startTime,
    endTime: l.endTime,
    groupName: l.groupName,
    teacherName: l.teacherName,
    lessonTitle: l.lessonTitle,
    lessonNumber: typeof l.lessonNumber === 'number' ? l.lessonNumber : undefined,
    searchedDates: distinctDates,
  };
}

export interface ResolvedSchedule {
  /** Real schedule text, or '' when genuinely undeterminable. */
  value: string;
  source: 'submitted' | 'planning' | 'unknown';
  explanation?: string;
}

/**
 * Resolves the student's regular schedule: submitted value first, else
 * derived from real Planning weekday/time patterns for the resolved group.
 * Unknown schedules are reported (never 'Non vérifié' as a blocker) and the
 * workflow continues with alternative search.
 */
export function resolveRegularSchedule(
  req: Pick<MakeUpRequest, 'regularSchedule'>,
  timetableScoped: Array<{ dayName: string; startTime: string; endTime: string; groupName: string }>,
  resolvedGroups: string[]
): ResolvedSchedule {
  const submitted = (req.regularSchedule || '').trim();
  if (submitted) return { value: submitted, source: 'submitted' };
  const scoped = resolvedGroups.length > 0
    ? timetableScoped.filter((l) => resolvedGroups.some((g) => g.toLowerCase() === (l.groupName || '').toLowerCase()))
    : [];
  const patterns = [...new Set(
    scoped
      .filter((l) => l.dayName && l.startTime)
      .map((l) => `${l.dayName} ${l.startTime}${l.endTime ? ` - ${l.endTime}` : ''}`)
  )].slice(0, 4);
  if (patterns.length > 0) {
    return { value: patterns.join(' · '), source: 'planning' };
  }
  return {
    value: '',
    source: 'unknown',
    explanation: 'SCHEDULE_UNKNOWN',
  };
}

/**
 * Extracts a "preferably on/after a date" constraint from free text, e.g.
 * "préférablement après le 15/10/2026", "à partir du 2026-10-20", "after
 * Oct 20". Returns ISO YYYY-MM-DD or null. Explicit exact-date preferences
 * (parseStudentPreferredDate) take precedence over this lower bound.
 */
export function parseStudentPreferredAfter(
  req: Pick<MakeUpRequest, 'missedDate' | 'reason' | 'missedLessonTitle'>,
  referenceDate?: Date
): string | null {
  const text = `${req.reason || ''}\n${req.missedLessonTitle || ''}\n${req.missedDate || ''}`;
  const lowered = text.toLowerCase();
  const markers = ['après le', 'apres le', 'à partir du', 'a partir du', 'partir du', 'after', 'starting', 'from'];
  const hasMarker = markers.some((m) => lowered.includes(m));
  if (!hasMarker) return null;
  // Only a date written right after the marker counts: an 80-char window
  // past the first marker. Unrelated dates elsewhere (e.g. the missed
  // lesson date) must not become a lower bound by accident.
  let idx = -1;
  for (const m of markers) {
    const i = lowered.indexOf(m);
    if (i !== -1 && (idx === -1 || i < idx)) idx = i;
  }
  const dates = extractMentionedDates(text.slice(idx, idx + 80), { allowBareDay: false, referenceDate });
  return dates.length > 0 ? dates[0] : null;
}

export function isSameCalendarDay(dateA?: string | null, dateB?: string | null): boolean {
  const a = (dateA || '').slice(0, 10);
  const b = (dateB || '').slice(0, 10);
  return Boolean(a && b && /^\d{4}-\d{2}-\d{2}$/.test(a) && a === b);
}

export interface RankedCandidate {
  slotId: string;
  date: string;
  dayOfWeek: string;
  startTime: string;
  endTime: string;
  teacherName: string;
  groupLabel: string;
  level: string;
  score: number;
  eligible: boolean;
  isSameDay?: boolean;
  matchesPreference: boolean;
  /** Eligible slot on/after the student's "after date" lower bound. */
  satisfiesAfter: boolean;
  remainingCapacity?: number;
  explanation: string;
  rejectionReasons: string[];
  hasGroupConflict?: boolean;
  groupConflictDetail?: string;
}

/**
 * Ranks engine recommendations with the mandated decision priority:
 * 1. different-day eligible candidates always precede same-day candidates,
 * 2. eligible candidates matching an explicit student date preference first
 *    (by engine score), 3. then eligible candidates satisfying the
 *    "after date" lower bound, 4. then remaining eligible by engine score,
 * 5. same-day eligible candidates last among eligible, 6. own-group conflict
 *    candidates after eligible ones, 7. other ineligible last.
 */
export function rankCandidatesWithPreference(
  recs: Array<{
    slot: { id: string; date: string; dayOfWeek: string; startTime: string; endTime: string; teacherName: string; lessonTitle: string; level: string; maxCapacity?: number; bookedCount?: number };
    score: number;
    isEligible: boolean;
    explanation: string;
    rejectionReasons: string[];
    hasGroupConflict?: boolean;
    groupConflictDetail?: string;
  }>,
  preferredDate: string | null,
  preferredAfter: string | null = null,
  missedDate: string | null = null
): RankedCandidate[] {
  const mapped: RankedCandidate[] = recs.map((r) => {
    const isSameDay = Boolean(r.isEligible && isSameCalendarDay(r.slot.date, missedDate));
    const remainingCapacity =
      typeof r.slot.maxCapacity === 'number' && typeof r.slot.bookedCount === 'number'
        ? Math.max(0, r.slot.maxCapacity - r.slot.bookedCount)
        : undefined;
    return {
      slotId: r.slot.id,
      date: r.slot.date,
      dayOfWeek: r.slot.dayOfWeek,
      startTime: r.slot.startTime,
      endTime: r.slot.endTime,
      teacherName: r.slot.teacherName,
      groupLabel: r.slot.lessonTitle,
      level: r.slot.level,
      score: r.score,
      eligible: r.isEligible,
      isSameDay,
      matchesPreference: Boolean(!isSameDay && preferredDate && r.isEligible && r.slot.date === preferredDate),
      satisfiesAfter: Boolean(r.isEligible && preferredAfter && r.slot.date >= preferredAfter),
      remainingCapacity,
      explanation: r.explanation,
      rejectionReasons: r.rejectionReasons,
      hasGroupConflict: r.hasGroupConflict,
      groupConflictDetail: r.groupConflictDetail,
    };
  });
  return mapped.sort((a, b) => {
    if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
    if (!a.eligible) {
      if (Boolean(a.hasGroupConflict) !== Boolean(b.hasGroupConflict)) return a.hasGroupConflict ? -1 : 1;
      return a.date.localeCompare(b.date);
    }
    if (a.eligible && Boolean(a.isSameDay) !== Boolean(b.isSameDay)) return a.isSameDay ? 1 : -1;
    if (a.matchesPreference !== b.matchesPreference) return a.matchesPreference ? -1 : 1;
    if (a.satisfiesAfter !== b.satisfiesAfter) return a.satisfiesAfter ? -1 : 1;
    if (b.score !== a.score) return b.score - a.score;
    return a.date.localeCompare(b.date);
  });
}

/**
 * Builds the bounded authoritative Planning extract sent to Gemini so it
 * reasons about the student's actual group and real lessons (never
 * invented ones). Resolved-group lessons first, then same-level lessons,
 * chronological, capped. Pure.
 */
export function buildPlanningContext(
  timetableScoped: Array<{ date?: string; dayName: string; startTime: string; endTime: string; groupName: string; level: string; teacherName: string; lessonTitle?: string }>,
  resolvedGroups: string[],
  level: string,
  since: string | null,
  limit = 12
): string {
  const lowered = new Set(resolvedGroups.map((g) => g.toLowerCase()));
  const levelRows = timetableScoped.filter(
    (l) => l.date && (!since || l.date >= since) && levelsCompatible(l.level, level)
  );
  const own = levelRows.filter((l) => lowered.has((l.groupName || '').toLowerCase()));
  const pool = [...own, ...levelRows.filter((l) => !own.includes(l))]
    .sort((a, b) => (a.date || '').localeCompare(b.date || ''))
    .slice(0, limit);
  return pool
    .map((l) => `${l.date} | ${l.groupName} | ${l.dayName} ${l.startTime}${l.endTime ? `-${l.endTime}` : ''} | ${l.teacherName} | ${l.lessonTitle || ''}`)
    .join('\n')
    .slice(0, 2000);
}

/** Base level for same-level makeup search (`A1.1` and `A1.2` share `A1`, `B1D` shares `B1`). C1/C2 are excluded. */
export function baseLevel(level: string): string {
  const prepped = (level || '').trim().toLowerCase().replace(/([ab])\s+([12])/gi, '$1$2');
  const m = /(?:^|[^a-z])([ab][12])(?:\.\d+)?(?:[^0-9.]|$)/.exec(prepped);
  if (m) return m[1];
  const clean = prepped.replace(/\s+/g, '');
  const base = clean.split('.')[0];
  if (base === 'c1' || base === 'c2') return '';
  return base;
}

/**
 * Selects the authoritative lesson-identity source. Resolved Planning
 * occurrences win; otherwise the request's own fields — EXCEPT
 * date-derived labels (a date is not a lesson) and anything that is really
 * a group or level (never lesson content). Null only when truly unknown.
 */
export function missedIdentityForRequest(
  missed: { found: boolean; lessonNumber?: number; lessonTitle?: string },
  req: Pick<MakeUpRequest, 'missedLessonNumber' | 'missedLessonTitle' | 'missedLessonFromDate'>
): string | null {
  const resolvedTitle = missed.found ? missed.lessonTitle || '' : '';
  const requestTitle = !missed.found && !req.missedLessonFromDate ? req.missedLessonTitle || '' : '';
  const title = resolvedTitle || requestTitle;
  const fallbackNum =
    req.missedLessonNumber && req.missedLessonNumber > 0
      ? req.missedLessonNumber
      : !req.missedLessonFromDate
        ? extractExplicitLessonNumber(req.missedLessonTitle || '')
        : 0;
  if (!title) {
    const num = (missed.found ? missed.lessonNumber : fallbackNum) || undefined;
    return num ? lessonIdentity(num, '') : null;
  }
  return lessonIdentity(
    (missed.found ? missed.lessonNumber : fallbackNum) || undefined,
    title
  );
}

export interface LessonFilterItem {
  lessonTitle: string;
  lessonNumber?: number;
  eligible: boolean;
  explanation: string;
  rejectionReasons: string[];
}

/**
 * Shared lesson-identity gate (correctness before availability): keeps only
 * occurrences of the exact missed lesson. Applied to BOTH dedicated slots
 * and Planning lessons so individual and bulk treatment cannot diverge.
 * - Identity known: mismatches become honestly ineligible (never silently
 *   dropped — the reason names the required lesson).
 * - Identity unknown (`strict` pools = Planning): everything ineligible
 *   with a review reason instead of fabricated alternatives.
 * - Identity unknown (non-strict pools = admin-curated slots): unchanged.
 * Pure.
 */
export function applyLessonIdentityFilter<T extends LessonFilterItem>(
  items: T[],
  missedIdentity: string | null,
  missedLabel: string,
  strict: boolean
): T[] {
  if (!missedIdentity) {
    if (!strict) return items;
    return items.map((it) =>
      it.eligible
        ? {
            ...it,
            eligible: false,
            explanation: 'Leçon manquée non résolue — à vérifier avant toute proposition.',
            rejectionReasons: [...it.rejectionReasons, 'Leçon manquée non résolue.'],
          }
        : it
    );
  }
  return items.map((it) => {
    if (!it.eligible) return it;
    if (lessonIdentitiesMatch(lessonIdentity(it.lessonNumber, it.lessonTitle), missedIdentity)) return it;
    const reason = `Autre leçon (${it.lessonTitle?.trim() || 'sans titre'}) — rattrapage requis : ${missedLabel}.`;
    return { ...it, eligible: false, explanation: reason, rejectionReasons: [...it.rejectionReasons, reason] };
  });
}

export interface ProximityItem {
  date: string;
  teacherName: string;
  eligible: boolean;
  isSameDay?: boolean;
  matchesPreference: boolean;
  satisfiesAfter: boolean;
}

/**
 * Final ordering shared by both pools: correctness already enforced,
 * same-day slots (`date === missedDate`) ALWAYS ranked last among eligible
 * candidates (never recommended first), then explicit preference, after-bound,
 * proximity to the missed date, same-teacher tiebreak, date.
 * Pure, stable for ineligible items.
 */
export function orderByProximityToMissed<T extends ProximityItem>(
  items: T[],
  missedDate: string | null,
  missedTeacher: string | null
): T[] {
  const dist = (d: string): number => {
    if (!missedDate || !/^\d{4}-\d{2}-\d{2}$/.test(d)) return Number.MAX_SAFE_INTEGER;
    return Math.abs(Date.parse(`${d}T12:00:00Z`) - Date.parse(`${missedDate}T12:00:00Z`));
  };
  const sameDay = (item: T): boolean => Boolean(item.isSameDay || isSameCalendarDay(item.date, missedDate));
  const teacherHit = (t: string): number =>
    missedTeacher && t && t.toLowerCase() === missedTeacher.toLowerCase() ? 0 : 1;
  return [...items].sort((a, b) => {
    if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
    if (!a.eligible) return 0;
    const sa = sameDay(a);
    const sb = sameDay(b);
    if (sa !== sb) return sa ? 1 : -1;
    if (a.matchesPreference !== b.matchesPreference) return a.matchesPreference ? -1 : 1;
    if (a.satisfiesAfter !== b.satisfiesAfter) return a.satisfiesAfter ? -1 : 1;
    const dd = dist(a.date) - dist(b.date);
    if (dd !== 0) return dd;
    const th = teacherHit(a.teacherName) - teacherHit(b.teacherName);
    if (th !== 0) return th;
    return a.date.localeCompare(b.date);
  });
}

const LESSON_KIND_ALIASES: Array<[RegExp, string]> = [
  [/^(lektion|lecon|lesson|seance|l)$/, 'lesson'],
  [/^(revision|wiederholung|r)$/, 'revision'],
  [/^(kapitel|chapter|chapitre|k)$/, 'chapter'],
  [/^(test|examen|exam|prufung|t)$/, 'test'],
  [/^(einheit)$/, 'lesson'],
];

/**
 * Canonical lesson identity: the primary makeup-matching criterion.
 * Explicit structured numbers win (`lessonNumber` + kind word from the
 * title, defaulting to `lesson`); otherwise kind+number parsed from text
 * (`Lektion 4`, `L4`, `R1`, `Kapitel 3` — cross-language aliases unified);
 * otherwise the normalized title. `Lektion 2` and `Lektion 3` (or
 * `Lektion 4` vs `Revision 4`) never share an identity. Returns null only
 * when there is genuinely nothing to match on. Pure.
 */
/**
 * Generic placeholder titles carry no lesson identity: a level-derived slot
 * name (`Leçon de rattrapage B1`) or an import fallback (`Cours raté`) must
 * never match — or become — a real lesson. A level is not a lesson. A title
 * that names a real lesson after the generic prefix (`Rattrapage Lektion
 * 4`) keeps its identity.
 */
export function isGenericLessonTitle(lessonTitle: string): boolean {
  const norm = (lessonTitle || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (/^(cours rate|cours manque|seance ratee?)$/.test(norm)) return true;
  const m = /^(lecon\s+de\s+rattrapage|lecon\s+de\s+revision|rattrapage|make[\s-]?up)\b\s*(.*)$/.exec(norm);
  if (!m) return false;
  const rest = (m[2] || '').trim();
  if (!rest) return true;
  // A real lesson named after the prefix keeps its identity.
  return !/(lektion|lecon|lesson|revision|kapitel|chapter|chapitre|examen|exam|test|modul|module)\b[^\d]*(\d+)|\b([lrktm])\s?(\d+)\b/i.test(rest);
}

function extractModuleSpec(normTitle: string): string | null {
  const m =
    /(?:^|[\s\-–:/(,])(?:moduls?|modules?)\s*(\d+(?:\s*(?:[-–/&+,]|\bet\b)\s*\d+)*)\b|(?:^|[\s\-–:/(,])m\s*(\d+(?:\s*(?:[-–/&+,])\s*\d+)*)\b/i.exec(
      normTitle
    );
  if (!m) return null;
  const rawSpec = (m[1] || m[2] || '').trim();
  if (!rawSpec) return null;
  return rawSpec.replace(/\s*(?:[-–/&+,]|\bet\b)\s*/g, '-').replace(/\s+/g, '');
}

export function lessonIdentity(lessonNumber: number | undefined, lessonTitle: string): string | null {
  const title = (lessonTitle || '').trim();
  if (!title || isGenericLessonTitle(title)) return null;
  const num = typeof lessonNumber === 'number' && lessonNumber > 0 ? lessonNumber : null;
  const norm = title
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const kindMatch = /(lektion|lecon|lesson|seance|revision|wiederholung|kapitel|chapter|chapitre|examen|exam|prufung|test|aufgabe|einheit)\b|\b([lrkt])\s?(\d+)\b/i.exec(norm);
  let kind: string | null = null;
  let parsedNum: number | null = null;
  if (kindMatch) {
    if (kindMatch[1]) {
      const w = kindMatch[1].toLowerCase();
      for (const [re, canon] of LESSON_KIND_ALIASES) {
        if (re.test(w)) {
          kind = canon;
          break;
        }
      }
      if (!kind && /aufgabe/.test(w)) kind = 'task';
      if (!kind) kind = w;
      const after = norm.slice((kindMatch.index || 0) + kindMatch[0].length);
      const nm = /(\d+)/.exec(after);
      if (nm) parsedNum = parseInt(nm[1], 10);
    } else if (kindMatch[2] && kindMatch[3]) {
      const letter = kindMatch[2].toLowerCase();
      for (const [re, canon] of LESSON_KIND_ALIASES) {
        if (re.test(letter)) {
          kind = canon;
          break;
        }
      }
      parsedNum = parseInt(kindMatch[3], 10);
    }
  }
  const modSpec = extractModuleSpec(norm);
  if (!kindMatch && modSpec) {
    return `modul:${modSpec}`;
  }
  const finalNum = kind === 'chapter' && parsedNum !== null ? parsedNum : (num ?? parsedNum);
  if (finalNum !== null && finalNum > 0) {
    const base = `${kind || 'lesson'}:${finalNum}`;
    return modSpec ? `${base}:modul:${modSpec}` : base;
  }
  if (norm) return `title:${norm}`;
  return null;
}

/**
 * Compares two canonical lesson identities cleanly, supporting both exact
 * matches (`chapter:2:modul:3-4` === `chapter:2:modul:3-4`) and module-only
 * titles when a group omits the chapter prefix (`modul:3-4` vs
 * `chapter:2:modul:3-4`), while never confusing distinct modules (`Modul 1-2`
 * vs `Modul 3-4`) or distinct chapters (`Kapitel 1` vs `Kapitel 2`).
 */
export function lessonIdentitiesMatch(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const splitMod = (id: string): { prefix: string; mod: string | null } => {
    if (id.startsWith('modul:')) return { prefix: '', mod: id.slice('modul:'.length) };
    const idx = id.indexOf(':modul:');
    if (idx >= 0) return { prefix: id.slice(0, idx), mod: id.slice(idx + ':modul:'.length) };
    return { prefix: id, mod: null };
  };
  const pa = splitMod(a);
  const pb = splitMod(b);
  if (!pa.mod || !pb.mod) return false;
  if (pa.mod !== pb.mod) return false;
  if (!pa.prefix || !pb.prefix) return true;
  const numOf = (p: string) => {
    const m = /:(\d+)$/.exec(p);
    return m ? m[1] : p;
  };
  return numOf(pa.prefix) === numOf(pb.prefix);
}

function toMinutes(t: string): number | null {
  const s = (t || '').trim();
  if (!s) return null;
  const ampm = /^(\d{1,2})(?:[:hH.](\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)$/i.exec(s);
  if (ampm) {
    let h = parseInt(ampm[1], 10);
    const mins = ampm[2] ? parseInt(ampm[2], 10) : 0;
    const isPm = /^p/i.test(ampm[3]);
    if (h === 12) h = isPm ? 12 : 0;
    else if (isPm) h += 12;
    return h * 60 + mins;
  }
  const hm = /^(\d{1,2})\s*[:hH.]\s*(\d{2})/.exec(s);
  if (hm) return parseInt(hm[1], 10) * 60 + parseInt(hm[2], 10);
  const hOnly = /^(\d{1,2})\s*[hH](?:\b|$)/.exec(s);
  if (hOnly) return parseInt(hOnly[1], 10) * 60;
  return null;
}

function parseMinutesPair(startTime: string, endTime?: string): [number, number] | null {
  const s1 = toMinutes(startTime);
  if (s1 === null) return null;
  let e1 = endTime ? toMinutes(endTime) : null;
  if (e1 === null) {
    const inlineEnd = /[-–→]\s*(\d{1,2}(?:[:hH.]\d{2}|[hH])(?:\s*[ap]\.?m\.?)?)/i.exec(startTime || '');
    if (inlineEnd) e1 = toMinutes(inlineEnd[1]);
  }
  if (e1 === null || e1 <= s1) e1 = s1 + 120;
  return [s1, e1];
}

/** True when two same-day time ranges overlap (missing end = +120 min). */
export function rangesOverlap(aStart: string, aEnd: string, bStart: string, bEnd: string): boolean {
  const r1 = parseMinutesPair(aStart, aEnd);
  const r2 = parseMinutesPair(bStart, bEnd);
  if (!r1 || !r2) return true;
  return r1[0] < r2[1] && r2[0] < r1[1];
}

const WEEKDAY_MAP: Array<[RegExp, number]> = [
  [/\b(dimanche|sunday|sonntag|dim|sun|so)\b/i, 0],
  [/\b(lundi|monday|montag|lun|mon|mo)\b/i, 1],
  [/\b(mardi|tuesday|dienstag|mar|tue|di)\b/i, 2],
  [/\b(mercredi|wednesday|mittwoch|mer|wed|mi)\b/i, 3],
  [/\b(jeudi|thursday|donnerstag|jeu|thu|do)\b/i, 4],
  [/\b(vendredi|friday|freitag|ven|fri|fr)\b/i, 5],
  [/\b(samedi|saturday|samstag|sam|sat|sa)\b/i, 6],
];

function weekdayFromIsoOrName(dateIso: string, dayName?: string): number | null {
  if (/^\d{4}-\d{2}-\d{2}$/.test(dateIso)) {
    const d = new Date(`${dateIso}T12:00:00Z`);
    if (!Number.isNaN(d.getTime())) return d.getUTCDay();
  }
  const low = (dayName || '').toLowerCase();
  for (const [re, idx] of WEEKDAY_MAP) {
    if (re.test(low)) return idx;
  }
  return null;
}

function regularScheduleOverlapDetail(
  regularSchedule: string | undefined,
  dateIso: string,
  dayName: string,
  startTime: string,
  endTime: string
): string | null {
  const sched = (regularSchedule || '').trim();
  if (!sched) return null;
  const candDay = weekdayFromIsoOrName(dateIso, dayName);
  const candRange = parseMinutesPair(startTime, endTime);
  if (candDay === null || !candRange) return null;
  const days: number[] = [];
  for (const [re, idx] of WEEKDAY_MAP) {
    if (re.test(sched) && !days.includes(idx)) days.push(idx);
  }
  if (!days.includes(candDay)) return null;
  const times = [...sched.matchAll(/(\d{1,2}\s*[:hH.]\s*\d{2}(?:\s*[ap]\.?m\.?)?|\d{1,2}\s*[hH]\b)/gi)];
  if (times.length === 0) return null;
  const sMin = toMinutes(times[0][1]);
  if (sMin === null) return null;
  const eCand = times[1] ? toMinutes(times[1][1]) : null;
  const eMin = eCand !== null && eCand > sMin ? eCand : sMin + 120;
  return candRange[0] < eMin && sMin < candRange[1] ? sched : null;
}

export interface PlanningCandidate {
  lessonId: string;
  date: string;
  dayName: string;
  startTime: string;
  endTime: string;
  groupName: string;
  teacherName: string;
  lessonTitle: string;
  lessonNumber?: number;
  level: string;
  eligible: boolean;
  isSameDay?: boolean;
  matchesPreference: boolean;
  satisfiesAfter: boolean;
  /** False when the lesson carries no capacity figures to verify. */
  capacityVerified: boolean;
  currentCapacity?: number;
  maxCapacity?: number;
  remainingCapacity?: number;
  /** True when a same-day own-group overlap could not be verified (missing times). */
  conflictUnverified: boolean;
  /** True when the candidate overlaps the student's own group lesson or regular schedule. */
  hasGroupConflict?: boolean;
  /** Human-readable detail about the conflicting own-group lesson/schedule. */
  groupConflictDetail?: string;
  explanation: string;
  rejectionReasons: string[];
}

export interface PlanningSearchInput {
  sessionId: string;
  level: string;
  sessionStart?: string;
  sessionEnd?: string;
  today: string;
  resolvedGroups: string[];
  regularSchedule?: string;
  preferredDate: string | null;
  preferredAfter: string | null;
  missedGroup?: string;
  missedDate?: string;
  excludedMissedDates?: string[];
  /** Missed-lesson teacher (same-teacher tiebreak) and identity filter. */
  missedTeacher?: string;
  missedIdentity?: string | null;
  missedLabel?: string;
  /** Real confirmed makeup counts keyed by Planning lessonId (for lessons with maxCapacity > 0). */
  confirmedLessonCounts?: Map<string, number>;
  /** Confirmed commitments already held by the same student (to prevent double-booking). */
  otherConfirmedRequests?: MakeUpRequest[];
}

function normalizeIsoBound(raw?: string): string {
  const s = (raw || '').trim();
  if (!s) return '';
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const dmy = /^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})$/.exec(s);
  if (dmy) return `${dmy[3]}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}`;
  return '';
}

/**
 * Derives eligible makeup sessions directly from authoritative Planning
 * lessons (root-cause fix for "No makeup slots configured": dedicated
 * MakeUpSlot records are optional, Planning lessons are the primary pool).
 * Same base level, session isolation + range, future dates, own-group
 * overlap conflicts, capacity where configured (maxCapacity > 0). Never invents:
 * every candidate is a real stored lesson. Pure.
 */
export function buildPlanningCandidates(
  timetableScoped: Array<{ id: string; date?: string; dayName: string; startTime: string; endTime: string; groupName: string; level: string; teacherName: string; lessonTitle?: string; lessonNumber?: number; currentCapacity?: number; maxCapacity?: number }>,
  input: PlanningSearchInput
): PlanningCandidate[] {
  const base = baseLevel(input.level);
  const ownLower = new Set(input.resolvedGroups.map((g) => g.toLowerCase()));
  const ownCanonical = new Set(
    input.resolvedGroups
      .map((g) => formatGroupWithLevel(g, input.level).toLowerCase())
      .filter(Boolean)
  );
  const matchesOwnGroup = (groupName?: string, lessonLevel?: string): boolean => {
    const rawLower = (groupName || '').trim().toLowerCase();
    if (!rawLower) return false;
    if (ownLower.has(rawLower)) return true;
    if (lessonLevel && base && baseLevel(lessonLevel) !== base) return false;
    const canon = formatGroupWithLevel(groupName, lessonLevel || input.level).toLowerCase();
    return Boolean(canon && ownCanonical.has(canon));
  };
  const sessionStartIso = normalizeIsoBound(input.sessionStart);
  const sessionEndIso = normalizeIsoBound(input.sessionEnd);
  const excludedDates = new Set(
    [input.missedDate || '', ...(input.excludedMissedDates || [])]
      .map((d) => normalizeIsoBound(d))
      .filter(Boolean)
  );
  const out: PlanningCandidate[] = [];

  for (const l of timetableScoped) {
    const rejectionReasons: string[] = [];
    const date = normalizeIsoBound(l.date) || (l.date || '');
    const hasValidDate = /^\d{4}-\d{2}-\d{2}$/.test(date);
    let dateInRange = hasValidDate;
    if (!hasValidDate) {
      rejectionReasons.push('Leçon sans date calendaire exploitable.');
    } else {
      if (date < input.today) {
        rejectionReasons.push(`Séance passée (${date}).`);
        dateInRange = false;
      }
      if (sessionStartIso && date < sessionStartIso) {
        rejectionReasons.push('Avant le début de la session.');
        dateInRange = false;
      }
      if (sessionEndIso && date > sessionEndIso) {
        rejectionReasons.push('Après la fin de la session.');
        dateInRange = false;
      }
    }
    const levelOk = Boolean(base) && baseLevel(l.level) === base;
    if (!levelOk) {
      rejectionReasons.push(`Niveau incompatible (leçon ${l.level || 'inconnu'}, élève ${input.level}).`);
    }
    // Never propose the missed lesson itself OR its original missed date as its replacement.
    const isMissedSelf = Boolean(
      input.missedGroup &&
        input.missedDate &&
        (l.groupName || '').toLowerCase() === input.missedGroup.toLowerCase() &&
        isSameCalendarDay(date, input.missedDate)
    );
    const onExcludedDate = Boolean(hasValidDate && excludedDates.has(date));
    if (isMissedSelf) {
      rejectionReasons.push('Il s’agit du cours manqué lui-même, pas d’une séance de rattrapage.');
    } else if (onExcludedDate) {
      rejectionReasons.push('Même date que le cours manqué — une autre date est requise.');
    }

    const lLessonNum = typeof l.lessonNumber === 'number' ? l.lessonNumber : undefined;
    const identityMatches =
      !input.missedIdentity || lessonIdentitiesMatch(lessonIdentity(lLessonNum, l.lessonTitle || ''), input.missedIdentity);

    let conflictUnverified = false;
    let hasGroupConflict = false;
    let groupConflictDetail: string | undefined;
    if (levelOk && dateInRange && !isMissedSelf && !onExcludedDate && identityMatches && hasValidDate) {
      if (ownLower.size > 0) {
        const timed = timetableScoped.filter(
          (o) =>
            o.id !== l.id &&
            matchesOwnGroup(o.groupName, o.level) &&
            (normalizeIsoBound(o.date) || o.date) === date
        );
        if (timed.length > 0) {
          const overlapLesson = timed.find(
            (o) =>
              toMinutes(o.startTime) !== null &&
              toMinutes(l.startTime) !== null &&
              rangesOverlap(l.startTime, l.endTime, o.startTime, o.endTime)
          );
          const unverifiableOverlap =
            !overlapLesson &&
            timed.some((o) => toMinutes(o.startTime) === null || toMinutes(l.startTime) === null);
          if (overlapLesson) {
            hasGroupConflict = true;
            groupConflictDetail = `${formatGroupWithLevel(overlapLesson.groupName, overlapLesson.level) || overlapLesson.groupName} · ${overlapLesson.startTime}${overlapLesson.endTime ? `–${overlapLesson.endTime}` : ''}`;
            rejectionReasons.push(`Conflit : le groupe de l’élève a déjà cours à cet horaire le ${date}.`);
          } else if (unverifiableOverlap) {
            conflictUnverified = true;
          }
        }
      } else if (input.regularSchedule) {
        const schedHit = regularScheduleOverlapDetail(
          input.regularSchedule,
          date,
          l.dayName,
          l.startTime,
          l.endTime
        );
        if (schedHit) {
          hasGroupConflict = true;
          groupConflictDetail = schedHit;
          rejectionReasons.push(`Conflit : le groupe de l’élève a déjà cours à cet horaire le ${date} (${schedHit}).`);
        }
      }
    }

    // Confirmed commitment conflict for the same student (never double-book).
    if (levelOk && dateInRange && !isMissedSelf && identityMatches && hasValidDate && input.otherConfirmedRequests?.length) {
      const confHit = input.otherConfirmedRequests.find((conf) => {
        const items: Array<{ lessonId?: string; date?: string; startTime?: string; endTime?: string }> = [];
        if (Array.isArray(conf.confirmedLessons) && conf.confirmedLessons.length > 0) {
          for (const cl of conf.confirmedLessons) items.push(cl);
        } else if (conf.confirmedLesson) {
          items.push(conf.confirmedLesson);
        } else if (conf.scheduledDate) {
          items.push({ date: conf.scheduledDate });
        }
        return items.some((cl) => {
          if (cl.lessonId && cl.lessonId === l.id) return true;
          const confDate = normalizeIsoBound(cl.date);
          if (!confDate || confDate !== date) return false;
          const confStart = cl.startTime || '';
          const confEnd = cl.endTime || '';
          if (!confStart) return true;
          return rangesOverlap(l.startTime, l.endTime, confStart, confEnd);
        });
      });
      if (confHit) {
        rejectionReasons.push(`Conflit : l’élève a déjà un autre rattrapage confirmé le ${date}.`);
      }
    }

    // Informational capacity counters only — other students' bookings never block eligibility.
    let capacityVerified = false;
    let effectiveCurrent: number | undefined;
    let effectiveMax: number | undefined;
    let remainingCapacity: number | undefined;
    if (typeof l.maxCapacity === 'number' && l.maxCapacity > 0) {
      capacityVerified = true;
      const baseCurrent = typeof l.currentCapacity === 'number' && l.currentCapacity >= 0 ? l.currentCapacity : 0;
      const confirmedCount = input.confirmedLessonCounts?.get(l.id) || 0;
      effectiveCurrent = baseCurrent + confirmedCount;
      effectiveMax = l.maxCapacity;
      remainingCapacity = Math.max(0, effectiveMax - effectiveCurrent);
    }

    const eligible = rejectionReasons.length === 0;
    const isSameDay = false;
    const displayGroup = formatGroupWithLevel(l.groupName, l.level) || l.groupName;
    out.push({
      lessonId: l.id,
      date,
      dayName: l.dayName,
      startTime: l.startTime,
      endTime: l.endTime,
      groupName: l.groupName,
      teacherName: l.teacherName,
      lessonTitle: l.lessonTitle || '',
      lessonNumber: typeof l.lessonNumber === 'number' ? l.lessonNumber : undefined,
      level: l.level,
      eligible,
      isSameDay,
      matchesPreference: Boolean(eligible && input.preferredDate && date === input.preferredDate),
      satisfiesAfter: Boolean(eligible && input.preferredAfter && date >= input.preferredAfter),
      capacityVerified,
      currentCapacity: effectiveCurrent,
      maxCapacity: effectiveMax,
      remainingCapacity,
      conflictUnverified,
      hasGroupConflict,
      groupConflictDetail,
      explanation: eligible
        ? [
            `Séance réelle du Planning (${displayGroup})`,
            capacityVerified ? `places vérifiées (${remainingCapacity} dispo)` : 'places à confirmer avec l’enseignant',
            ownLower.size === 0 && !input.regularSchedule ? 'conflit de groupe non vérifiable (groupe non résolu)' : null,
            conflictUnverified ? 'chevauchement horaire non vérifiable — à confirmer' : null,
          ]
            .filter(Boolean)
            .join(' · ')
        : rejectionReasons.join(' | '),
      rejectionReasons,
    });
  }

  const filtered = applyLessonIdentityFilter(out, input.missedIdentity ?? null, input.missedLabel || 'leçon manquée', true);
  const ordered = orderByProximityToMissed(filtered, input.missedDate || null, input.missedTeacher || null);
  return ordered.sort((a, b) => {
    if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
    if (!a.eligible) {
      if (Boolean(a.hasGroupConflict) !== Boolean(b.hasGroupConflict)) return a.hasGroupConflict ? -1 : 1;
      if (a.date !== b.date) return a.date.localeCompare(b.date);
      return a.startTime.localeCompare(b.startTime);
    }
    if (Boolean(a.conflictUnverified) !== Boolean(b.conflictUnverified)) return a.conflictUnverified ? 1 : -1;
    if (a.eligible && Boolean(a.isSameDay) !== Boolean(b.isSameDay)) return a.isSameDay ? 1 : -1;
    if (a.date !== b.date) return 0;
    return a.startTime.localeCompare(b.startTime);
  });
}

/**
 * Narrows the timetable used for conflict detection strictly to the student's
 * own resolved group(s). When the group is unresolved, returns `[]` so other
 * unrelated groups' classes never trigger false timetable conflicts.
 */
export function scopeTimetableForConflict<
  T extends { schoolSessionId: string; groupName: string; level?: string },
>(timetable: T[], sessionId: string, resolvedGroups: string[], targetLevel?: string): T[] {
  if (!resolvedGroups || resolvedGroups.length === 0) return [];
  const scoped = timetable.filter((t) => t.schoolSessionId === sessionId);
  const lowered = new Set(resolvedGroups.map((g) => g.toLowerCase()));
  const canonSet = new Set(
    resolvedGroups
      .map((g) => formatGroupWithLevel(g, targetLevel || '').toLowerCase())
      .filter(Boolean)
  );
  const targetBase = targetLevel ? baseLevel(targetLevel) : '';
  return scoped.filter((t) => {
    const rawLower = (t.groupName || '').trim().toLowerCase();
    if (lowered.has(rawLower)) return true;
    if (targetBase && t.level && baseLevel(t.level) !== targetBase) return false;
    const canon = formatGroupWithLevel(t.groupName, t.level || targetLevel || '').toLowerCase();
    return Boolean(canon && canonSet.has(canon));
  });
}

// ---------------------------------------------------------------------------
// Shared commit core (pure validation + mutation builders, testable)
// ---------------------------------------------------------------------------

export type ConfirmDecision = 'scheduled' | 'rejected' | 'planned_today' | 'planned_other';

export interface PlanningConfirmCheck {
  ok: boolean;
  error?: string;
  message?: string;
  lessonId?: string;
  scheduledDate?: string;
  duplicate?: boolean;
}

/**
 * Validates a Planning-lesson makeup confirmation against authoritative
 * records. Idempotent: re-confirming the persisted identical lesson
 * succeeds without mutation. Pure.
 */
export function validatePlanningConfirm(
  req: MakeUpRequest,
  timetable: Array<{ id: string; schoolSessionId: string; level: string; date?: string; groupName: string; startTime?: string; endTime?: string; currentCapacity?: number; maxCapacity?: number }>,
  lessonId: string | undefined,
  session: { id: string; startDate: string; endDate: string },
  todayISO: string,
  context?: {
    allRequests?: MakeUpRequest[];
    resolvedGroups?: string[];
  }
): PlanningConfirmCheck {
  if (!lessonId || typeof lessonId !== 'string') {
    return { ok: false, error: 'MISSING_LESSON', message: 'A validated Planning lesson is required.' };
  }
  const lesson = timetable.find((l) => l.id === lessonId);
  if (!lesson) {
    return { ok: false, error: 'LESSON_NOT_FOUND', message: 'Selected lesson does not exist.' };
  }
  if (req.confirmedLesson?.lessonId === lessonId && (req.status === 'APPROVED' || req.status === 'CONFIRMED')) {
    return { ok: true, duplicate: true, lessonId, scheduledDate: req.scheduledDate };
  }
  if (lesson.schoolSessionId !== req.schoolSessionId || lesson.schoolSessionId !== session.id) {
    return { ok: false, error: 'SESSION_MISMATCH', message: 'Lesson belongs to another school session.' };
  }
  const effectiveReqLevel = resolveEffectiveLevel(req);
  if (baseLevel(lesson.level) !== baseLevel(effectiveReqLevel) || !baseLevel(effectiveReqLevel)) {
    return { ok: false, error: 'LEVEL_MISMATCH', message: 'Lesson level does not match the student level.' };
  }
  const date = normalizeIsoBound(lesson.date) || lesson.date || '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return { ok: false, error: 'INVALID_DATE', message: 'Lesson has no usable date.' };
  }
  if (date < todayISO) {
    return { ok: false, error: 'DATE_PASSED', message: 'Selected session date has passed.' };
  }
  const sessStart = normalizeIsoBound(session.startDate);
  const sessEnd = normalizeIsoBound(session.endDate);
  if ((sessStart && date < sessStart) || (sessEnd && date > sessEnd)) {
    return { ok: false, error: 'OUT_OF_SESSION', message: 'Lesson is outside the school session range.' };
  }
  const reqMissedDates = Array.isArray(req.missedDates) && req.missedDates.length > 0
    ? req.missedDates.map((d) => normalizeIsoBound(d)).filter(Boolean)
    : req.missedDate && /^\d{4}-\d{2}-\d{2}$/.test(req.missedDate.slice(0, 10))
      ? [req.missedDate.slice(0, 10)]
      : [];
  if (reqMissedDates.length === 1 && reqMissedDates[0] === date) {
    return { ok: false, error: 'SAME_DATE_AS_MISSED', message: 'Replacement session cannot be on the missed lesson date.' };
  }
  if (context?.allRequests) {
    const studentConflict = context.allRequests.find((r) => {
      if (r.id === req.id) return false;
      const hasLegacy = r.status === 'APPROVED' || r.status === 'CONFIRMED';
      const hasMulti = Array.isArray(r.confirmedLessons) && r.confirmedLessons.length > 0;
      if (!hasLegacy && !hasMulti) return false;
      if (!isSameStudent(r, req)) return false;
      const items: Array<{ lessonId?: string; date?: string; startTime?: string; endTime?: string }> = hasMulti
        ? r.confirmedLessons!
        : r.confirmedLesson
          ? [r.confirmedLesson]
          : r.scheduledDate
            ? [{ date: r.scheduledDate }]
            : [];
      return items.some((cl) => {
        if (cl.lessonId && cl.lessonId === lesson.id) return true;
        const rDate = normalizeIsoBound(cl.date);
        if (!rDate || rDate !== date) return false;
        if (!cl.startTime || !lesson.startTime) return true;
        return rangesOverlap(lesson.startTime, lesson.endTime || '', cl.startTime, cl.endTime || '');
      });
    });
    if (studentConflict) {
      return { ok: false, error: 'STUDENT_CONFLICT', message: 'Student already has a confirmed makeup commitment at this date/time.' };
    }
  }
  if (context?.resolvedGroups && context.resolvedGroups.length > 0 && lesson.startTime && toMinutes(lesson.startTime) !== null) {
    const ownSet = new Set(context.resolvedGroups.map((g) => g.toLowerCase()));
    const ownCanonSet = new Set(
      context.resolvedGroups
        .map((g) => formatGroupWithLevel(g, effectiveReqLevel).toLowerCase())
        .filter(Boolean)
    );
    const ttConflict = timetable.some((o) => {
      if (o.id === lesson.id || o.schoolSessionId !== session.id) return false;
      const rawLower = (o.groupName || '').trim().toLowerCase();
      const canonLower = formatGroupWithLevel(o.groupName, o.level || effectiveReqLevel).toLowerCase();
      const isOwn = ownSet.has(rawLower) || (Boolean(canonLower) && ownCanonSet.has(canonLower));
      return (
        isOwn &&
        (normalizeIsoBound(o.date) || o.date) === date &&
        toMinutes(o.startTime || '') !== null &&
        rangesOverlap(lesson.startTime || '', lesson.endTime || '', o.startTime || '', o.endTime || '')
      );
    });
    if (ttConflict) {
      return { ok: false, error: 'TIMETABLE_CONFLICT', message: 'Selected lesson conflicts with the student regular group schedule.' };
    }
  }
  return { ok: true, lessonId, scheduledDate: date };
}

export interface CommitValidation {
  ok: boolean;
  error?: string;
  message?: string;
  slotId?: string;
  scheduledDate?: string;
}

/**
 * Validates a treatment confirmation against authoritative records.
 * Idempotent: confirming the already-persisted identical decision succeeds
 * without mutation (`duplicate: true`). Pure — operates on provided data.
 */
export function validateTreatmentConfirm(
  req: MakeUpRequest,
  slots: Array<{ id: string; schoolSessionId: string; level: string; date: string; startTime?: string; endTime?: string; isActive: boolean; maxCapacity: number; bookedCount: number }>,
  decision: ConfirmDecision,
  slotId?: string,
  scheduledDate?: string,
  todayISO = '',
  context?: {
    allRequests?: MakeUpRequest[];
  }
): CommitValidation & { duplicate?: boolean } {
  if (decision === 'rejected') {
    if (req.status === 'CANCELLED' && req.sourceStatus === 'rejected' && !req.confirmedSlotId) {
      return { ok: true, duplicate: true };
    }
    return { ok: true };
  }
  // scheduled ---------------------------------------------------------------
  if (!slotId || typeof slotId !== 'string') {
    return { ok: false, error: 'MISSING_SLOT', message: 'A validated make-up slot is required to schedule.' };
  }
  const slot = slots.find((s) => s.id === slotId);
  if (!slot) {
    return { ok: false, error: 'SLOT_NOT_FOUND', message: 'Selected slot does not exist.' };
  }
  // Idempotent retry of the identical confirmed assignment.
  if (req.confirmedSlotId === slotId && req.status !== 'CANCELLED') {
    return { ok: true, duplicate: true, slotId, scheduledDate: req.scheduledDate || slot.date };
  }
  if (slot.schoolSessionId !== req.schoolSessionId) {
    return { ok: false, error: 'SESSION_MISMATCH', message: 'Slot belongs to another school session.' };
  }
  if (!slot.isActive) {
    return { ok: false, error: 'SLOT_INACTIVE', message: 'Selected slot is disabled.' };
  }
  const effectiveReqLevel = resolveEffectiveLevel(req);
  if (!levelsCompatible(slot.level, effectiveReqLevel) && baseLevel(slot.level) !== baseLevel(effectiveReqLevel)) {
    return { ok: false, error: 'LEVEL_MISMATCH', message: 'Slot level does not match the student level.' };
  }
  const date = scheduledDate && /^\d{4}-\d{2}-\d{2}$/.test(scheduledDate) ? scheduledDate : slot.date;
  if (todayISO && date < todayISO) {
    return { ok: false, error: 'DATE_PASSED', message: 'Selected session date has passed.' };
  }
  const reqMissedIso = req.missedDate && /^\d{4}-\d{2}-\d{2}$/.test(req.missedDate.slice(0, 10)) ? req.missedDate.slice(0, 10) : '';
  if (reqMissedIso && date === reqMissedIso && (!Array.isArray(req.missedDates) || req.missedDates.length <= 1)) {
    return { ok: false, error: 'SAME_DATE_AS_MISSED', message: 'Replacement session cannot be on the missed lesson date.' };
  }
  if (context?.allRequests) {
    const studentConflict = context.allRequests.find((r) => {
      if (r.id === req.id || (r.status !== 'APPROVED' && r.status !== 'CONFIRMED')) return false;
      if (!isSameStudent(r, req)) return false;
      if (r.confirmedSlotId === slot.id) return true;
      const rDate = normalizeIsoBound(r.confirmedLesson?.date || r.scheduledDate);
      if (!rDate || rDate !== date) return false;
      if (!r.confirmedLesson?.startTime || !slot.startTime) return true;
      return rangesOverlap(slot.startTime, slot.endTime || '', r.confirmedLesson.startTime, r.confirmedLesson.endTime || '');
    });
    if (studentConflict) {
      return { ok: false, error: 'STUDENT_CONFLICT', message: 'Student already has a confirmed makeup commitment on this slot/date.' };
    }
  }
  return { ok: true, slotId, scheduledDate: date };
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

function auditEntry(action: string, performedBy: string, details: string) {
  const now = new Date();
  return {
    id: `aud-${Date.now().toString(36)}${Math.floor(Math.random() * 1296).toString(36).padStart(2, '0')}`,
    timestamp: now.toLocaleString(),
    atISO: now.toISOString(),
    action,
    performedBy,
    details: details.slice(0, 500),
  };
}

export type DirectStatusValue = 'UNTREATED' | 'PLANNED_TODAY' | 'PLANNED_OTHER' | 'REJECTED';

export interface StatusTransition<S = MakeUpSlot> {
  updated?: MakeUpRequest;
  nextSlots?: S[];
  duplicate?: boolean;
}

/**
 * Pure status transition for the four direct controls. Keeps a slot/lesson
 * assignment only when its own date equals the target date; otherwise the
 * held seat is released (caller persists nextSlots). AI interpretation is
 * never touched. Idempotent.
 */
export function computeStatusTransition<S extends { id: string; date: string; bookedCount: number; maxCapacity: number }>(
  target: MakeUpRequest,
  status: DirectStatusValue,
  date: string | undefined,
  slots: S[],
  today: string,
  performedBy: string
): StatusTransition<S> {
  const currentCat =
    target.status === 'CANCELLED' || target.sourceStatus === 'rejected'
      ? 'REJECTED'
      : target.sourceStatus === 'planned_today'
        ? 'PLANNED_TODAY'
        : target.sourceStatus === 'planned_other_day'
          ? 'PLANNED_OTHER'
          : 'UNTREATED';
  const targetDate = status === 'PLANNED_TODAY' ? today : status === 'PLANNED_OTHER' ? date : undefined;
  const assignmentDate =
    target.confirmedSlotId
      ? slots.find((s) => s.id === target.confirmedSlotId)?.date
      : target.confirmedLesson?.date || target.scheduledDate;
  const keepAssignment = targetDate !== undefined && assignmentDate === targetDate;
  const sameState =
    currentCat === status &&
    (status !== 'PLANNED_TODAY' || target.scheduledDate === today) &&
    (status !== 'PLANNED_OTHER' || target.scheduledDate === date);
  if (sameState) return { duplicate: true };

  const release = (heldId?: string): S[] =>
    slots.map((s) =>
      heldId && s.id === heldId ? { ...s, bookedCount: Math.max(0, s.bookedCount - 1) } : s
    );
  let updated: MakeUpRequest;
  if (status === 'UNTREATED') {
    updated = {
      ...target,
      status: 'NEW',
      sourceStatus: 'untreated',
      scheduledDate: undefined,
      proposedSlotId: undefined,
      confirmedSlotId: undefined,
      confirmedLesson: undefined,
      availabilityStatus: 'NOT_CHECKED',
      auditLog: [auditEntry('TREATMENT_STATUS', performedBy, 'Status set to untreated by administrator.'), ...target.auditLog],
    };
  } else if (status === 'REJECTED') {
    updated = {
      ...target,
      status: 'CANCELLED',
      sourceStatus: 'rejected',
      scheduledDate: undefined,
      proposedSlotId: target.proposedSlotId,
      confirmedSlotId: undefined,
      confirmedLesson: undefined,
      auditLog: [auditEntry('TREATMENT_STATUS', performedBy, 'Status set to rejected by administrator.'), ...target.auditLog],
    };
  } else {
    updated = {
      ...target,
      status: 'APPROVED',
      sourceStatus: status === 'PLANNED_TODAY' ? 'planned_today' : 'planned_other_day',
      scheduledDate: targetDate,
      proposedSlotId: keepAssignment ? target.proposedSlotId : undefined,
      confirmedSlotId: keepAssignment ? target.confirmedSlotId : undefined,
      confirmedLesson: keepAssignment ? target.confirmedLesson : undefined,
      availabilityStatus: 'BOOKING_APPROVED',
      auditLog: [
        auditEntry(
          'TREATMENT_STATUS',
          performedBy,
          `Status set to ${status === 'PLANNED_TODAY' ? 'scheduled today' : targetDate ? `scheduled ${targetDate}` : 'scheduled another day'} by administrator.`
        ),
        ...target.auditLog,
      ],
    };
  }
  return { updated, nextSlots: release(keepAssignment ? undefined : target.confirmedSlotId) };
}

export type ComputeRecommendationOutcome =
  | { ok: true; payload: Record<string, any> }
  | { ok: false; status: number; error: string; message: string };

/**
 * Pure per-request recommendation computation over a preloaded AppDataPayload
 * snapshot. Used by both POST /recommend (single) and POST /recommend-bulk
 * (batched read, isolated per-item evaluation).
 */
export function computeRecommendationForRequest(
  data: AppDataPayload,
  requestId: string,
  opts?: { eligibleOnly?: boolean; includeGroupConflicts?: boolean; referenceDate?: Date }
): ComputeRecommendationOutcome {
  const target = data.requests.find((r) => r.id === requestId);
  if (!target) {
    return { ok: false, status: 404, error: 'REQUEST_NOT_FOUND', message: 'Request not found.' };
  }
  const session = data.schoolSessions.find((s) => s.id === target.schoolSessionId);
  if (!session) {
    return { ok: false, status: 422, error: 'SESSION_MISMATCH', message: 'School session of the request not found.' };
  }

  // Already-treated requests return their persisted outcome (idempotent
  // review): never recompute a "new" recommendation over a decision.
  if (target.confirmedSlotId || target.status === 'CANCELLED' || target.status === 'CONFIRMED' || target.status === 'COMPLETED') {
    const slot = data.slots.find((s) => s.id === target.confirmedSlotId);
    return {
      ok: true,
      payload: {
        success: true,
        alreadyTreated: true,
        request: target,
        session: { id: session.id, name: session.name, shortCode: session.shortCode },
        candidates: [],
        preferredDate: parseStudentPreferredDate(target),
        outcome: slot
          ? { slotId: slot.id, date: slot.date, startTime: slot.startTime, teacherName: slot.teacherName }
          : { rejected: target.status === 'CANCELLED' },
      },
    };
  }

  // Group interpretation: deterministic only at load time (no AI call —
  // AI must never be required for the treatment screen to load, and no
  // token is spent without an explicit click). Honors persisted admin
  // correction, level compatibility, session compatibility, and dynamic
  // Planning identifiers. Original text is always preserved verbatim.
  const scopedTimetable = data.timetable.filter((t) => t.schoolSessionId === target.schoolSessionId);
  const allSessionGroups = distinctGroups(scopedTimetable);
  const det = resolveGroupAgainstPlanning(target, scopedTimetable, session);
  const groupMatch: { state: string; candidates: string[]; aiExplanation?: string } = {
    state: det.state,
    candidates: det.candidates,
  };

  // Student scheduling constraints from free text: exact preferred date
  // plus an "after date" lower bound ("préférablement après le …").
  const preferredAfter = parseStudentPreferredAfter(target, opts?.referenceDate);

  // Token efficiency: treatment NEVER triggers AI by itself (no analysis
  // on open, no group suggestion, nothing on cron — cron never touches
  // this route). A cached fresh analysis is reused; otherwise the client
  // offers explicit Analyze / Suggest actions that call the dedicated
  // AI endpoints.
  const cachedFresh =
    target.aiAnalysis?.status === 'AVAILABLE' &&
    target.aiAnalysis.sourceHash === computeRequestSourceHash(target);
  const aiAnalysis: RequestAIAnalysis | undefined = cachedFresh ? target.aiAnalysis : undefined;
  const aiUnavailable: string | undefined = cachedFresh ? undefined : 'AI_NOT_REQUESTED';

  // Resolved groups for Planning lookups: deterministic or admin-corrected
  // candidates; empty when nothing matched (search stays level-wide).
  const resolvedGroups = groupMatch.candidates || [];

  const effectiveLevel = resolveEffectiveLevel(target);
  const effectiveTarget: MakeUpRequest =
    effectiveLevel && effectiveLevel !== target.level ? { ...target, level: effectiveLevel } : target;

  // Locate the actual missed lesson + regular schedule in the real Planning.
  const missedLesson = resolveMissedLesson(effectiveTarget, scopedTimetable, resolvedGroups, opts?.referenceDate, session);
  const regularSchedule = resolveRegularSchedule(effectiveTarget, scopedTimetable, resolvedGroups);

  // Lesson identity FIRST (correctness before availability).
  const missedIdentity = missedIdentityForRequest(missedLesson, effectiveTarget);
  const missedLabel = (
    (missedLesson.found && missedLesson.lessonTitle ? missedLesson.lessonTitle : effectiveTarget.missedLessonTitle) || 'leçon manquée'
  ).trim();
  const missedTeacher = (missedLesson.found && missedLesson.teacherName ? missedLesson.teacherName : effectiveTarget.regularTeacherName) || '';
  const anchorDates = analyzeMissedDateSegments(effectiveTarget.missedDateRaw || effectiveTarget.missedDate || '', {
    allowBareDay: true,
    referenceDate: opts?.referenceDate,
  }).flatMap((s) => s.validatedDates);
  const missedAnchor =
    (missedLesson.found && missedLesson.date) ||
    anchorDates[0] ||
    (effectiveTarget.missedDates && effectiveTarget.missedDates[0]) ||
    null;

  // Authoritative engine evaluation + preference-priority ranking from the same snapshot.
  const todayIso = getTodayInAlgiers(opts?.referenceDate);
  const otherConfirmedRequests = data.requests.filter(
    (r) =>
      r.id !== target.id &&
      (r.status === 'CONFIRMED' ||
        r.status === 'APPROVED' ||
        (Array.isArray(r.confirmedLessons) && r.confirmedLessons.length > 0))
  );
  const matchedStudent = (data.students || []).find(
    (s) =>
      s.schoolSessionId === target.schoolSessionId &&
      isSameStudent(
        {
          studentId: s.id,
          studentName: s.fullName,
          studentPhone: s.phone,
          studentEmail: s.email,
        },
        target
      )
  );
  const conflictGroups = (() => {
    if (resolvedGroups.length > 0) return resolvedGroups;
    if (matchedStudent?.regularGroupId) {
      const stuDet = resolveGroupAgainstPlanning(
        { regularGroupId: matchedStudent.regularGroupId, level: effectiveLevel },
        scopedTimetable,
        session
      );
      if (stuDet.candidates.length > 0) return stuDet.candidates;
    }
    return [] as string[];
  })();
  const conflictTimetable = scopeTimetableForConflict(
    data.timetable,
    target.schoolSessionId,
    conflictGroups,
    effectiveLevel
  );
  const resolvedRegSched = effectiveTarget.regularSchedule || regularSchedule.value || matchedStudent?.regularSchedule || '';
  const slotEvalTarget =
    resolvedRegSched !== effectiveTarget.regularSchedule
      ? { ...effectiveTarget, regularSchedule: resolvedRegSched }
      : effectiveTarget;
  const recs = evaluateCandidateSlots(
    slotEvalTarget,
    data.slots,
    conflictTimetable,
    otherConfirmedRequests,
    data.schedulingConfig || DEFAULT_SCHEDULING_CONFIG,
    todayIso
  );
  const preferredDate = parseStudentPreferredDate(target, opts?.referenceDate);
  const lessonFiltered = applyLessonIdentityFilter(
    recs.map((r) => ({
      slot: r.slot,
      score: r.score,
      isEligible: r.isEligible,
      lessonTitle: r.slot.lessonTitle,
      eligible: r.isEligible,
      explanation: r.explanation,
      rejectionReasons: r.rejectionReasons,
      hasGroupConflict: r.hasGroupConflict,
      groupConflictDetail: r.groupConflictDetail,
    })),
    missedIdentity,
    missedLabel,
    false
  );
  const ranked = rankCandidatesWithPreference(
    lessonFiltered.map((r) => ({ ...r, isEligible: r.eligible })),
    preferredDate,
    preferredAfter,
    missedAnchor
  );
  const allCandidates = orderByProximityToMissed(ranked, missedAnchor, missedTeacher || null);

  // Planning-derived makeup pool: real same-level lessons from the
  // authoritative timetable. Present whenever dedicated slots yield
  // nothing — and alongside them otherwise.
  const planningAvailable = scopedTimetable.length > 0;
  const effectiveMissedDateForSort = (missedLesson.found && missedLesson.date) || missedAnchor || undefined;
  const confirmedLessonCounts = new Map<string, number>();
  for (const r of otherConfirmedRequests) {
    if (Array.isArray(r.confirmedLessons) && r.confirmedLessons.length > 0) {
      for (const cl of r.confirmedLessons) {
        if (cl.sourceType === 'lesson' && cl.lessonId) {
          confirmedLessonCounts.set(cl.lessonId, (confirmedLessonCounts.get(cl.lessonId) || 0) + 1);
        }
      }
    } else {
      const lid = r.confirmedLesson?.lessonId;
      if (lid) confirmedLessonCounts.set(lid, (confirmedLessonCounts.get(lid) || 0) + 1);
    }
  }
  const sameStudentConfirmed = otherConfirmedRequests.filter((r) => isSameStudent(r, target));
  const excludedMissedDates = missedLesson.found && missedLesson.lessons && missedLesson.lessons.length > 0
    ? missedLesson.lessons.map((x) => x.date || '').filter(Boolean)
    : effectiveMissedDateForSort
      ? [effectiveMissedDateForSort]
      : [];

  const allPlanningCandidates = buildPlanningCandidates(scopedTimetable, {
    sessionId: session.id,
    level: effectiveLevel,
    sessionStart: session.startDate,
    sessionEnd: session.endDate,
    today: todayIso,
    resolvedGroups: conflictGroups,
    regularSchedule: regularSchedule.value || matchedStudent?.regularSchedule || target.regularSchedule,
    preferredDate,
    preferredAfter,
    missedGroup: missedLesson.found ? missedLesson.groupName : undefined,
    missedDate: effectiveMissedDateForSort,
    excludedMissedDates,
    missedTeacher: missedTeacher || undefined,
    missedIdentity,
    missedLabel,
    confirmedLessonCounts,
    otherConfirmedRequests: sameStudentConfirmed,
  });

  // Honest zero-result explanation: pre-filter to compatible level & valid
  // session/future candidates so unrelated cross-level or wrong-lesson rows
  // never pollute the rejection summary (eliminating "Conflit ×373").
  let noSessionExplanation: string[] = [];
  const anySlotEligible = allCandidates.some((c) => c.eligible);
  const anyPlanningEligible = allPlanningCandidates.some((c) => c.eligible);
  if (!anySlotEligible && !anyPlanningEligible) {
    const targetBase = baseLevel(effectiveLevel);
    const sessionStartIso = normalizeIsoBound(session.startDate);
    const sessionEndIso = normalizeIsoBound(session.endDate);
    const sessionSlotIds = new Set(
      data.slots.filter((s) => s.schoolSessionId === session.id).map((s) => s.id)
    );
    const relevantSlots = allCandidates.filter(
      (c) =>
        sessionSlotIds.has(c.slotId) &&
        Boolean(targetBase) &&
        (baseLevel(c.level) === targetBase || levelsCompatible(c.level, effectiveLevel))
    );
    const sameLevelPlanning = allPlanningCandidates.filter(
      (c) =>
        Boolean(targetBase) &&
        (baseLevel(c.level) === targetBase || levelsCompatible(c.level, effectiveLevel))
    );
    const futureSameLevelPlanning = sameLevelPlanning.filter(
      (c) =>
        /^\d{4}-\d{2}-\d{2}$/.test(c.date) &&
        c.date >= todayIso &&
        (!sessionStartIso || c.date >= sessionStartIso) &&
        (!sessionEndIso || c.date <= sessionEndIso)
    );
    const identityFuturePlanning = missedIdentity
      ? futureSameLevelPlanning.filter(
          (c) => lessonIdentitiesMatch(lessonIdentity(c.lessonNumber, c.lessonTitle || ''), missedIdentity)
        )
      : futureSameLevelPlanning;

    const counts = new Map<string, number>();
    const normalizeReasonLabel = (reason: string): string => {
      if (reason.startsWith('Conflit : le groupe')) {
        return 'Conflit horaire avec le groupe de l’élève';
      }
      if (reason.startsWith('Conflit : l’élève a déjà un autre rattrapage')) {
        return 'Conflit avec un autre rattrapage déjà confirmé';
      }
      if (reason.startsWith('Même date que le cours manqué')) {
        return 'Même date que le cours manqué (exclue)';
      }
      if (reason.startsWith('Groupe complet')) {
        return 'Groupe complet';
      }
      if (reason.startsWith('Autre leçon')) {
        return `Autre leçon (rattrapage requis : ${missedLabel})`;
      }
      return reason.slice(0, 95);
    };
    const tally = (reasons: string[]) => {
      const seen = new Set<string>();
      for (const reason of reasons) {
        if (reason.startsWith('Niveau incompatible')) continue;
        const label = normalizeReasonLabel(reason);
        if (!seen.has(label)) {
          seen.add(label);
          counts.set(label, (counts.get(label) || 0) + 1);
        }
      }
    };

    for (const c of relevantSlots) tally(c.rejectionReasons);
    const nonSelfIdentityFuture = identityFuturePlanning.filter(
      (c) => !c.rejectionReasons.some((r) => r.includes('cours manqué lui-même'))
    );
    const planningForTally =
      nonSelfIdentityFuture.length > 0
        ? nonSelfIdentityFuture
        : futureSameLevelPlanning.length > 0
        ? futureSameLevelPlanning
        : sameLevelPlanning;

    if (missedIdentity && relevantSlots.length === 0 && futureSameLevelPlanning.length > 0 && nonSelfIdentityFuture.length === 0) {
      noSessionExplanation = [
        `Aucune autre séance future de niveau ${effectiveLevel || 'inconnu'} trouvée pour « ${missedLabel} » dans ${session.shortCode}.`,
      ];
    } else {
      for (const c of planningForTally) tally(c.rejectionReasons);
      if (counts.size > 0) {
        noSessionExplanation = [...counts.entries()]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 3)
          .map(([reason, n]) => (n > 1 ? `${reason} ×${n}` : reason));
      } else if (relevantSlots.length === 0 && sameLevelPlanning.length === 0) {
        noSessionExplanation = planningAvailable
          ? [`Aucune séance de niveau ${effectiveLevel || 'inconnu'} trouvée dans le Planning ${session.shortCode}.`]
          : ['NO_PLANNING_DATA_FOR_SESSION'];
      } else {
        noSessionExplanation = ['NO_ELIGIBLE_SESSION_FOUND'];
      }
    }
    if (!planningAvailable && relevantSlots.length === 0 && !noSessionExplanation.includes('NO_PLANNING_DATA_FOR_SESSION')) {
      noSessionExplanation.push('NO_PLANNING_DATA_FOR_SESSION');
    }
    if (missedLesson.invalidDate) {
      noSessionExplanation.unshift(
        `Date de cours manqué invalide dans le calendrier (${target.missedDateRaw || target.missedDate}).`
      );
    }
  }
  const levelOk = scopedTimetable.filter((l) => baseLevel(l.level) === baseLevel(effectiveLevel) && baseLevel(effectiveLevel));
  const sessStartIso = normalizeIsoBound(session.startDate);
  const sessEndIso = normalizeIsoBound(session.endDate);
  const dateOk = levelOk.filter(
    (l) => {
      const ld = normalizeIsoBound(l.date) || l.date || '';
      return (
        /^\d{4}-\d{2}-\d{2}$/.test(ld) &&
        ld >= todayIso &&
        (!sessStartIso || ld >= sessStartIso) &&
        (!sessEndIso || ld <= sessEndIso)
      );
    }
  );
  const identityOk = missedIdentity
    ? dateOk.filter((l) =>
        lessonIdentitiesMatch(
          lessonIdentity(typeof l.lessonNumber === 'number' ? l.lessonNumber : undefined, l.lessonTitle || ''),
          missedIdentity
        )
      ).length
    : 0;
  const diagnostics = {
    groupCandidates: allSessionGroups.length,
    resolvedGroups,
    missedFound: missedLesson.found,
    missedIdentity,
    timetableLessons: scopedTimetable.length,
    levelOk: levelOk.length,
    dateOk: dateOk.length,
    identityOk,
    planningPool: allPlanningCandidates.length,
    planningEligible: allPlanningCandidates.filter((c) => c.eligible).length,
    slotPool: recs.length,
    slotEligible: allCandidates.filter((c) => c.eligible).length,
    preferredAfter,
  };

  const includeCandidate = (c: { eligible: boolean; hasGroupConflict?: boolean }) =>
    opts?.eligibleOnly ? c.eligible || Boolean(opts.includeGroupConflicts && c.hasGroupConflict) : true;
  const candidates = allCandidates.filter(includeCandidate);
  const planningCandidates = allPlanningCandidates.filter(includeCandidate);

  return {
    ok: true,
    payload: {
      success: true,
      alreadyTreated: false,
      request: target,
      session: { id: session.id, name: session.name, shortCode: session.shortCode },
      submittedGroupOriginal: target.regularGroupId,
      groupMatch,
      missedLesson,
      missedIdentity,
      regularSchedule,
      preferredDate,
      preferredAfter,
      aiAnalysis,
      aiUnavailable,
      candidates,
      planningCandidates,
      planningAvailable,
      noSessionExplanation,
      diagnostics,
    },
  };
}

export function createTreatmentRouter(requireAuth: express.RequestHandler): express.Router {
  const router = express.Router();

  /**
   * POST /api/treatment/recommend { requestId }
   * Full treatment analysis for ONE request using a single datastore read.
   */
  router.post('/recommend', requireAuth, treatmentLimit(), async (req, res) => {
    const { requestId } = req.body || {};
    if (!requestId || typeof requestId !== 'string') {
      return res.status(400).json({ error: 'MISSING_REQUEST_ID', message: 'Request identifier required.' });
    }
    try {
      const opId = `trr-${Date.now().toString(36)}`;
      const data = await getAppDataAsync(opId);
      const outcome = computeRecommendationForRequest(data, requestId);
      if (!outcome.ok) {
        return res.status(outcome.status).json({ error: outcome.error, message: outcome.message });
      }
      return res.json(outcome.payload);
    } catch (err: any) {
      console.error('[treatment/recommend] failed:', err?.message);
      return res.status(500).json({ error: 'TREATMENT_RECOMMEND_FAILED', message: 'Treatment analysis failed.' });
    }
  });

  /**
   * POST /api/treatment/confirm { requestId, decision, slotId?, scheduledDate? }
   * Persists ONE treatment decision. Idempotent; capacity + conflicts
   * revalidated immediately before commit; slot booking counters moved
   * together with the request update.
   */
  router.post('/confirm', requireAuth, treatmentLimit(), async (req, res) => {
    const { requestId, decision, slotId, lessonId, scheduledDate } = req.body || {};
    if (!requestId || typeof requestId !== 'string') {
      return res.status(400).json({ error: 'MISSING_REQUEST_ID', message: 'Request identifier required.' });
    }
    if (decision !== 'scheduled' && decision !== 'rejected') {
      return res.status(400).json({ error: 'INVALID_DECISION', message: 'Decision must be scheduled or rejected.' });
    }
    if (scheduledDate !== undefined && (typeof scheduledDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(scheduledDate))) {
      return res.status(400).json({ error: 'INVALID_DATE', message: 'Scheduled date must be YYYY-MM-DD.' });
    }
    if (lessonId !== undefined && typeof lessonId !== 'string') {
      return res.status(400).json({ error: 'INVALID_LESSON', message: 'Lesson identifier must be a string.' });
    }
    try {
      const opId = `trc-${Date.now().toString(36)}`;
      const data = await getAppDataAsync(opId);
      const target = data.requests.find((r) => r.id === requestId);
      if (!target) {
        return res.status(404).json({ error: 'REQUEST_NOT_FOUND', message: 'Request not found.' });
      }
      const performedBy = String((req as any).user?.email || 'coordinateur');
      const session = data.schoolSessions.find((s) => s.id === target.schoolSessionId) || null;

      if (decision === 'rejected') {
        const check = validateTreatmentConfirm(target, data.slots, decision, slotId, scheduledDate);
        if (!check.ok) {
          return res.status(422).json({ error: check.error, message: check.message });
        }
        if (check.duplicate) {
          const saved = data.requests.find((r) => r.id === requestId)!;
          return res.json({ success: true, duplicate: true, request: saved });
        }
        // Release a previously held seat, if any.
        const prevSlotId = target.confirmedSlotId;
        const nextSlots = prevSlotId
          ? data.slots.map((s) => (s.id === prevSlotId ? { ...s, bookedCount: Math.max(0, s.bookedCount - 1) } : s))
          : data.slots;
        const updated: MakeUpRequest = {
          ...target,
          status: 'CANCELLED',
          sourceStatus: 'rejected',
          confirmedSlotId: undefined,
          confirmedLesson: undefined,
          proposedSlotId: target.proposedSlotId,
          auditLog: [auditEntry('TREATMENT_DECISION', performedBy, 'Request rejected by administrator decision.'), ...target.auditLog],
        };
        const saved = await saveAppDataAsync(
          {
            requests: data.requests.map((r) => (r.id === target.id ? updated : r)),
            slots: nextSlots,
          },
          opId,
          { baseData: data }
        );
        return res.json({ success: true, duplicate: false, request: saved.requests.find((r) => r.id === target.id)! });
      }

      // scheduled — Planning-lesson path (student joins a real lesson) ------
      if (lessonId) {
        if (!session) {
          return res.status(422).json({ error: 'SESSION_MISMATCH', message: 'School session of the request not found.' });
        }
        const scopedTt = data.timetable.filter((t) => t.schoolSessionId === target.schoolSessionId);
        const detGroup = resolveGroupAgainstPlanning(target, scopedTt, session);
        const check = validatePlanningConfirm(target, data.timetable, lessonId, session, getTodayInAlgiers(), {
          allRequests: data.requests,
          resolvedGroups: detGroup.candidates,
        });
        if (!check.ok) {
          return res.status(422).json({ error: check.error, message: check.message });
        }
        if (check.duplicate) {
          const saved = data.requests.find((r) => r.id === requestId)!;
          return res.json({ success: true, duplicate: true, request: saved });
        }
        const lesson = data.timetable.find((l) => l.id === check.lessonId)!;
        const dayScope = check.scheduledDate === getTodayInAlgiers() ? 'planned_today' : 'planned_other_day';
        const prevSlotId = target.confirmedSlotId;
        const nextSlots = prevSlotId
          ? data.slots.map((s) => (s.id === prevSlotId ? { ...s, bookedCount: Math.max(0, s.bookedCount - 1) } : s))
          : data.slots;
        const updated: MakeUpRequest = {
          ...target,
          status: 'APPROVED',
          sourceStatus: dayScope,
          scheduledDate: check.scheduledDate,
          proposedSlotId: undefined,
          confirmedSlotId: undefined,
          confirmedLesson: {
            lessonId: lesson.id,
            date: lesson.date || check.scheduledDate || '',
            dayName: lesson.dayName,
            startTime: lesson.startTime,
            endTime: lesson.endTime,
            groupName: lesson.groupName,
            teacherName: lesson.teacherName,
            lessonTitle: lesson.lessonTitle || '',
          },
          availabilityStatus: 'BOOKING_APPROVED',
          auditLog: [
            auditEntry(
              'TREATMENT_DECISION',
              performedBy,
              `Scheduled ${check.scheduledDate} — Planning lesson ${lesson.groupName} ${lesson.date} ${lesson.startTime} (${lesson.teacherName}).`
            ),
            ...target.auditLog,
          ],
        };
        const saved = await saveAppDataAsync(
          {
            requests: data.requests.map((r) => (r.id === target.id ? updated : r)),
            slots: nextSlots,
          },
          opId,
          { baseData: data }
        );
        return res.json({ success: true, duplicate: false, request: saved.requests.find((r) => r.id === target.id)! });
      }

      // scheduled — dedicated-slot path -------------------------------------
      const check = validateTreatmentConfirm(target, data.slots, decision, slotId, scheduledDate, getTodayInAlgiers(), {
        allRequests: data.requests,
      });
      if (!check.ok) {
        return res.status(422).json({ error: check.error, message: check.message });
      }
      if (check.duplicate) {
        const saved = data.requests.find((r) => r.id === requestId)!;
        return res.json({ success: true, duplicate: true, request: saved });
      }
      const slot = data.slots.find((s) => s.id === check.slotId)!;
      // Same-day vs other-day source color follows the persisted date so
      // row colors reflect the real assignment.
      const dayScope = check.scheduledDate === getTodayInAlgiers() ? 'planned_today' : 'planned_other_day';
      const prevSlotId = target.confirmedSlotId;
      const nextSlots = data.slots.map((s) => {
        if (s.id === slot.id && s.id !== prevSlotId) return { ...s, bookedCount: s.bookedCount + 1 };
        if (prevSlotId && s.id === prevSlotId) return { ...s, bookedCount: Math.max(0, s.bookedCount - 1) };
        return s;
      });
      const updated: MakeUpRequest = {
        ...target,
        status: 'APPROVED',
        sourceStatus: dayScope,
        scheduledDate: check.scheduledDate,
        proposedSlotId: slot.id,
        confirmedSlotId: slot.id,
        confirmedLesson: undefined,
        availabilityStatus: 'BOOKING_APPROVED',
        auditLog: [
          auditEntry(
            'TREATMENT_DECISION',
            performedBy,
            `Scheduled ${check.scheduledDate} — slot ${slot.dayOfWeek} ${slot.date} ${slot.startTime} (${slot.teacherName}).`
          ),
          ...target.auditLog,
        ],
      };
      const saved = await saveAppDataAsync(
        {
          requests: data.requests.map((r) => (r.id === target.id ? updated : r)),
          slots: nextSlots,
        },
        opId,
        { baseData: data }
      );
      return res.json({ success: true, duplicate: false, request: saved.requests.find((r) => r.id === target.id)! });
    } catch (err: any) {
      console.error('[treatment/confirm] failed:', err?.message);
      return res.status(500).json({ error: 'TREATMENT_CONFIRM_FAILED', message: 'Treatment could not be saved.' });
    }
  });

  /**
   * POST /api/treatment/status { requestId, status, date? }
   * Direct status controls (compact indicators in the request details).
   * `status` is one of UNTREATED | PLANNED_TODAY | PLANNED_OTHER | REJECTED:
   * - UNTREATED: resets to NEW/untreated, releases any held seat/lesson.
   * - PLANNED_TODAY: APPROVED + today's date (keeps an assignment only when
   *   its own date is today).
   * - PLANNED_OTHER: APPROVED + the given date (requires YYYY-MM-DD).
   * - REJECTED: CANCELLED + rejected, releases any held seat/lesson.
   * Idempotent, audited, returns the updated request plus fresh slots so the
   * client stays consistent without a second fetch. AI interpretation is
   * never touched by status changes.
   */
  router.post('/status', requireAuth, treatmentLimit(), async (req, res) => {
    const { requestId, status, date } = req.body || {};
    if (!requestId || typeof requestId !== 'string') {
      return res.status(400).json({ error: 'MISSING_REQUEST_ID', message: 'Request identifier required.' });
    }
    if (status !== 'UNTREATED' && status !== 'PLANNED_TODAY' && status !== 'PLANNED_OTHER' && status !== 'REJECTED') {
      return res.status(400).json({ error: 'INVALID_STATUS', message: 'Unknown treatment status.' });
    }
    if (date !== undefined && (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date))) {
      return res.status(400).json({ error: 'INVALID_DATE', message: 'Date must be YYYY-MM-DD.' });
    }
    try {
      const opId = `trs-${Date.now().toString(36)}`;
      const data = await getAppDataAsync(opId);
      const target = data.requests.find((r) => r.id === requestId);
      if (!target) {
        return res.status(404).json({ error: 'REQUEST_NOT_FOUND', message: 'Request not found.' });
      }
      const performedBy = String((req as any).user?.email || 'coordinateur');
      const today = getTodayInAlgiers();
      const session = data.schoolSessions.find((s) => s.id === target.schoolSessionId) || null;
      if (status === 'PLANNED_OTHER') {
        if (!date) {
          return res.status(400).json({ error: 'MISSING_DATE', message: 'A date is required for another-day scheduling.' });
        }
        if (session && ((session.startDate && date < session.startDate) || (session.endDate && date > session.endDate))) {
          return res.status(422).json({ error: 'OUT_OF_SESSION', message: 'Date is outside the school session range.' });
        }
      }

      const transition = computeStatusTransition(target, status, date, data.slots, today, performedBy);
      if (transition.duplicate || !transition.updated) {
        return res.json({ success: true, duplicate: true, request: target, slots: data.slots });
      }
      const saved = await saveAppDataAsync(
        { requests: data.requests.map((r) => (r.id === target.id ? transition.updated! : r)), slots: transition.nextSlots || data.slots },
        opId,
        { baseData: data }
      );
      return res.json({
        success: true,
        duplicate: false,
        request: saved.requests.find((r) => r.id === target.id)!,
        slots: saved.slots,
      });
    } catch (err: any) {
      console.error('[treatment/status] failed:', err?.message);
      return res.status(500).json({ error: 'TREATMENT_STATUS_FAILED', message: 'Status could not be saved.' });
    }
  });

  /**
   * POST /api/treatment/bulk-status { requestIds: string[], status, date? }
   * Applies ONE treatment status to many selected requests. Distinct from
   * /bulk (which schedules makeup sessions): this only changes the canonical
   * persisted status. Per-request sequential commits so partial successes
   * persist and failed rows keep their previous state; reuses the exact
   * single-status transition (idempotent, audited, releases any held seat,
   * never touches AI interpretation). Duplicate ids in the batch are ignored.
   */
  router.post('/bulk-status', requireAuth, treatmentBulkLimit(), async (req, res) => {
    const { requestIds, status, date } = req.body || {};
    if (!Array.isArray(requestIds) || requestIds.length === 0) {
      return res.status(400).json({ error: 'MISSING_REQUEST_IDS', message: 'Non-empty requestIds array required.' });
    }
    if (requestIds.length > 100) {
      return res.status(400).json({ error: 'BULK_TOO_LARGE', message: 'Bulk status is limited to 100 requests per operation.' });
    }
    if (status !== 'UNTREATED' && status !== 'PLANNED_TODAY' && status !== 'PLANNED_OTHER' && status !== 'REJECTED') {
      return res.status(400).json({ error: 'INVALID_STATUS', message: 'Unknown treatment status.' });
    }
    if (date !== undefined && (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date))) {
      return res.status(400).json({ error: 'INVALID_DATE', message: 'Date must be YYYY-MM-DD.' });
    }
    if (status === 'PLANNED_OTHER' && !date) {
      return res.status(400).json({ error: 'MISSING_DATE', message: 'A date is required for another-day scheduling.' });
    }
    const performedBy = String((req as any).user?.email || 'coordinateur');
    const today = getTodayInAlgiers();
    const results: Array<{ requestId: string; ok: boolean; duplicate?: boolean; error?: string; message?: string }> = [];
    const updatedRequestIds: string[] = [];
    const seen = new Set<string>();
    try {
      const batchOpId = `tbs-${Date.now().toString(36)}`;
      const data = await getAppDataAsync(batchOpId);
      let workingRequests = data.requests;
      let workingSlots = data.slots;
      let dirty = false;

      for (const rawId of requestIds) {
        const requestId = typeof rawId === 'string' ? rawId : '';
        if (!requestId) {
          results.push({ requestId: '', ok: false, error: 'MISSING_REQUEST_ID', message: 'Request identifier required.' });
          continue;
        }
        if (seen.has(requestId)) {
          results.push({ requestId, ok: true, duplicate: true });
          continue;
        }
        seen.add(requestId);
        try {
          const target = workingRequests.find((r) => r.id === requestId);
          if (!target) {
            results.push({ requestId, ok: false, error: 'REQUEST_NOT_FOUND', message: 'Request not found.' });
            continue;
          }
          const session = data.schoolSessions.find((s) => s.id === target.schoolSessionId) || null;
          if (
            status === 'PLANNED_OTHER' &&
            session &&
            ((session.startDate && date < session.startDate) || (session.endDate && date > session.endDate))
          ) {
            results.push({ requestId, ok: false, error: 'OUT_OF_SESSION', message: 'Date is outside the school session range.' });
            continue;
          }
          const transition = computeStatusTransition(target, status, date, workingSlots, today, `${performedBy} (bulk status)`);
          if (transition.duplicate || !transition.updated) {
            results.push({ requestId, ok: true, duplicate: true });
            continue;
          }
          workingRequests = workingRequests.map((r) => (r.id === target.id ? transition.updated! : r));
          workingSlots = transition.nextSlots || workingSlots;
          dirty = true;
          updatedRequestIds.push(target.id);
          results.push({ requestId, ok: true });
        } catch (err: any) {
          results.push({ requestId, ok: false, error: 'BULK_STATUS_ITEM_FAILED', message: err?.message || 'Status could not be saved.' });
        }
      }

      const finalData = dirty
        ? await saveAppDataAsync(
            { requests: workingRequests, slots: workingSlots },
            batchOpId,
            { baseData: data }
          )
        : data;
      const updatedSet = new Set(updatedRequestIds);
      const updatedRequests = finalData.requests.filter((r) => updatedSet.has(r.id));
      const latestSlots = dirty ? finalData.slots : undefined;
      const okCount = results.filter((r) => r.ok).length;
      return res.json({
        success: true,
        okCount,
        failCount: results.length - okCount,
        results,
        requests: updatedRequests,
        slots: latestSlots,
      });
    } catch (err: any) {
      console.error('[treatment/bulk-status] failed:', err?.message);
      return res.status(500).json({ error: 'BULK_STATUS_FAILED', message: 'Bulk status could not be saved.' });
    }
  });

  /**
   * POST /api/treatment/bulk { items: [{ requestId, decision?, slotId?, lessonId?, scheduledDate? }] }
   * Confirms many requests in ONE atomic batch commit after validating
   * every item sequentially so sibling capacity/conflict updates apply across
   * the batch while failed rows are skipped cleanly.
   */
  router.post('/bulk', requireAuth, treatmentBulkLimit(), async (req, res) => {
    const { items } = req.body || {};
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'MISSING_ITEMS', message: 'Non-empty items array required.' });
    }
    if (items.length > 50) {
      return res.status(400).json({ error: 'BULK_TOO_LARGE', message: 'Bulk treatment is limited to 50 requests per operation.' });
    }
    const performedBy = String((req as any).user?.email || 'coordinateur');
    const results: Array<{ requestId: string; ok: boolean; duplicate?: boolean; error?: string; message?: string }> = [];
    try {
      const batchOpId = `trb-${Date.now().toString(36)}`;
      const data = await getAppDataAsync(batchOpId);
      let workingRequests = data.requests;
      let workingSlots = data.slots;
      let dirty = false;
      const today = getTodayInAlgiers();

      for (const raw of items) {
        const requestId = typeof raw?.requestId === 'string' ? raw.requestId : '';
        const decision: ConfirmDecision =
          raw?.decision === 'rejected'
            ? 'rejected'
            : raw?.decision === 'planned_today'
              ? 'planned_today'
              : raw?.decision === 'planned_other'
                ? 'planned_other'
                : 'scheduled';
        const slotId = typeof raw?.slotId === 'string' ? raw.slotId : undefined;
        const lessonId = typeof raw?.lessonId === 'string' ? raw.lessonId : undefined;
        const scheduledDate = typeof raw?.scheduledDate === 'string' ? raw.scheduledDate : undefined;
        if (!requestId) {
          results.push({ requestId: '', ok: false, error: 'MISSING_REQUEST_ID', message: 'Request identifier required.' });
          continue;
        }
        try {
          const target = workingRequests.find((r) => r.id === requestId);
          if (!target) {
            results.push({ requestId, ok: false, error: 'REQUEST_NOT_FOUND', message: 'Request not found.' });
            continue;
          }
          const session = data.schoolSessions.find((s) => s.id === target.schoolSessionId) || null;
          if (decision === 'planned_today' || decision === 'planned_other') {
            const transition = computeStatusTransition(
              target,
              decision === 'planned_today' ? 'PLANNED_TODAY' : 'PLANNED_OTHER',
              undefined,
              workingSlots,
              today,
              `${performedBy} (bulk)`
            );
            if (transition.duplicate || !transition.updated) {
              results.push({ requestId, ok: true, duplicate: true });
              continue;
            }
            workingRequests = workingRequests.map((r) => (r.id === target.id ? transition.updated! : r));
            workingSlots = transition.nextSlots || workingSlots;
            dirty = true;
            results.push({ requestId, ok: true });
            continue;
          }
          if (decision === 'rejected') {
            const check = validateTreatmentConfirm(target, workingSlots, decision, slotId, scheduledDate);
            if (!check.ok) {
              results.push({ requestId, ok: false, error: check.error, message: check.message });
              continue;
            }
            if (check.duplicate) {
              results.push({ requestId, ok: true, duplicate: true });
              continue;
            }
            const prevSlotId = target.confirmedSlotId;
            const nextSlots = prevSlotId
              ? workingSlots.map((s) => (s.id === prevSlotId ? { ...s, bookedCount: Math.max(0, s.bookedCount - 1) } : s))
              : workingSlots;
            const updated: MakeUpRequest = {
              ...target,
              status: 'CANCELLED',
              sourceStatus: 'rejected',
              confirmedSlotId: undefined,
              confirmedLesson: undefined,
              auditLog: [auditEntry('TREATMENT_DECISION', `${performedBy} (bulk)`, 'Request rejected by bulk decision.'), ...target.auditLog],
            };
            workingRequests = workingRequests.map((r) => (r.id === target.id ? updated : r));
            workingSlots = nextSlots;
            dirty = true;
            results.push({ requestId, ok: true });
            continue;
          }
          if (lessonId) {
            if (!session) {
              results.push({ requestId, ok: false, error: 'SESSION_MISMATCH', message: 'School session of the request not found.' });
              continue;
            }
            const scopedTt = data.timetable.filter((t) => t.schoolSessionId === target.schoolSessionId);
            const detGroup = resolveGroupAgainstPlanning(target, scopedTt, session);
            const check = validatePlanningConfirm(target, data.timetable, lessonId, session, today, {
              allRequests: workingRequests,
              resolvedGroups: detGroup.candidates,
            });
            if (!check.ok) {
              results.push({ requestId, ok: false, error: check.error, message: check.message });
              continue;
            }
            if (check.duplicate) {
              results.push({ requestId, ok: true, duplicate: true });
              continue;
            }
            const lesson = data.timetable.find((l) => l.id === check.lessonId)!;
            const prevSlotId = target.confirmedSlotId;
            const nextSlots = prevSlotId
              ? workingSlots.map((s) => (s.id === prevSlotId ? { ...s, bookedCount: Math.max(0, s.bookedCount - 1) } : s))
              : workingSlots;
            const updated: MakeUpRequest = {
              ...target,
              status: 'APPROVED',
              sourceStatus: check.scheduledDate === today ? 'planned_today' : 'planned_other_day',
              scheduledDate: check.scheduledDate,
              proposedSlotId: undefined,
              confirmedSlotId: undefined,
              confirmedLesson: {
                lessonId: lesson.id,
                date: lesson.date || check.scheduledDate || '',
                dayName: lesson.dayName,
                startTime: lesson.startTime,
                endTime: lesson.endTime,
                groupName: lesson.groupName,
                teacherName: lesson.teacherName,
                lessonTitle: lesson.lessonTitle || '',
              },
              availabilityStatus: 'BOOKING_APPROVED',
              auditLog: [
                auditEntry('TREATMENT_DECISION', `${performedBy} (bulk)`, `Scheduled ${check.scheduledDate} — Planning lesson ${lesson.groupName} ${lesson.date} ${lesson.startTime} (${lesson.teacherName}).`),
                ...target.auditLog,
              ],
            };
            workingRequests = workingRequests.map((r) => (r.id === target.id ? updated : r));
            workingSlots = nextSlots;
            dirty = true;
            results.push({ requestId, ok: true });
            continue;
          }
          const check = validateTreatmentConfirm(target, workingSlots, decision, slotId, scheduledDate, today, {
            allRequests: workingRequests,
          });
          if (!check.ok) {
            results.push({ requestId, ok: false, error: check.error, message: check.message });
            continue;
          }
          if (check.duplicate) {
            results.push({ requestId, ok: true, duplicate: true });
            continue;
          }
          const slot = workingSlots.find((s) => s.id === check.slotId)!;
          const prevSlotId = target.confirmedSlotId;
          const nextSlots = workingSlots.map((s) => {
            if (s.id === slot.id && s.id !== prevSlotId) return { ...s, bookedCount: s.bookedCount + 1 };
            if (prevSlotId && s.id === prevSlotId) return { ...s, bookedCount: Math.max(0, s.bookedCount - 1) };
            return s;
          });
          const updated: MakeUpRequest = {
            ...target,
            status: 'APPROVED',
            sourceStatus: check.scheduledDate === today ? 'planned_today' : 'planned_other_day',
            scheduledDate: check.scheduledDate,
            proposedSlotId: slot.id,
            confirmedSlotId: slot.id,
            confirmedLesson: undefined,
            availabilityStatus: 'BOOKING_APPROVED',
            auditLog: [
              auditEntry('TREATMENT_DECISION', `${performedBy} (bulk)`, `Scheduled ${check.scheduledDate} — slot ${slot.dayOfWeek} ${slot.date} ${slot.startTime} (${slot.teacherName}).`),
              ...target.auditLog,
            ],
          };
          workingRequests = workingRequests.map((r) => (r.id === target.id ? updated : r));
          workingSlots = nextSlots;
          dirty = true;
          results.push({ requestId, ok: true });
        } catch (itemErr: any) {
          // One problematic request never blocks its siblings.
          results.push({ requestId, ok: false, error: 'TREATMENT_CONFIRM_FAILED', message: 'Treatment could not be saved.' });
        }
      }
      const finalData = dirty
        ? await saveAppDataAsync(
            { requests: workingRequests, slots: workingSlots },
            batchOpId,
            { baseData: data }
          )
        : data;
      const okCount = results.filter((r) => r.ok).length;
      return res.json({
        success: true,
        okCount,
        failCount: results.length - okCount,
        results,
        requests: finalData.requests,
      });
    } catch (err: any) {
      console.error('[treatment/bulk] failed:', err?.message);
      return res.status(500).json({ error: 'TREATMENT_BULK_FAILED', message: 'Bulk treatment failed.', results });
    }
  });

  /**
   * POST /api/treatment/recommend-bulk { requestIds: string[] }
   * Batched analysis for BulkTreatmentModal: loads the datastore ONCE and
   * evaluates each request independently in isolated try/catch blocks so a
   * single bad row never causes HTTP connection stampedes or blocks siblings.
   */
  router.post('/recommend-bulk', requireAuth, treatmentBulkLimit(), async (req, res) => {
    const { requestIds } = req.body || {};
    if (!Array.isArray(requestIds) || requestIds.length === 0) {
      return res.status(400).json({ error: 'MISSING_REQUEST_IDS', message: 'Non-empty requestIds array required.' });
    }
    if (requestIds.length > 100) {
      return res.status(400).json({ error: 'BULK_TOO_LARGE', message: 'Bulk analysis is limited to 100 requests per operation.' });
    }
    try {
      const opId = `trrb-${Date.now().toString(36)}`;
      const data = await getAppDataAsync(opId);
      const seen = new Set<string>();
      const items: Array<{ requestId: string; ok: boolean; data?: Record<string, any>; error?: string; message?: string }> = [];
      for (const rawId of requestIds) {
        const requestId = typeof rawId === 'string' ? rawId : '';
        if (!requestId) {
          items.push({ requestId: '', ok: false, error: 'MISSING_REQUEST_ID', message: 'Request identifier required.' });
          continue;
        }
        if (seen.has(requestId)) continue;
        seen.add(requestId);
        try {
          const outcome = computeRecommendationForRequest(data, requestId, {
            eligibleOnly: true,
            includeGroupConflicts: true,
          });
          if (outcome.ok) {
            items.push({ requestId, ok: true, data: outcome.payload });
          } else {
            items.push({ requestId, ok: false, error: outcome.error, message: outcome.message });
          }
        } catch (itemErr: any) {
          console.error(`[treatment/recommend-bulk] item ${requestId} failed:`, itemErr?.message);
          items.push({
            requestId,
            ok: false,
            error: 'TREATMENT_RECOMMEND_FAILED',
            message: 'Treatment analysis failed.',
          });
        }
      }
      return res.json({ success: true, items });
    } catch (err: any) {
      console.error('[treatment/recommend-bulk] failed:', err?.message);
      return res.status(500).json({ error: 'TREATMENT_RECOMMEND_FAILED', message: 'Bulk treatment analysis failed.' });
    }
  });

  return router;
}
