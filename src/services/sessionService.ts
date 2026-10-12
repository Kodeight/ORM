import { SchoolSession, SchoolSessionStatus } from '../types';

/**
 * Returns the current date formatted as 'YYYY-MM-DD' in the Africa/Algiers timezone.
 * Africa/Algiers is GMT+1 all year (no daylight saving time).
 * Using 'en-CA' locale produces standard ISO YYYY-MM-DD.
 */
export function getTodayInAlgiers(referenceDate: Date = new Date()): string {
  try {
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Algiers',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    return formatter.format(referenceDate);
  } catch {
    // Fallback if Intl timeZone is unavailable
    const d = new Date(referenceDate.getTime() + 60 * 60 * 1000); // UTC+1
    return d.toISOString().split('T')[0];
  }
}

/**
 * Normalizes any supported date string into clean ISO 'YYYY-MM-DD'.
 */
export function normalizeDateToISO(dateStr: string): string {
  if (!dateStr) return '';
  const trimmed = dateStr.trim();

  // YYYY-MM-DD exact
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return trimmed;
  }

  // YYYY-MM-DDTHH:mm:ss...
  if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) {
    return trimmed.slice(0, 10);
  }

  // DD/MM/YYYY or DD-MM-YYYY
  const ddmmyyyy = trimmed.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (ddmmyyyy) {
    const [, day, month, year] = ddmmyyyy;
    return `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
  }

  const parsed = new Date(trimmed);
  if (!isNaN(parsed.getTime())) {
    return getTodayInAlgiers(parsed);
  }

  return trimmed;
}

/**
 * Dynamically calculates the chronological session status from its configured
 * start and end dates relative to the current date in Africa/Algiers.
 *
 * Rules:
 * - À VENIR / UPCOMING: Today is strictly before the session start date.
 * - EN COURS / ACTIVE: Today falls between the start and end dates, inclusive.
 * - TERMINÉE / COMPLETED: Today is strictly after the session end date.
 */
export function calculateSessionStatus(
  startDateStr: string,
  endDateStr: string,
  currentDateInAlgiers?: string
): 'UPCOMING' | 'ACTIVE' | 'COMPLETED' {
  const today = currentDateInAlgiers || getTodayInAlgiers();
  const start = normalizeDateToISO(startDateStr);
  const end = normalizeDateToISO(endDateStr);

  if (!start && !end) {
    return 'UPCOMING';
  }

  if (start && !end) {
    return today < start ? 'UPCOMING' : 'ACTIVE';
  }

  if (!start && end) {
    return today > end ? 'COMPLETED' : 'ACTIVE';
  }

  // Rule 1: Before start date -> UPCOMING
  if (today < start) {
    return 'UPCOMING';
  }

  // Rule 2: Between start and end dates (inclusive) -> ACTIVE
  if (today >= start && today <= end) {
    return 'ACTIVE';
  }

  // Rule 3: After end date -> COMPLETED
  return 'COMPLETED';
}

/**
 * Human-readable localized label for the session status badge.
 */
export function getSessionStatusLabel(
  status: SchoolSessionStatus,
  language: 'fr' | 'en' = 'fr'
): string {
  if (language === 'fr') {
    switch (status) {
      case 'ACTIVE':
        return 'EN COURS';
      case 'UPCOMING':
        return 'À VENIR';
      case 'COMPLETED':
      case 'ARCHIVED':
        return 'TERMINÉE';
      default:
        return status;
    }
  }

  switch (status) {
    case 'ACTIVE':
      return 'ACTIVE';
    case 'UPCOMING':
      return 'UPCOMING';
    case 'COMPLETED':
    case 'ARCHIVED':
      return 'COMPLETED';
    default:
      return status;
  }
}

/**
 * Visual styling classes for session status badge.
 */
export function getSessionStatusBadgeClass(status: SchoolSessionStatus): string {
  switch (status) {
    case 'ACTIVE':
      return 'bg-emerald-100 text-emerald-800 border border-emerald-300/60';
    case 'UPCOMING':
      return 'bg-blue-100 text-blue-800 border border-blue-300/60';
    case 'COMPLETED':
    case 'ARCHIVED':
    default:
      return 'bg-neutral-100 text-neutral-600 border border-neutral-300/60';
  }
}

/**
 * Returns a new SchoolSession object with its status dynamically computed.
 */
export function enrichSessionWithComputedStatus(
  session: SchoolSession,
  currentDateInAlgiers?: string
): SchoolSession {
  const computedStatus = calculateSessionStatus(
    session.startDate,
    session.endDate,
    currentDateInAlgiers
  );
  return {
    ...session,
    status: computedStatus,
  };
}

/**
 * Applies a Google Sheets configuration patch to ONE school session.
 * Pure helper enforcing the label/identifier separation contract:
 * - ORM display fields (name, shortCode, dates) are NEVER touched.
 * - Only spreadsheetId / worksheetName / connectionStatus change.
 * - Every other session keeps its own configuration (strict isolation).
 */
export function applySessionSheetsUpdate(
  sessions: SchoolSession[],
  sessionId: string,
  patch: {
    spreadsheetId: string;
    worksheetName: string;
    connectionStatus: 'CONNECTED' | 'CONNECTION_ERROR';
  }
): SchoolSession[] {
  return sessions.map((s) => {
    if (s.id !== sessionId) return s;
    return {
      ...s,
      spreadsheetId: patch.spreadsheetId,
      worksheetName: patch.worksheetName,
      connectionStatus: patch.connectionStatus,
      lastSyncedAt: new Date().toISOString(),
      lastSyncResult:
        patch.connectionStatus === 'CONNECTED'
          ? 'Connexion validée avec succès'
          : 'Échec de connexion',
    };
  });
}

/**
 * Returns an array of sessions with each session's status dynamically computed.
 */
export function enrichSessionsWithComputedStatus(
  sessions: SchoolSession[],
  currentDateInAlgiers?: string
): SchoolSession[] {
  if (!Array.isArray(sessions)) return [];
  return sessions.map((sess) => enrichSessionWithComputedStatus(sess, currentDateInAlgiers));
}
