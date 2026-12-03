import { MakeUpRequest, MakeUpSlot, SlotRecommendation, TimetableSlot } from '../types/index.ts';
import { levelsCompatible } from './planningManage.ts';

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
  config: SchedulingRuleConfig = DEFAULT_SCHEDULING_CONFIG
): SlotRecommendation[] {
  const recommendations: SlotRecommendation[] = [];

  // Parse student's normal time from regularSchedule, e.g. "Mardi & Jeudi 18:00 - 20:00"
  const studentRegularHourMatch = request.regularSchedule.match(/(\d{1,2}):\d{2}/);
  const studentRegularHour = studentRegularHourMatch
    ? parseInt(studentRegularHourMatch[1], 10)
    : 18;

  const requestSubmissionDay = parseDateDays(request.submissionDate || '2026-10-11');

  for (const slot of allSlots) {
    const rejectionReasons: string[] = [];

    // HARD CONSTRAINT 1: School Session Isolation
    // NON-NEGOTIABLE: Never mix different periods!
    const sessionMatch = slot.schoolSessionId === request.schoolSessionId;
    if (!sessionMatch) {
      rejectionReasons.push(
        `Session scolaire incompatible: le créneau appartient à "${slot.schoolSessionId}" tandis que la demande est "${request.schoolSessionId}".`
      );
    }

    // HARD CONSTRAINT 2: Slot Active & Available
    if (!slot.isActive) {
      rejectionReasons.push('Le créneau est actuellement désactivé ou archivé.');
    }

    // HARD CONSTRAINT 3: Capacity Limit
    const remainingCapacity = slot.maxCapacity - slot.bookedCount;
    const hasCapacity = remainingCapacity > 0;
    if (!hasCapacity) {
      rejectionReasons.push(
        `Capacité maximale atteinte (${slot.bookedCount}/${slot.maxCapacity} places réservées).`
      );
    }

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
    let conflictWithConfirmedBooking = false;

    if (sessionMatch && levelMatch) {
      // Check weekday match against timetable
      for (const tt of studentTimetable) {
        if (
          tt.schoolSessionId === request.schoolSessionId &&
          tt.dayName.toLowerCase() === slot.dayOfWeek.toLowerCase()
        ) {
          const ttStart = parseHour(tt.startTime);
          const ttEnd = parseHour(tt.endTime);
          // If slot start overlaps with regular group window
          if (slotHour >= ttStart && slotHour < ttEnd) {
            studentHasGroupLessonConflict = true;
            rejectionReasons.push(
              `Conflit d'emploi du temps: l'étudiant a déjà son cours de groupe habituel (${tt.groupName}) le ${slot.dayOfWeek} de ${tt.startTime} à ${tt.endTime}.`
            );
            break;
          }
        }
      }

      // HARD CONSTRAINT 7: Conflict with another confirmed booking for the same student
      for (const conf of otherConfirmedRequests) {
        if (
          conf.studentId === request.studentId &&
          conf.id !== request.id &&
          conf.confirmedSlotId === slot.id
        ) {
          conflictWithConfirmedBooking = true;
          rejectionReasons.push(
            `Conflit: l'étudiant a déjà un autre rattrapage confirmé sur ce même créneau (Demande #${conf.id}).`
          );
          break;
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
        `Capacité disponible (${remainingCapacity} place${remainingCapacity > 1 ? 's' : ''})`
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
    });
  }

  const missedIso = /^\d{4}-\d{2}-\d{2}$/.test(request.missedDate || '')
    ? (request.missedDate || '').slice(0, 10)
    : '';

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
