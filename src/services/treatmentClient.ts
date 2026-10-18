/**
 * @file treatmentClient.ts
 * Frontend client for the server-side treatment workflow (/api/treatment).
 * No secrets — all calls go through authenticated routes with the session.
 */
import { getAuthHeaders } from './apiClient.ts';
import { MakeUpRequest, MakeUpSlot, RequestAIAnalysis } from '../types/index.ts';
import type { RankedCandidate } from '../server/treatmentRoutes.ts';

async function postTreatment<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`/api/treatment${path}`, {
    method: 'POST',
    headers: getAuthHeaders(),
    credentials: 'include',
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => null);
  if (res.status === 401) throw new Error('UNAUTHORIZED');
  if (!res.ok || !json) {
    const err = new Error((json?.error as string) || 'TREATMENT_REQUEST_FAILED');
    (err as any).serverMessage = json?.message;
    (err as any).code = json?.error;
    throw err;
  }
  return json as T;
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
  matchesPreference: boolean;
  satisfiesAfter: boolean;
  capacityVerified: boolean;
  conflictUnverified: boolean;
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
  decision?: 'scheduled' | 'rejected';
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

export class TreatmentClient {
  static recommend(requestId: string): Promise<RecommendResponse> {
    return postTreatment<RecommendResponse>('/recommend', { requestId });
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
