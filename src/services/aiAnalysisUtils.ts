/**
 * @file aiAnalysisUtils.ts
 * Pure, environment-safe helpers for the Gemini intelligence layer.
 * Shared by client and server. Contains NO secrets, NO network calls.
 */
import {
  AI_ANALYSIS_SCHEMA_VERSION,
  MakeUpRequest,
  RequestAIAnalysis,
} from '../types/index.ts';

/** Source fields covered by the analysis hash. Changing any of these stales the analysis. */
export function computeRequestSourceHash(req: Pick<
  MakeUpRequest,
  | 'studentName'
  | 'level'
  | 'regularGroupId'
  | 'missedLessonNumber'
  | 'missedLessonTitle'
  | 'missedDate'
  | 'reason'
  | 'submissionDate'
  | 'regularTeacherName'
>): string {
  const canonical = [
    req.studentName || '',
    req.level || '',
    req.regularGroupId || '',
    String(req.missedLessonNumber ?? ''),
    req.missedLessonTitle || '',
    req.missedDate || '',
    req.reason || '',
    req.submissionDate || '',
    req.regularTeacherName || '',
  ].join('§');
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < canonical.length; i++) {
    const c = canonical.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 16777619);
    h2 = Math.imul(h2 + c, 2246822519);
  }
  return `fh-${(h1 >>> 0).toString(16)}${(h2 >>> 0).toString(16)}`;
}

/** True when the stored analysis no longer matches the current source fields. */
export function isAnalysisStale(req: MakeUpRequest): boolean {
  const a = req.aiAnalysis;
  if (!a || a.status !== 'AVAILABLE') return false;
  return a.sourceHash !== computeRequestSourceHash(req);
}

/** True when a request is eligible for (re)analysis: never analyzed, failed, or stale. */
export function needsAnalysis(req: MakeUpRequest): boolean {
  const a = req.aiAnalysis;
  if (!a) return true;
  if (a.status === 'FAILED' || a.status === 'UNAVAILABLE' || a.status === 'STALE') return true;
  if (a.status === 'AVAILABLE' && isAnalysisStale(req)) return true;
  return false;
}

/** Returns a copy of the request with its analysis marked STALE when source changed. */
export function markAnalysisStaleIfChanged(req: MakeUpRequest): MakeUpRequest {
  if (!isAnalysisStale(req) || !req.aiAnalysis) return req;
  const stale: RequestAIAnalysis = {
    ...req.aiAnalysis,
    status: 'STALE',
  };
  return { ...req, aiAnalysis: stale };
}

export function createPendingAnalysis(
  requestId: string,
  schoolSessionId: string,
  model: string
): RequestAIAnalysis {
  return {
    requestId,
    schoolSessionId,
    status: 'PENDING',
    model,
    schemaVersion: AI_ANALYSIS_SCHEMA_VERSION,
    analyzedAt: new Date().toISOString(),
    sourceHash: '',
    summary: '',
    missingInformation: [],
    ambiguities: [],
    suggestedQuestions: [],
    needsManualContact: false,
    retryCount: 0,
  };
}

// ---------------------------------------------------------------------------
// Dashboard intelligence counts — derived strictly from persisted records.
// ---------------------------------------------------------------------------

export interface RequestIntelligenceCounts {
  total: number;
  newCount: number;
  needsReviewCount: number;
  missingInfoCount: number;
  withProposalsCount: number;
  awaitingContactCount: number;
  confirmedCount: number;
  errorCount: number;
}

const CONTACT_PENDING: ReadonlySet<string> = new Set([
  'NOT_CHECKED',
  'CONTACT_ATTEMPTED',
  'ALTERNATIVE_REQUESTED',
]);

export function computeIntelligenceCounts(
  requests: MakeUpRequest[],
  activeSessionId?: string
): RequestIntelligenceCounts {
  const scoped = activeSessionId
    ? requests.filter((r) => r.schoolSessionId === activeSessionId)
    : requests;
  let needsReviewCount = 0;
  let missingInfoCount = 0;
  let withProposalsCount = 0;
  let awaitingContactCount = 0;
  let confirmedCount = 0;
  let errorCount = 0;
  let newCount = 0;

  for (const r of scoped) {
    if (r.status === 'NEW') newCount += 1;
    if (r.status === 'READY_FOR_REVIEW' || r.status === 'NEEDS_REVIEW') needsReviewCount += 1;
    const missing =
      (r.aiAnalysis?.status === 'AVAILABLE' &&
        (r.aiAnalysis.missingInformation.length > 0 || r.aiAnalysis.needsManualContact)) ||
      !r.studentName ||
      !r.level ||
      !r.missedDate;
    if (missing) missingInfoCount += 1;
    if (r.proposedSlotId || r.confirmedSlotId) withProposalsCount += 1;
    if (
      r.status !== 'CANCELLED' &&
      r.status !== 'COMPLETED' &&
      ((r.availabilityStatus && CONTACT_PENDING.has(r.availabilityStatus)) ||
        r.aiAnalysis?.needsManualContact)
    ) {
      awaitingContactCount += 1;
    }
    if (r.status === 'APPROVED' || r.status === 'CONFIRMED' || r.status === 'COMPLETED') {
      confirmedCount += 1;
    }
    if (r.aiAnalysis?.status === 'FAILED') errorCount += 1;
  }

  return {
    total: scoped.length,
    newCount,
    needsReviewCount,
    missingInfoCount,
    withProposalsCount,
    awaitingContactCount,
    confirmedCount,
    errorCount,
  };
}

// ---------------------------------------------------------------------------
// Manual contact queue — whom to contact and why. Uses existing statuses only.
// ---------------------------------------------------------------------------

export interface ContactQueueItem {
  request: MakeUpRequest;
  reasons: string[];
}

export function buildContactQueue(
  requests: MakeUpRequest[],
  activeSessionId?: string
): ContactQueueItem[] {
  return (activeSessionId
    ? requests.filter((r) => r.schoolSessionId === activeSessionId)
    : requests
  )
    .filter(
      (r) =>
        r.status !== 'CANCELLED' &&
        r.status !== 'COMPLETED' &&
        ((r.availabilityStatus && CONTACT_PENDING.has(r.availabilityStatus)) ||
          r.aiAnalysis?.needsManualContact === true)
    )
    .map((r) => {
      const reasons: string[] = [];
      if (r.availabilityStatus === 'NOT_CHECKED') reasons.push('Disponibilité non vérifiée');
      if (r.availabilityStatus === 'CONTACT_ATTEMPTED') reasons.push('Contact tenté — en attente de réponse');
      if (r.availabilityStatus === 'ALTERNATIVE_REQUESTED') reasons.push('Créneau alternatif demandé');
      if (r.aiAnalysis?.needsManualContact && r.aiAnalysis.contactReason) {
        reasons.push(r.aiAnalysis.contactReason);
      } else if (r.aiAnalysis?.needsManualContact) {
        reasons.push('Analyse IA : contact manuel recommandé');
      }
      if (r.aiAnalysis?.missingInformation.length) {
        reasons.push(`Informations manquantes : ${r.aiAnalysis.missingInformation.slice(0, 2).join(', ')}`);
      }
      return { request: r, reasons };
    });
}

/** Clipboard text for manual outreach. No message is ever sent automatically. */
export function buildContactClipboardText(
  req: MakeUpRequest,
  proposalSummary?: string
): string {
  const lines = [
    `Demande ${req.id} — ${req.studentName} (${req.level})`,
    `Groupe : ${req.regularGroupId} — ${req.regularSchedule}`,
    `Cours manqué : ${req.missedLessonTitle} (n°${req.missedLessonNumber}) le ${req.missedDate}`,
    `Téléphone : ${req.studentPhone || 'non renseigné'}`,
  ];
  if (proposalSummary) lines.push(`Proposition validée : ${proposalSummary}`);
  if (req.aiAnalysis?.missingInformation.length) {
    lines.push(`À clarifier : ${req.aiAnalysis.missingInformation.join(' ; ')}`);
  }
  return lines.join('\n');
}
