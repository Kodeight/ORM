/**
 * @file aiClient.ts
 * Frontend client for the server-side Gemini intelligence layer.
 * No keys, no secrets — all AI calls go through authenticated /api/ai routes.
 */
import { authorizedFetch, registerCacheClearListener } from './apiClient.ts';
import { MakeUpRequest, MakeUpSlot, RequestAIAnalysis } from '../types/index.ts';
import { RequestIntelligenceCounts } from './aiAnalysisUtils.ts';

const CB_HISTORY_KEY = 'odak_cb_history_v1';
const HISTORY_QUOTA_BACKOFF_MS = 10 * 60_000;

let lastAgentHistoryCache: { etag: string; data: AgentChatHistoryResponse } | null = null;
let historyReadInflight: Promise<AgentChatHistoryResponse> | null = null;
let historyWriteInflight: Promise<AgentChatHistoryResponse> | null = null;
let historyCircuit: { pausedUntil: number; failures: number; code: string; message: string } | null = null;

function readHistoryCircuit() {
  if (historyCircuit && historyCircuit.pausedUntil > Date.now()) return historyCircuit;
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      const raw = window.sessionStorage.getItem(CB_HISTORY_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed.pausedUntil === 'number' && parsed.pausedUntil > Date.now()) {
          historyCircuit = parsed;
          return parsed;
        }
        window.sessionStorage.removeItem(CB_HISTORY_KEY);
      }
    }
  } catch {
    /* ignore restricted storage */
  }
  historyCircuit = null;
  return null;
}

function recordHistoryCircuitFailure(code: string, message: string): void {
  const prev = readHistoryCircuit();
  const failures = (prev?.failures || 0) + 1;
  const isQuota = /DATABASE_QUOTA_EXCEEDED/i.test(code);
  const delayMs = isQuota
    ? HISTORY_QUOTA_BACKOFF_MS
    : failures === 1
      ? 30_000
      : failures === 2
        ? 2 * 60_000
        : 5 * 60_000;
  historyCircuit = { pausedUntil: Date.now() + delayMs, failures, code, message };
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      window.sessionStorage.setItem(CB_HISTORY_KEY, JSON.stringify(historyCircuit));
    }
  } catch {
    /* ignore restricted storage */
  }
}

function clearHistoryCircuit(): void {
  historyCircuit = null;
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      window.sessionStorage.removeItem(CB_HISTORY_KEY);
    }
  } catch {
    /* ignore restricted storage */
  }
}

registerCacheClearListener(() => {
  lastAgentHistoryCache = null;
  historyReadInflight = null;
  historyWriteInflight = null;
  clearHistoryCircuit();
});

async function postAI<T>(path: string, body: unknown): Promise<T> {
  const res = await authorizedFetch(`/api/ai${path}`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json) {
    const err = new Error((json?.error as string) || 'AI_REQUEST_FAILED');
    (err as any).status = res.status;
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

export interface TreatRequestResponse {
  success: boolean;
  treated: boolean;
  partial?: boolean;
  alreadyTreated?: boolean;
  duplicate?: boolean;
  retryable?: boolean;
  action: 'SCHEDULE' | 'PARTIALLY_TREATED' | 'ALREADY_TREATED' | 'NEEDS_REVIEW' | 'FAILED';
  status?: 'TREATED' | 'PARTIALLY_TREATED' | 'FAILED' | 'ALREADY_TREATED';
  totalMissedCount?: number;
  assignedCount?: number;
  unresolvedCount?: number;
  confirmedLessons?: import('../types/index.ts').ConfirmedLessonAssignment[];
  unresolvedLessons?: import('../types/index.ts').UnresolvedMissedLesson[];
  reason: string;
  error?: string;
  selectedCandidate?: {
    kind: 'slot' | 'lesson';
    id: string;
    label: string;
    date: string;
  };
  analysis?: RequestAIAnalysis;
  diagnostics?: import('../types/index.ts').AITreatmentDiagnostics;
  request?: MakeUpRequest;
  slots?: MakeUpSlot[];
}

export interface BatchTreatResponse {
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
    outcome: TreatRequestResponse;
  }>;
  requests: MakeUpRequest[];
  slots: MakeUpSlot[];
}

export class AIClient {
  static async getStatus(): Promise<AIStatusResponse> {
    const res = await authorizedFetch('/api/ai/status', { method: 'GET' });
    if (!res.ok) throw new Error('AI_STATUS_FAILED');
    return res.json();
  }

  static analyzeRequest(requestId: string, force = false): Promise<AnalyzeResponse> {
    return postAI<AnalyzeResponse>('/analyze', { requestId, force });
  }

  static treatRequest(requestId: string, language: 'fr' | 'en' = 'fr'): Promise<TreatRequestResponse> {
    return postAI<TreatRequestResponse>('/treat-request', { requestId, language });
  }

  static treatBatch(params: {
    requestIds?: string[];
    sessionId?: string;
    language?: 'fr' | 'en';
  }): Promise<BatchTreatResponse> {
    return postAI<BatchTreatResponse>('/treat-batch', params);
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
    const res = await authorizedFetch('/api/timetable/lessons/update', {
      method: 'POST',
      body: JSON.stringify({ lessonId, schoolSessionId, patch, baseUpdatedAt }),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok || !json) {
      const err = new Error((json as any)?.error || 'LESSON_UPDATE_FAILED');
      (err as any).status = res.status;
      (err as any).serverMessage = (json as any)?.message;
      (err as any).current = (json as any)?.current;
      throw err;
    }
    return json;
  }

  static async streamAgentChat(
    params: {
      message: string;
      attachments?: AgentAttachmentPayload[];
      history: AgentHistoryItem[];
      activeSessionId?: string;
      language: 'fr' | 'en';
      signal?: AbortSignal;
    },
    onEvent: (ev: AgentStreamEvent) => void
  ): Promise<AgentTurnResult> {
    const res = await authorizedFetch('/api/ai/agent/chat', {
      method: 'POST',
      signal: params.signal,
      body: JSON.stringify({
        message: params.message,
        attachments: params.attachments && params.attachments.length > 0 ? params.attachments : undefined,
        history: params.history,
        activeSessionId: params.activeSessionId,
        language: params.language,
        stream: true,
      }),
    });

    if (!res.ok) {
      const errJson = await res.json().catch(() => null);
      const err = new Error(errJson?.error || 'AGENT_FAILED');
      (err as any).status = res.status;
      (err as any).serverMessage =
        errJson?.message ||
        (res.status === 504 || res.status === 502 || res.status === 503
          ? params.language === 'en'
            ? `Assistant service temporarily unavailable (${res.status}). Please try again.`
            : `Service assistant temporairement indisponible (${res.status}). Réessayez dans un instant.`
          : undefined);
      throw err;
    }

    const contentType = res.headers.get('content-type') || '';
    if (!res.body || contentType.includes('application/json')) {
      const json = await res.json();
      if (json?.error) {
        const err = new Error(json.error);
        (err as any).serverMessage = json.message;
        throw err;
      }
      return json as AgentTurnResult;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let finalResult: AgentTurnResult | null = null;

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        let parsed: any;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        if (parsed.type === 'step') {
          onEvent({ type: 'step', step: parsed.step });
        } else if (parsed.type === 'progress') {
          onEvent({ type: 'progress', label: parsed.label || '' });
        } else if (parsed.type === 'heartbeat') {
          continue;
        } else if (parsed.type === 'token') {
          onEvent({ type: 'token', text: parsed.text || '' });
        } else if (parsed.type === 'error') {
          const err = new Error(parsed.error || 'AGENT_FAILED');
          (err as any).serverMessage = parsed.message;
          throw err;
        } else if (parsed.type === 'done') {
          finalResult = {
            text: parsed.text || '',
            model: parsed.model || '',
            toolSteps: Array.isArray(parsed.toolSteps) ? parsed.toolSteps : [],
            artifacts: parsed.artifacts || {},
          };
        }
      }
    }

    if (buffer.trim()) {
      try {
        const parsed = JSON.parse(buffer.trim());
        if (parsed.type === 'done') {
          finalResult = {
            text: parsed.text || '',
            model: parsed.model || '',
            toolSteps: Array.isArray(parsed.toolSteps) ? parsed.toolSteps : [],
            artifacts: parsed.artifacts || {},
          };
        } else if (parsed.type === 'error') {
          const err = new Error(parsed.error || 'AGENT_FAILED');
          (err as any).serverMessage = parsed.message;
          throw err;
        }
      } catch {
        /* ignore trailing incomplete JSON */
      }
    }

    if (!finalResult) {
      const err = new Error('AGENT_INCOMPLETE_STREAM');
      (err as any).serverMessage =
        params.language === 'en'
          ? 'The connection to the assistant was interrupted before completion. Please try again.'
          : 'La connexion avec l’assistant a été interrompue avant la fin de la réponse. Réessayez.';
      throw err;
    }
    return finalResult;
  }

  static prepareAgentAssignment(
    items: Array<{ requestId: string; decision?: 'scheduled' | 'rejected'; lessonId?: string; slotId?: string; scheduledDate?: string }>,
    activeSessionId?: string,
    language: 'fr' | 'en' = 'fr'
  ): Promise<{ success: boolean; confirmation: AgentPendingConfirmation }> {
    return postAI<{ success: boolean; confirmation: AgentPendingConfirmation }>('/agent/prepare-assignment', {
      items,
      activeSessionId,
      language,
    });
  }

  static confirmAgentAction(confirmationToken: string, cancel = false): Promise<AgentConfirmResponse> {
    return postAI<AgentConfirmResponse>('/agent/confirm', { confirmationToken, cancel });
  }

  static transcribeAgentAudio(
    audioBase64: string,
    mimeType: string,
    language: 'fr' | 'en' | 'ar' = 'fr'
  ): Promise<{ success: boolean; transcript: string; model: string }> {
    return postAI<{ success: boolean; transcript: string; model: string }>('/agent/transcribe', {
      audioBase64,
      mimeType,
      language,
    });
  }

  static async sendAgentVoiceTurn(params: {
    audioBase64?: string;
    mimeType?: string;
    transcript?: string;
    history: AgentHistoryItem[];
    activeSessionId?: string;
    language: 'fr' | 'en';
    signal?: AbortSignal;
  }): Promise<AgentVoiceTurnResponse> {
    const res = await authorizedFetch('/api/ai/agent/voice-turn', {
      method: 'POST',
      signal: params.signal,
      body: JSON.stringify({
        audioBase64: params.audioBase64,
        mimeType: params.mimeType,
        transcript: params.transcript,
        history: params.history,
        activeSessionId: params.activeSessionId,
        language: params.language,
      }),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok || !json) {
      const err = new Error((json as any)?.error || 'VOICE_TURN_FAILED');
      (err as any).status = res.status;
      (err as any).serverMessage = (json as any)?.message;
      throw err;
    }
    return json as AgentVoiceTurnResponse;
  }

  static synthesizeAgentSpeech(params: {
    text: string;
    language?: 'fr' | 'en';
    voiceName?: 'Puck' | 'Charon' | 'Kore' | 'Fenrir' | 'Zephyr';
  }): Promise<AgentTtsResponse> {
    return postAI<AgentTtsResponse>('/agent/tts', params);
  }

  static getLiveVoiceToken(
    activeSessionId?: string,
    language: 'fr' | 'en' = 'fr'
  ): Promise<LiveVoiceTokenResponse> {
    return postAI<LiveVoiceTokenResponse>('/agent/live-token', {
      activeSessionId,
      language,
    });
  }

  static runLiveVoiceTool(params: {
    toolName: string;
    args?: Record<string, unknown>;
    activeSessionId?: string;
    language?: 'fr' | 'en';
  }): Promise<LiveVoiceToolResponse> {
    return postAI<LiveVoiceToolResponse>('/agent/live-tool', params);
  }

  static async getAgentHistory(): Promise<AgentChatHistoryResponse> {
    const blocked = readHistoryCircuit();
    if (blocked) {
      if (lastAgentHistoryCache) return lastAgentHistoryCache.data;
      const err = new Error(blocked.code || 'SERVER_UNAVAILABLE');
      (err as any).status = 503;
      (err as any).serverMessage = blocked.message;
      throw err;
    }
    if (historyReadInflight) return historyReadInflight;

    const task = (async (): Promise<AgentChatHistoryResponse> => {
      const cached = lastAgentHistoryCache;
      const res = await authorizedFetch('/api/ai/agent/history', {
        method: 'GET',
        ...(cached?.etag ? { headers: { 'If-None-Match': cached.etag } } : {}),
      });
      if (res.status === 304 && cached) {
        clearHistoryCircuit();
        return cached.data;
      }
      const json = await res.json().catch(() => null);
      if (!res.ok || !json) {
        const code = (json as any)?.error || 'AGENT_HISTORY_READ_FAILED';
        const message = (json as any)?.message || 'Historique momentanément indisponible.';
        if (res.status >= 500 || res.status === 429 || /DATABASE_QUOTA_EXCEEDED/i.test(code)) {
          recordHistoryCircuitFailure(code, message);
        }
        const err = new Error(code);
        (err as any).status = res.status;
        (err as any).serverMessage = (json as any)?.message;
        throw err;
      }
      clearHistoryCircuit();
      const payload = json as AgentChatHistoryResponse;
      const etag = typeof res.headers?.get === 'function' ? res.headers.get('etag') : null;
      lastAgentHistoryCache = etag ? { etag, data: payload } : null;
      return payload;
    })().finally(() => {
      if (historyReadInflight === task) historyReadInflight = null;
    });
    historyReadInflight = task;
    return task;
  }

  static async saveAgentHistory(payload: {
    conversations?: unknown[];
    activeConversationId?: string | null;
    deletedIds?: string[];
  }): Promise<AgentChatHistoryResponse> {
    const blocked = readHistoryCircuit();
    if (blocked) {
      const err = new Error(blocked.code || 'SERVER_UNAVAILABLE');
      (err as any).status = 503;
      (err as any).serverMessage = blocked.message;
      throw err;
    }
    if (historyWriteInflight) return historyWriteInflight;

    const task = (async (): Promise<AgentChatHistoryResponse> => {
      const res = await authorizedFetch('/api/ai/agent/history', {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json) {
        const code = (json as any)?.error || 'AGENT_HISTORY_WRITE_FAILED';
        const message = (json as any)?.message || 'Impossible d’enregistrer l’historique.';
        if (res.status >= 500 || res.status === 429 || /DATABASE_QUOTA_EXCEEDED/i.test(code)) {
          recordHistoryCircuitFailure(code, message);
        }
        const err = new Error(code);
        (err as any).status = res.status;
        (err as any).serverMessage = (json as any)?.message;
        throw err;
      }
      clearHistoryCircuit();
      const saved = json as AgentChatHistoryResponse;
      const etag = typeof res.headers?.get === 'function' ? res.headers.get('etag') : null;
      lastAgentHistoryCache = etag ? { etag, data: saved } : null;
      return saved;
    })().finally(() => {
      if (historyWriteInflight === task) historyWriteInflight = null;
    });
    historyWriteInflight = task;
    return task;
  }
}

export interface AgentVoiceTurnResponse {
  success: boolean;
  noSpeech?: boolean;
  transcript: string;
  transcribeModel?: string;
  replyText: string;
  speechText: string;
  audioBase64: string | null;
  audioMimeType: string | null;
  ttsModel?: string | null;
  ttsWarning?: string;
  model?: string;
  toolSteps: AgentToolStep[];
  artifacts: AgentArtifactsView;
  updatedLesson?: import('../types/index.ts').TimetableSlot;
  updatedLessons?: import('../types/index.ts').TimetableSlot[];
  appliedMutations?: Array<{
    kind: 'PLANNING_LESSON_UPDATE' | 'ASSIGN_MAKEUPS';
    message: string;
    lessonId?: string;
    requestIds?: string[];
  }>;
}

export interface AgentTtsResponse {
  success: boolean;
  audioBase64: string;
  mimeType: string;
  speechText: string;
  model: string;
}

export interface LiveVoiceTokenResponse {
  success: boolean;
  token: string;
  wsUrl: string;
  model: string;
  sessionCode: string | null;
  systemInstruction: string;
}

export interface LiveVoiceToolResponse {
  success: boolean;
  ok: boolean;
  label?: string;
  summary: string;
  error?: string;
  data?: unknown;
}

export interface AgentAttachmentPayload {
  name: string;
  mimeType: string;
  data: string;
}

export interface AgentHistoryItem {
  role: 'user' | 'assistant';
  text: string;
}

export interface AgentToolStep {
  id: string;
  toolName: string;
  label: string;
  status: 'running' | 'done' | 'error';
  summary?: string;
}

export interface AgentMakeupCandidateView {
  sourceType: 'planning' | 'slot';
  lessonId?: string;
  slotId?: string;
  date: string;
  dayName: string;
  startTime: string;
  endTime: string;
  groupName: string;
  teacherName: string;
  lessonTitle: string;
  level: string;
  capacityLabel: string;
  capacityVerified: boolean;
  matchedPreferences: string[];
  score: number;
}

export interface AgentMakeupProposalView {
  requestId: string;
  studentName: string;
  level: string;
  originalGroup: string;
  resolvedGroup: string | null;
  groupResolutionState: string;
  missedLesson: string;
  missedLessonResolved: boolean;
  originalMissedDate: string;
  originalStudentMessage: string;
  extractedConstraints: {
    missedDates: string[];
    hardRequirements: string[];
    preferences: string[];
    ambiguityNotes: string[];
  };
  status: 'Suitable' | 'Needs review' | 'No suitable session found' | 'Student message unclear';
  bestCandidate: AgentMakeupCandidateView | null;
  alternatives: AgentMakeupCandidateView[];
  conflictVerification: {
    ownGroupChecked: boolean;
    ownGroupConflictFree: boolean;
    teacherConflictFree: boolean;
    missedOccurrenceExcluded: boolean;
    capacityStatus: 'verified' | 'unverified' | 'full';
    summary: string;
  };
  rejectedSummary: string[];
  reason: string;
}

export interface AgentPendingConfirmation {
  confirmationToken: string;
  kind: 'ASSIGN_MAKEUPS' | 'PLANNING_LESSON_UPDATE' | 'SYNC_SHEETS';
  title: string;
  description: string;
  warnings: string[];
  items: Array<{ id: string; label: string; detail: string }>;
  expiresAt: string;
}

export interface AgentArtifactsView {
  proposals?: AgentMakeupProposalView[];
  bulkSummary?: {
    total: number;
    suitable: number;
    needsReview: number;
    noSuitable: number;
    unclear: number;
  };
  planningResults?: Array<{
    id: string;
    date: string;
    dayName: string;
    startTime: string;
    endTime: string;
    groupName: string;
    level: string;
    teacherName: string;
    lessonTitle: string;
  }>;
  report?: {
    title: string;
    sessionCode: string;
    metrics: Array<{ label: string; value: string | number }>;
  };
  pendingConfirmations?: AgentPendingConfirmation[];
  updatedLesson?: import('../types/index.ts').TimetableSlot;
  updatedLessons?: import('../types/index.ts').TimetableSlot[];
  appliedMutations?: Array<{
    kind: 'PLANNING_LESSON_UPDATE' | 'ASSIGN_MAKEUPS';
    message: string;
    lessonId?: string;
    requestIds?: string[];
  }>;
}

export interface AgentTurnResult {
  text: string;
  model: string;
  toolSteps: AgentToolStep[];
  artifacts: AgentArtifactsView;
}

export type AgentStreamEvent =
  | { type: 'step'; step: AgentToolStep }
  | { type: 'progress'; label: string }
  | { type: 'token'; text: string };

export interface AgentConfirmResponse {
  ok: boolean;
  status: number;
  kind?: string;
  cancelled?: boolean;
  message: string;
  error?: string;
  results?: Array<{ id: string; ok: boolean; duplicate?: boolean; message: string }>;
  updatedRequests?: MakeUpRequest[];
  updatedSlots?: MakeUpSlot[];
  updatedLesson?: import('../types/index.ts').TimetableSlot;
  updatedLessons?: import('../types/index.ts').TimetableSlot[];
}

export interface AgentChatHistoryResponse {
  success: boolean;
  conversations: Array<{
    id: string;
    title: string;
    sessionId?: string;
    createdAt: number;
    updatedAt: number;
    messages: Array<{
      id: string;
      role: 'user' | 'assistant';
      text: string;
      attachments?: Array<{
        id: string;
        name: string;
        mimeType: string;
        sizeBytes: number;
        kind: 'image' | 'pdf' | 'text';
      }>;
      steps?: AgentToolStep[];
      artifacts?: AgentArtifactsView;
      error?: string;
      createdAt: number;
    }>;
  }>;
  activeConversationId: string | null;
  deletedIds?: string[];
  updatedAt?: string;
}
