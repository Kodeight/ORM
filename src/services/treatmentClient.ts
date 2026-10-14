/**
 * @file treatmentClient.ts
 * Frontend client for the server-side treatment workflow (/api/treatment).
 * No secrets — all calls go through authenticated routes with the session.
 */
import { getAuthHeaders } from './apiClient.ts';
import { MakeUpRequest, RequestAIAnalysis } from '../types/index.ts';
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
  searchedDates?: string[];
  reason?: string;
}

export interface ResolvedScheduleDTO {
  value: string;
  source: 'submitted' | 'planning' | 'unknown';
  explanation?: string;
}

export interface RecommendResponse {
  success: boolean;
  alreadyTreated: boolean;
  request: MakeUpRequest;
  session: { id: string; name: string; shortCode: string };
  submittedGroupOriginal?: string;
  groupMatch?: { state: string; candidates: string[]; aiExplanation?: string };
  missedLesson?: ResolvedMissedLessonDTO;
  regularSchedule?: ResolvedScheduleDTO;
  preferredDate: string | null;
  preferredAfter?: string | null;
  aiAnalysis?: RequestAIAnalysis;
  aiUnavailable?: string;
  candidates: RankedCandidate[];
  noSessionExplanation?: string[];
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
  scheduledDate?: string;
}

export interface BulkResponse {
  success: boolean;
  okCount: number;
  failCount: number;
  results: Array<{ requestId: string; ok: boolean; duplicate?: boolean; error?: string; message?: string }>;
  requests: MakeUpRequest[];
}

export class TreatmentClient {
  static recommend(requestId: string): Promise<RecommendResponse> {
    return postTreatment<RecommendResponse>('/recommend', { requestId });
  }

  static confirm(
    requestId: string,
    decision: 'scheduled' | 'rejected',
    slotId?: string,
    scheduledDate?: string
  ): Promise<ConfirmResponse> {
    return postTreatment<ConfirmResponse>('/confirm', { requestId, decision, slotId, scheduledDate });
  }

  static bulk(items: BulkItem[]): Promise<BulkResponse> {
    return postTreatment<BulkResponse>('/bulk', { items });
  }
}
