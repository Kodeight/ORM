/**
 * @file aiClient.ts
 * Frontend client for the server-side Gemini intelligence layer.
 * No keys, no secrets — all AI calls go through authenticated /api/ai routes.
 */
import { getAuthHeaders } from './apiClient.ts';
import { MakeUpRequest, RequestAIAnalysis } from '../types/index.ts';
import { RequestIntelligenceCounts } from './aiAnalysisUtils.ts';

async function postAI<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`/api/ai${path}`, {
    method: 'POST',
    headers: getAuthHeaders(),
    credentials: 'include',
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => null);
  if (res.status === 401) throw new Error('UNAUTHORIZED');
  if (!res.ok || !json) {
    const err = new Error((json?.error as string) || 'AI_REQUEST_FAILED');
    (err as any).serverMessage = json?.message;
    (err as any).analysis = json?.analysis;
    throw err;
  }
  return json as T;
}

export interface AnalyzeResponse {
  success: boolean;
  cached?: boolean;
  analysis: RequestAIAnalysis;
  request?: MakeUpRequest;
}

export interface BatchAnalyzeResponse {
  success: boolean;
  results: Array<{ requestId: string; ok: boolean; cached?: boolean; error?: string }>;
  requests: MakeUpRequest[];
}

export interface ExplainResponse {
  success: boolean;
  validated: boolean;
  explanation?: string;
  citedSlotIds?: string[];
  proposals?: Array<{ slotId: string; dayLabel: string; dateTime: string; teacherName: string; groupLabel: string; level: string; reason: string }>;
}

export interface SummarizeResponse {
  success: boolean;
  aiGenerated: boolean;
  model: string;
  counts: RequestIntelligenceCounts;
  summary: string;
  bullets: string[];
  error?: string;
}

export interface AIStatusResponse {
  configured: boolean;
  model: string;
  message: string;
}

export interface ParseSearchResponse {
  success: boolean;
  aiGenerated: boolean;
  error?: string;
  message?: string;
  params: {
    keywords: string[];
    level?: string;
    teacher?: string;
    group?: string;
    dateFrom?: string;
    dateTo?: string;
    changedOnly: boolean;
  };
}

export interface GroupMatchResponse {
  success: boolean;
  aiGenerated?: boolean;
  suggestion: {
    candidate: string;
    confidence: number;
    explanation: string;
    suggestedAt: string;
    source: 'deterministic' | 'ai';
  } | null;
  reason?: string;
  detail?: string;
  request?: MakeUpRequest;
}

export class AIClient {
  static async getStatus(): Promise<AIStatusResponse> {
    const res = await fetch('/api/ai/status', { headers: getAuthHeaders(), credentials: 'include' });
    if (res.status === 401) throw new Error('UNAUTHORIZED');
    if (!res.ok) throw new Error('AI_STATUS_FAILED');
    return res.json();
  }

  static analyzeRequest(requestId: string, force = false): Promise<AnalyzeResponse> {
    return postAI<AnalyzeResponse>('/analyze', { requestId, force });
  }

  static retryAnalysis(requestId: string): Promise<AnalyzeResponse> {
    return postAI<AnalyzeResponse>('/retry', { requestId });
  }

  static analyzeBatch(requestIds?: string[], sessionId?: string, limit = 10): Promise<BatchAnalyzeResponse> {
    return postAI<BatchAnalyzeResponse>('/analyze-batch', { requestIds, sessionId, limit });
  }

  static explainProposal(requestId: string, proposalSlotIds: string[]): Promise<ExplainResponse> {
    return postAI<ExplainResponse>('/explain-proposal', { requestId, proposalSlotIds });
  }

  static summarize(sessionId: string): Promise<SummarizeResponse> {
    return postAI<SummarizeResponse>('/summarize', { sessionId });
  }

  static parseSearch(sessionId: string, query: string): Promise<ParseSearchResponse> {
    return postAI<ParseSearchResponse>('/parse-search', { sessionId, query });
  }

  static suggestGroupMatch(requestId: string): Promise<GroupMatchResponse> {
    return postAI<GroupMatchResponse>('/match-group', { requestId });
  }

  static async updateLesson(
    lessonId: string,
    schoolSessionId: string,
    patch: Record<string, string>,
    baseUpdatedAt?: string
  ): Promise<{ success: boolean; lesson: import('../types/index.ts').TimetableSlot }> {
    const res = await fetch('/api/timetable/lessons/update', {
      method: 'POST',
      headers: getAuthHeaders(),
      credentials: 'include',
      body: JSON.stringify({ lessonId, schoolSessionId, patch, baseUpdatedAt }),
    });
    const json = await res.json().catch(() => null);
    if (res.status === 401) throw new Error('UNAUTHORIZED');
    if (!res.ok || !json) {
      const err = new Error((json as any)?.error || 'LESSON_UPDATE_FAILED');
      (err as any).serverMessage = (json as any)?.message;
      (err as any).current = (json as any)?.current;
      throw err;
    }
    return json;
  }
}
