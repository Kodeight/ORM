/**
 * @file aiTreatmentEngine.ts
 * Automatic multi-lesson AI treatment execution engine.
 *
 * Unlike read-only analysis, clicking "Traiter avec l'IA" executes the full
 * pipeline per missed lesson (1, 2, 3, 6, dozens, or batches):
 *  1. Read request fields verbatim without inventing or copying ambiguous dates.
 *  2. Identify each missed lesson independently against real Planning records.
 *  3. Find closest conflict-free future replacement sessions (MakeUpSlot &
 *     TimetableSlot) tracking virtual occupancy & same-student schedule across
 *     all missed lessons of the request and batch.
 *  4. Let Gemini select valid candidates from pre-validated pools, revalidate
 *     under an exclusive per-request lock immediately prior to persistence,
 *     and commit real assignments.
 *  5. Persist truthful statuses strictly AFTER DB save succeeds:
 *       - TREATED (APPROVED) only when ALL missed lessons are persisted.
 *       - PARTIALLY_TREATED (NEEDS_REVIEW, never APPROVED) when some are
 *         persisted and others remain unresolved/ambiguous.
 *       - FAILED (NEEDS_REVIEW, retryable) when zero assignments succeeded or
 *         an AI/storage failure occurred, keeping original request data intact.
 */

if (typeof window !== 'undefined') {
  throw new Error('FATAL: src/server/aiTreatmentEngine.ts is server-only and must never be loaded in browser bundles.');
}

import { AppDataPayload, getAppDataAsync, saveAppDataAsync } from './dataStore.ts';
import {
  AITreatmentCandidateInput,
  GeminiError,
  getGeminiModel,
  MultiLessonAIDecision,
  MultiLessonAIItemInput,
  treatMultiLessonWithAI,
} from './geminiService.ts';
import {
  distinctGroups,
  distinctTeachers,
  extractExplicitLessonNumber,
  formatGroupWithLevel,
  isSameStudent,
  levelsCompatible,
  parseLessonQuery,
  resolveGroupAgainstPlanning,
  textMatchesLessonSpecifier,
} from '../services/planningManage.ts';
import {
  analyzeMissedDateSegments,
  extractMentionedDates,
  hasInvalidCalendarDateMention,
  hasUncertainDateLanguage,
} from '../services/dateText.ts';
import { getTodayInAlgiers } from '../services/sessionService.ts';
import {
  baseLevel,
  isGenericLessonTitle,
  isSameCalendarDay,
  lessonIdentitiesMatch,
  lessonIdentity,
  parseStudentPreferredAfter,
  parseStudentPreferredDate,
  rangesOverlap,
  resolveEffectiveLevel,
} from './treatmentRoutes.ts';
import {
  isoWeekdayFromDate,
  parseStudentMakeupConstraints,
} from './makeupAgentMatching.ts';
import type {
  AITreatmentDiagnostics,
  AITreatmentState,
  AITreatmentUnitDiagnostics,
  ConfirmedLessonAssignment,
  MakeUpRequest,
  MakeUpSlot,
  SchoolSession,
  TimetableSlot,
  UnresolvedMissedLesson,
} from '../types/index.ts';

export interface AITreatmentStore {
  get: (opId?: string) => Promise<AppDataPayload>;
  save: (
    patch: Partial<AppDataPayload>,
    opId?: string,
    options?: { baseData?: AppDataPayload }
  ) => Promise<AppDataPayload>;
}

export type AIChooseMultiLessonFn = (
  input: {
    requestId: string;
    studentName: string;
    level: string;
    regularGroupId: string;
    reason: string;
    extractedHardRequirements?: string[];
    extractedPreferences?: string[];
    language?: 'fr' | 'en';
  },
  items: MultiLessonAIItemInput[]
) => Promise<MultiLessonAIDecision>;

export interface MissedLessonUnit {
  missedIndex: number;
  kind: 'RESOLVED' | 'UNRESOLVED';
  missedDate?: string;
  missedDateRaw?: string;
  missedLessonId?: string;
  missedLessonTitle: string;
  missedLessonNumber?: number;
  missedGroupName?: string;
  missedTeacherName?: string;
  lessonIdentity?: string | null;
  reasonCode?: UnresolvedMissedLesson['reasonCode'];
  reason?: string;
}

export interface AITreatmentOutcome {
  success: boolean;
  treated: boolean;
  partial?: boolean;
  alreadyTreated?: boolean;
  duplicate?: boolean;
  retryable?: boolean;
  action: 'SCHEDULE' | 'PARTIALLY_TREATED' | 'ALREADY_TREATED' | 'NEEDS_REVIEW' | 'FAILED';
  status: 'TREATED' | 'PARTIALLY_TREATED' | 'FAILED' | 'ALREADY_TREATED';
  totalMissedCount: number;
  assignedCount: number;
  unresolvedCount: number;
  confirmedLessons: ConfirmedLessonAssignment[];
  unresolvedLessons: UnresolvedMissedLesson[];
  reason: string;
  error?: string;
  diagnostics?: AITreatmentDiagnostics;
  request?: MakeUpRequest;
  slots?: MakeUpSlot[];
}

export interface AIBatchTreatmentOutcome {
  success: boolean;
  requestsProcessed: number;
  requestsFullyTreated: number;
  requestsPartiallyTreated: number;
  requestsFailed: number;
  requestsSkippedAlreadyTreated: number;
  totalLessonsAssigned: number;
  totalLessonsUnresolved: number;
  results: Array<{
    requestId: string;
    studentName: string;
    outcome: AITreatmentOutcome;
  }>;
  requests: MakeUpRequest[];
  slots: MakeUpSlot[];
}

// Per-request serialized lock queue to prevent race conditions across
// rapid double-clicks and concurrent administrator treatments.
const requestLockTails = new Map<string, Promise<unknown>>();

async function withRequestLock<T>(requestId: string, fn: () => Promise<T>): Promise<T> {
  const prev = requestLockTails.get(requestId) || Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((res) => {
    release = res;
  });
  const chained = prev.then(() => mine, () => mine);
  requestLockTails.set(requestId, chained);
  try {
    await prev.catch(() => {});
    return await fn();
  } finally {
    release();
    if (requestLockTails.get(requestId) === chained) {
      requestLockTails.delete(requestId);
    }
  }
}

function normalizeIso(raw?: string | null): string {
  const s = (raw || '').trim();
  if (!s) return '';
  const ymd = /^(\d{4})[\/-](\d{1,2})[\/-](\d{1,2})/.exec(s);
  if (ymd) return `${ymd[1]}-${ymd[2].padStart(2, '0')}-${ymd[3].padStart(2, '0')}`;
  const dmy = /^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})$/.exec(s);
  if (dmy) return `${dmy[3]}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}`;
  return '';
}

function normalizeTeacher(name: string): string {
  return String(name || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/^(herr|frau|prof|mr|mme|dr)\.?\s+/, '')
    .trim();
}

function teachersMatch(a: string, b: string): boolean {
  const na = normalizeTeacher(a);
  const nb = normalizeTeacher(b);
  if (!na || !nb || na === 'non assigne' || nb === 'non assigne') return false;
  return na === nb || na.includes(nb) || nb.includes(na);
}

function timeWindowMatches(
  startTime: string,
  win: 'morning' | 'afternoon' | 'evening' | null
): boolean {
  if (!win) return true;
  const m = /^(\d{1,2}):(\d{2})$/.exec((startTime || '').trim());
  if (!m) return true;
  const h = parseInt(m[1], 10);
  if (win === 'morning') return h >= 7 && h < 12;
  if (win === 'afternoon') return h >= 12 && h < 17;
  return h >= 17 && h <= 23;
}

function inferSessionMonthYear(
  scopedTimetable: Array<{ date?: string }>,
  session?: SchoolSession | null,
  referenceDate?: Date
): { defaultMonth?: number; defaultYear?: number; referenceDate?: Date } {
  const ymCounts = new Map<string, number>();
  for (const l of scopedTimetable) {
    const iso = normalizeIso(l.date);
    if (iso) {
      const ym = iso.slice(0, 7);
      ymCounts.set(ym, (ymCounts.get(ym) || 0) + 1);
    }
  }
  let bestYm = '';
  let bestCount = 0;
  for (const [ym, count] of ymCounts.entries()) {
    if (count > bestCount) {
      bestCount = count;
      bestYm = ym;
    }
  }
  if (!bestYm && session?.endDate) {
    const endIso = normalizeIso(session.endDate);
    if (endIso) bestYm = endIso.slice(0, 7);
  }
  if (/^\d{4}-\d{2}$/.test(bestYm)) {
    return {
      defaultYear: parseInt(bestYm.slice(0, 4), 10),
      defaultMonth: parseInt(bestYm.slice(5, 7), 10),
      referenceDate,
    };
  }
  return { referenceDate };
}

/**
 * Step 2: Decomposes a request containing 1, 2, 3, 6, or N missed lessons
 * into independent MissedLessonUnit items mapped against real Planning records.
 * Never invents dates, never duplicates uncertain dates across segments.
 */
export function decomposeRequestMissedLessons(
  req: MakeUpRequest,
  scopedTimetable: TimetableSlot[],
  resolvedGroups: string[],
  session: SchoolSession | undefined,
  referenceDate?: Date,
  lang: 'fr' | 'en' = 'fr'
): MissedLessonUnit[] {
  const units: MissedLessonUnit[] = [];
  const rawDateField = (req.missedDateRaw ?? req.missedDate ?? '').trim();
  const dateOpts = inferSessionMonthYear(scopedTimetable, session, referenceDate);

  // Check if explicit calendar month/year exists vs bare day submission
  const asciiRaw = rawDateField
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  const hasExplicitMonth =
    /\b(?:janvier|janv|jan|fevrier|fevr|fev|mars|mar|avril|avr|mai|juin|jun|juillet|juil|aout|aou|septembre|sept|sep|octobre|oct|novembre|nov|decembre|dec)\b|\d{1,2}[\/.-]\d{1,2}|\b20\d{2}\b/.test(
      asciiRaw
    );
  const segs = analyzeMissedDateSegments(
    rawDateField,
    hasExplicitMonth ? { allowBareDay: true, referenceDate } : { allowBareDay: true, ...dateOpts }
  );

  // Also check explicit non-bare dates in missedLessonTitle when rawDateField had none
  const fromTitleDates =
    segs.length === 0
      ? extractMentionedDates(req.missedLessonTitle || '', { allowBareDay: false, referenceDate })
      : [];

  const titleCandidates = (!req.missedLessonFromDate ? req.missedLessonTitle || '' : '')
    .split(/\s*(?:,|;|\n|\+|&|\bet\b)\s*/i)
    .map((s) => s.trim())
    .filter((s) => Boolean(s) && !isGenericLessonTitle(s));

  const effectiveLevel = resolveEffectiveLevel(req);
  const resolvedSet = new Set(resolvedGroups.map((g) => g.toLowerCase()));
  const levelScoped = effectiveLevel
    ? scopedTimetable.filter((l) => levelsCompatible(l.level, effectiveLevel))
    : [];
  const ownScoped =
    resolvedSet.size > 0
      ? levelScoped.filter((l) => resolvedSet.has((l.groupName || '').toLowerCase()))
      : levelScoped;

  const pushMatchedDate = (isoDate: string, rawSeg?: string, hintTitle?: string) => {
    const explicitTitle = (hintTitle || (!req.missedLessonFromDate ? req.missedLessonTitle : '') || '').trim();
    const explicitNum =
      req.missedLessonNumber > 0
        ? req.missedLessonNumber
        : explicitTitle
          ? extractExplicitLessonNumber(explicitTitle)
          : 0;
    const explicitIdentity =
      explicitTitle || explicitNum > 0
        ? lessonIdentity(explicitNum > 0 ? explicitNum : undefined, explicitTitle)
        : null;

    const daySlots = ownScoped.filter((l) => normalizeIso(l.date) === isoDate);
    // If student specified exact group and group has no lesson on that date, fallback ONLY if group was unresolved
    const rawMatchedSlots =
      daySlots.length > 0
        ? daySlots
        : resolvedSet.size === 0
          ? levelScoped.filter((l) => normalizeIso(l.date) === isoDate)
          : [];
    // Never overwrite the student's explicitly requested lesson (e.g., Lektion 7) with a different lesson (e.g., Lektion 6)
    const matchedSlots = explicitIdentity
      ? rawMatchedSlots.filter((slot) =>
          lessonIdentitiesMatch(
            lessonIdentity(slot.lessonNumber, slot.lessonTitle || ''),
            explicitIdentity
          )
        )
      : rawMatchedSlots;

    if (matchedSlots.length === 0) {
      if (explicitIdentity) {
        units.push({
          missedIndex: units.length,
          kind: 'RESOLVED',
          missedDate: isoDate,
          missedDateRaw: rawSeg || isoDate,
          missedLessonTitle: explicitTitle || (explicitNum > 0 ? `Leçon ${explicitNum}` : 'Cours'),
          missedLessonNumber: explicitNum > 0 ? explicitNum : undefined,
          lessonIdentity: explicitIdentity,
        });
        return;
      }
      units.push({
        missedIndex: units.length,
        kind: 'UNRESOLVED',
        missedDate: isoDate,
        missedDateRaw: rawSeg || isoDate,
        missedLessonTitle: explicitTitle,
        reasonCode: 'NO_LESSON_IN_PLANNING',
        reason:
          lang === 'en'
            ? `No Planning session found for ${resolvedGroups[0] || effectiveLevel || req.level} on ${isoDate}.`
            : `Aucune séance trouvée dans le planning pour ${resolvedGroups[0] || effectiveLevel || req.level} le ${isoDate}.`,
      });
      return;
    }

    for (const slot of matchedSlots) {
      const lTitle = (slot.lessonTitle || '').trim();
      const lNum = typeof slot.lessonNumber === 'number' ? slot.lessonNumber : undefined;
      units.push({
        missedIndex: units.length,
        kind: 'RESOLVED',
        missedDate: isoDate,
        missedDateRaw: rawSeg || isoDate,
        missedLessonId: slot.id,
        missedLessonTitle: explicitTitle || lTitle || 'Cours',
        missedLessonNumber: explicitNum > 0 ? explicitNum : lNum,
        missedGroupName: slot.groupName,
        missedTeacherName: slot.teacherName,
        lessonIdentity: explicitIdentity || lessonIdentity(lNum, lTitle),
      });
    }
  };

  if (segs.length > 0) {
    let validIdx = 0;
    for (const seg of segs) {
      if (seg.status === 'VALID' && seg.validatedDates.length > 0) {
        for (const d of seg.validatedDates) {
          pushMatchedDate(d, seg.rawSegment, titleCandidates[validIdx]);
          validIdx += 1;
        }
      } else if (seg.status === 'INVALID') {
        units.push({
          missedIndex: units.length,
          kind: 'UNRESOLVED',
          missedDateRaw: seg.rawSegment,
          missedLessonTitle: titleCandidates[validIdx] || '',
          reasonCode: 'INVALID_DATE',
          reason:
            lang === 'en'
              ? `Invalid calendar date in student input: "${seg.rawSegment}".`
              : `Date invalide dans le calendrier pour « ${seg.rawSegment} » — aucune date inventée.`,
        });
      } else {
        units.push({
          missedIndex: units.length,
          kind: 'UNRESOLVED',
          missedDateRaw: seg.rawSegment,
          missedLessonTitle: titleCandidates[validIdx] || '',
          reasonCode: 'AMBIGUOUS_DATE',
          reason:
            lang === 'en'
              ? `Uncertain date expression ("${seg.rawSegment}") requires verification without guessing.`
              : `Date incertaine ou ambiguë (« ${seg.rawSegment} ») — vérification requise sans interprétation arbitraire.`,
        });
      }
    }
    return units;
  }

  // Fallback to pre-validated req.missedDates if raw string didn't yield segments
  if (Array.isArray(req.missedDates) && req.missedDates.length > 0 && !hasUncertainDateLanguage(rawDateField)) {
    for (let i = 0; i < req.missedDates.length; i++) {
      const iso = normalizeIso(req.missedDates[i]);
      if (iso) pushMatchedDate(iso, iso, titleCandidates[i]);
    }
    if (units.length > 0) return units;
  }

  if (fromTitleDates.length > 0) {
    for (const d of fromTitleDates) {
      pushMatchedDate(d, d);
    }
    if (units.length > 0) return units;
  }

  // No dates provided — attempt exact lesson lookup by title/number(s) in regular group
  // or preserve explicit lesson identity for level-wide candidate search
  const explicitNumFallback =
    req.missedLessonNumber > 0
      ? req.missedLessonNumber
      : !req.missedLessonFromDate
        ? extractExplicitLessonNumber(req.missedLessonTitle || '')
        : 0;
  if (titleCandidates.length > 0 || explicitNumFallback > 0) {
    const titlesToCheck =
      titleCandidates.length > 0
        ? titleCandidates
        : [(!req.missedLessonFromDate ? req.missedLessonTitle : '') || `Leçon ${explicitNumFallback}`];
    for (const titleText of titlesToCheck) {
      const parsedQ = parseLessonQuery(titleText);
      const titleNum = extractExplicitLessonNumber(titleText);
      const effectiveNum = titleNum > 0 ? titleNum : explicitNumFallback;
      const id = lessonIdentity(effectiveNum > 0 ? effectiveNum : undefined, titleText);
      const matches =
        resolvedSet.size > 0
          ? ownScoped.filter((l) => {
              if (parsedQ.isLessonQuery) {
                return parsedQ.specifiers.every((spec) => textMatchesLessonSpecifier(l.lessonTitle || '', spec));
              }
              return id ? lessonIdentitiesMatch(lessonIdentity(l.lessonNumber, l.lessonTitle || ''), id) : false;
            })
          : [];
      const distinctDates = [...new Set(matches.map((m) => normalizeIso(m.date)).filter(Boolean))];
      if (distinctDates.length === 1) {
        const hit = matches.find((m) => normalizeIso(m.date) === distinctDates[0])!;
        units.push({
          missedIndex: units.length,
          kind: 'RESOLVED',
          missedDate: distinctDates[0],
          missedLessonId: hit.id,
          missedLessonTitle: hit.lessonTitle || titleText,
          missedLessonNumber: effectiveNum > 0 ? effectiveNum : hit.lessonNumber,
          missedGroupName: hit.groupName,
          missedTeacherName: hit.teacherName,
          lessonIdentity: id || lessonIdentity(hit.lessonNumber, hit.lessonTitle || ''),
        });
      } else if (id) {
        // Explicit lesson identity parsed from student's own input (even without a date or Planning group match)
        units.push({
          missedIndex: units.length,
          kind: 'RESOLVED',
          missedLessonTitle: titleText,
          missedLessonNumber: effectiveNum > 0 ? effectiveNum : undefined,
          lessonIdentity: id,
        });
      } else if (distinctDates.length > 1) {
        units.push({
          missedIndex: units.length,
          kind: 'UNRESOLVED',
          missedLessonTitle: titleText,
          reasonCode: 'AMBIGUOUS_LESSON',
          reason:
            lang === 'en'
              ? `Multiple dates match "${titleText}" (${distinctDates.join(', ')}); exact date cannot be guessed.`
              : `Plusieurs dates correspondent à « ${titleText} » (${distinctDates.join(', ')}) — date exacte requise.`,
        });
      } else {
        units.push({
          missedIndex: units.length,
          kind: 'UNRESOLVED',
          missedLessonTitle: titleText,
          reasonCode: 'NO_LESSON_IN_PLANNING',
          reason:
            lang === 'en'
              ? `No Planning session matches "${titleText}" for ${resolvedGroups[0] || effectiveLevel || req.level}.`
              : `Aucune séance du planning ne correspond à « ${titleText} » pour ${resolvedGroups[0] || effectiveLevel || req.level}.`,
        });
      }
    }
    return units;
  }

  // Empty or unparseable non-date input
  const invCal = hasInvalidCalendarDateMention(rawDateField, { allowBareDay: true, referenceDate });
  units.push({
    missedIndex: 0,
    kind: 'UNRESOLVED',
    missedDateRaw: rawDateField || undefined,
    missedLessonTitle: req.missedLessonTitle || '',
    reasonCode: invCal ? 'INVALID_DATE' : 'NO_PARSEABLE_DATE',
    reason:
      lang === 'en'
        ? 'No valid missed lesson date or lesson title could be identified.'
        : 'Aucune date ou leçon manquée valide n’a pu être identifiée dans la demande.',
  });
  return units;
}

interface VirtualReservationTracker {
  slotBooked: Map<string, number>;
  lessonBooked: Map<string, number>;
  /** Keyed by canonical student id/name/email/phone */
  studentCommitments: Array<{
    reqRef: MakeUpRequest;
    sourceType: 'lesson' | 'slot';
    id: string;
    date: string;
    startTime: string;
    endTime: string;
  }>;
}

function createVirtualTracker(data: AppDataPayload): VirtualReservationTracker {
  const slotBooked = new Map<string, number>();
  for (const s of data.slots || []) {
    slotBooked.set(s.id, typeof s.bookedCount === 'number' && s.bookedCount >= 0 ? s.bookedCount : 0);
  }
  const lessonBooked = new Map<string, number>();
  const studentCommitments: VirtualReservationTracker['studentCommitments'] = [];

  for (const r of data.requests || []) {
    if (r.status === 'CANCELLED') continue;
    if (Array.isArray(r.confirmedLessons) && r.confirmedLessons.length > 0) {
      for (const cl of r.confirmedLessons) {
        if (cl.sourceType === 'lesson' && cl.lessonId) {
          lessonBooked.set(cl.lessonId, (lessonBooked.get(cl.lessonId) || 0) + 1);
          studentCommitments.push({
            reqRef: r,
            sourceType: 'lesson',
            id: cl.lessonId,
            date: normalizeIso(cl.date),
            startTime: cl.startTime || '',
            endTime: cl.endTime || '',
          });
        } else if (cl.sourceType === 'slot' && cl.slotId) {
          studentCommitments.push({
            reqRef: r,
            sourceType: 'slot',
            id: cl.slotId,
            date: normalizeIso(cl.date),
            startTime: cl.startTime || '',
            endTime: cl.endTime || '',
          });
        }
      }
      continue;
    }

    if (r.status === 'APPROVED' || r.status === 'CONFIRMED') {
      if (r.confirmedLesson?.lessonId) {
        const lid = r.confirmedLesson.lessonId;
        lessonBooked.set(lid, (lessonBooked.get(lid) || 0) + 1);
        studentCommitments.push({
          reqRef: r,
          sourceType: 'lesson',
          id: lid,
          date: normalizeIso(r.confirmedLesson.date || r.scheduledDate),
          startTime: r.confirmedLesson.startTime || '',
          endTime: r.confirmedLesson.endTime || '',
        });
      } else if (r.confirmedSlotId) {
        const slot = (data.slots || []).find((s) => s.id === r.confirmedSlotId);
        studentCommitments.push({
          reqRef: r,
          sourceType: 'slot',
          id: r.confirmedSlotId,
          date: normalizeIso(r.scheduledDate || slot?.date),
          startTime: slot?.startTime || '',
          endTime: slot?.endTime || '',
        });
      }
    }
  }

  return { slotBooked, lessonBooked, studentCommitments };
}

function buildEligibleCandidatesForUnit(args: {
  unit: MissedLessonUnit;
  req: MakeUpRequest;
  session: SchoolSession;
  scopedTimetable: TimetableSlot[];
  scopedSlots: MakeUpSlot[];
  resolvedGroups: string[];
  ownGroupChecked: boolean;
  todayISO: string;
  tracker: VirtualReservationTracker;
  constraints: ReturnType<typeof parseStudentMakeupConstraints>;
  preferredDate: string | null;
  preferredAfter: string | null;
}): {
  candidates: AITreatmentCandidateInput[];
  blockReasons: string[];
  hasCapacityBlock: boolean;
  hasStudentConflictBlock: boolean;
  unitDiagnostics: AITreatmentUnitDiagnostics;
} {
  const {
    unit,
    req,
    session,
    scopedTimetable,
    scopedSlots,
    resolvedGroups,
    ownGroupChecked,
    todayISO,
    tracker,
    constraints,
    preferredDate,
    preferredAfter,
  } = args;

  const effectiveLevel = resolveEffectiveLevel(req);
  const reqBase = baseLevel(effectiveLevel);
  const sessStart = normalizeIso(session.startDate);
  const sessEnd = normalizeIso(session.endDate);
  const ownSet = new Set(resolvedGroups.map((g) => g.toLowerCase()));

  const ownByDate = new Map<string, TimetableSlot[]>();
  const teacherByDate = new Map<string, TimetableSlot[]>();
  const timetableById = new Map<string, TimetableSlot>();
  for (const l of scopedTimetable) {
    timetableById.set(l.id, l);
    const lDate = normalizeIso(l.date);
    if (!lDate) continue;
    if (ownGroupChecked && ownSet.has((l.groupName || '').toLowerCase())) {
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

  const rawPool: Array<{
    candidateKey: string;
    kind: 'slot' | 'lesson';
    rawId: string;
    linkedLessonId?: string;
    sharedGroupLabel?: string;
    date: string;
    dayName: string;
    startTime: string;
    endTime: string;
    groupLabel: string;
    rawGroupName: string;
    teacherName: string;
    lessonTitle: string;
    lessonNumber?: number;
    level: string;
    capacityLabel?: string;
    capacityVerified: boolean;
    maxCapacity?: number;
    currentCapacity: number;
  }> = [];

  for (const s of scopedSlots) {
    if (s.isActive === false) continue;
    if (!reqBase || !levelsCompatible(s.level, effectiveLevel)) continue;
    const linked = s.lessonId ? timetableById.get(s.lessonId) : undefined;
    const rawSlotTitle = (s.lessonTitle || '').trim();
    const resolvedTitle =
      rawSlotTitle && !isGenericLessonTitle(rawSlotTitle)
        ? rawSlotTitle
        : (linked?.lessonTitle || rawSlotTitle);
    const resolvedNumber =
      typeof linked?.lessonNumber === 'number' ? linked.lessonNumber : undefined;
    const maxCap = typeof s.maxCapacity === 'number' && s.maxCapacity > 0 ? s.maxCapacity : undefined;
    const booked = tracker.slotBooked.get(s.id) ?? (s.bookedCount || 0);
    rawPool.push({
      candidateKey: `slot:${s.id}`,
      kind: 'slot',
      rawId: s.id,
      linkedLessonId: s.lessonId || undefined,
      date: normalizeIso(s.date),
      dayName: s.dayOfWeek,
      startTime: s.startTime,
      endTime: s.endTime,
      groupLabel: resolvedTitle || rawSlotTitle || `Créneau ${s.level}`,
      rawGroupName: rawSlotTitle || linked?.groupName || '',
      teacherName: s.teacherName || linked?.teacherName || '',
      lessonTitle: resolvedTitle,
      lessonNumber: resolvedNumber,
      level: s.level,
      capacityLabel: maxCap ? `${booked}/${maxCap}` : 'À confirmer',
      capacityVerified: Boolean(maxCap),
      maxCapacity: maxCap,
      currentCapacity: booked,
    });
  }

  for (const l of scopedTimetable) {
    if (!reqBase || !levelsCompatible(l.level, effectiveLevel)) continue;
    const maxCap = typeof l.maxCapacity === 'number' && l.maxCapacity > 0 ? l.maxCapacity : undefined;
    const baseOcc = typeof l.currentCapacity === 'number' && l.currentCapacity >= 0 ? l.currentCapacity : 0;
    const booked = baseOcc + (tracker.lessonBooked.get(l.id) || 0);
    rawPool.push({
      candidateKey: `lesson:${l.id}`,
      kind: 'lesson',
      rawId: l.id,
      sharedGroupLabel: l.sharedGroupLabel,
      date: normalizeIso(l.date),
      dayName: l.dayName,
      startTime: l.startTime,
      endTime: l.endTime,
      groupLabel: formatGroupWithLevel(l.groupName, l.level || effectiveLevel) || l.groupName,
      rawGroupName: l.groupName,
      teacherName: l.teacherName,
      lessonTitle: l.lessonTitle || '',
      lessonNumber: l.lessonNumber,
      level: l.level,
      capacityLabel: maxCap ? `${booked}/${maxCap}` : 'À confirmer',
      capacityVerified: Boolean(maxCap),
      maxCapacity: maxCap,
      currentCapacity: booked,
    });
  }

  const eligible: Array<AITreatmentCandidateInput & { _sortDist: number }> = [];
  const blockReasons: string[] = [];
  let hasCapacityBlock = false;
  let hasStudentConflictBlock = false;
  const levelMatched = rawPool.length;
  let dateMatched = 0;
  let identityMatched = 0;
  let excludedMissedDay = 0;
  let excludedOwnGroupConflict = 0;
  let excludedTeacherConflict = 0;
  let excludedCapacity = 0;
  let excludedStudentConflict = 0;
  let excludedConstraints = 0;

  for (const cand of rawPool) {
    if (!cand.date || cand.date < todayISO) continue;
    if (sessStart && cand.date < sessStart) continue;
    if (sessEnd && cand.date > sessEnd) continue;
    dateMatched += 1;

    // Exact lesson identity match — never assign an unrelated lesson
    const candId = lessonIdentity(cand.lessonNumber, cand.lessonTitle);
    if (unit.lessonIdentity) {
      if (!lessonIdentitiesMatch(candId, unit.lessonIdentity)) continue;
    }
    identityMatched += 1;

    // Exclude original missed lesson or original missed date
    if (unit.missedLessonId && cand.kind === 'lesson' && cand.rawId === unit.missedLessonId) {
      excludedMissedDay += 1;
      continue;
    }
    if (unit.missedDate && isSameCalendarDay(cand.date, unit.missedDate)) {
      excludedMissedDay += 1;
      blockReasons.push(`Même date que la leçon manquée (${cand.date}).`);
      continue;
    }

    // Own-group regular schedule conflict (slot-level time overlap only; never exclude full day)
    if (ownGroupChecked) {
      const hasParseableTime = (t?: string) => /^\d{1,2}[:hH]\d{2}/.test((t || '').trim());
      const ownDay = (ownByDate.get(cand.date) || []).filter((o) => o.id !== cand.rawId && o.id !== cand.linkedLessonId);
      if (
        ownDay.some(
          (o) =>
            hasParseableTime(cand.startTime) &&
            hasParseableTime(o.startTime) &&
            rangesOverlap(cand.startTime, cand.endTime, o.startTime, o.endTime)
        )
      ) {
        excludedOwnGroupConflict += 1;
        blockReasons.push(`Conflit emploi du temps groupe ${cand.date} ${cand.startTime}.`);
        continue;
      }
    }

    // Teacher availability conflict (Planning lessons only; ignore shared-group siblings and dedicated MakeUpSlots)
    if (cand.kind === 'lesson' && cand.teacherName && cand.teacherName !== 'Non assigné') {
      const tDay = teacherByDate.get(cand.date) || [];
      const hasRealTeacherConflict = tDay.some((o) => {
        if (o.id === cand.rawId) return false;
        if (!teachersMatch(o.teacherName, cand.teacherName)) return false;
        if (!rangesOverlap(cand.startTime, cand.endTime, o.startTime, o.endTime)) return false;
        // Sibling rows of a shared/combined class (e.g. "B1-C / D") teach the same session together
        if (cand.sharedGroupLabel && o.sharedGroupLabel && cand.sharedGroupLabel === o.sharedGroupLabel) {
          return false;
        }
        const otherId = lessonIdentity(o.lessonNumber, o.lessonTitle || '');
        if (cand.startTime === o.startTime && cand.endTime === o.endTime && candId && otherId && lessonIdentitiesMatch(candId, otherId)) {
          return false;
        }
        return true;
      });
      if (hasRealTeacherConflict) {
        excludedTeacherConflict += 1;
        blockReasons.push(`Conflit enseignant (${cand.teacherName}) le ${cand.date}.`);
        continue;
      }
    }

    // Multiple students may make up in the same target group/slot without blocking each other.

    // Student existing / already-assigned makeup conflict check
    const stuConflict = tracker.studentCommitments.some((c) => {
      if (!isSameStudent(c.reqRef, req)) return false;
      if (c.sourceType === cand.kind && c.id === cand.rawId) return true;
      if (!c.date || c.date !== cand.date) return false;
      if (!c.startTime || !cand.startTime) return true;
      return rangesOverlap(cand.startTime, cand.endTime, c.startTime, c.endTime);
    });
    if (stuConflict) {
      hasStudentConflictBlock = true;
      excludedStudentConflict += 1;
      blockReasons.push(`Conflit élève déjà programmé le ${cand.date} ${cand.startTime}.`);
      continue;
    }

    // Student explicit constraints
    if (constraints.contradictions.length > 0) {
      excludedConstraints += 1;
      blockReasons.push(constraints.contradictions[0]);
      continue;
    }
    const isoDay = isoWeekdayFromDate(cand.date);
    if (constraints.requiredWeekdays.length > 0 && (!isoDay || !constraints.requiredWeekdays.includes(isoDay))) {
      excludedConstraints += 1;
      blockReasons.push(`Hors jour exigé (${cand.dayName}).`);
      continue;
    }
    if (isoDay && constraints.forbiddenWeekdays.includes(isoDay)) {
      excludedConstraints += 1;
      blockReasons.push(`Jour exclu par l'élève (${cand.dayName}).`);
      continue;
    }
    if (constraints.forbiddenDates.includes(cand.date)) {
      excludedConstraints += 1;
      blockReasons.push(`Date exclue (${cand.date}).`);
      continue;
    }
    if (constraints.requiredAfterDate && cand.date < constraints.requiredAfterDate) {
      excludedConstraints += 1;
      blockReasons.push(`Antérieur à la date minimale (${constraints.requiredAfterDate}).`);
      continue;
    }
    if (!timeWindowMatches(cand.startTime, constraints.requiredTimeWindow)) {
      excludedConstraints += 1;
      blockReasons.push(`Hors créneau horaire exigé.`);
      continue;
    }
    if (
      constraints.requiredGroupNames.length > 0 &&
      !constraints.requiredGroupNames.some((g) => cand.rawGroupName.toLowerCase() === g.toLowerCase())
    ) {
      excludedConstraints += 1;
      blockReasons.push(`Hors groupe exigé (${constraints.requiredGroupNames.join(', ')}).`);
      continue;
    }
    if (
      constraints.requiredTeacherNames.length > 0 &&
      !constraints.requiredTeacherNames.some((t) => teachersMatch(cand.teacherName, t))
    ) {
      excludedConstraints += 1;
      blockReasons.push(`Hors enseignant exigé (${constraints.requiredTeacherNames.join(', ')}).`);
      continue;
    }

    const prefReasons: string[] = [];
    if (preferredDate && cand.date === preferredDate) prefReasons.push('date demandée');
    if (isoDay && constraints.preferredWeekdays.includes(isoDay)) prefReasons.push('jour préféré');
    if (constraints.preferredMakeupDates.includes(cand.date)) prefReasons.push('date souhaitée');
    if (constraints.preferredTimeWindow && timeWindowMatches(cand.startTime, constraints.preferredTimeWindow)) {
      prefReasons.push(`horaire ${constraints.preferredTimeWindow}`);
    }
    if (constraints.preferredTeacherNames.some((t) => teachersMatch(cand.teacherName, t))) {
      prefReasons.push('enseignant souhaité');
    }
    if (
      constraints.preferSameTeacher &&
      unit.missedTeacherName &&
      teachersMatch(cand.teacherName, unit.missedTeacherName)
    ) {
      prefReasons.push('même enseignant');
    }

    const anchorMs = unit.missedDate
      ? Date.parse(`${unit.missedDate}T00:00:00Z`)
      : Date.parse(`${todayISO}T00:00:00Z`);
    const candMs = Date.parse(`${cand.date}T00:00:00Z`);
    const diffDays = Number.isFinite(anchorMs) && Number.isFinite(candMs) ? candMs - anchorMs : 9e12;
    // Prefer future after missed date cleanly, then closest date
    const distScore = diffDays >= 0 ? diffDays : Math.abs(diffDays) + 365 * 86400000;

    eligible.push({
      candidateKey: cand.candidateKey,
      kind: cand.kind,
      date: cand.date,
      dayName: cand.dayName,
      startTime: cand.startTime,
      endTime: cand.endTime,
      groupLabel: cand.groupLabel,
      teacherName: cand.teacherName,
      lessonTitle: cand.lessonTitle || cand.groupLabel,
      level: cand.level,
      isSameDay: false,
      matchesPreference: prefReasons.length > 0,
      satisfiesAfter: Boolean(!preferredAfter || cand.date >= preferredAfter),
      capacityLabel: cand.capacityLabel,
      capacityVerified: cand.capacityVerified,
      explanation:
        prefReasons.length > 0
          ? prefReasons.join(', ')
          : `${cand.dayName} ${cand.date} · ${cand.groupLabel}`,
      _sortDist: distScore,
    });
  }

  eligible.sort((a, b) => {
    // Dedicated slot slightly preferred only if exact same date & preference, else chronological proximity + preferences
    if (a.matchesPreference !== b.matchesPreference) return a.matchesPreference ? -1 : 1;
    if (a.satisfiesAfter !== b.satisfiesAfter) return a.satisfiesAfter ? -1 : 1;
    if (a._sortDist !== b._sortDist) return a._sortDist - b._sortDist;
    if (a.date !== b.date) return a.date.localeCompare(b.date);
    return a.startTime.localeCompare(b.startTime);
  });

  const uniqueReasons = [...new Set(blockReasons)];

  return {
    candidates: eligible.map(({ _sortDist: _, ...rest }) => rest),
    blockReasons: uniqueReasons,
    hasCapacityBlock,
    hasStudentConflictBlock,
    unitDiagnostics: {
      missedIndex: unit.missedIndex,
      missedDate: unit.missedDate,
      missedDateRaw: unit.missedDateRaw,
      missedLessonTitle: unit.missedLessonTitle,
      lessonIdentity: unit.lessonIdentity,
      kind: unit.kind,
      timetableInSession: scopedTimetable.length,
      slotsInSession: scopedSlots.length,
      levelMatched,
      dateMatched,
      identityMatched,
      excludedMissedDay,
      excludedOwnGroupConflict,
      excludedTeacherConflict,
      excludedCapacity,
      excludedStudentConflict,
      excludedConstraints,
      eligibleCount: eligible.length,
      topBlockReasons: uniqueReasons.slice(0, 5),
    },
  };
}

function defaultStore(): AITreatmentStore {
  return {
    get: (opId?: string) => getAppDataAsync(opId || `aitr-${Date.now().toString(36)}`),
    save: (
      patch: Partial<AppDataPayload>,
      opId?: string,
      options?: { baseData?: AppDataPayload }
    ) => saveAppDataAsync(patch, opId || `aitr-save-${Date.now().toString(36)}`, options),
  };
}

function mapConfirmedToAssignment(
  unit: MissedLessonUnit,
  cand: AITreatmentCandidateInput,
  nowIso: string,
  rationale?: string
): ConfirmedLessonAssignment {
  const isSlot = cand.kind === 'slot';
  const rawId = cand.candidateKey.replace(/^(slot|lesson):/, '');
  return {
    missedIndex: unit.missedIndex,
    missedDate: unit.missedDate || unit.missedDateRaw || '',
    missedLessonTitle: unit.missedLessonTitle,
    missedLessonNumber: unit.missedLessonNumber,
    sourceType: cand.kind,
    ...(isSlot ? { slotId: rawId } : { lessonId: rawId }),
    date: cand.date,
    dayName: cand.dayName,
    startTime: cand.startTime,
    endTime: cand.endTime,
    groupName: cand.groupLabel,
    teacherName: cand.teacherName,
    lessonTitle: cand.lessonTitle,
    persistedAt: nowIso,
    rationale,
  };
}

/**
 * Core single-request AI treatment execution (with N=1..100+ missed lessons),
 * exclusive per-request lock, partial progress preservation, and fail-closed
 * DB verification prior to status transitions.
 */
export async function treatRequestAutomatically(
  requestId: string,
  opts?: {
    language?: 'fr' | 'en';
    performedBy?: string;
    referenceDate?: Date;
    store?: AITreatmentStore;
    aiChooseMultiLesson?: AIChooseMultiLessonFn;
    sharedTracker?: VirtualReservationTracker;
  }
): Promise<AITreatmentOutcome> {
  const lang: 'fr' | 'en' = opts?.language === 'en' ? 'en' : 'fr';
  const performedBy = opts?.performedBy || 'coordinateur (IA)';
  const store = opts?.store || defaultStore();

  return withRequestLock(requestId, async () => {
    const opId = `aitr-${Date.now().toString(36)}`;
    const data = await store.get(opId);
    const target = data.requests.find((r) => r.id === requestId);
    if (!target) {
      return {
        success: false,
        treated: false,
        retryable: false,
        action: 'FAILED',
        status: 'FAILED',
        totalMissedCount: 0,
        assignedCount: 0,
        unresolvedCount: 0,
        confirmedLessons: [],
        unresolvedLessons: [],
        reason: lang === 'en' ? 'Request not found.' : 'Demande introuvable.',
        error: 'REQUEST_NOT_FOUND',
      };
    }

    const session = data.schoolSessions.find((s) => s.id === target.schoolSessionId);
    if (!session) {
      return {
        success: false,
        treated: false,
        retryable: false,
        action: 'FAILED',
        status: 'FAILED',
        totalMissedCount: 0,
        assignedCount: 0,
        unresolvedCount: 0,
        confirmedLessons: [],
        unresolvedLessons: [],
        reason: lang === 'en' ? 'School session not found.' : 'Session scolaire introuvable.',
        error: 'SESSION_MISMATCH',
        request: target,
        slots: data.slots,
      };
    }

    const isAlreadyFullyTreated =
      target.aiTreatmentState?.status === 'TREATED' ||
      target.status === 'CANCELLED' ||
      target.status === 'COMPLETED' ||
      ((target.status === 'APPROVED' || target.status === 'CONFIRMED') &&
        !(target.unresolvedLessons && target.unresolvedLessons.length > 0) &&
        Boolean(target.confirmedSlotId || target.confirmedLesson || (target.confirmedLessons && target.confirmedLessons.length > 0)));

    if (isAlreadyFullyTreated) {
      const existingConf =
        target.confirmedLessons && target.confirmedLessons.length > 0
          ? target.confirmedLessons
          : target.confirmedLesson
            ? [
                {
                  missedIndex: 0,
                  missedDate: target.missedDate || '',
                  missedLessonTitle: target.missedLessonTitle || target.confirmedLesson.lessonTitle,
                  missedLessonNumber: target.missedLessonNumber,
                  sourceType: 'lesson' as const,
                  lessonId: target.confirmedLesson.lessonId,
                  date: target.confirmedLesson.date,
                  dayName: target.confirmedLesson.dayName,
                  startTime: target.confirmedLesson.startTime,
                  endTime: target.confirmedLesson.endTime,
                  groupName: target.confirmedLesson.groupName,
                  teacherName: target.confirmedLesson.teacherName,
                  lessonTitle: target.confirmedLesson.lessonTitle,
                  persistedAt: target.aiAnalysis?.analyzedAt || '',
                },
              ]
            : [];
      return {
        success: true,
        treated: false,
        alreadyTreated: true,
        duplicate: true,
        retryable: false,
        action: 'ALREADY_TREATED',
        status: 'ALREADY_TREATED',
        totalMissedCount: existingConf.length || 1,
        assignedCount: existingConf.length,
        unresolvedCount: 0,
        confirmedLessons: existingConf,
        unresolvedLessons: [],
        reason: lang === 'en' ? 'This request has already been treated.' : 'Cette demande a déjà été traitée.',
        request: target,
        slots: data.slots,
      };
    }

    const todayISO = getTodayInAlgiers(opts?.referenceDate);
    const scopedTimetable = data.timetable.filter((t) => t.schoolSessionId === target.schoolSessionId);
    const scopedSlots = data.slots.filter((s) => s.schoolSessionId === target.schoolSessionId);
    const effectiveLevel = resolveEffectiveLevel(target);
    const effectiveTarget = effectiveLevel !== target.level ? { ...target, level: effectiveLevel } : target;
    const groupMatch = resolveGroupAgainstPlanning(effectiveTarget, scopedTimetable, session);
    const resolvedGroups =
      groupMatch.state === 'exact' || groupMatch.state === 'normalized' || groupMatch.state === 'ambiguous'
        ? groupMatch.candidates
        : [];
    const ownGroupChecked = groupMatch.state === 'exact' || groupMatch.state === 'normalized';

    const sessionGroups = distinctGroups(scopedTimetable);
    const sessionTeachers = distinctTeachers(scopedTimetable);
    const constraints = parseStudentMakeupConstraints(effectiveTarget, sessionGroups, sessionTeachers, opts?.referenceDate);
    const preferredDate = parseStudentPreferredDate(effectiveTarget, opts?.referenceDate);
    const preferredAfter = parseStudentPreferredAfter(effectiveTarget, opts?.referenceDate);

    // Decompose into every individual missed lesson (1..N)
    const allUnits = decomposeRequestMissedLessons(
      effectiveTarget,
      scopedTimetable,
      resolvedGroups,
      session,
      opts?.referenceDate,
      lang
    );

    // Keep previously persisted partial assignments intact (idempotent retry!)
    const previouslyPersisted = Array.isArray(target.confirmedLessons)
      ? [...target.confirmedLessons]
      : [];
    const persistedIndices = new Set(previouslyPersisted.map((c) => c.missedIndex));

    const pendingUnits = allUnits.filter((u) => !persistedIndices.has(u.missedIndex));
    const tracker = opts?.sharedTracker || createVirtualTracker(data);

    // Pre-build candidates for each resolved pending unit
    const unitEvaluations = new Map<
      number,
      ReturnType<typeof buildEligibleCandidatesForUnit>
    >();
    const aiInputItems: MultiLessonAIItemInput[] = [];
    const unresolvedCollector: UnresolvedMissedLesson[] = [];
    const unitDiagCollector: AITreatmentUnitDiagnostics[] = [];

    for (const unit of pendingUnits) {
      if (unit.kind === 'UNRESOLVED') {
        unresolvedCollector.push({
          missedIndex: unit.missedIndex,
          missedDateRaw: unit.missedDateRaw,
          missedDate: unit.missedDate,
          missedLessonTitle: unit.missedLessonTitle,
          missedLessonNumber: unit.missedLessonNumber,
          reasonCode: unit.reasonCode || 'NO_LESSON_IN_PLANNING',
          reason: unit.reason || 'Cours manqué non résolu.',
        });
        unitDiagCollector.push({
          missedIndex: unit.missedIndex,
          missedDate: unit.missedDate,
          missedDateRaw: unit.missedDateRaw,
          missedLessonTitle: unit.missedLessonTitle,
          lessonIdentity: unit.lessonIdentity,
          kind: 'UNRESOLVED',
          reasonCode: unit.reasonCode || 'NO_LESSON_IN_PLANNING',
          timetableInSession: scopedTimetable.length,
          slotsInSession: scopedSlots.length,
          levelMatched: 0,
          dateMatched: 0,
          identityMatched: 0,
          excludedMissedDay: 0,
          excludedOwnGroupConflict: 0,
          excludedTeacherConflict: 0,
          excludedCapacity: 0,
          excludedStudentConflict: 0,
          excludedConstraints: 0,
          eligibleCount: 0,
          topBlockReasons: unit.reason ? [unit.reason] : [],
        });
        continue;
      }

      const ev = buildEligibleCandidatesForUnit({
        unit,
        req: effectiveTarget,
        session,
        scopedTimetable,
        scopedSlots,
        resolvedGroups,
        ownGroupChecked,
        todayISO,
        tracker,
        constraints,
        preferredDate,
        preferredAfter,
      });
      unitEvaluations.set(unit.missedIndex, ev);
      unitDiagCollector.push(ev.unitDiagnostics);

      if (ev.candidates.length === 0) {
        const reasonCode: UnresolvedMissedLesson['reasonCode'] = ev.hasCapacityBlock
          ? 'CAPACITY_FULL'
          : ev.hasStudentConflictBlock
            ? 'STUDENT_CONFLICT'
            : 'NO_ELIGIBLE_SLOT';
        const reason =
          ev.blockReasons[0] ||
          (lang === 'en'
            ? `No eligible future session found for ${unit.missedLessonTitle} (${unit.missedDate || ''}).`
            : `Aucun créneau futur éligible trouvé pour ${unit.missedLessonTitle} (${unit.missedDate || ''}).`);
        unresolvedCollector.push({
          missedIndex: unit.missedIndex,
          missedDateRaw: unit.missedDateRaw,
          missedDate: unit.missedDate,
          missedLessonTitle: unit.missedLessonTitle,
          missedLessonNumber: unit.missedLessonNumber,
          reasonCode,
          reason,
        });
      } else {
        aiInputItems.push({
          missedIndex: unit.missedIndex,
          missedDate: unit.missedDate,
          missedDateRaw: unit.missedDateRaw,
          missedLessonTitle: unit.missedLessonTitle,
          resolvedGroup: unit.missedGroupName || resolvedGroups[0] || target.regularGroupId,
          candidates: ev.candidates,
        });
      }
    }

    const diagnostics: AITreatmentDiagnostics = {
      sessionId: session.id,
      sessionShortCode: session.shortCode,
      todayISO,
      sessionStart: normalizeIso(session.startDate) || session.startDate,
      sessionEnd: normalizeIso(session.endDate) || session.endDate,
      groupResolutionState: groupMatch.state,
      resolvedGroups,
      timetableInSession: scopedTimetable.length,
      slotsInSession: scopedSlots.length,
      units: unitDiagCollector,
    };

    // Step 3b & Step 4: Execute AI selection in chunks of 15 missed lessons.
    // On API failure mid-run: preserve any earlier chunk/partial assignments safely!
    const aiChooser: AIChooseMultiLessonFn =
      opts?.aiChooseMultiLesson ||
      ((meta, items) => treatMultiLessonWithAI(meta, items));

    const newlyPersisted: ConfirmedLessonAssignment[] = [];
    const CHUNK_SIZE = 15;
    let lastError: any = null;
    let modelName = 'local-rules';

    if (aiInputItems.length > 0) {
      modelName = opts?.aiChooseMultiLesson ? 'ai-mock' : getGeminiModel();
      const hardReqs: string[] = [];
      if (constraints.requiredWeekdays.length) hardReqs.push(`Jours exigés: ${constraints.requiredWeekdays.join(',')}`);
      if (constraints.forbiddenWeekdays.length) hardReqs.push(`Jours exclus: ${constraints.forbiddenWeekdays.join(',')}`);
      if (constraints.requiredAfterDate) hardReqs.push(`Après le: ${constraints.requiredAfterDate}`);

      const softPrefs: string[] = [];
      if (constraints.preferredWeekdays.length) softPrefs.push(`Jours préférés: ${constraints.preferredWeekdays.join(',')}`);
      if (constraints.preferredTimeWindow) softPrefs.push(`Horaire préféré: ${constraints.preferredTimeWindow}`);

      for (let start = 0; start < aiInputItems.length; start += CHUNK_SIZE) {
        const chunk = aiInputItems.slice(start, start + CHUNK_SIZE);
        let chunkDecision: MultiLessonAIDecision;
        try {
          chunkDecision = await aiChooser(
            {
              requestId: target.id,
              studentName: target.studentName,
              level: target.level,
              regularGroupId: resolvedGroups[0] || target.regularGroupId || target.submittedGroup || '',
              reason: target.reason || '',
              extractedHardRequirements: hardReqs,
              extractedPreferences: softPrefs,
              language: lang,
            },
            chunk
          );
        } catch (err: any) {
          lastError = err;
          break;
        }

        const choiceByIdx = new Map(chunkDecision.items.map((it) => [it.missedIndex, it]));
        const nowIso = new Date().toISOString();

        for (const chunkItem of chunk) {
          const unit = pendingUnits.find((u) => u.missedIndex === chunkItem.missedIndex)!;
          const ev = unitEvaluations.get(chunkItem.missedIndex)!;
          const choice = choiceByIdx.get(chunkItem.missedIndex);

          // Order candidates starting with AI's validated pick, then deterministic backups in case of cross-item conflict in this chunk
          const orderedCandidates: AITreatmentCandidateInput[] = [];
          if (choice?.decision === 'SCHEDULE' && choice.chosenCandidateKey) {
            const picked = ev.candidates.find((c) => c.candidateKey === choice.chosenCandidateKey);
            if (picked) orderedCandidates.push(picked);
          }
          // Only fall back to other validated pre-filtered candidates if AI choice collided or was omitted despite valid candidates
          if (choice?.decision !== 'UNRESOLVED') {
            for (const c of ev.candidates) {
              if (!orderedCandidates.some((x) => x.candidateKey === c.candidateKey)) {
                orderedCandidates.push(c);
              }
            }
          }

          let committedCand: AITreatmentCandidateInput | null = null;
          for (const cand of orderedCandidates) {
            const rawId = cand.candidateKey.replace(/^(slot|lesson):/, '');

            const hasOverlap = tracker.studentCommitments.some((c) => {
              if (!isSameStudent(c.reqRef, target)) return false;
              if (c.sourceType === cand.kind && c.id === rawId) return true;
              if (!c.date || c.date !== cand.date) return false;
              if (!c.startTime || !cand.startTime) return true;
              return rangesOverlap(cand.startTime, cand.endTime, c.startTime, c.endTime);
            });
            if (hasOverlap) continue;

            committedCand = cand;
            break;
          }

          if (committedCand) {
            const rawId = committedCand.candidateKey.replace(/^(slot|lesson):/, '');
            if (committedCand.kind === 'slot') {
              tracker.slotBooked.set(rawId, (tracker.slotBooked.get(rawId) || 0) + 1);
            } else {
              tracker.lessonBooked.set(rawId, (tracker.lessonBooked.get(rawId) || 0) + 1);
            }
            tracker.studentCommitments.push({
              reqRef: target,
              sourceType: committedCand.kind,
              id: rawId,
              date: committedCand.date,
              startTime: committedCand.startTime,
              endTime: committedCand.endTime,
            });
            newlyPersisted.push(mapConfirmedToAssignment(unit, committedCand, nowIso, choice?.reason));
          } else {
            unresolvedCollector.push({
              missedIndex: unit.missedIndex,
              missedDateRaw: unit.missedDateRaw,
              missedDate: unit.missedDate,
              missedLessonTitle: unit.missedLessonTitle,
              missedLessonNumber: unit.missedLessonNumber,
              reasonCode: 'STUDENT_CONFLICT',
              reason:
                choice?.reason ||
                (lang === 'en'
                  ? `No conflict-free slot remaining for ${unit.missedLessonTitle}.`
                  : `Aucun créneau sans conflit disponible pour ${unit.missedLessonTitle}.`),
            });
          }
        }
      }
    }

    // Re-read fresh store immediately before saving only if async AI I/O ran,
    // then apply newly booked slot deltas and determine exact truth status.
    const commitOp = `${opId}-c`;
    let freshData: AppDataPayload;
    if (aiInputItems.length > 0) {
      try {
        freshData = await store.get(commitOp);
      } catch (readErr: any) {
        return {
          success: false,
          treated: false,
          retryable: true,
          action: 'FAILED',
          status: 'FAILED',
          totalMissedCount: allUnits.length,
          assignedCount: previouslyPersisted.length,
          unresolvedCount: allUnits.length - previouslyPersisted.length,
          confirmedLessons: previouslyPersisted,
          unresolvedLessons: target.unresolvedLessons || [],
          reason:
            readErr?.message ||
            (lang === 'en' ? 'Database read failed before commit.' : 'Échec de lecture base avant enregistrement.'),
          error: 'STORE_READ_FAILED',
          request: target,
        };
      }
    } else {
      freshData = data;
    }

    const freshTarget = freshData.requests.find((r) => r.id === target.id) || target;
    const basePersisted = Array.isArray(freshTarget.confirmedLessons)
      ? [...freshTarget.confirmedLessons]
      : [...previouslyPersisted];
    const baseIndices = new Set(basePersisted.map((c) => c.missedIndex));

    // Revalidate against fresh store one final time for each newlyPersisted item
    const freshSlotDelta = new Map<string, number>();
    const validatedAdditions: ConfirmedLessonAssignment[] = [];
    for (const item of newlyPersisted) {
      if (baseIndices.has(item.missedIndex)) continue;
      if (item.sourceType === 'slot' && item.slotId) {
        const s = freshData.slots.find((sl) => sl.id === item.slotId);
        if (!s || !s.isActive) {
          unresolvedCollector.push({
            missedIndex: item.missedIndex,
            missedDate: item.missedDate,
            missedLessonTitle: item.missedLessonTitle,
            reasonCode: 'NO_ELIGIBLE_SLOT',
            reason: lang === 'en' ? 'Make-up slot unavailable at commit.' : 'Créneau indisponible lors de l’enregistrement.',
          });
          continue;
        }
        freshSlotDelta.set(item.slotId, (freshSlotDelta.get(item.slotId) || 0) + 1);
      } else if (item.sourceType === 'lesson' && item.lessonId) {
        const l = freshData.timetable.find((tt) => tt.id === item.lessonId);
        if (!l) {
          unresolvedCollector.push({
            missedIndex: item.missedIndex,
            missedDate: item.missedDate,
            missedLessonTitle: item.missedLessonTitle,
            reasonCode: 'NO_ELIGIBLE_SLOT',
            reason: lang === 'en' ? 'Planning lesson removed before commit.' : 'Séance Planning introuvable lors de l’enregistrement.',
          });
          continue;
        }
      }
      validatedAdditions.push(item);
      baseIndices.add(item.missedIndex);
    }

    const finalConfirmed = [...basePersisted, ...validatedAdditions].sort((a, b) => a.missedIndex - b.missedIndex);
    const totalCount = Math.max(allUnits.length, finalConfirmed.length);
    const confirmedIdxSet = new Set(finalConfirmed.map((c) => c.missedIndex));

    // Any pending items skipped due to API failure are counted as unresolved so total = assigned + unresolved
    const finalUnresolved = unresolvedCollector
      .filter((u) => !confirmedIdxSet.has(u.missedIndex))
      .sort((a, b) => a.missedIndex - b.missedIndex);
    if (lastError) {
      for (const u of allUnits) {
        if (!confirmedIdxSet.has(u.missedIndex) && !finalUnresolved.some((x) => x.missedIndex === u.missedIndex)) {
          finalUnresolved.push({
            missedIndex: u.missedIndex,
            missedDateRaw: u.missedDateRaw,
            missedDate: u.missedDate,
            missedLessonTitle: u.missedLessonTitle,
            reasonCode: 'NO_ELIGIBLE_SLOT',
            reason:
              lastError instanceof GeminiError
                ? lastError.message
                : lang === 'en'
                  ? 'Interrupted by AI service error — retryable.'
                  : 'Interrompu par une erreur IA — réessayable.',
          });
        }
      }
      finalUnresolved.sort((a, b) => a.missedIndex - b.missedIndex);
    }

    const nextSlots =
      freshSlotDelta.size > 0
        ? freshData.slots.map((s) =>
            freshSlotDelta.has(s.id)
              ? { ...s, bookedCount: (s.bookedCount || 0) + (freshSlotDelta.get(s.id) || 0) }
              : s
          )
        : freshData.slots;

    const completedAt = new Date().toISOString();
    const assignedCount = finalConfirmed.length;
    const unresolvedCount = finalUnresolved.length;
    const apiErrCode = lastError
      ? lastError instanceof GeminiError
        ? lastError.code
        : 'AI_API_ERROR'
      : undefined;
    const apiErrMsg = lastError
      ? lastError instanceof GeminiError
        ? lastError.message
        : String(lastError?.message || 'AI error')
      : undefined;

    let finalState: AITreatmentState;
    let nextStatus: MakeUpRequest['status'] = freshTarget.status;
    let nextSourceStatus: MakeUpRequest['sourceStatus'] = freshTarget.sourceStatus;
    let nextScheduledDate: string | undefined = undefined;
    let nextConfirmedSlotId: string | undefined = undefined;
    let nextConfirmedLesson: MakeUpRequest['confirmedLesson'] = undefined;
    let nextAvailabilityStatus = freshTarget.availabilityStatus;
    let outcomeStatus: AITreatmentOutcome['status'];
    let outcomeAction: AITreatmentOutcome['action'];
    let summaryText: string;

    if (!lastError && assignedCount > 0 && unresolvedCount === 0 && assignedCount >= totalCount) {
      // ALL missed lessons persisted cleanly → TREATED
      const primary = finalConfirmed[0];
      nextStatus = 'APPROVED';
      nextScheduledDate = primary.date;
      nextSourceStatus = primary.date === todayISO ? 'planned_today' : 'planned_other_day';
      nextAvailabilityStatus = 'BOOKING_APPROVED';
      if (primary.sourceType === 'slot' && primary.slotId) {
        nextConfirmedSlotId = primary.slotId;
      } else if (primary.sourceType === 'lesson' && primary.lessonId) {
        nextConfirmedLesson = {
          lessonId: primary.lessonId,
          date: primary.date,
          dayName: primary.dayName,
          startTime: primary.startTime,
          endTime: primary.endTime,
          groupName: primary.groupName,
          teacherName: primary.teacherName,
          lessonTitle: primary.lessonTitle,
        };
      }
      outcomeStatus = 'TREATED';
      outcomeAction = 'SCHEDULE';
      summaryText =
        lang === 'en'
          ? `Treated ${assignedCount}/${totalCount} missed lesson(s) automatically.`
          : `Traitée automatiquement : ${assignedCount}/${totalCount} séance(s) attribuée(s).`;
      finalState = {
        status: 'TREATED',
        totalMissedCount: totalCount,
        assignedCount,
        unresolvedCount: 0,
        retryable: false,
        completedAt,
        summary: summaryText,
        diagnostics,
      };
    } else if (assignedCount > 0) {
      // SOME persisted, SOME unresolved or interrupted by API error → PARTIALLY_TREATED (or FAILED if API failed with retry)
      nextStatus = 'NEEDS_REVIEW';
      nextSourceStatus =
        freshTarget.sourceStatus === 'planned_today' || freshTarget.sourceStatus === 'planned_other_day'
          ? 'untreated'
          : freshTarget.sourceStatus || 'untreated';
      nextScheduledDate = undefined;
      nextConfirmedSlotId = undefined;
      nextConfirmedLesson = undefined;
      outcomeStatus = lastError ? 'FAILED' : 'PARTIALLY_TREATED';
      outcomeAction = lastError ? 'FAILED' : 'PARTIALLY_TREATED';
      summaryText =
        lang === 'en'
          ? `Partially treated: ${assignedCount}/${totalCount} lesson(s) persisted, ${unresolvedCount} unresolved${apiErrMsg ? ` (${apiErrMsg})` : ''}.`
          : `Partiellement traitée : ${assignedCount}/${totalCount} séance(s) enregistrée(s), ${unresolvedCount} non résolue(s)${apiErrMsg ? ` (${apiErrMsg})` : ''}.`;
      finalState = {
        status: lastError ? 'FAILED' : 'PARTIALLY_TREATED',
        totalMissedCount: totalCount,
        assignedCount,
        unresolvedCount,
        retryable: true,
        completedAt,
        ...(apiErrCode ? { errorCode: apiErrCode } : {}),
        ...(apiErrMsg ? { errorMessage: apiErrMsg } : {}),
        summary: summaryText,
        diagnostics,
      };
    } else {
      // ZERO persisted → FAILED (never treated!)
      nextStatus = 'NEEDS_REVIEW';
      nextSourceStatus =
        freshTarget.sourceStatus === 'planned_today' || freshTarget.sourceStatus === 'planned_other_day'
          ? 'untreated'
          : freshTarget.sourceStatus || 'untreated';
      nextScheduledDate = undefined;
      nextConfirmedSlotId = undefined;
      nextConfirmedLesson = undefined;
      outcomeStatus = 'FAILED';
      outcomeAction = lastError ? 'FAILED' : 'NEEDS_REVIEW';
      summaryText =
        apiErrMsg ||
        finalUnresolved[0]?.reason ||
        (lang === 'en'
          ? 'No replacement session could be assigned; request kept retryable.'
          : 'Aucune séance de rattrapage n’a pu être attribuée ; demande conservée.');
      finalState = {
        status: 'FAILED',
        totalMissedCount: totalCount,
        assignedCount: 0,
        unresolvedCount,
        retryable: true,
        completedAt,
        ...(apiErrCode ? { errorCode: apiErrCode } : {}),
        ...(apiErrMsg ? { errorMessage: apiErrMsg } : {}),
        summary: summaryText,
        diagnostics,
      };
    }

    const updatedReq: MakeUpRequest = {
      ...freshTarget,
      status: nextStatus,
      sourceStatus: nextSourceStatus,
      scheduledDate: nextScheduledDate,
      proposedSlotId: nextConfirmedSlotId,
      confirmedSlotId: nextConfirmedSlotId,
      confirmedLesson: nextConfirmedLesson,
      availabilityStatus: nextAvailabilityStatus,
      confirmedLessons: finalConfirmed,
      unresolvedLessons: finalUnresolved,
      aiTreatmentState: finalState,
      auditLog: [
        {
          id: `aud-${Date.now().toString(36)}`,
          timestamp: new Date().toLocaleString(),
          atISO: completedAt,
          action:
            outcomeStatus === 'TREATED'
              ? 'TREATMENT_DECISION'
              : outcomeStatus === 'PARTIALLY_TREATED'
                ? 'AI_TREATMENT_PARTIAL'
                : 'AI_TREATMENT_FAILED',
          performedBy,
          details: summaryText.slice(0, 500),
        },
        ...freshTarget.auditLog,
      ],
    };

    try {
      const saved = await store.save(
        {
          requests: freshData.requests.map((r) => (r.id === freshTarget.id ? updatedReq : r)),
          slots: nextSlots,
        },
        commitOp,
        { baseData: freshData }
      );
      const persistedReq = saved.requests.find((r) => r.id === freshTarget.id) || updatedReq;

      if (lastError) {
        return {
          success: false,
          treated: false,
          partial: assignedCount > 0,
          retryable: true,
          action: 'FAILED',
          status: 'FAILED',
          totalMissedCount: totalCount,
          assignedCount,
          unresolvedCount,
          confirmedLessons: finalConfirmed,
          unresolvedLessons: finalUnresolved,
          reason: summaryText,
          error: apiErrCode || 'AI_API_ERROR',
          diagnostics,
          request: persistedReq,
          slots: saved.slots,
        };
      }

      return {
        success: true,
        treated: outcomeStatus === 'TREATED',
        partial: outcomeStatus === 'PARTIALLY_TREATED',
        retryable: outcomeStatus !== 'TREATED',
        action: outcomeAction,
        status: outcomeStatus,
        totalMissedCount: totalCount,
        assignedCount,
        unresolvedCount,
        confirmedLessons: finalConfirmed,
        unresolvedLessons: finalUnresolved,
        reason: summaryText,
        diagnostics,
        request: persistedReq,
        slots: saved.slots,
      };
    } catch (saveErr: any) {
      return {
        success: false,
        treated: false,
        retryable: true,
        action: 'FAILED',
        status: 'FAILED',
        totalMissedCount: totalCount,
        assignedCount: basePersisted.length,
        unresolvedCount: Math.max(0, totalCount - basePersisted.length),
        confirmedLessons: basePersisted,
        unresolvedLessons: freshTarget.unresolvedLessons || [],
        reason:
          saveErr?.message ||
          (lang === 'en' ? 'Database save failed; no status marked treated.' : 'Échec d’enregistrement ; statut non modifié.'),
        error: 'PERSISTENCE_FAILED',
        request: freshTarget,
      };
    }
  });
}

/**
 * Executes automatic AI treatment sequentially across a batch of requests,
 * propagating live bookings between requests so multiple requests from the
 * same student or same group never double-book or exceed slot capacities.
 */
export async function treatBatchAutomatically(
  requestIds: string[],
  opts?: {
    language?: 'fr' | 'en';
    performedBy?: string;
    referenceDate?: Date;
    store?: AITreatmentStore;
    aiChooseMultiLesson?: AIChooseMultiLessonFn;
  }
): Promise<AIBatchTreatmentOutcome> {
  const baseStore = opts?.store || defaultStore();
  const seen = new Set<string>();
  const uniqueIds = requestIds.filter((id) => {
    if (!id || seen.has(id)) return false;
    seen.add(id);
    return true;
  });

  const initialData = await baseStore.get('aibatch-init');
  const sharedTracker = createVirtualTracker(initialData);
  const initialSlotBooked = new Map(
    initialData.slots.map((s) => [s.id, s.bookedCount || 0])
  );
  let workingData: AppDataPayload = {
    ...initialData,
    requests: [...initialData.requests],
    slots: [...initialData.slots],
  };
  let dirty = false;

  const batchStore: AITreatmentStore = {
    get: async () => workingData,
    save: async (patch) => {
      workingData = {
        ...workingData,
        ...patch,
      };
      dirty = true;
      return workingData;
    },
  };

  const results: AIBatchTreatmentOutcome['results'] = [];
  let requestsFullyTreated = 0;
  let requestsPartiallyTreated = 0;
  let requestsFailed = 0;
  let requestsSkippedAlreadyTreated = 0;
  let totalLessonsAssigned = 0;
  let totalLessonsUnresolved = 0;

  for (const rid of uniqueIds) {
    const out = await treatRequestAutomatically(rid, {
      ...opts,
      store: batchStore,
      sharedTracker,
    });
    const studentName = out.request?.studentName || rid;
    results.push({ requestId: rid, studentName, outcome: out });

    if (out.alreadyTreated) {
      requestsSkippedAlreadyTreated += 1;
    } else if (out.status === 'TREATED') {
      requestsFullyTreated += 1;
    } else if (out.status === 'PARTIALLY_TREATED') {
      requestsPartiallyTreated += 1;
    } else {
      requestsFailed += 1;
    }
    totalLessonsAssigned += out.assignedCount;
    totalLessonsUnresolved += out.unresolvedCount;
  }

  let finalSnapshot = initialData;
  if (dirty) {
    const latest = await baseStore.get('aibatch-commit');
    const touchedIds = new Set(uniqueIds);
    const updatedById = new Map(
      workingData.requests
        .filter((r) => touchedIds.has(r.id))
        .map((r) => [r.id, r])
    );
    const slotDeltas = new Map<string, number>();
    for (const s of workingData.slots) {
      const delta = (s.bookedCount || 0) - (initialSlotBooked.get(s.id) || 0);
      if (delta !== 0) {
        slotDeltas.set(s.id, delta);
      }
    }
    finalSnapshot = await baseStore.save(
      {
        requests: latest.requests.map((r) => updatedById.get(r.id) || r),
        slots:
          slotDeltas.size > 0
            ? latest.slots.map((s) =>
                slotDeltas.has(s.id)
                  ? { ...s, bookedCount: Math.max(0, (s.bookedCount || 0) + (slotDeltas.get(s.id) || 0)) }
                  : s
              )
            : latest.slots,
      },
      'aibatch-commit',
      { baseData: latest }
    );
  }

  return {
    success: requestsFailed === 0,
    requestsProcessed: uniqueIds.length,
    requestsFullyTreated,
    requestsPartiallyTreated,
    requestsFailed,
    requestsSkippedAlreadyTreated,
    totalLessonsAssigned,
    totalLessonsUnresolved,
    results,
    requests: finalSnapshot.requests,
    slots: finalSnapshot.slots,
  };
}
