import { MakeUpRequest, MakeUpSlot, SlotRecommendation, TimetableSlot } from '../types/index.ts';
import { isSameStudent, levelsCompatible } from './planningManage.ts';

export interface SchedulingRuleConfig {
  preferSameTeacherWeight: number; // default 40
  matchUsualTimeWeight: number;    // default 30
  proximityTimeWeight: number;     // default 15
  earliestDateWeight: number;      // default 10
  capacityBalanceWeight: number;   // default 5
  isTeacherMandatory: boolean;     // default false
}

export const DEFAULT_SCHEDULING_CONFIG: SchedulingRuleConfig = {
  preferSameTeacherWeight: 40,
  matchUsualTimeWeight: 30,
  proximityTimeWeight: 15,
  earliestDateWeight: 10,
  capacityBalanceWeight: 5,
  isTeacherMandatory: false,
};

/**
 * Extracts integer hour from time string like "18:00"
 */
function parseHour(timeStr: string): number {
  if (!timeStr) return 18;
  const match = timeStr.match(/^(\d{1,2}):/);
  return match ? parseInt(match[1], 10) : 18;
}

function parseMinutes(timeStr: string): number | null {
  const s = (timeStr || '').trim();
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

function parseMinutesRange(startTime: string, endTime?: string): [number, number] | null {
  const s1 = parseMinutes(startTime);
  if (s1 === null) return null;
  let e1 = endTime ? parseMinutes(endTime) : null;
  if (e1 === null) {
    const inlineRange = /[-–→]\s*(\d{1,2}(?:[:hH.]\d{2}|[hH])(?:\s*[ap]\.?m\.?)?)/i.exec(startTime || '');
    if (inlineRange) e1 = parseMinutes(inlineRange[1]);
  }
  if (e1 === null || e1 <= s1) e1 = s1 + 120;
  return [s1, e1];
}

function timeWindowsOverlap(aStart: string, aEnd: string, bStart: string, bEnd: string): boolean {
  const r1 = parseMinutesRange(aStart, aEnd);
  const r2 = parseMinutesRange(bStart, bEnd);
  if (!r1 || !r2) {
    return false;
  }
  return r1[0] < r2[1] && r2[0] < r1[1];
}

const WEEKDAY_TOKENS: Array<[RegExp, number]> = [
  [/\b(dimanche|sunday|sonntag|dim|sun|so)\b/i, 0],
  [/\b(lundi|monday|montag|lun|mon|mo)\b/i, 1],
  [/\b(mardi|tuesday|dienstag|mar|tue|di)\b/i, 2],
  [/\b(mercredi|wednesday|mittwoch|mer|wed|mi)\b/i, 3],
  [/\b(jeudi|thursday|donnerstag|jeu|thu|do)\b/i, 4],
  [/\b(vendredi|friday|freitag|ven|fri|fr)\b/i, 5],
  [/\b(samedi|saturday|samstag|sam|sat|sa)\b/i, 6],
];

function slotWeekday(dateIso: string, dayOfWeekText?: string): number | null {
  if (/^\d{4}-\d{2}-\d{2}$/.test(dateIso)) {
    const d = new Date(`${dateIso}T12:00:00Z`);
    if (!Number.isNaN(d.getTime())) return d.getUTCDay();
  }
  const low = (dayOfWeekText || '').toLowerCase();
  for (const [re, idx] of WEEKDAY_TOKENS) {
    if (re.test(low)) return idx;
  }
  return null;
}

function regularScheduleConflictsWithSlot(
  regularSchedule: string,
  slotDateIso: string,
  slotDayOfWeek: string,
  slotStartTime: string,
  slotEndTime: string
): string | null {
  const sched = (regularSchedule || '').trim();
  if (!sched) return null;
  const candDay = slotWeekday(slotDateIso, slotDayOfWeek);
  const candRange = parseMinutesRange(slotStartTime, slotEndTime);
  if (candDay === null || !candRange) return null;

  const matchedDays: number[] = [];
  for (const [re, idx] of WEEKDAY_TOKENS) {
    if (re.test(sched) && !matchedDays.includes(idx)) matchedDays.push(idx);
  }
  if (!matchedDays.includes(candDay)) return null;

  const timeMatches = [...sched.matchAll(/(\d{1,2}\s*[:hH.]\s*\d{2}(?:\s*[ap]\.?m\.?)?|\d{1,2}\s*[hH]\b)/gi)];
  if (timeMatches.length === 0) return null;
  const sMin = parseMinutes(timeMatches[0][1]);
  if (sMin === null) return null;
  const eMinCandidate = timeMatches[1] ? parseMinutes(timeMatches[1][1]) : null;
  const eMin = eMinCandidate !== null && eMinCandidate > sMin ? eMinCandidate : sMin + 120;
  if (candRange[0] < eMin && sMin < candRange[1]) {
    return sched;
  }
  return null;
}

/**
 * Parse date string "YYYY-MM-DD" into days from epoch for simple diff
 */
function parseDateDays(dateStr: string): number {
  if (!dateStr) return 0;
  const d = new Date(dateStr);
  return Math.floor(d.getTime() / (1000 * 60 * 60 * 24));
}

/**
 * Core Scheduling Engine for ODAK Rattrapage
 * Enforces hard constraints and computes ranked slot recommendations with full explainability.
 */
export function evaluateCandidateSlots(
  request: MakeUpRequest,
  allSlots: MakeUpSlot[],
  studentTimetable: TimetableSlot[],
  otherConfirmedRequests: MakeUpRequest[] = [],
  config: SchedulingRuleConfig = DEFAULT_SCHEDULING_CONFIG,
  todayIso = ''
): SlotRecommendation[] {
  const recommendations: SlotRecommendation[] = [];

  // Parse student's normal time from regularSchedule, e.g. "Mardi & Jeudi 18:00 - 20:00"
  const studentRegularHourMatch = request.regularSchedule.match(/(\d{1,2}):\d{2}/);
  const studentRegularHour = studentRegularHourMatch
    ? parseInt(studentRegularHourMatch[1], 10)
    : 18;

  const requestSubmissionDay = parseDateDays(request.submissionDate || '2026-10-11');
  const missedIso = /^\d{4}-\d{2}-\d{2}$/.test(request.missedDate || '')
    ? (request.missedDate || '').slice(0, 10)
    : '';
  const slotIsoFor = (d?: string) => (/^\d{4}-\d{2}-\d{2}$/.test((d || '').slice(0, 10)) ? (d || '').slice(0, 10) : '');

  for (const slot of allSlots) {
    const rejectionReasons: string[] = [];
    const slotIso = slotIsoFor(slot.date);

    // HARD CONSTRAINT 1: School Session Isolation
    // NON-NEGOTIABLE: Never mix different periods!
    const sessionMatch = slot.schoolSessionId === request.schoolSessionId;
    if (!sessionMatch) {
      rejectionReasons.push(
        `Session scolaire incompatible: le créneau appartient à "${slot.schoolSessionId}" tandis que la demande est "${request.schoolSessionId}".`
      );
    }

    // HARD CONSTRAINT 1b: Never propose past sessions or the missed lesson's original date
    const isPast = Boolean(todayIso && slotIso && slotIso < todayIso);
    if (isPast) {
      rejectionReasons.push(`Séance passée (${slotIso}).`);
    }
    const isMissedDate = Boolean(missedIso && slotIso && slotIso === missedIso);
    if (isMissedDate) {
      rejectionReasons.push('Même date que le cours manqué — une autre date est requise.');
    }

    // HARD CONSTRAINT 2: Slot Active & Available
    if (!slot.isActive) {
      rejectionReasons.push('Le créneau est actuellement désactivé ou archivé.');
    }

    // Multi-student make-up slots do not block or conflict based on how many
    // students are assigned to the target slot.
    const remainingCapacity = Math.max(0, slot.maxCapacity - slot.bookedCount);
    const hasCapacity = true;

    // HARD CONSTRAINT 4: Level Match (shared compatible rule: base levels
    // cover sublevels and spelling variants, identically for every level)
    const levelMatch = levelsCompatible(slot.level, request.level);
    if (!levelMatch) {
      rejectionReasons.push(
        `Niveau incompatible: le créneau est ${slot.level}, l'étudiant est en ${request.level}.`
      );
    }

    // HARD CONSTRAINT 5: Mandatory Teacher (if configured)
    const teacherMatch = slot.teacherId === request.regularTeacherId;
    if (config.isTeacherMandatory && !teacherMatch) {
      rejectionReasons.push(
        `Enseignant obligatoire: ce créneau est dispensé par ${slot.teacherName}, mais l'enseignant habituel (${request.regularTeacherName}) est exigé.`
      );
    }

    // HARD CONSTRAINT 6: Timetable Conflict with Student Regular Schedule
    // Only evaluate when session & level actually match so cross-level/cross-session
    // rows never generate spurious conflict reasons.
    const slotHour = parseHour(slot.startTime);
    let studentHasGroupLessonConflict = false;
    let groupConflictDetail: string | undefined;
    let conflictWithConfirmedBooking = false;

    if (sessionMatch && levelMatch) {
      // Check exact calendar date when both entries carry dates; otherwise match weekday.
      for (const tt of studentTimetable) {
        if (tt.schoolSessionId !== request.schoolSessionId) continue;
        const ttIso = slotIsoFor(tt.date);
        const dayOrDateMatches =
          ttIso && slotIso
            ? ttIso === slotIso
            : (tt.dayName || '').toLowerCase() === (slot.dayOfWeek || '').toLowerCase();
        if (dayOrDateMatches && timeWindowsOverlap(slot.startTime, slot.endTime, tt.startTime, tt.endTime)) {
          studentHasGroupLessonConflict = true;
          groupConflictDetail = `${tt.groupName} · ${tt.startTime}${tt.endTime ? `–${tt.endTime}` : ''}`;
          rejectionReasons.push(
            `Conflit d'emploi du temps: l'étudiant a déjà son cours de groupe habituel (${tt.groupName}) le ${slot.dayOfWeek} de ${tt.startTime} à ${tt.endTime}.`
          );
          break;
        }
      }

      // Fallback when group timetable is empty/unresolved: check request.regularSchedule weekday+time
      if (!studentHasGroupLessonConflict && studentTimetable.length === 0 && !isPast && !isMissedDate) {
        const schedHit = regularScheduleConflictsWithSlot(
          request.regularSchedule,
          slotIso,
          slot.dayOfWeek,
          slot.startTime,
          slot.endTime
        );
        if (schedHit) {
          studentHasGroupLessonConflict = true;
          groupConflictDetail = schedHit;
          rejectionReasons.push(
            `Conflit d'emploi du temps: l'étudiant a déjà cours selon son horaire habituel (${schedHit}).`
          );
        }
      }

      // HARD CONSTRAINT 7: Conflict with another confirmed booking for the same student
      for (const conf of otherConfirmedRequests) {
        if (conf.id === request.id || !isSameStudent(conf, request)) continue;
        if (conf.confirmedSlotId === slot.id) {
          conflictWithConfirmedBooking = true;
          rejectionReasons.push(
            `Conflit: l'étudiant a déjà un autre rattrapage confirmé sur ce même créneau (Demande #${conf.id}).`
          );
          break;
        }
        const confDate = slotIsoFor(conf.confirmedLesson?.date || conf.scheduledDate);
        if (confDate && slotIso && confDate === slotIso) {
          const confStart = conf.confirmedLesson?.startTime || '';
          const confEnd = conf.confirmedLesson?.endTime || '';
          if (!confStart || timeWindowsOverlap(slot.startTime, slot.endTime, confStart, confEnd)) {
            conflictWithConfirmedBooking = true;
            rejectionReasons.push(
              `Conflit: l'étudiant a déjà un autre rattrapage confirmé à cette date (${confDate}${confStart ? ` ${confStart}` : ''}).`
            );
            break;
          }
        }
      }
    }

    const hardConstraintPassed = rejectionReasons.length === 0;

    // SCORING PREFERENCES (computed only if hard constraints pass or for ranking comparison)
    let score = 0;
    const timeDeltaHours = Math.abs(slotHour - studentRegularHour);

    if (hardConstraintPassed) {
      // 1. Teacher match bonus
      if (teacherMatch) {
        score += config.preferSameTeacherWeight;
      }

      // 2. Exact match with usual group time
      if (slotHour === studentRegularHour) {
        score += config.matchUsualTimeWeight;
      } else {
        // 3. Proximity bonus (less penalty for closer times)
        const proximityBonus = Math.max(
          0,
          config.proximityTimeWeight - timeDeltaHours * 3
        );
        score += proximityBonus;
      }

      // 4. Earliest suitable date bonus
      const slotDay = parseDateDays(slot.date);
      const daysAhead = Math.max(0, slotDay - requestSubmissionDay);
      const earlyBonus = Math.max(0, config.earliestDateWeight - daysAhead * 0.5);
      score += earlyBonus;

      // 5. Remaining capacity bonus (balanced groups)
      if (remainingCapacity > 1) {
        score += config.capacityBalanceWeight;
      }
    }

    // Compose clear explanation text for administrator
    const explanationParts: string[] = [];
    if (hardConstraintPassed) {
      if (teacherMatch) {
        explanationParts.push(`Même enseignant (${slot.teacherName})`);
      } else {
        explanationParts.push(`Enseignant alternatif qualifié (${slot.teacherName})`);
      }

      if (slotHour === studentRegularHour) {
        explanationParts.push(`Même horaire que le groupe habituel (${slot.startTime})`);
      } else {
        explanationParts.push(
          `Horaire proche du groupe (${slot.startTime}, écart de ${timeDeltaHours}h)`
        );
      }

      explanationParts.push(
        slot.maxCapacity > 0
          ? `Capacité (${slot.bookedCount}/${slot.maxCapacity} inscrit${slot.bookedCount > 1 ? 's' : ''})`
          : `Places disponibles`
      );
      explanationParts.push(`Aucun conflit d'emploi du temps`);
    }

    const explanation = hardConstraintPassed
      ? explanationParts.join(' · ')
      : rejectionReasons.join(' | ');

    recommendations.push({
      slot,
      score: Math.round(score),
      isEligible: hardConstraintPassed,
      hardConstraintPassed,
      rejectionReasons,
      reasons: {
        teacherMatch,
        levelMatch,
        sessionMatch,
        timeProximityHours: timeDeltaHours,
        hasCapacity,
        noStudentConflict: !studentHasGroupLessonConflict && !conflictWithConfirmedBooking,
      },
      explanation,
      hasGroupConflict: Boolean(sessionMatch && levelMatch && !isPast && !isMissedDate && slot.isActive && studentHasGroupLessonConflict),
      groupConflictDetail,
    });
  }

  // Sort candidates: eligible first, different-day slots ahead of same-day
  // fallback slots, then by descending score, then earliest date.
  return recommendations.sort((a, b) => {
    if (a.isEligible && !b.isEligible) return -1;
    if (!a.isEligible && b.isEligible) return 1;
    if (a.isEligible && b.isEligible && missedIso) {
      const aSame = (a.slot.date || '').slice(0, 10) === missedIso;
      const bSame = (b.slot.date || '').slice(0, 10) === missedIso;
      if (aSame !== bSame) return aSame ? 1 : -1;
    }
    if (b.score !== a.score) return b.score - a.score;
    return a.slot.date.localeCompare(b.slot.date);
  });
}
