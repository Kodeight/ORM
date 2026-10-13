/**
 * @file horodateurUtils.ts
 * Real timestamp parsing, formatting, and business status color interpretation
 * for ODAK Rattrapage Manager (ORM).
 */
import type { MakeUpRequest } from '../types/index.ts';

export type BusinessSourceStatus =
  | 'untreated' // No color -> New request (not yet treated)
  | 'planned_today' // Green -> Planned for today
  | 'planned_other_day' // Yellow -> Planned for another date
  | 'rejected' // Red -> Rejected
  | 'needs_review'; // Ambiguous / mixed -> À vérifier

export interface BusinessStatusMeta {
  code: BusinessSourceStatus;
  label: string;
  badgeBg: string;
  badgeText: string;
  badgeBorder: string;
  dotColor: string;
  description: string;
}

export const BUSINESS_STATUS_META: Record<BusinessSourceStatus, BusinessStatusMeta> = {
  untreated: {
    code: 'untreated',
    label: 'Nouvelle (Non traitée)',
    badgeBg: 'bg-neutral-800/80',
    badgeText: 'text-neutral-200',
    badgeBorder: 'border-neutral-700',
    dotColor: 'bg-neutral-400',
    description: 'Aucune couleur — demande nouvelle, en attente de traitement',
  },
  planned_today: {
    code: 'planned_today',
    label: 'Planifié aujourd’hui',
    badgeBg: 'bg-emerald-950/70',
    badgeText: 'text-emerald-300',
    badgeBorder: 'border-emerald-700/60',
    dotColor: 'bg-emerald-500',
    description: 'Ligne verte — rattrapage planifié pour aujourd’hui',
  },
  planned_other_day: {
    code: 'planned_other_day',
    label: 'Planifié autre jour',
    badgeBg: 'bg-amber-950/70',
    badgeText: 'text-amber-300',
    badgeBorder: 'border-amber-700/60',
    dotColor: 'bg-amber-400',
    description: 'Ligne jaune — rattrapage planifié pour une autre date',
  },
  rejected: {
    code: 'rejected',
    label: 'Refusé',
    badgeBg: 'bg-red-950/70',
    badgeText: 'text-red-300',
    badgeBorder: 'border-red-700/60',
    dotColor: 'bg-red-500',
    description: 'Ligne rouge — demande refusée',
  },
  needs_review: {
    code: 'needs_review',
    label: 'À vérifier',
    badgeBg: 'bg-rose-950/70',
    badgeText: 'text-rose-300',
    badgeBorder: 'border-rose-700/60',
    dotColor: 'bg-rose-400',
    description: 'Formatage ambigu, partiel ou mixte — vérification requise',
  },
};

/**
 * Normalizes request source status, prioritizing explicit sheet formatting colors.
 */
export function getRequestBusinessStatus(req: Partial<MakeUpRequest>): BusinessSourceStatus {
  if (req.sourceStatus) {
    return req.sourceStatus;
  }
  if (req.status === 'CANCELLED') return 'rejected';
  if (req.status === 'CONFIRMED' || req.status === 'APPROVED' || req.status === 'TREATED') return 'planned_other_day';
  return 'untreated';
}

/**
 * Checks whether a request is untreated (no color / new).
 */
export function isNewUntreatedRequest(req: Partial<MakeUpRequest>): boolean {
  const status = getRequestBusinessStatus(req);
  return status === 'untreated';
}

/**
 * Parses any Horodateur timestamp string (French DD/MM/YYYY or ISO YYYY-MM-DD, with or without time)
 * into a Date object in milliseconds.
 */
export function parseHorodateurToDate(raw?: string): Date | null {
  if (!raw || typeof raw !== 'string') return null;
  const str = raw.trim();
  if (!str) return null;

  // 1. Check French DD/MM/YYYY HH:mm:ss or DD/MM/YYYY HH:mm or DD/MM/YYYY
  const frMatch = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})(?:\s+(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?/);
  if (frMatch) {
    const day = parseInt(frMatch[1], 10);
    const month = parseInt(frMatch[2], 10) - 1;
    const year = parseInt(frMatch[3], 10);
    const hours = frMatch[4] ? parseInt(frMatch[4], 10) : 12;
    const minutes = frMatch[5] ? parseInt(frMatch[5], 10) : 0;
    const seconds = frMatch[6] ? parseInt(frMatch[6], 10) : 0;
    const dt = new Date(Date.UTC(year, month, day, hours, minutes, seconds));
    if (!isNaN(dt.getTime())) return dt;
  }

  // 2. Check ISO YYYY-MM-DD[T/ ]HH:mm:ss or YYYY-MM-DD
  const isoMatch = str.match(/^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})(?:[T\s](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?/);
  if (isoMatch) {
    const year = parseInt(isoMatch[1], 10);
    const month = parseInt(isoMatch[2], 10) - 1;
    const day = parseInt(isoMatch[3], 10);
    const hours = isoMatch[4] ? parseInt(isoMatch[4], 10) : 12;
    const minutes = isoMatch[5] ? parseInt(isoMatch[5], 10) : 0;
    const seconds = isoMatch[6] ? parseInt(isoMatch[6], 10) : 0;
    const dt = new Date(Date.UTC(year, month, day, hours, minutes, seconds));
    if (!isNaN(dt.getTime())) return dt;
  }

  const parsed = new Date(str);
  return isNaN(parsed.getTime()) ? null : parsed;
}

const MONTHS_FR = [
  'janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin',
  'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'
];

/**
 * Formats a raw Horodateur into a crisp, readable timestamp for administrators.
 */
export function formatHorodateurDisplay(raw?: string): string {
  if (!raw || typeof raw !== 'string' || !raw.trim()) {
    return 'Non renseigné';
  }
  const str = raw.trim();
  const dt = parseHorodateurToDate(str);
  if (!dt) {
    return str;
  }

  const d = dt.getUTCDate();
  const m = MONTHS_FR[dt.getUTCMonth()];
  const y = dt.getUTCFullYear();

  const hasTime = /[:\s](\d{1,2}):(\d{2})/.test(str);
  if (hasTime) {
    const hh = String(dt.getUTCHours()).padStart(2, '0');
    const mm = String(dt.getUTCMinutes()).padStart(2, '0');
    return `${d} ${m} ${y} à ${hh}:${mm}`;
  }
  return `${d} ${m} ${y}`;
}

/**
 * Sorts requests by Horodateur submission time, newest first.
 */
export function compareRequestsBySubmissionDesc(a: MakeUpRequest, b: MakeUpRequest): number {
  const timeA = parseHorodateurToDate(a.submissionDate)?.getTime() || 0;
  const timeB = parseHorodateurToDate(b.submissionDate)?.getTime() || 0;
  if (timeB !== timeA) {
    return timeB - timeA;
  }
  return b.id.localeCompare(a.id);
}
