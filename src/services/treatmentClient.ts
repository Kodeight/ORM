/**
 * @file treatmentClient.ts
 * Frontend client for the server-side treatment workflow (/api/treatment).
 * No secrets — all calls go through authenticated routes with the session.
 */
import { authorizedFetch, isUnauthorizedError } from './apiClient.ts';
import { MakeUpRequest, MakeUpSlot, RequestAIAnalysis } from '../types/index.ts';
import type { RankedCandidate } from '../server/treatmentRoutes.ts';

const RETRYABLE_HTTP = new Set([429, 502, 503, 504]);

function makeClientError(
  code: string,
  serverMessage: string,
  opts?: { status?: number; retryable?: boolean }
): Error {
  const err = new Error(code);
  (err as any).code = code;
  (err as any).serverMessage = serverMessage;
  if (typeof opts?.status === 'number') (err as any).status = opts.status;
  (err as any).retryable = Boolean(opts?.retryable);
  return err;
}

async function postTreatment<T>(
  path: string,
  body: unknown,
  timeoutMs = 0
): Promise<T> {
  let res: Response;
  try {
    res = await authorizedFetch(
      `/api/treatment${path}`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
      { timeoutMs }
    );
  } catch (err: any) {
    if (isUnauthorizedError(err)) {
      throw makeClientError('UNAUTHORIZED', 'Session expirée. Reconnectez-vous.', {
        status: 401,
        retryable: false,
      });
    }
    if (err?.code === 'SERVER_UNAVAILABLE' || err?.status === 503) {
      throw makeClientError(
        'SERVER_UNAVAILABLE',
        err?.serverMessage || 'Le serveur est momentanément indisponible. Réessayez.',
        { status: 503, retryable: true }
      );
    }
    if (err?.name === 'AbortError' || err?.code === 'REQUEST_TIMEOUT') {
      throw makeClientError(
        'REQUEST_TIMEOUT',
        'Le serveur met trop de temps à répondre. Réessayez.',
        { retryable: true }
      );
    }
    // Translates WebKit "Load failed", Chromium "Failed to fetch", etc. into an actionable French message.
    throw makeClientError(
      'NETWORK_ERROR',
      'Connexion au serveur impossible. Vérifiez votre réseau et réessayez.',
      { retryable: true }
    );
  }

  const json = await res.json().catch(() => null);
  if (!res.ok || !json) {
    const code = (json?.error as string) || 'TREATMENT_REQUEST_FAILED';
    const message =
      (typeof json?.message === 'string' && json.message) ||
      (RETRYABLE_HTTP.has(res.status)
        ? 'Le serveur est momentanément indisponible. Réessayez.'
        : 'Erreur lors du traitement de la requête.');
    throw makeClientError(code, message, {
      status: res.status,
      retryable: RETRYABLE_HTTP.has(res.status),
    });
  }
  return json as T;
}

async function withReadRetry<T>(fn: () => Promise<T>, maxRetries = 2): Promise<T> {
  let attempt = 0;
  for (;;) {
    try {
      return await fn();
    } catch (err: any) {
      if (!err?.retryable || attempt >= maxRetries) throw err;
      const delay = 350 + attempt * 450;
      attempt += 1;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

export interface ResolvedMissedLessonDTO {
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

export interface ResolvedScheduleDTO {
  value: string;
  source: 'submitted' | 'planning' | 'unknown';
  explanation?: string;
}

export interface PlanningCandidateDTO {
  lessonId: string;
  date: string;
  dayName: string;
  startTime: string;
  endTime: string;
  groupName: string;
  teacherName: string;
  lessonTitle: string;
  level: string;
  eligible: boolean;
  isSameDay?: boolean;
  matchesPreference: boolean;
  satisfiesAfter: boolean;
  capacityVerified: boolean;
  currentCapacity?: number;
  maxCapacity?: number;
  remainingCapacity?: number;
  conflictUnverified: boolean;
  hasGroupConflict?: boolean;
  groupConflictDetail?: string;
  explanation: string;
  rejectionReasons: string[];
}

export interface RecommendResponse {
  success: boolean;
  alreadyTreated: boolean;
  request: MakeUpRequest;
  session: { id: string; name: string; shortCode: string };
  submittedGroupOriginal?: string;
  groupMatch?: { state: string; candidates: string[]; aiExplanation?: string };
  missedLesson?: ResolvedMissedLessonDTO;
  missedIdentity?: string | null;
  regularSchedule?: ResolvedScheduleDTO;
  preferredDate: string | null;
  preferredAfter?: string | null;
  aiAnalysis?: RequestAIAnalysis;
  aiUnavailable?: string;
  candidates: RankedCandidate[];
  planningCandidates?: PlanningCandidateDTO[];
  planningAvailable?: boolean;
  noSessionExplanation?: string[];
  diagnostics?: {
    groupCandidates: number;
    resolvedGroups: string[];
    missedFound: boolean;
    missedIdentity: string | null;
    timetableLessons: number;
    levelOk: number;
    dateOk: number;
    identityOk: number;
    planningPool: number;
    planningEligible: number;
    slotPool: number;
    slotEligible: number;
    preferredAfter: string | null;
  };
  outcome?: { slotId?: string; date?: string; startTime?: string; teacherName?: string; rejected?: boolean };
}

export interface ConfirmResponse {
  success: boolean;
  duplicate: boolean;
  request: MakeUpRequest;
}

export interface BulkItem {
  requestId: string;
  decision?: 'scheduled' | 'rejected' | 'planned_today' | 'planned_other';
  slotId?: string;
  lessonId?: string;
  scheduledDate?: string;
}

export interface BulkResponse {
  success: boolean;
  okCount: number;
  failCount: number;
  results: Array<{ requestId: string; ok: boolean; duplicate?: boolean; error?: string; message?: string }>;
  requests: MakeUpRequest[];
}

export interface BulkStatusResponse {
  success: boolean;
  okCount: number;
  failCount: number;
  results: Array<{ requestId: string; ok: boolean; duplicate?: boolean; error?: string; message?: string }>;
  requests: MakeUpRequest[];
  slots: MakeUpSlot[];
}

export interface BulkRecommendItem {
  requestId: string;
  ok: boolean;
  data?: RecommendResponse;
  error?: string;
  message?: string;
}

export interface BulkRecommendResponse {
  success: boolean;
  items: BulkRecommendItem[];
}

export class TreatmentClient {
  static recommend(requestId: string): Promise<RecommendResponse> {
    return withReadRetry(() => postTreatment<RecommendResponse>('/recommend', { requestId }));
  }

  /**
   * Batched recommendation analysis in chunks of 25 to avoid N-request
   * database stampedes and mobile browser socket starvation. Falls back cleanly
   * to bounded concurrency 2 on HTTP 404.
   */
  static async recommendBulk(requestIds: string[]): Promise<BulkRecommendItem[]> {
    const unique = [...new Set(requestIds.filter(Boolean))];
    if (unique.length === 0) return [];
    const results: BulkRecommendItem[] = [];
    const CHUNK = 25;
    for (let i = 0; i < unique.length; i += CHUNK) {
      const chunk = unique.slice(i, i + CHUNK);
      try {
        const res = await withReadRetry(() =>
          postTreatment<BulkRecommendResponse>('/recommend-bulk', { requestIds: chunk })
        );
        if (Array.isArray(res.items)) {
          results.push(...res.items);
          continue;
        }
      } catch (err: any) {
        if (err?.status !== 404) throw err;
      }
      // Graceful fallback if /recommend-bulk is unavailable (404): bounded concurrency 2
      let next = 0;
      let unauthorizedError: unknown = null;
      const chunkOut: BulkRecommendItem[] = new Array(chunk.length);
      const workers = new Array(Math.min(2, chunk.length)).fill(null).map(async () => {
        while (next < chunk.length && !unauthorizedError) {
          const idx = next++;
          const id = chunk[idx];
          try {
            const data = await TreatmentClient.recommend(id);
            chunkOut[idx] = { requestId: id, ok: true, data };
          } catch (e: any) {
            if (e?.code === 'UNAUTHORIZED' || e?.status === 401) {
              unauthorizedError = e;
              break;
            }
            chunkOut[idx] = {
              requestId: id,
              ok: false,
              error: e?.code || 'TREATMENT_RECOMMEND_FAILED',
              message: e?.serverMessage || e?.message || 'Analyse impossible.',
            };
          }
        }
      });
      await Promise.all(workers);
      if (unauthorizedError) throw unauthorizedError;
      results.push(...chunkOut);
    }
    return results;
  }

  static confirm(
    requestId: string,
    decision: 'scheduled' | 'rejected',
    slotId?: string,
    scheduledDate?: string,
    lessonId?: string
  ): Promise<ConfirmResponse> {
    return postTreatment<ConfirmResponse>('/confirm', { requestId, decision, slotId, scheduledDate, lessonId });
  }

  static bulk(items: BulkItem[]): Promise<BulkResponse> {
    return postTreatment<BulkResponse>('/bulk', { items });
  }

  static setStatus(
    requestId: string,
    status: 'UNTREATED' | 'PLANNED_TODAY' | 'PLANNED_OTHER' | 'REJECTED',
    date?: string
  ): Promise<{ success: boolean; duplicate: boolean; request: MakeUpRequest; slots: MakeUpSlot[] }> {
    return postTreatment('/status', { requestId, status, date });
  }

  /**
   * Applies ONE treatment status to many requests (never schedules makeup
   * sessions — that is `bulk`). Partial successes are reported and persisted.
   */
  static setBulkStatus(
    requestIds: string[],
    status: 'UNTREATED' | 'PLANNED_TODAY' | 'PLANNED_OTHER' | 'REJECTED',
    date?: string
  ): Promise<BulkStatusResponse> {
    return postTreatment<BulkStatusResponse>('/bulk-status', { requestIds, status, date });
  }
}
