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
import {
  analyzeRequest,
  GeminiError,
  getGeminiModel,
  suggestGroupMatch,
} from './geminiService.ts';
import { getAppDataAsync, saveAppDataAsync } from './dataStore.ts';
import {
  DEFAULT_SCHEDULING_CONFIG,
  evaluateCandidateSlots,
} from '../services/schedulingEngine.ts';
import { computeRequestSourceHash } from '../services/aiAnalysisUtils.ts';
import { distinctGroups, matchSubmittedGroup } from '../services/planningManage.ts';
import { getTodayInAlgiers } from '../services/sessionService.ts';
import { treatmentBulkLimit, treatmentLimit } from './rateLimit.ts';
import {
  AI_ANALYSIS_SCHEMA_VERSION,
  MakeUpRequest,
  RequestAIAnalysis,
} from '../types/index.ts';

if (typeof window !== 'undefined') {
  throw new Error('FATAL: src/server/treatmentRoutes.ts is server-only and must never be loaded in browser bundles.');
}

// ---------------------------------------------------------------------------
// Student-preference extraction (pure, testable)
// ---------------------------------------------------------------------------

/** An explicit date the student asked for, as YYYY-MM-DD, or null. */
export function parseStudentPreferredDate(req: Pick<MakeUpRequest, 'missedDate' | 'reason' | 'missedLessonTitle'>): string | null {
  const haystacks = [req.missedDate || '', req.reason || '', req.missedLessonTitle || ''];
  for (const hay of haystacks) {
    const text = String(hay);
    // ISO first (unambiguous).
    const iso = text.match(/\b(20\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])\b/);
    if (iso) return iso[0];
    // French free text DD/MM/YYYY or DD-MM-YYYY.
    const fr = text.match(/\b(0[1-9]|[12]\d|3[01])[\/.](0[1-9]|1[0-2])[\/.](20\d{2})\b/);
    if (fr) {
      const [, dd, mm, yyyy] = fr;
      const isoDate = `${yyyy}-${mm}-${dd}`;
      const d = new Date(`${isoDate}T12:00:00Z`);
      if (!isNaN(d.getTime())) return isoDate;
    }
  }
  return null;
}

/** Extracts every calendar date mentioned in free text (ISO + French DD/MM/YYYY). */
export function extractMentionedDates(text: string): string[] {
  const found: string[] = [];
  const push = (iso: string) => {
    if (/^20\d{2}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(iso) && !found.includes(iso)) {
      const d = new Date(`${iso}T12:00:00Z`);
      if (!isNaN(d.getTime())) found.push(iso);
    }
  };
  for (const m of String(text || '').matchAll(/\b(20\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])\b/g)) push(m[0]);
  for (const m of String(text || '').matchAll(/\b(0[1-9]|[12]\d|3[01])[\/.](0[1-9]|1[0-2])[\/.](20\d{2})\b/g)) {
    push(`${m[3]}-${m[2]}-${m[1]}`);
  }
  return found;
}

function levelsCompatible(a: string, b: string): boolean {
  const x = (a || '').trim().toLowerCase();
  const y = (b || '').trim().toLowerCase();
  return x === y || x.startsWith(`${y}.`) || y.startsWith(`${x}.`);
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
  searchedDates?: string[];
  reason?: string;
}

/**
 * Locates the actual missed lesson in real Planning records (Step 3).
 * Searches the resolved groups first, then all same-level groups when the
 * group is ambiguous. Never invents: reports found/ambiguous/missing
 * honestly with the searched dates preserved.
 */
export function resolveMissedLesson(
  req: Pick<MakeUpRequest, 'missedDate' | 'missedLessonTitle' | 'level'>,
  timetableScoped: Array<{ date?: string; dayName: string; startTime: string; endTime: string; groupName: string; level: string; teacherName: string; lessonTitle?: string }>,
  resolvedGroups: string[]
): ResolvedMissedLesson {
  const dates = extractMentionedDates(`${req.missedDate || ''} ${req.missedLessonTitle || ''}`);
  if (dates.length === 0) {
    return {
      found: false,
      reason: 'NO_PARSEABLE_DATE',
      searchedDates: [],
    };
  }
  const inScope = timetableScoped.filter((l) => l.date && dates.includes(l.date!) && levelsCompatible(l.level, req.level));
  if (inScope.length === 0) {
    return { found: false, reason: 'NO_LESSON_ON_DATE', searchedDates: dates };
  }
  const inGroup = resolvedGroups.length > 0
    ? inScope.filter((l) => resolvedGroups.some((g) => g.toLowerCase() === (l.groupName || '').toLowerCase()))
    : inScope;
  const pool = inGroup.length > 0 ? inGroup : inScope;
  if (pool.length === 1) {
    const l = pool[0];
    return {
      found: true,
      date: l.date,
      dayName: l.dayName,
      startTime: l.startTime,
      endTime: l.endTime,
      groupName: l.groupName,
      teacherName: l.teacherName,
      lessonTitle: l.lessonTitle,
      searchedDates: dates,
    };
  }
  return { found: false, reason: pool.length > 1 ? 'AMBIGUOUS_DATE' : 'NO_LESSON_ON_DATE', searchedDates: dates };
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
  req: Pick<MakeUpRequest, 'missedDate' | 'reason' | 'missedLessonTitle'>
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
  const dates = extractMentionedDates(text.slice(idx, idx + 80));
  return dates.length > 0 ? dates[0] : null;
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
  matchesPreference: boolean;
  /** Eligible slot on/after the student's "after date" lower bound. */
  satisfiesAfter: boolean;
  explanation: string;
  rejectionReasons: string[];
}

/**
 * Ranks engine recommendations with the mandated decision priority:
 * 1. eligible candidates matching an explicit student date preference first
 *    (by engine score), 2. then eligible candidates satisfying the
 *    "after date" lower bound, 3. then remaining eligible by engine score
 *    (engine already encodes proximity), 4. ineligible last (for honest
 *    "no session available" reporting). Pure — no network, no Gemini.
 */
export function rankCandidatesWithPreference(
  recs: Array<{
    slot: { id: string; date: string; dayOfWeek: string; startTime: string; endTime: string; teacherName: string; lessonTitle: string; level: string };
    score: number;
    isEligible: boolean;
    explanation: string;
    rejectionReasons: string[];
  }>,
  preferredDate: string | null,
  preferredAfter: string | null = null
): RankedCandidate[] {
  const mapped: RankedCandidate[] = recs.map((r) => ({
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
    matchesPreference: Boolean(preferredDate && r.isEligible && r.slot.date === preferredDate),
    satisfiesAfter: Boolean(r.isEligible && preferredAfter && r.slot.date >= preferredAfter),
    explanation: r.explanation,
    rejectionReasons: r.rejectionReasons,
  }));
  return mapped.sort((a, b) => {
    if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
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

/**
 * Narrows the timetable used for conflict detection to the student's own
 * resolved group(s). A make-up in another same-level group must not be
 * rejected because some unrelated group has class that day — only the
 * student's own sessions are real conflicts. Falls back to the full
 * session timetable when the group is unresolved (safe direction).
 */
export function scopeTimetableForConflict<
  T extends { schoolSessionId: string; groupName: string },
>(timetable: T[], sessionId: string, resolvedGroups: string[]): T[] {
  const scoped = timetable.filter((t) => t.schoolSessionId === sessionId);
  if (resolvedGroups.length === 0) return scoped;
  const lowered = new Set(resolvedGroups.map((g) => g.toLowerCase()));
  const own = scoped.filter((t) => lowered.has((t.groupName || '').toLowerCase()));
  return own.length > 0 ? own : scoped;
}

// ---------------------------------------------------------------------------
// Shared commit core (pure validation + mutation builders, testable)
// ---------------------------------------------------------------------------

export type ConfirmDecision = 'scheduled' | 'rejected';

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
  slots: Array<{ id: string; schoolSessionId: string; level: string; date: string; isActive: boolean; maxCapacity: number; bookedCount: number }>,
  decision: ConfirmDecision,
  slotId?: string,
  scheduledDate?: string,
  todayISO = ''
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
  if (slot.level.toLowerCase().trim() !== req.level.toLowerCase().trim()) {
    return { ok: false, error: 'LEVEL_MISMATCH', message: 'Slot level does not match the student level.' };
  }
  // Capacity revalidated at commit time. A request re-confirming the slot it
  // already holds is exempt (handled above); every other booking needs a seat.
  if (slot.bookedCount >= slot.maxCapacity) {
    return { ok: false, error: 'SLOT_FULL', message: 'Selected slot is full.' };
  }
  const date = scheduledDate && /^\d{4}-\d{2}-\d{2}$/.test(scheduledDate) ? scheduledDate : slot.date;
  if (todayISO && date < todayISO) {
    return { ok: false, error: 'DATE_PASSED', message: 'Selected session date has passed.' };
  }
  return { ok: true, slotId, scheduledDate: date };
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

function auditEntry(action: string, performedBy: string, details: string) {
  return {
    id: `aud-${Date.now().toString(36)}${Math.floor(Math.random() * 1296).toString(36).padStart(2, '0')}`,
    timestamp: new Date().toLocaleString(),
    action,
    performedBy,
    details: details.slice(0, 500),
  };
}

export function createTreatmentRouter(requireAuth: express.RequestHandler): express.Router {
  const router = express.Router();

  /**
   * POST /api/treatment/recommend { requestId }
   * Full treatment analysis for ONE request: original submission, group
   * interpretation (deterministic first, Gemini fallback advisory), engine
   * candidates ranked with student-preference priority, Gemini request
   * interpretation best-effort (never fabricated on failure).
   */
  router.post('/recommend', requireAuth, treatmentLimit(), async (req, res) => {
    const { requestId } = req.body || {};
    if (!requestId || typeof requestId !== 'string') {
      return res.status(400).json({ error: 'MISSING_REQUEST_ID', message: 'Request identifier required.' });
    }
    try {
      const opId = `trr-${Date.now().toString(36)}`;
      const data = await getAppDataAsync(opId);
      const target = data.requests.find((r) => r.id === requestId);
      if (!target) {
        return res.status(404).json({ error: 'REQUEST_NOT_FOUND', message: 'Request not found.' });
      }
      const session = data.schoolSessions.find((s) => s.id === target.schoolSessionId);
      if (!session) {
        return res.status(422).json({ error: 'SESSION_MISMATCH', message: 'School session of the request not found.' });
      }

      // Already-treated requests return their persisted outcome (idempotent
      // review): never recompute a "new" recommendation over a decision.
      if (target.confirmedSlotId || target.status === 'CANCELLED' || target.status === 'CONFIRMED' || target.status === 'COMPLETED') {
        const slot = data.slots.find((s) => s.id === target.confirmedSlotId);
        return res.json({
          success: true,
          alreadyTreated: true,
          request: target,
          session: { id: session.id, name: session.name, shortCode: session.shortCode },
          candidates: [],
          preferredDate: parseStudentPreferredDate(target),
          outcome: slot
            ? { slotId: slot.id, date: slot.date, startTime: slot.startTime, teacherName: slot.teacherName }
            : { rejected: target.status === 'CANCELLED' },
        });
      }

      // Group interpretation: deterministic first (no AI call); Gemini only
      // as an advisory fallback. Original text always preserved verbatim.
      const scopedTimetable = data.timetable.filter((t) => t.schoolSessionId === target.schoolSessionId);
      const groupCandidates = distinctGroups(scopedTimetable).slice(0, 80);
      const det = matchSubmittedGroup(target.regularGroupId || '', groupCandidates);
      let groupMatch: { state: string; candidates: string[]; aiExplanation?: string } = {
        state: det.state,
        candidates: det.candidates,
      };
      if ((det.state === 'ambiguous' || det.state === 'unmatched') && groupCandidates.length > 0) {
        try {
          const ai = await suggestGroupMatch(
            { submittedGroup: target.regularGroupId || '', level: target.level, sessionLabel: session.shortCode },
            groupCandidates
          );
          if (ai.candidate) {
            groupMatch = { state: 'ai-suggested', candidates: [ai.candidate], aiExplanation: ai.explanation };
          }
        } catch {
          // Advisory only — deterministic result stands.
        }
      }

      // Student scheduling constraints from free text: exact preferred date
      // plus an "after date" lower bound ("préférablement après le …").
      const preferredAfter = parseStudentPreferredAfter(target);

      // Gemini request interpretation (best-effort), grounded in the real
      // candidate groups + Planning extract so it interprets the submitted
      // group and dates against authoritative records. On failure the engine
      // ranking still runs on real Planning data; the failure is reported.
      let aiAnalysis: RequestAIAnalysis | undefined;
      let aiUnavailable: string | undefined;
      try {
        const needsFresh =
          !target.aiAnalysis ||
          target.aiAnalysis.status !== 'AVAILABLE' ||
          target.aiAnalysis.sourceHash !== computeRequestSourceHash(target);
        if (needsFresh) {
          const planningContext = buildPlanningContext(
            scopedTimetable,
            groupMatch.candidates || [],
            target.level,
            preferredAfter || parseStudentPreferredDate(target)
          );
          const validated = await analyzeRequest({
            requestId: target.id,
            sessionShortCode: session.shortCode,
            level: target.level,
            regularGroupId: target.regularGroupId,
            regularSchedule: target.regularSchedule,
            regularTeacherName: target.regularTeacherName,
            missedLessonNumber: target.missedLessonNumber,
            missedLessonTitle: target.missedLessonTitle,
            missedDate: target.missedDate,
            reason: target.reason,
            submissionDate: target.submissionDate,
            candidateGroups: groupCandidates.slice(0, 40),
            planningContext,
          });
          aiAnalysis = {
            requestId: target.id,
            schoolSessionId: target.schoolSessionId,
            status: 'AVAILABLE',
            model: getGeminiModel(),
            schemaVersion: AI_ANALYSIS_SCHEMA_VERSION,
            analyzedAt: new Date().toISOString(),
            sourceHash: computeRequestSourceHash(target),
            ...validated,
            retryCount: target.aiAnalysis?.retryCount || 0,
          };
          const current = await getAppDataAsync(`${opId}:ai`);
          await saveAppDataAsync(
            { requests: current.requests.map((r) => (r.id === target.id ? { ...r, aiAnalysis } : r)) },
            `${opId}:ai`
          );
        } else {
          aiAnalysis = target.aiAnalysis;
        }
      } catch (aiErr: any) {
        aiUnavailable = aiErr instanceof GeminiError ? aiErr.code : 'GEMINI_UNAVAILABLE';
        aiAnalysis = target.aiAnalysis?.status === 'AVAILABLE' ? target.aiAnalysis : undefined;
      }

      // Resolved groups for Planning lookups: deterministic or AI-suggested
      // candidates; empty when nothing matched (search stays level-wide).
      const resolvedGroups = groupMatch.candidates || [];

      // Step 3 — locate the actual missed lesson + regular schedule in the
      // real Planning. Both are advisory: unknown values are explained and
      // the alternative search continues regardless. Uses `target` (the
      // record loaded above) — `current` is only defined after the reload
      // below; referencing it here threw a TDZ ReferenceError (HTTP 500).
      const missedLesson = resolveMissedLesson(target, scopedTimetable, resolvedGroups);
      const regularSchedule = resolveRegularSchedule(target, scopedTimetable, resolvedGroups);

      // Authoritative engine evaluation + preference-priority ranking.
      // Conflict detection is scoped to the student's own resolved group:
      // a same-level make-up must not be rejected because an unrelated
      // group has class at that time.
      const fresh = await getAppDataAsync(`${opId}:slots`);
      const current = fresh.requests.find((r) => r.id === target.id) || target;
      const conflictTimetable = scopeTimetableForConflict(fresh.timetable, target.schoolSessionId, resolvedGroups);
      const recs = evaluateCandidateSlots(
        current,
        fresh.slots,
        conflictTimetable,
        fresh.requests.filter((r) => r.id !== current.id && (r.status === 'CONFIRMED' || r.status === 'APPROVED')),
        fresh.schedulingConfig || DEFAULT_SCHEDULING_CONFIG
      );
      const preferredDate = parseStudentPreferredDate(current);
      const candidates = rankCandidatesWithPreference(recs, preferredDate, preferredAfter);

      // Honest zero-result explanation: aggregate the real blocking
      // constraints instead of a generic warning.
      let noSessionExplanation: string[] = [];
      if (!candidates.some((c) => c.eligible)) {
        const counts = new Map<string, number>();
        for (const c of candidates) {
          for (const reason of c.rejectionReasons) {
            const short = reason.split(':')[0].slice(0, 90);
            counts.set(short, (counts.get(short) || 0) + 1);
          }
        }
        noSessionExplanation = [...counts.entries()]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 3)
          .map(([reason, n]) => `${reason} ×${n}`);
        if (candidates.length === 0) {
          noSessionExplanation = ['NO_MAKEUP_SLOTS_CONFIGURED'];
        }
      }

      return res.json({
        success: true,
        alreadyTreated: false,
        request: current,
        session: { id: session.id, name: session.name, shortCode: session.shortCode },
        submittedGroupOriginal: current.regularGroupId,
        groupMatch,
        missedLesson,
        regularSchedule,
        preferredDate,
        preferredAfter,
        aiAnalysis,
        aiUnavailable,
        candidates,
        noSessionExplanation,
      });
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
    const { requestId, decision, slotId, scheduledDate } = req.body || {};
    if (!requestId || typeof requestId !== 'string') {
      return res.status(400).json({ error: 'MISSING_REQUEST_ID', message: 'Request identifier required.' });
    }
    if (decision !== 'scheduled' && decision !== 'rejected') {
      return res.status(400).json({ error: 'INVALID_DECISION', message: 'Decision must be scheduled or rejected.' });
    }
    if (scheduledDate !== undefined && (typeof scheduledDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(scheduledDate))) {
      return res.status(400).json({ error: 'INVALID_DATE', message: 'Scheduled date must be YYYY-MM-DD.' });
    }
    try {
      const opId = `trc-${Date.now().toString(36)}`;
      const data = await getAppDataAsync(opId);
      const target = data.requests.find((r) => r.id === requestId);
      if (!target) {
        return res.status(404).json({ error: 'REQUEST_NOT_FOUND', message: 'Request not found.' });
      }
      const performedBy = String((req as any).user?.email || 'coordinateur');

      const check = validateTreatmentConfirm(target, data.slots, decision, slotId, scheduledDate);
      if (!check.ok) {
        return res.status(422).json({ error: check.error, message: check.message });
      }
      if (check.duplicate) {
        const saved = data.requests.find((r) => r.id === requestId)!;
        return res.json({ success: true, duplicate: true, request: saved });
      }

      if (decision === 'rejected') {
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
          proposedSlotId: target.proposedSlotId,
          auditLog: [auditEntry('TREATMENT_DECISION', performedBy, 'Request rejected by administrator decision.'), ...target.auditLog],
        };
        const saved = await saveAppDataAsync(
          {
            requests: data.requests.map((r) => (r.id === target.id ? updated : r)),
            slots: nextSlots,
          },
          opId
        );
        return res.json({ success: true, duplicate: false, request: saved.requests.find((r) => r.id === target.id)! });
      }

      // scheduled -----------------------------------------------------------
      const slot = data.slots.find((s) => s.id === check.slotId)!;
      // Same-day vs other-day source color follows the persisted date so
      // row colors (Task.md §7) reflect the real assignment.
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
        opId
      );
      return res.json({ success: true, duplicate: false, request: saved.requests.find((r) => r.id === target.id)! });
    } catch (err: any) {
      console.error('[treatment/confirm] failed:', err?.message);
      return res.status(500).json({ error: 'TREATMENT_CONFIRM_FAILED', message: 'Treatment could not be saved.' });
    }
  });

  /**
   * POST /api/treatment/bulk { items: [{ requestId, decision?, slotId?, scheduledDate? }] }
   * Confirms many requests in ONE operation with per-request sequential
   * commits: successes persist even when siblings fail; each result reported
   * individually; retries skip already-confirmed identical decisions.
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
      for (const raw of items) {
        const requestId = typeof raw?.requestId === 'string' ? raw.requestId : '';
        const decision: ConfirmDecision = raw?.decision === 'rejected' ? 'rejected' : 'scheduled';
        const slotId = typeof raw?.slotId === 'string' ? raw.slotId : undefined;
        const scheduledDate = typeof raw?.scheduledDate === 'string' ? raw.scheduledDate : undefined;
        if (!requestId) {
          results.push({ requestId: '', ok: false, error: 'MISSING_REQUEST_ID', message: 'Request identifier required.' });
          continue;
        }
        try {
          const opId = `trb-${Date.now().toString(36)}-${results.length}`;
          const data = await getAppDataAsync(opId);
          const target = data.requests.find((r) => r.id === requestId);
          if (!target) {
            results.push({ requestId, ok: false, error: 'REQUEST_NOT_FOUND', message: 'Request not found.' });
            continue;
          }
          const check = validateTreatmentConfirm(target, data.slots, decision, slotId, scheduledDate);
          if (!check.ok) {
            results.push({ requestId, ok: false, error: check.error, message: check.message });
            continue;
          }
          if (check.duplicate) {
            results.push({ requestId, ok: true, duplicate: true });
            continue;
          }
          if (decision === 'rejected') {
            const prevSlotId = target.confirmedSlotId;
            const nextSlots = prevSlotId
              ? data.slots.map((s) => (s.id === prevSlotId ? { ...s, bookedCount: Math.max(0, s.bookedCount - 1) } : s))
              : data.slots;
            const updated: MakeUpRequest = {
              ...target,
              status: 'CANCELLED',
              sourceStatus: 'rejected',
              confirmedSlotId: undefined,
              auditLog: [auditEntry('TREATMENT_DECISION', `${performedBy} (bulk)`, 'Request rejected by bulk decision.'), ...target.auditLog],
            };
            await saveAppDataAsync(
              { requests: data.requests.map((r) => (r.id === target.id ? updated : r)), slots: nextSlots },
              opId
            );
            results.push({ requestId, ok: true });
            continue;
          }
          const slot = data.slots.find((s) => s.id === check.slotId)!;
          const prevSlotId = target.confirmedSlotId;
          const nextSlots = data.slots.map((s) => {
            if (s.id === slot.id && s.id !== prevSlotId) return { ...s, bookedCount: s.bookedCount + 1 };
            if (prevSlotId && s.id === prevSlotId) return { ...s, bookedCount: Math.max(0, s.bookedCount - 1) };
            return s;
          });
          const updated: MakeUpRequest = {
            ...target,
            status: 'APPROVED',
            sourceStatus: check.scheduledDate === getTodayInAlgiers() ? 'planned_today' : 'planned_other_day',
            scheduledDate: check.scheduledDate,
            proposedSlotId: slot.id,
            confirmedSlotId: slot.id,
            availabilityStatus: 'BOOKING_APPROVED',
            auditLog: [
              auditEntry('TREATMENT_DECISION', `${performedBy} (bulk)`, `Scheduled ${check.scheduledDate} — slot ${slot.dayOfWeek} ${slot.date} ${slot.startTime} (${slot.teacherName}).`),
              ...target.auditLog,
            ],
          };
          await saveAppDataAsync(
            { requests: data.requests.map((r) => (r.id === target.id ? updated : r)), slots: nextSlots },
            opId
          );
          results.push({ requestId, ok: true });
        } catch (itemErr: any) {
          // One problematic request never blocks its siblings.
          results.push({ requestId, ok: false, error: 'TREATMENT_CONFIRM_FAILED', message: 'Treatment could not be saved.' });
        }
      }
      const fresh = await getAppDataAsync(`trb-done-${Date.now().toString(36)}`);
      const okCount = results.filter((r) => r.ok).length;
      return res.json({
        success: true,
        okCount,
        failCount: results.length - okCount,
        results,
        requests: fresh.requests,
      });
    } catch (err: any) {
      console.error('[treatment/bulk] failed:', err?.message);
      return res.status(500).json({ error: 'TREATMENT_BULK_FAILED', message: 'Bulk treatment failed.', results });
    }
  });

  return router;
}
