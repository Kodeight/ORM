/**
 * @file makeupAgentMatching.ts
 * Pure server-side intelligent makeup matching & constraint extraction for the
 * ORM Gemini AI Agent (Part 4 specification).
 *
 * - Reads existing MakeUpRequest fields only (especially `missedDateRaw`,
 *   `missedDate`, `missedDates`, and `reason`). Never requires extra form fields.
 * - Distinguishes hard requirements ("only Monday", "pas le jeudi") from soft
 *   preferences ("would prefer Monday", "with Group B", "with Karim").
 * - Enforces all mandatory conflict rules across real Planning + MakeUpSlot records:
 *   1. Never propose the missed lesson occurrence / original missed date for the student.
 *   2. Reject any candidate date where the student's original group already has a lesson.
 *   3. Reject any candidate where the candidate teacher already teaches another overlapping lesson.
 *   4. Enforce level compatibility, future/session date bounds, capacity, and lesson identity.
 *   5. Enforce student hard requirements; never fabricate or ignore constraints.
 */

import { AppDataPayload } from './dataStore.ts';
import { analyzeMentionedDates, extractMentionedDates } from '../services/dateText.ts';
import { getTodayInAlgiers } from '../services/sessionService.ts';
import {
  distinctGroups,
  distinctTeachers,
  formatGroupWithLevel,
  levelsCompatible,
  normalizeGroupName,
  resolveGroupAgainstPlanning,
  stripSessionLabel,
} from '../services/planningManage.ts';
import {
  baseLevel,
  isSameCalendarDay,
  lessonIdentitiesMatch,
  lessonIdentity,
  missedIdentityForRequest,
  parseStudentPreferredAfter,
  rangesOverlap,
  resolveEffectiveLevel,
  resolveMissedLesson,
} from './treatmentRoutes.ts';
import { MakeUpRequest, MakeUpSlot, SchoolSession, TimetableSlot } from '../types/index.ts';

if (typeof window !== 'undefined') {
  throw new Error('FATAL: src/server/makeupAgentMatching.ts is server-only.');
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type AgentProposalStatus =
  | 'Suitable'
  | 'Needs review'
  | 'No suitable session found'
  | 'Student message unclear';

export interface StudentConstraintsParsed {
  originalMessage: string;
  interpretedMissedDates: string[];
  invalidCalendarDatesDetected: boolean;
  /** ISO weekdays 1 (Mon) .. 7 (Sun) that MUST be satisfied. */
  requiredWeekdays: number[];
  /** ISO weekdays 1..7 that MUST be avoided. */
  forbiddenWeekdays: number[];
  /** Specific dates explicitly excluded by student (YYYY-MM-DD). */
  forbiddenDates: string[];
  /** Specific dates explicitly preferred or required as makeup date. */
  preferredMakeupDates: string[];
  requiredAfterDate: string | null;
  preferredAfterDate: string | null;
  /** Preferred ISO weekdays (soft). */
  preferredWeekdays: number[];
  requiredTimeWindow: 'morning' | 'afternoon' | 'evening' | null;
  preferredTimeWindow: 'morning' | 'afternoon' | 'evening' | null;
  requiredGroupNames: string[];
  preferredGroupNames: string[];
  requiredTeacherNames: string[];
  preferredTeacherNames: string[];
  preferSameTeacher: boolean;
  contradictions: string[];
  vagueOrMissingInfo: string[];
}

export interface AgentCandidateSummary {
  sourceType: 'planning' | 'slot';
  lessonId?: string;
  slotId?: string;
  date: string;
  dayName: string;
  startTime: string;
  endTime: string;
  groupName: string;
  teacherName: string;
  lessonTitle: string;
  level: string;
  capacityLabel: string;
  capacityVerified: boolean;
  matchedPreferences: string[];
  score: number;
  isSameDay?: boolean;
}

export interface AgentMakeupProposal {
  requestId: string;
  studentName: string;
  level: string;
  originalGroup: string;
  resolvedGroup: string | null;
  groupResolutionState: string;
  missedLesson: string;
  missedLessonResolved: boolean;
  originalMissedDate: string;
  originalStudentMessage: string;
  extractedConstraints: {
    missedDates: string[];
    hardRequirements: string[];
    preferences: string[];
    ambiguityNotes: string[];
  };
  status: AgentProposalStatus;
  bestCandidate: AgentCandidateSummary | null;
  alternatives: AgentCandidateSummary[];
  conflictVerification: {
    ownGroupChecked: boolean;
    ownGroupConflictFree: boolean;
    teacherConflictFree: boolean;
    missedOccurrenceExcluded: boolean;
    capacityStatus: 'verified' | 'unverified' | 'full';
    summary: string;
  };
  rejectedSummary: string[];
  reason: string;
}

export interface BulkMakeupProposalReport {
  sessionId: string;
  sessionCode: string;
  generatedAt: string;
  counts: {
    total: number;
    suitable: number;
    needsReview: number;
    noSuitable: number;
    unclear: number;
  };
  proposals: AgentMakeupProposal[];
}

// ---------------------------------------------------------------------------
// Linguistic & calendar parsing helpers (FR / EN / Darija hints)
// ---------------------------------------------------------------------------

const WEEKDAY_TOKENS: Array<{ re: RegExp; isoDay: number; labelFr: string; labelEn: string }> = [
  { re: /\b(?:lundi|lun|monday|mon)\b/gi, isoDay: 1, labelFr: 'Lundi', labelEn: 'Monday' },
  { re: /\b(?:mardi|mar|tuesday|tue)\b/gi, isoDay: 2, labelFr: 'Mardi', labelEn: 'Tuesday' },
  { re: /\b(?:mercredi|mer|wednesday|wed)\b/gi, isoDay: 3, labelFr: 'Mercredi', labelEn: 'Wednesday' },
  { re: /\b(?:jeudi|jeu|thursday|thu)\b/gi, isoDay: 4, labelFr: 'Jeudi', labelEn: 'Thursday' },
  { re: /\b(?:vendredi|ven|friday|fri)\b/gi, isoDay: 5, labelFr: 'Vendredi', labelEn: 'Friday' },
  { re: /\b(?:samedi|sam|saturday|sat)\b/gi, isoDay: 6, labelFr: 'Samedi', labelEn: 'Saturday' },
  { re: /\b(?:dimanche|dim|sunday|sun)\b/gi, isoDay: 7, labelFr: 'Dimanche', labelEn: 'Sunday' },
];

export function isoWeekdayFromDate(isoDate: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return null;
  const d = new Date(`${isoDate}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return null;
  const jsDay = d.getUTCDay(); // 0=Sun..6=Sat
  return jsDay === 0 ? 7 : jsDay;
}

function weekdayLabel(isoDay: number, lang: 'fr' | 'en' = 'fr'): string {
  const hit = WEEKDAY_TOKENS.find((w) => w.isoDay === isoDay);
  if (!hit) return String(isoDay);
  return lang === 'en' ? hit.labelEn : hit.labelFr;
}

function stripAccentsLower(s: string): string {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeIsoBound(s?: string): string {
  const v = (s || '').trim();
  if (!v) return '';
  if (/^\d{4}-\d{2}-\d{2}/.test(v)) return v.slice(0, 10);
  const dm = /^(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{4})$/.exec(v);
  if (dm) return `${dm[3]}-${dm[2].padStart(2, '0')}-${dm[1].padStart(2, '0')}`;
  return '';
}

function parseStartHour(time: string): number | null {
  const m = /^(\d{1,2})[:h](\d{2})/i.exec((time || '').trim());
  if (!m) return null;
  return parseInt(m[1], 10);
}

function timeMatchesWindow(startTime: string, win: 'morning' | 'afternoon' | 'evening'): boolean {
  const h = parseStartHour(startTime);
  if (h === null) return true;
  if (win === 'morning') return h < 12;
  if (win === 'afternoon') return h >= 12 && h < 17;
  return h >= 17;
}

/**
 * Extracts student missed date(s), hard scheduling constraints, soft preferences,
 * and ambiguity/contradiction signals from existing request fields without
 * modifying or discarding original verbatim messages.
 */
export function parseStudentMakeupConstraints(
  req: Pick<
    MakeUpRequest,
    'missedDate' | 'missedDateRaw' | 'missedDates' | 'missedLessonTitle' | 'missedLessonNumber' | 'reason' | 'level'
  >,
  sessionGroups: string[],
  sessionTeachers: string[],
  referenceDate?: Date
): StudentConstraintsParsed {
  const rawDatePart = (req.missedDateRaw || '').trim();
  const datePart = (req.missedDate || '').trim();
  const reasonPart = (req.reason || '').trim();
  const originalMessage = [rawDatePart, reasonPart].filter(Boolean).join(' · ') || datePart;

  const dedicatedCombined = [rawDatePart, datePart, (req.missedDates || []).join(' ')].filter(Boolean).join(' ');
  const dateAnalysis = analyzeMentionedDates(dedicatedCombined, { allowBareDay: true, referenceDate });
  const titleDates = extractMentionedDates(req.missedLessonTitle || '', { allowBareDay: false, referenceDate });
  const interpretedMissedDates = [...new Set([...dateAnalysis.validDates, ...titleDates])];

  // Combine missedDateRaw + reason for constraint/preference extraction.
  const combinedText = [rawDatePart, reasonPart].filter(Boolean).join('\n');
  const norm = stripAccentsLower(combinedText);

  const requiredWeekdays = new Set<number>();
  const forbiddenWeekdays = new Set<number>();
  const preferredWeekdays = new Set<number>();
  const forbiddenDates = new Set<string>();
  const preferredMakeupDates = new Set<string>();
  const contradictions: string[] = [];
  const vagueOrMissingInfo: string[] = [];

  // Analyze clauses split by punctuation / conjunctions to classify weekday & preference intent.
  const clauses = norm.split(/[.;!?\n]+|(?:,\s*|\s+(?:et|and|mais|but)\s+)/i).map((c) => c.trim()).filter(Boolean);

  for (const clause of clauses) {
    const mentionsHardInclude = /\b(seulement|uniquement|only|exclusivement|ne\s+peux?\s+que|ne\s+pouvons\s+que|can\s+only|available\s+only)\b/i.test(clause);
    const mentionsHardExclude = /\b(pas|jamais|sauf|impossible|indisponible|cannot|can't|not\s+available|unable|except|avoid|eviter)\b/i.test(clause);
    const mentionsAbsent = /\babsent(?:e|s|es)?\b/i.test(clause);
    const isPastAbsenceStatement = /\b(j['’]?\s*etais|etait|j['’]?\s*ai\s+ete|suis\s+absent|absent(?:e)?\s+(?:le|du|en|a))\b/i.test(clause);
    const mentionsSoftPref = /\b(prefer|prefere|preference|idealement|si possible|would prefer|preferably|arrange|arrangerait|souhaite|aimerai|plutot)\b/i.test(clause);
    const mentionsMakeupIntent = /\b(rattraper|rattrapage|recuperer|makeup|make-up|attend|assister|rejoindre|disponible|libre)\b/i.test(clause);

    for (const w of WEEKDAY_TOKENS) {
      if (w.re.test(clause)) {
        w.re.lastIndex = 0;
        if ((mentionsHardExclude || (mentionsAbsent && !isPastAbsenceStatement)) && !mentionsHardInclude) {
          forbiddenWeekdays.add(w.isoDay);
        } else if (mentionsHardInclude) {
          requiredWeekdays.add(w.isoDay);
        } else if (mentionsSoftPref || mentionsMakeupIntent) {
          preferredWeekdays.add(w.isoDay);
        }
      }
      w.re.lastIndex = 0;
    }

    // Specific date exclusion or preference inside free text
    const clauseDates = extractMentionedDates(clause, { allowBareDay: false, referenceDate });
    if (clauseDates.length > 0) {
      if (mentionsHardExclude) {
        clauseDates.forEach((d) => forbiddenDates.add(d));
      } else if (mentionsSoftPref || mentionsMakeupIntent) {
        clauseDates.forEach((d) => preferredMakeupDates.add(d));
      }
    }
  }

  // Time windows
  let requiredTimeWindow: 'morning' | 'afternoon' | 'evening' | null = null;
  let preferredTimeWindow: 'morning' | 'afternoon' | 'evening' | null = null;
  for (const clause of clauses) {
    const isHard = /\b(seulement|uniquement|only|exclusivement|ne\s+peux?\s+que|que\s+l[ea']|que\s+les)\b/i.test(clause);
    const isPref = /\b(prefer|prefere|preference|idealement|si possible|plutot|would prefer)\b/i.test(clause);
    let win: 'morning' | 'afternoon' | 'evening' | null = null;
    if (/\b(matin|morning|0[89]h|1[01]h)\b/i.test(clause)) win = 'morning';
    else if (/\b(apres-midi|apres midi|afternoon|1[3456]h)\b/i.test(clause)) win = 'afternoon';
    else if (/\b(soir|soiree|evening|1[789]h|20h|apres 17h|apres 18h|after 17|after 18)\b/i.test(clause)) win = 'evening';
    if (win) {
      if (isHard) requiredTimeWindow = win;
      else if (isPref || !/\b(manque|rate|absent|absente|missed)\b/i.test(clause)) preferredTimeWindow = win;
    }
  }

  // Required/Preferred after date
  const preferredAfterDate = parseStudentPreferredAfter(req as MakeUpRequest, referenceDate);
  const hardAfterMatch = /\b(seulement apres|uniquement apres|impossible avant|pas avant|only after|not before)\b/.test(norm);
  const requiredAfterDate = hardAfterMatch ? preferredAfterDate : null;

  // Group mentions against real session groups
  const requiredGroupNames: string[] = [];
  const preferredGroupNames: string[] = [];
  for (const grp of sessionGroups) {
    const gNorm = stripAccentsLower(grp);
    if (!gNorm || gNorm.length < 2) continue;
    const escaped = gNorm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const gBase = stripAccentsLower(stripSessionLabel(grp.toUpperCase())).replace(/[-_/\s]+$/, '');
    const coreLetterMatch = /^[ab][12](?:\.[12])?\s*[-_/]?\s*([a-z0-9]{1,3})$/i.exec(gBase);
    const shortPart = coreLetterMatch ? coreLetterMatch[1] : '';
    const shortRe = shortPart
      ? new RegExp(`\\b(?:avec|with|en|in)?\\s*(?:le\\s+)?(?:groupe?|grp)\\s+${shortPart.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i')
      : null;
    const directHit = new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, 'i').test(norm);
    const shortHit = shortRe ? shortRe.test(norm) : false;
    if (directHit || shortHit) {
      const relevantClause = clauses.find((c) => c.includes(gNorm) || (shortRe && shortRe.test(c))) || norm;
      if (/\b(seulement|uniquement|only)\b/i.test(relevantClause)) {
        if (!requiredGroupNames.includes(grp)) requiredGroupNames.push(grp);
      } else {
        if (!preferredGroupNames.includes(grp)) preferredGroupNames.push(grp);
      }
    }
  }

  // Teacher mentions against real teachers
  const requiredTeacherNames: string[] = [];
  const preferredTeacherNames: string[] = [];
  for (const teacher of sessionTeachers) {
    const tNorm = stripAccentsLower(teacher);
    if (!tNorm) continue;
    const parts = tNorm.split(' ').filter((p) => p.length >= 3 && !/^(herr|frau|prof|mr|mme|dr)$/i.test(p));
    const matched = parts.some((p) => new RegExp(`\\b${p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(norm));
    if (matched) {
      const relevantClause = clauses.find((c) => parts.some((p) => c.includes(p))) || norm;
      if (/\b(seulement|uniquement|only)\b/i.test(relevantClause)) {
        if (!requiredTeacherNames.includes(teacher)) requiredTeacherNames.push(teacher);
      } else if (!/\b(pas avec|sauf|without)\b/i.test(relevantClause)) {
        if (!preferredTeacherNames.includes(teacher)) preferredTeacherNames.push(teacher);
      }
    }
  }
  const preferSameTeacher = /\b(meme prof|meme enseignant|same teacher)\b/i.test(norm);

  // Detect contradictions
  for (const reqDay of requiredWeekdays) {
    if (forbiddenWeekdays.has(reqDay)) {
      contradictions.push(
        `Contradiction détectée dans le message élève : ${weekdayLabel(reqDay)} est à la fois exigé et exclu.`
      );
    }
  }
  if (dateAnalysis.rejectedCount > 0 && dateAnalysis.validDates.length === 0) {
    contradictions.push(`Date mentionnée invalide dans le calendrier : "${rawDatePart || datePart}".`);
  }

  // Detect vague / unparseable missed date or unidentifiable student messages
  const normPlain = norm.replace(/[’']/g, "'");
  const hasLessonInfo = req.missedLessonNumber > 0 || Boolean(lessonIdentity(req.missedLessonNumber, req.missedLessonTitle));
  if (
    interpretedMissedDates.length === 0 &&
    !hasLessonInfo &&
    (/\b(semaine derniere|semaine passee|last week|je ne sais plus|je sais pas|aucune idee|n'importe quand|peu importe|comme vous voulez|oublie|plusieurs cours|quelques jours)\b/i.test(normPlain) ||
      Boolean(rawDatePart) ||
      (!rawDatePart && !datePart))
  ) {
    vagueOrMissingInfo.push(
      'Le message élève ne permet pas d’identifier avec certitude la date ou la leçon manquée.'
    );
  }

  return {
    originalMessage,
    interpretedMissedDates,
    invalidCalendarDatesDetected: dateAnalysis.rejectedCount > 0 && dateAnalysis.validDates.length === 0,
    requiredWeekdays: [...requiredWeekdays],
    forbiddenWeekdays: [...forbiddenWeekdays],
    forbiddenDates: [...forbiddenDates],
    preferredMakeupDates: [...preferredMakeupDates],
    requiredAfterDate,
    preferredAfterDate,
    preferredWeekdays: [...preferredWeekdays],
    requiredTimeWindow,
    preferredTimeWindow,
    requiredGroupNames,
    preferredGroupNames,
    requiredTeacherNames,
    preferredTeacherNames,
    preferSameTeacher,
    contradictions,
    vagueOrMissingInfo,
  };
}

// ---------------------------------------------------------------------------
// Candidate Evaluation Engine (Part 4.4 Rules 1–5)
// ---------------------------------------------------------------------------

function normalizeTeacher(name: string): string {
  return stripAccentsLower(name).replace(/^(herr|frau|prof|mr|mme|dr)\.?\s+/, '');
}

function teachersMatch(a: string, b: string): boolean {
  const na = normalizeTeacher(a);
  const nb = normalizeTeacher(b);
  if (!na || !nb || na === 'non assigne' || nb === 'non assigne') return false;
  return na === nb || na.includes(nb) || nb.includes(na);
}

interface RawPoolCandidate {
  sourceType: 'planning' | 'slot';
  lessonId?: string;
  slotId?: string;
  date: string;
  dayName: string;
  startTime: string;
  endTime: string;
  groupName: string;
  teacherName: string;
  lessonTitle: string;
  lessonNumber?: number;
  level: string;
  capacityVerified: boolean;
  capacityFull: boolean;
  capacityLabel: string;
}

export function evaluateMakeupRequestForAgent(
  req: MakeUpRequest,
  data: Pick<AppDataPayload, 'schoolSessions' | 'timetable' | 'slots'>,
  opts?: { referenceDate?: Date; lang?: 'fr' | 'en' }
): AgentMakeupProposal {
  const lang = opts?.lang || 'fr';
  const todayISO = getTodayInAlgiers(opts?.referenceDate);
  const session: SchoolSession | undefined = data.schoolSessions.find((s) => s.id === req.schoolSessionId);
  const scopedTimetable: TimetableSlot[] = data.timetable.filter((t) => t.schoolSessionId === req.schoolSessionId);
  const scopedSlots: MakeUpSlot[] = data.slots.filter((s) => s.schoolSessionId === req.schoolSessionId);

  const sessionGroups = distinctGroups(scopedTimetable);
  const sessionTeachers = distinctTeachers(scopedTimetable);
  const constraints = parseStudentMakeupConstraints(req, sessionGroups, sessionTeachers, opts?.referenceDate);

  const effectiveLevel = resolveEffectiveLevel(req);
  const effectiveReq = effectiveLevel !== req.level ? { ...req, level: effectiveLevel } : req;

  // Resolve original group against real Planning
  const groupMatch = resolveGroupAgainstPlanning(effectiveReq, scopedTimetable, session);
  const resolvedGroups =
    groupMatch.state === 'exact' || groupMatch.state === 'normalized'
      ? groupMatch.candidates
      : groupMatch.state === 'ambiguous'
        ? groupMatch.candidates
        : [];
  const ownGroupChecked = groupMatch.state === 'exact' || groupMatch.state === 'normalized';
  const ownLower = new Set(resolvedGroups.map((g) => g.toLowerCase()));

  // Resolve original missed lesson
  const missedLesson = resolveMissedLesson(effectiveReq, scopedTimetable, resolvedGroups, opts?.referenceDate);
  const missedIdentity = missedIdentityForRequest(missedLesson, effectiveReq);
  const missedLabel = missedLesson.found
    ? missedLesson.lessonTitle || req.missedLessonTitle || ''
    : !req.missedLessonFromDate
      ? req.missedLessonTitle || ''
      : '';
  const effectiveMissedDate = missedLesson.date || constraints.interpretedMissedDates[0] || ( /^\d{4}-\d{2}-\d{2}$/.test(req.missedDate || '') ? req.missedDate : '' );
  const effectiveMissedTeacher = (missedLesson.found ? missedLesson.teacherName : req.regularTeacherName) || '';

  const sessionStartIso = normalizeIsoBound(session?.startDate);
  const sessionEndIso = normalizeIsoBound(session?.endDate);

  // Pre-index own-group and teacher lessons by date in O(N) over the session timetable
  const ownByDate = new Map<string, TimetableSlot[]>();
  const teacherByDate = new Map<string, TimetableSlot[]>();
  for (const l of scopedTimetable) {
    const lDate = normalizeIsoBound(l.date) || l.date || '';
    if (!lDate) continue;
    if (ownGroupChecked && ownLower.has((l.groupName || '').toLowerCase())) {
      const arr = ownByDate.get(lDate) || [];
      arr.push(l);
      ownByDate.set(lDate, arr);
    }
    if (l.teacherName && l.teacherName !== 'Non assigné') {
      const arr = teacherByDate.get(lDate) || [];
      arr.push(l);
      teacherByDate.set(lDate, arr);
    }
  }

  // Strictly filter candidate pool to active session + compatible student level BEFORE conflict checks
  // so cross-level lessons (e.g., A1 vs A2, B1 vs A2) never trigger false "Conflit xN" entries.
  const reqBase = baseLevel(effectiveLevel);
  const pool: RawPoolCandidate[] = [];
  for (const l of scopedTimetable) {
    if (!reqBase || !levelsCompatible(l.level, effectiveLevel)) continue;
    const capVerified = typeof l.maxCapacity === 'number' && l.maxCapacity > 0 && typeof l.currentCapacity === 'number';
    const capFull = capVerified ? (l.currentCapacity as number) >= (l.maxCapacity as number) : false;
    pool.push({
      sourceType: 'planning',
      lessonId: l.id,
      date: normalizeIsoBound(l.date) || l.date || '',
      dayName: l.dayName,
      startTime: l.startTime,
      endTime: l.endTime,
      groupName: l.groupName,
      teacherName: l.teacherName,
      lessonTitle: l.lessonTitle || '',
      lessonNumber: l.lessonNumber,
      level: l.level,
      capacityVerified: capVerified,
      capacityFull: capFull,
      capacityLabel: capVerified ? `${l.currentCapacity}/${l.maxCapacity}` : 'À confirmer',
    });
  }
  for (const s of scopedSlots) {
    if (!s.isActive) continue;
    if (!reqBase || !levelsCompatible(s.level, effectiveLevel)) continue;
    const hasPositiveMax = typeof s.maxCapacity === 'number' && s.maxCapacity > 0;
    const capFull = hasPositiveMax && s.bookedCount >= s.maxCapacity;
    pool.push({
      sourceType: 'slot',
      slotId: s.id,
      date: normalizeIsoBound(s.date) || s.date || '',
      dayName: s.dayOfWeek,
      startTime: s.startTime,
      endTime: s.endTime,
      groupName: s.lessonTitle || `Créneau ${s.level}`,
      teacherName: s.teacherName,
      lessonTitle: s.lessonTitle || '',
      level: s.level,
      capacityVerified: hasPositiveMax,
      capacityFull: capFull,
      capacityLabel: hasPositiveMax ? `${s.bookedCount}/${s.maxCapacity}` : 'À confirmer',
    });
  }

  const eligibleList: Array<AgentCandidateSummary & { ownConflictFree: boolean; teacherConflictFree: boolean }> = [];
  const rejectedReasonsPool: string[] = [];
  const seenRejections = new Set<string>();

  for (const cand of pool) {
    const reasons: string[] = [];

    // 4a. Calendar date & bounds
    if (!/^\d{4}-\d{2}-\d{2}$/.test(cand.date)) {
      reasons.push('Sans date exploitable');
    } else {
      if (cand.date < todayISO) reasons.push(`Date passée (${cand.date})`);
      if (sessionStartIso && cand.date < sessionStartIso) reasons.push('Avant le début de session');
      if (sessionEndIso && cand.date > sessionEndIso) reasons.push('Après la fin de session');
    }

    // 4b. Level compatibility (already pre-filtered; guard against unexpected direct calls)
    if (!reqBase || !levelsCompatible(cand.level, effectiveLevel)) {
      continue;
    }

    // 4c. Lesson identity match
    const candIdentity = lessonIdentity(cand.lessonNumber, cand.lessonTitle);
    const candIdentityOk = !missedIdentity || lessonIdentitiesMatch(candIdentity, missedIdentity);
    if (missedIdentity && !candIdentityOk) {
      reasons.push(`Autre leçon (${cand.lessonTitle || 'sans titre'}) au lieu de ${missedLabel || missedIdentity}`);
    }

    // 4d. Rule 1: Never propose the missed lesson occurrence OR the missed lesson's original date
    if (effectiveMissedDate && isSameCalendarDay(cand.date, effectiveMissedDate)) {
      reasons.push(`Même date que le cours manqué (${cand.date}) — une autre date est requise`);
    }

    // 4e. Rule 2 (MANDATORY Part 4.4): Check student's original group's actual planning on candidate date.
    // Only check for valid future/in-session candidates matching the lesson identity (if known)
    // so unrelated wrong-lesson/past rows do not inflate conflict noise.
    const candDateValid =
      /^\d{4}-\d{2}-\d{2}$/.test(cand.date) &&
      cand.date >= todayISO &&
      (!sessionStartIso || cand.date >= sessionStartIso) &&
      (!sessionEndIso || cand.date <= sessionEndIso);

    let ownConflict = false;
    if (ownGroupChecked && candDateValid && candIdentityOk) {
      const hasTime = (t?: string) => /^\d{1,2}[:hH]\d{2}/.test((t || '').trim());
      const ownSameDay = (ownByDate.get(cand.date) || []).filter((o) => o.id !== cand.lessonId);
      const firstConflict = ownSameDay.find(
        (o) =>
          hasTime(cand.startTime) &&
          hasTime(o.startTime) &&
          rangesOverlap(cand.startTime, cand.endTime, o.startTime, o.endTime)
      );
      if (firstConflict) {
        ownConflict = true;
        reasons.push(
          `Conflit groupe d'origine : ${firstConflict.groupName} a déjà cours le ${cand.date} (${firstConflict.startTime}-${firstConflict.endTime})`
        );
      }
    }

    // 4f. Rule 3 (MANDATORY Part 4.4): Candidate teacher availability against planning
    let teacherConflict = false;
    if (cand.teacherName && cand.teacherName !== 'Non assigné' && candDateValid && candIdentityOk) {
      const dayLessons = teacherByDate.get(cand.date) || [];
      const conflictingLesson = dayLessons.find(
        (o) =>
          o.id !== cand.lessonId &&
          teachersMatch(o.teacherName, cand.teacherName) &&
          rangesOverlap(cand.startTime, cand.endTime, o.startTime, o.endTime)
      );
      if (conflictingLesson) {
        teacherConflict = true;
        reasons.push(
          `Conflit enseignant : ${cand.teacherName} enseigne déjà ${conflictingLesson.groupName} le ${cand.date} (${conflictingLesson.startTime}-${conflictingLesson.endTime})`
        );
      }
    }

    // 4g. Multiple students can make up in the same target group/slot without capacity blocking.

    // 4h. Rule 5: Hard constraints extracted from student message
    const candIsoDay = isoWeekdayFromDate(cand.date);
    if (constraints.requiredWeekdays.length > 0 && candIsoDay !== null && !constraints.requiredWeekdays.includes(candIsoDay)) {
      reasons.push(
        `Contrainte élève non respectée : disponible uniquement ${constraints.requiredWeekdays.map((d) => weekdayLabel(d, lang)).join('/')}`
      );
    }
    if (constraints.forbiddenWeekdays.length > 0 && candIsoDay !== null && constraints.forbiddenWeekdays.includes(candIsoDay)) {
      reasons.push(`Jour exclu par l'élève (${weekdayLabel(candIsoDay, lang)})`);
    }
    if (constraints.forbiddenDates.includes(cand.date)) {
      reasons.push(`Date exclue par l'élève (${cand.date})`);
    }
    if (constraints.requiredAfterDate && cand.date < constraints.requiredAfterDate) {
      reasons.push(`Avant la date minimale exigée (${constraints.requiredAfterDate})`);
    }
    if (constraints.requiredTimeWindow && !timeMatchesWindow(cand.startTime, constraints.requiredTimeWindow)) {
      reasons.push(`Créneau horaire incompatible avec la contrainte (${constraints.requiredTimeWindow})`);
    }
    if (
      constraints.requiredGroupNames.length > 0 &&
      !constraints.requiredGroupNames.some((g) => g.toLowerCase() === cand.groupName.toLowerCase())
    ) {
      reasons.push(`Groupe exigé non respecté (${constraints.requiredGroupNames.join(', ')})`);
    }
    if (
      constraints.requiredTeacherNames.length > 0 &&
      !constraints.requiredTeacherNames.some((t) => teachersMatch(t, cand.teacherName))
    ) {
      reasons.push(`Enseignant exigé non respecté (${constraints.requiredTeacherNames.join(', ')})`);
    }

    if (reasons.length > 0) {
      // Keep informative, deduplicated rejections (prioritize own-group conflict, teacher conflict, capacity, hard constraints, matching lesson)
      const isInteresting =
        ownConflict ||
        teacherConflict ||
        !missedIdentity ||
        lessonIdentitiesMatch(candIdentity, missedIdentity);
      if (isInteresting) {
        const entry = `${cand.date} (${cand.groupName}): ${reasons[0]}`;
        if (!seenRejections.has(entry)) {
          seenRejections.add(entry);
          rejectedReasonsPool.push(entry);
        }
      }
      continue;
    }

    // Eligible! Score candidate by preference fit + proximity + teacher continuity
    let score = 500;
    const matchedPreferences: string[] = [];

    if (constraints.preferredMakeupDates.includes(cand.date)) {
      score += 120;
      matchedPreferences.push(`Date souhaitée (${cand.date})`);
    }
    if (candIsoDay !== null && constraints.preferredWeekdays.includes(candIsoDay)) {
      score += 90;
      matchedPreferences.push(`Jour préféré (${weekdayLabel(candIsoDay, lang)})`);
    }
    if (constraints.requiredWeekdays.length > 0 && candIsoDay !== null && constraints.requiredWeekdays.includes(candIsoDay)) {
      score += 90;
      matchedPreferences.push(`Contrainte jour respectée (${weekdayLabel(candIsoDay, lang)})`);
    }
    if (constraints.preferredGroupNames.some((g) => g.toLowerCase() === cand.groupName.toLowerCase())) {
      score += 80;
      matchedPreferences.push(`Groupe préféré (${cand.groupName})`);
    }
    if (constraints.preferredTeacherNames.some((t) => teachersMatch(t, cand.teacherName))) {
      score += 75;
      matchedPreferences.push(`Enseignant souhaité (${cand.teacherName})`);
    }
    if (effectiveMissedTeacher && teachersMatch(cand.teacherName, effectiveMissedTeacher)) {
      score += 35;
      matchedPreferences.push('Même enseignant');
    }
    if (constraints.preferredAfterDate && cand.date >= constraints.preferredAfterDate) {
      score += 30;
      matchedPreferences.push(`Après le ${constraints.preferredAfterDate}`);
    }
    if (constraints.preferredTimeWindow && timeMatchesWindow(cand.startTime, constraints.preferredTimeWindow)) {
      score += 25;
      matchedPreferences.push(`Créneau ${constraints.preferredTimeWindow}`);
    }
    if (cand.capacityVerified) score += 10;

    // Proximity penalty (smaller date distance from missedDate scores higher)
    const isSameDay = Boolean(effectiveMissedDate && isSameCalendarDay(cand.date, effectiveMissedDate));
    if (isSameDay) {
      matchedPreferences.push('Même jour (dernier recours)');
    }
    if (effectiveMissedDate && /^\d{4}-\d{2}-\d{2}$/.test(cand.date)) {
      const daysDiff = Math.abs(
        Math.round((Date.parse(`${cand.date}T12:00:00Z`) - Date.parse(`${effectiveMissedDate}T12:00:00Z`)) / 86400000)
      );
      score -= Math.min(daysDiff, 60);
    }

    eligibleList.push({
      sourceType: cand.sourceType,
      lessonId: cand.lessonId,
      slotId: cand.slotId,
      date: cand.date,
      dayName: cand.dayName,
      startTime: cand.startTime,
      endTime: cand.endTime,
      groupName: cand.groupName,
      teacherName: cand.teacherName,
      lessonTitle: cand.lessonTitle,
      level: cand.level,
      capacityLabel: cand.capacityLabel,
      capacityVerified: cand.capacityVerified,
      matchedPreferences,
      score,
      isSameDay,
      ownConflictFree: ownGroupChecked && !ownConflict,
      teacherConflictFree: !teacherConflict,
    });
  }

  eligibleList.sort((a, b) => {
    if (Boolean(a.isSameDay) !== Boolean(b.isSameDay)) return a.isSameDay ? 1 : -1;
    if (b.score !== a.score) return b.score - a.score;
    if (a.date !== b.date) return a.date.localeCompare(b.date);
    return a.startTime.localeCompare(b.startTime);
  });

  const bestRaw = eligibleList[0] || null;
  const bestCandidate: AgentCandidateSummary | null = bestRaw
    ? {
        sourceType: bestRaw.sourceType,
        lessonId: bestRaw.lessonId,
        slotId: bestRaw.slotId,
        date: bestRaw.date,
        dayName: bestRaw.dayName,
        startTime: bestRaw.startTime,
        endTime: bestRaw.endTime,
        groupName: bestRaw.groupName,
        teacherName: bestRaw.teacherName,
        lessonTitle: bestRaw.lessonTitle,
        level: bestRaw.level,
        capacityLabel: bestRaw.capacityLabel,
        capacityVerified: bestRaw.capacityVerified,
        matchedPreferences: bestRaw.matchedPreferences,
        score: bestRaw.score,
        isSameDay: bestRaw.isSameDay,
      }
    : null;

  const alternatives: AgentCandidateSummary[] = eligibleList.slice(1, 4).map((c) => ({
    sourceType: c.sourceType,
    lessonId: c.lessonId,
    slotId: c.slotId,
    date: c.date,
    dayName: c.dayName,
    startTime: c.startTime,
    endTime: c.endTime,
    groupName: c.groupName,
    teacherName: c.teacherName,
    lessonTitle: c.lessonTitle,
    level: c.level,
    capacityLabel: c.capacityLabel,
    capacityVerified: c.capacityVerified,
    matchedPreferences: c.matchedPreferences,
    score: c.score,
    isSameDay: c.isSameDay,
  }));

  const hardReqsDesc: string[] = [];
  if (constraints.requiredWeekdays.length > 0) {
    hardReqsDesc.push(
      `Uniquement : ${constraints.requiredWeekdays.map((d) => weekdayLabel(d, lang)).join(', ')}`
    );
  }
  if (constraints.forbiddenWeekdays.length > 0) {
    hardReqsDesc.push(`Exclu : ${constraints.forbiddenWeekdays.map((d) => weekdayLabel(d, lang)).join(', ')}`);
  }
  if (constraints.forbiddenDates.length > 0) {
    hardReqsDesc.push(`Dates exclues : ${constraints.forbiddenDates.join(', ')}`);
  }
  if (constraints.requiredAfterDate) {
    hardReqsDesc.push(`À partir du ${constraints.requiredAfterDate}`);
  }
  if (constraints.requiredTimeWindow) {
    hardReqsDesc.push(`Horaire exigé : ${constraints.requiredTimeWindow}`);
  }
  if (constraints.requiredGroupNames.length > 0) {
    hardReqsDesc.push(`Groupe exigé : ${constraints.requiredGroupNames.join(', ')}`);
  }
  if (constraints.requiredTeacherNames.length > 0) {
    hardReqsDesc.push(`Enseignant exigé : ${constraints.requiredTeacherNames.join(', ')}`);
  }

  const prefsDesc: string[] = [];
  if (constraints.preferredWeekdays.length > 0) {
    prefsDesc.push(`Jours préférés : ${constraints.preferredWeekdays.map((d) => weekdayLabel(d, lang)).join(', ')}`);
  }
  if (constraints.preferredMakeupDates.length > 0) {
    prefsDesc.push(`Dates souhaitées : ${constraints.preferredMakeupDates.join(', ')}`);
  }
  if (constraints.preferredGroupNames.length > 0) {
    prefsDesc.push(`Groupe préféré : ${constraints.preferredGroupNames.join(', ')}`);
  }
  if (constraints.preferredTeacherNames.length > 0) {
    prefsDesc.push(`Enseignant préféré : ${constraints.preferredTeacherNames.join(', ')}`);
  }
  if (constraints.preferSameTeacher) {
    prefsDesc.push('Préfère le même enseignant');
  }
  if (constraints.preferredAfterDate && !constraints.requiredAfterDate) {
    prefsDesc.push(`De préférence après le ${constraints.preferredAfterDate}`);
  }

  const ambiguityNotes = [...constraints.contradictions, ...constraints.vagueOrMissingInfo];
  if (!ownGroupChecked) {
    ambiguityNotes.push(
      groupMatch.state === 'ambiguous'
        ? `Groupe d'origine ambigu (${groupMatch.candidates.join(' / ')})`
        : `Groupe d'origine « ${req.submittedGroup || req.regularGroupId || '—'} » non résolu dans le Planning`
    );
  }
  if (!missedIdentity) {
    ambiguityNotes.push('Leçon manquée exacte non identifiée — vérification humaine nécessaire.');
  }

  // Status decision (Part 4.6)
  let status: AgentProposalStatus;
  let reason: string;

  if (constraints.contradictions.length > 0 || (constraints.vagueOrMissingInfo.length > 0 && !missedLesson.found && !missedIdentity)) {
    status = 'Student message unclear';
    reason = ambiguityNotes[0] || 'Message élève ambigu ou contradictoire.';
  } else if (!bestCandidate) {
    status = 'No suitable session found';
    reason =
      rejectedReasonsPool.length > 0
        ? `Aucune séance adaptée trouvée (${rejectedReasonsPool.slice(0, 2).join(' ; ')}).`
        : 'Aucune séance compatible trouvée dans le Planning ou les créneaux de rattrapage de cette session.';
  } else if (!ownGroupChecked || !missedIdentity || constraints.vagueOrMissingInfo.length > 0) {
    status = 'Needs review';
    const dispGroup = formatGroupWithLevel(bestCandidate.groupName, bestCandidate.level) || bestCandidate.groupName;
    reason = `${bestCandidate.date} (${dispGroup}) proposé mais vérification manuelle requise : ${ambiguityNotes[0] || 'détail incomplet'}.`;
  } else {
    status = 'Suitable';
    const dispGroup = formatGroupWithLevel(bestCandidate.groupName, bestCandidate.level) || bestCandidate.groupName;
    const prefNote =
      bestCandidate.matchedPreferences.length > 0
        ? ` (${bestCandidate.matchedPreferences.join(', ')})`
        : '';
    reason = `Séance compatible le ${bestCandidate.date} (${bestCandidate.dayName} ${bestCandidate.startTime}-${bestCandidate.endTime}) avec ${dispGroup} (${bestCandidate.teacherName})${prefNote}. Aucun conflit détecté.`;
  }

  return {
    requestId: req.id,
    studentName: req.studentName,
    level: req.level,
    originalGroup: req.submittedGroup || req.regularGroupId || '—',
    resolvedGroup: ownGroupChecked ? resolvedGroups[0] : resolvedGroups.length > 0 ? resolvedGroups.join(' / ') : null,
    groupResolutionState: groupMatch.state,
    missedLesson: missedLabel || req.missedLessonTitle || '—',
    missedLessonResolved: missedLesson.found || Boolean(missedIdentity),
    originalMissedDate: effectiveMissedDate || req.missedDate || req.missedDateRaw || '—',
    originalStudentMessage: constraints.originalMessage || '—',
    extractedConstraints: {
      missedDates: constraints.interpretedMissedDates,
      hardRequirements: hardReqsDesc,
      preferences: prefsDesc,
      ambiguityNotes,
    },
    status,
    bestCandidate,
    alternatives,
    conflictVerification: {
      ownGroupChecked,
      ownGroupConflictFree: ownGroupChecked && Boolean(bestRaw?.ownConflictFree),
      teacherConflictFree: Boolean(bestRaw ? bestRaw.teacherConflictFree : true),
      missedOccurrenceExcluded: true,
      capacityStatus: bestCandidate
        ? bestCandidate.capacityVerified
          ? 'verified'
          : 'unverified'
        : 'full',
      summary: !bestCandidate
        ? 'Aucune séance valide'
        : ownGroupChecked
          ? 'Aucun conflit groupe d’origine ni enseignant sur la date proposée'
          : 'Conflit enseignant vérifié ; groupe d’origine à confirmer manuellement',
    },
    rejectedSummary: rejectedReasonsPool.slice(0, 4),
    reason,
  };
}

export function analyzeMakeupRequestsBatch(
  data: Pick<AppDataPayload, 'schoolSessions' | 'timetable' | 'slots' | 'requests'>,
  opts: {
    sessionId?: string;
    requestIds?: string[];
    level?: string;
    group?: string;
    dates?: string[];
    onlyUntreated?: boolean;
    limit?: number;
    referenceDate?: Date;
    lang?: 'fr' | 'en';
  }
): BulkMakeupProposalReport {
  const session =
    data.schoolSessions.find((s) => s.id === opts.sessionId) || data.schoolSessions[0];
  const sessionId = session?.id || opts.sessionId || '';
  const limit = Math.min(Math.max(opts.limit || 25, 1), 50);

  let pool = data.requests.filter((r) => !sessionId || r.schoolSessionId === sessionId);
  if (Array.isArray(opts.requestIds) && opts.requestIds.length > 0) {
    const idSet = new Set(opts.requestIds);
    pool = pool.filter((r) => idSet.has(r.id));
  } else if (opts.onlyUntreated !== false) {
    pool = pool.filter(
      (r) =>
        r.status === 'NEW' ||
        r.status === 'READY_FOR_REVIEW' ||
        r.status === 'NEEDS_REVIEW' ||
        r.status === 'AWAITING_STUDENT'
    );
  }

  // Filter at query/service level by target level, group, and date window before evaluating
  if (opts.level && opts.level.trim()) {
    const lvl = opts.level.trim();
    pool = pool.filter((r) => levelsCompatible(r.level, lvl) || baseLevel(r.level) === baseLevel(lvl));
  }
  if (opts.group && opts.group.trim()) {
    const gq = opts.group.trim().toLowerCase();
    const gNorm = normalizeGroupName(opts.group).toLowerCase();
    const gCore = stripSessionLabel(normalizeGroupName(opts.group)).toLowerCase();
    pool = pool.filter((r) => {
      const candidates = [
        r.groupCorrection?.resolvedGroup || '',
        r.submittedGroup || '',
        r.regularGroupId || '',
      ];
      return candidates.some((c) => {
        const cl = c.trim().toLowerCase();
        if (!cl) return false;
        const cn = normalizeGroupName(c).toLowerCase();
        const cc = stripSessionLabel(normalizeGroupName(c)).toLowerCase();
        return cl === gq || (Boolean(gNorm) && cn === gNorm) || (Boolean(gCore) && cc === gCore);
      });
    });
  }
  if (Array.isArray(opts.dates) && opts.dates.length > 0) {
    const targetDates = new Set(opts.dates.filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)));
    if (targetDates.size > 0) {
      pool = pool.filter((r) => {
        const reqDates = new Set<string>();
        if (/^\d{4}-\d{2}-\d{2}$/.test(r.missedDate || '')) reqDates.add(r.missedDate);
        for (const md of r.missedDates || []) {
          if (/^\d{4}-\d{2}-\d{2}$/.test(md)) reqDates.add(md);
        }
        for (const parsed of extractMentionedDates([r.missedDateRaw || '', r.missedDate || ''].join(' '), {
          allowBareDay: true,
          referenceDate: opts.referenceDate,
        })) {
          reqDates.add(parsed);
        }
        for (const d of reqDates) {
          if (targetDates.has(d)) return true;
        }
        return false;
      });
    }
  }

  const bounded = pool.slice(0, limit);
  const proposals = bounded.map((r) =>
    evaluateMakeupRequestForAgent(r, data, { referenceDate: opts.referenceDate, lang: opts.lang })
  );

  return {
    sessionId,
    sessionCode: session?.shortCode || sessionId || '—',
    generatedAt: new Date().toISOString(),
    counts: {
      total: proposals.length,
      suitable: proposals.filter((p) => p.status === 'Suitable').length,
      needsReview: proposals.filter((p) => p.status === 'Needs review').length,
      noSuitable: proposals.filter((p) => p.status === 'No suitable session found').length,
      unclear: proposals.filter((p) => p.status === 'Student message unclear').length,
    },
    proposals,
  };
}
