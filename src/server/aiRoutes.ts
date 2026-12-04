/**
 * @file aiRoutes.ts
 * Server-only Express router for the Gemini intelligence layer.
 * Mounted by both server.ts (local dev) and api/index.ts (Vercel).
 *
 * Thin handlers: business rules live in geminiService, schedulingEngine,
 * aiAnalysisUtils and dataStore. AI never mutates sessions, slots,
 * timetables or authoritative request fields — it only attaches a
 * validated `aiAnalysis` object to a request record.
 */
import express from 'express';
import {
  AgentArtifacts,
  AgentToolContext,
  executeAgentTool,
  executePendingAgentAction,
  ORM_AGENT_TOOL_DECLARATIONS,
} from './agentTools.ts';
import {
  AgentConversationMessage,
  AnalysisSourceInput,
  analyzeRequest,
  checkAIRateLimit,
  explainSchedulingOutcome,
  getGeminiConfigState,
  getGeminiModel,
  GeminiError,
  GROUP_MATCH_CONFIRM_THRESHOLD,
  parseSearchQuery,
  runORMAgentTurn,
  suggestGroupMatch,
  summarizeWorkload,
  transcribeVoiceAudio,
  treatRequestWithAI,
  validateAgentAttachments,
  ValidatedAgentAttachment,
  ValidatedProposalInput,
  type AITreatmentCandidateInput,
} from './geminiService.ts';
import { AuthenticatedUser } from './auth.ts';
import { getAppDataAsync, saveAppDataAsync } from './dataStore.ts';
import {
  createLiveVoiceEphemeralToken,
  executeLiveVoiceReadTool,
} from './liveVoiceService.ts';
import { evaluateMakeupRequestForAgent } from './makeupAgentMatching.ts';
import {
  computeRecommendationForRequest,
  validatePlanningConfirm,
  validateTreatmentConfirm,
} from './treatmentRoutes.ts';
import { evaluateCandidateSlots, DEFAULT_SCHEDULING_CONFIG } from '../services/schedulingEngine.ts';
import {
  computeIntelligenceCounts,
  computeRequestSourceHash,
  needsAnalysis,
} from '../services/aiAnalysisUtils.ts';
import { distinctGroups, formatGroupWithLevel, levelsCompatible, resolveGroupAgainstPlanning } from '../services/planningManage.ts';
import { extractMentionedDates } from '../services/dateText.ts';
import { getTodayInAlgiers } from '../services/sessionService.ts';
import { AI_ANALYSIS_SCHEMA_VERSION, MakeUpRequest, RequestAIAnalysis } from '../types/index.ts';

if (typeof window !== 'undefined') {
  throw new Error('FATAL: src/server/aiRoutes.ts is server-only and must never be loaded in browser bundles.');
}

const MAX_BATCH = 10;

function buildAnalysisInput(req: MakeUpRequest, sessionShortCode: string): AnalysisSourceInput {
  // Privacy: stable references only. No phone, no telegram, no email.
  const dedicatedDates = extractMentionedDates(
    [req.missedDateRaw || '', req.missedDate || '', (req.missedDates || []).join(' ')].join(' '),
    { allowBareDay: true }
  );
  const titleDates = extractMentionedDates(req.missedLessonTitle || '', { allowBareDay: false });
  const interpretedMissedDates = [...new Set([...dedicatedDates, ...titleDates])];
  return {
    requestId: req.id,
    sessionShortCode,
    level: req.level,
    regularGroupId: req.regularGroupId,
    regularSchedule: req.regularSchedule,
    regularTeacherName: req.regularTeacherName,
    missedLessonNumber: req.missedLessonNumber,
    missedLessonTitle: req.missedLessonTitle,
    missedDate: req.missedDate,
    missedDateRaw: req.missedDateRaw || undefined,
    interpretedMissedDates: interpretedMissedDates.length > 0 ? interpretedMissedDates : undefined,
    currentDateAlgiers: getTodayInAlgiers(),
    reason: req.reason,
    submissionDate: req.submissionDate,
  };
}

function shortCodeFor(data: { schoolSessions: Array<{ id: string; shortCode: string }> }, sessionId: string): string {
  return data.schoolSessions.find((s) => s.id === sessionId)?.shortCode || sessionId;
}

function failedAnalysis(
  req: MakeUpRequest,
  model: string,
  code: string,
  unavailable: boolean
): RequestAIAnalysis {
  const prev = req.aiAnalysis;
  return {
    requestId: req.id,
    schoolSessionId: req.schoolSessionId,
    status: unavailable ? 'UNAVAILABLE' : 'FAILED',
    model,
    schemaVersion: AI_ANALYSIS_SCHEMA_VERSION,
    analyzedAt: new Date().toISOString(),
    sourceHash: computeRequestSourceHash(req),
    summary: '',
    missingInformation: [],
    ambiguities: [],
    suggestedQuestions: [],
    needsManualContact: false,
    retryCount: (prev?.retryCount || 0) + 1,
    errorCode: code,
  };
}

/** Rule-based fallback summary from DB counts — used when Gemini is unavailable. */
export function buildRuleBasedSummary(
  sessionLabel: string,
  counts: ReturnType<typeof computeIntelligenceCounts>
): { summary: string; bullets: string[] } {
  const parts: string[] = [];
  if (counts.newCount > 0) parts.push(`${counts.newCount} nouvelle(s) demande(s) à qualifier`);
  if (counts.needsReviewCount > 0) parts.push(`${counts.needsReviewCount} à vérifier`);
  if (counts.withProposalsCount > 0) parts.push(`${counts.withProposalsCount} avec proposition validée`);
  if (counts.awaitingContactCount > 0) parts.push(`${counts.awaitingContactCount} en attente de vérification interne`);
  const summary =
    counts.total === 0
      ? `Aucune demande enregistrée pour ${sessionLabel}.`
      : `${counts.total} demande(s) pour ${sessionLabel} : ${parts.join(', ') || 'aucune action urgente'}.`;
  const bullets: string[] = [];
  if (counts.needsReviewCount > 0) bullets.push('Ouvrir la file « À vérifier » et arbitrer les demandes.');
  if (counts.missingInfoCount > 0) bullets.push('Compléter ou vérifier les informations manquantes en interne.');
  if (counts.withProposalsCount > 0) bullets.push('Approuver les propositions validées par le moteur.');
  if (counts.awaitingContactCount > 0) bullets.push('Passer en revue les demandes en attente de vérification interne.');
  return { summary, bullets: bullets.slice(0, 5) };
}

export function createAIRouter(requireAuth: express.RequestHandler): express.Router {
  const router = express.Router();

  /** GET /api/ai/status — readiness probe, never leaks the key. */
  router.get('/status', requireAuth, (_req, res) => {
    res.json({ ...getGeminiConfigState(), scope: 'request-analysis' });
  });

  /** POST /api/ai/analyze — analyze one persisted request. */
  async function runAnalyze(
    req: express.Request,
    res: express.Response,
    force: boolean
  ) {
    const userKey = String((req as any).user?.email || (req as any).ip || 'ai');
    const rl = checkAIRateLimit(`analyze:${userKey}`);
    if (!rl.allowed) {
      return res.status(429).json({ error: 'AI_RATE_LIMITED', message: 'Trop d’analyses IA. Réessayez dans un instant.' });
    }
    const { requestId } = req.body || {};
    if (!requestId || typeof requestId !== 'string') {
      return res.status(400).json({ error: 'MISSING_REQUEST_ID', message: 'Identifiant de demande requis.' });
    }
    try {
      const opId = `ai-${Date.now().toString(36)}`;
      const data = await getAppDataAsync(opId);
      const target = data.requests.find((r) => r.id === requestId);
      if (!target) {
        return res.status(404).json({ error: 'REQUEST_NOT_FOUND', message: 'Demande introuvable.' });
      }
      if (!data.schoolSessions.some((s) => s.id === target.schoolSessionId)) {
        return res.status(422).json({ error: 'SESSION_MISMATCH', message: 'Session scolaire de la demande introuvable.' });
      }
      // Avoid duplicate work: serve fresh cached analysis unless forced.
      if (!force && target.aiAnalysis?.status === 'AVAILABLE' && target.aiAnalysis.sourceHash === computeRequestSourceHash(target)) {
        return res.json({ success: true, cached: true, analysis: target.aiAnalysis, request: target });
      }
      const model = getGeminiModel();
      try {
        const validated = await analyzeRequest(buildAnalysisInput(target, shortCodeFor(data, target.schoolSessionId)));
        const analysis: RequestAIAnalysis = {
          requestId: target.id,
          schoolSessionId: target.schoolSessionId,
          status: 'AVAILABLE',
          model,
          schemaVersion: AI_ANALYSIS_SCHEMA_VERSION,
          analyzedAt: new Date().toISOString(),
          sourceHash: computeRequestSourceHash(target),
          ...validated,
          retryCount: target.aiAnalysis?.retryCount || 0,
        };
        const updated = await saveAppDataAsync(
          { requests: data.requests.map((r) => (r.id === target.id ? { ...r, aiAnalysis: analysis } : r)) },
          opId
        );
        const saved = updated.requests.find((r) => r.id === target.id)!;
        console.log(`[ai:${opId}] analyzed ${target.id} with ${model}`);
        return res.json({ success: true, cached: false, analysis, request: saved });
      } catch (aiErr: any) {
        const code = aiErr instanceof GeminiError ? aiErr.code : 'GEMINI_UNAVAILABLE';
        const failure = failedAnalysis(target, model, code, code === 'GEMINI_NOT_CONFIGURED');
        await saveAppDataAsync(
          { requests: data.requests.map((r) => (r.id === target.id ? { ...r, aiAnalysis: failure } : r)) },
          opId
        );
        console.warn(`[ai:${opId}] analysis failed for ${target.id}: ${code}`);
        return res.status(code === 'GEMINI_NOT_CONFIGURED' ? 503 : 502).json({
          error: code,
          message: aiErr instanceof GeminiError ? aiErr.message : 'Analyse IA impossible pour le moment.',
          analysis: failure,
        });
      }
    } catch (err: any) {
      console.error('[ai/analyze] failed:', err?.message);
      return res.status(500).json({ error: 'AI_ANALYZE_FAILED', message: 'Échec de l’analyse IA.' });
    }
  }

  router.post('/analyze', requireAuth, (req, res) => runAnalyze(req, res, Boolean(req.body?.force)));

  /** POST /api/ai/analyze-batch — new/changed/stale requests only, capped. */
  router.post('/analyze-batch', requireAuth, async (req, res) => {
    const userKey = String((req as any).user?.email || (req as any).ip || 'ai');
    const rl = checkAIRateLimit(`batch:${userKey}`);
    if (!rl.allowed) {
      return res.status(429).json({ error: 'AI_RATE_LIMITED', message: 'Trop d’analyses IA. Réessayez dans un instant.' });
    }
    const { requestIds, sessionId, limit } = req.body || {};
    const cap = Math.min(Math.max(parseInt(limit, 10) || MAX_BATCH, 1), MAX_BATCH);
    try {
      const opId = `aib-${Date.now().toString(36)}`;
      const data = await getAppDataAsync(opId);
      let candidates = data.requests;
      if (Array.isArray(requestIds) && requestIds.length > 0) {
        const wanted = new Set(requestIds.filter((x: unknown): x is string => typeof x === 'string'));
        candidates = candidates.filter((r) => wanted.has(r.id));
      } else {
        if (sessionId && typeof sessionId === 'string') {
          candidates = candidates.filter((r) => r.schoolSessionId === sessionId);
        }
        candidates = candidates.filter(needsAnalysis);
      }
      candidates = candidates.slice(0, cap);
      const model = getGeminiModel();
      const results: Array<{ requestId: string; ok: boolean; cached?: boolean; error?: string }> = [];
      // Sequential: protects quota, avoids duplicate-call stampedes.
      for (const target of candidates) {
        try {
          if (target.aiAnalysis?.status === 'AVAILABLE' && target.aiAnalysis.sourceHash === computeRequestSourceHash(target)) {
            results.push({ requestId: target.id, ok: true, cached: true });
            continue;
          }
          const validated = await analyzeRequest(buildAnalysisInput(target, shortCodeFor(data, target.schoolSessionId)));
          const analysis: RequestAIAnalysis = {
            requestId: target.id,
            schoolSessionId: target.schoolSessionId,
            status: 'AVAILABLE',
            model,
            schemaVersion: AI_ANALYSIS_SCHEMA_VERSION,
            analyzedAt: new Date().toISOString(),
            sourceHash: computeRequestSourceHash(target),
            ...validated,
            retryCount: target.aiAnalysis?.retryCount || 0,
          };
          const current = await getAppDataAsync(`${opId}:${target.id}`);
          await saveAppDataAsync(
            { requests: current.requests.map((r) => (r.id === target.id ? { ...r, aiAnalysis: analysis } : r)) },
            `${opId}:${target.id}`
          );
          results.push({ requestId: target.id, ok: true });
        } catch (aiErr: any) {
          const code = aiErr instanceof GeminiError ? aiErr.code : 'GEMINI_UNAVAILABLE';
          try {
            const current = await getAppDataAsync(`${opId}:${target.id}`);
            const existing = current.requests.find((r) => r.id === target.id);
            if (existing) {
              await saveAppDataAsync(
                { requests: current.requests.map((r) => (r.id === target.id ? { ...r, aiAnalysis: failedAnalysis(existing, model, code, code === 'GEMINI_NOT_CONFIGURED') } : r)) },
                `${opId}:${target.id}`
              );
            }
          } catch { /* request retained untouched */ }
          results.push({ requestId: target.id, ok: false, error: code });
          // Stop the batch on config/auth failures — retrying is pointless.
          if (code === 'GEMINI_NOT_CONFIGURED' || code === 'GEMINI_AUTH_FAILED' || code === 'GEMINI_QUOTA_EXHAUSTED') break;
        }
      }
      const fresh = await getAppDataAsync(`${opId}:done`);
      console.log(`[ai:${opId}] batch done: ${results.filter((r) => r.ok).length}/${results.length} ok`);
      return res.json({ success: true, results, requests: fresh.requests });
    } catch (err: any) {
      console.error('[ai/analyze-batch] failed:', err?.message);
      return res.status(500).json({ error: 'AI_BATCH_FAILED', message: 'Échec de l’analyse par lot.' });
    }
  });

  /** POST /api/ai/explain-proposal — explains ONLY backend-validated slots. */
  router.post('/explain-proposal', requireAuth, async (req, res) => {
    const userKey = String((req as any).user?.email || (req as any).ip || 'ai');
    const rl = checkAIRateLimit(`explain:${userKey}`);
    if (!rl.allowed) {
      return res.status(429).json({ error: 'AI_RATE_LIMITED', message: 'Trop de requêtes IA. Réessayez dans un instant.' });
    }
    const { requestId, proposalSlotIds } = req.body || {};
    if (!requestId || typeof requestId !== 'string' || !Array.isArray(proposalSlotIds) || proposalSlotIds.length === 0) {
      return res.status(400).json({ error: 'MISSING_FIELDS', message: 'Demande et créneaux proposés requis.' });
    }
    try {
      const data = await getAppDataAsync(`aie-${Date.now().toString(36)}`);
      const target = data.requests.find((r) => r.id === requestId);
      if (!target) {
        return res.status(404).json({ error: 'REQUEST_NOT_FOUND', message: 'Demande introuvable.' });
      }
      // Authoritative validation FIRST — the engine decides, Gemini only explains.
      const recs = evaluateCandidateSlots(
        target,
        data.slots,
        data.timetable,
        data.requests.filter((r) => r.id !== target.id && r.status === 'CONFIRMED'),
        data.schedulingConfig || DEFAULT_SCHEDULING_CONFIG
      );
      const eligible = new Map(recs.filter((r) => r.isEligible).map((r) => [r.slot.id, r]));
      const invalid = proposalSlotIds.filter((id: unknown) => typeof id !== 'string' || !eligible.has(id as string));
      if (invalid.length > 0) {
        return res.status(422).json({
          error: 'PROPOSAL_REJECTED',
          message: 'Un ou plusieurs créneaux ont été rejetés par la validation backend.',
          rejectedSlotIds: invalid,
        });
      }
      const proposals: ValidatedProposalInput[] = (proposalSlotIds as string[]).map((id) => {
        const rec = eligible.get(id)!;
        return {
          slotId: rec.slot.id,
          dayLabel: rec.slot.dayOfWeek,
          dateTime: `${rec.slot.date} ${rec.slot.startTime}-${rec.slot.endTime}`,
          teacherName: rec.slot.teacherName,
          groupLabel: rec.slot.lessonTitle,
          level: rec.slot.level,
          reason: rec.explanation,
        };
      });
      try {
        const out = await explainSchedulingOutcome(
          { requestId: target.id, studentLevel: target.level, missedLesson: target.missedLessonTitle },
          proposals
        );
        return res.json({ success: true, validated: true, ...out });
      } catch (aiErr: any) {
        const code = aiErr instanceof GeminiError ? aiErr.code : 'GEMINI_UNAVAILABLE';
        const status = code === 'GEMINI_NOT_CONFIGURED' ? 503 : 502;
        return res.status(status).json({
          error: code,
          message: aiErr instanceof GeminiError ? aiErr.message : 'Explication IA impossible pour le moment.',
          validated: true,
          proposals,
        });
      }
    } catch (err: any) {
      console.error('[ai/explain-proposal] failed:', err?.message);
      return res.status(500).json({ error: 'AI_EXPLAIN_FAILED', message: 'Échec de l’explication IA.' });
    }
  });

  /** POST /api/ai/summarize — workload summary from DB counts; AI words it. */
  router.post('/summarize', requireAuth, async (req, res) => {
    const userKey = String((req as any).user?.email || (req as any).ip || 'ai');
    const rl = checkAIRateLimit(`sum:${userKey}`);
    if (!rl.allowed) {
      return res.status(429).json({ error: 'AI_RATE_LIMITED', message: 'Trop de requêtes IA. Réessayez dans un instant.' });
    }
    const { sessionId } = req.body || {};
    if (!sessionId || typeof sessionId !== 'string') {
      return res.status(400).json({ error: 'MISSING_SESSION_ID', message: 'Session scolaire requise.' });
    }
    try {
      const data = await getAppDataAsync(`ais-${Date.now().toString(36)}`);
      const session = data.schoolSessions.find((s) => s.id === sessionId);
      if (!session) {
        return res.status(404).json({ error: 'SESSION_NOT_FOUND', message: 'Session introuvable.' });
      }
      const counts = computeIntelligenceCounts(data.requests, sessionId);
      // Samples carry IDs/levels/statuses only — no names, no contact details.
      const samples = data.requests
        .filter((r) => r.schoolSessionId === sessionId)
        .filter((r) => r.status === 'NEW' || r.status === 'READY_FOR_REVIEW' || r.status === 'NEEDS_REVIEW' || (r.aiAnalysis?.missingInformation.length || 0) > 0)
        .slice(0, 8)
        .map((r) => ({ id: r.id, level: r.level, status: r.status, missingCount: r.aiAnalysis?.missingInformation.length || 0 }));
      const fallback = buildRuleBasedSummary(`${session.name} (${session.shortCode})`, counts);
      try {
        const ai = await summarizeWorkload({
          sessionLabel: `${session.name} (${session.shortCode})`,
          counts,
          samples,
        });
        return res.json({ success: true, aiGenerated: true, model: getGeminiModel(), counts, ...ai });
      } catch (aiErr: any) {
        const code = aiErr instanceof GeminiError ? aiErr.code : 'GEMINI_UNAVAILABLE';
        return res.json({ success: true, aiGenerated: false, model: getGeminiModel(), counts, ...fallback, error: code });
      }
    } catch (err: any) {
      console.error('[ai/summarize] failed:', err?.message);
      return res.status(500).json({ error: 'AI_SUMMARIZE_FAILED', message: 'Échec du résumé IA.' });
    }
  });

  /** POST /api/ai/retry — controlled retry for a failed/outdated analysis. */
  router.post('/retry', requireAuth, (req, res) => runAnalyze(req, res, true));

  /**
   * POST /api/ai/parse-search { sessionId, query }
   * Interprets a natural-language planning query into VALIDATED search
   * params (level/teacher/group/dates checked server-side). The search
   * itself runs client-side against real records — Gemini never returns
   * lessons, only filter parameters. Ordinary search needs no AI.
   */
  router.post('/parse-search', requireAuth, async (req, res) => {
    const userKey = String((req as any).user?.email || (req as any).ip || 'ai');
    const rl = checkAIRateLimit(`search:${userKey}`);
    if (!rl.allowed) {
      return res.status(429).json({ error: 'AI_RATE_LIMITED', message: 'Trop de requêtes IA. Réessayez dans un instant.' });
    }
    const { sessionId, query } = req.body || {};
    if (!sessionId || typeof sessionId !== 'string') {
      return res.status(400).json({ error: 'MISSING_SESSION_ID', message: 'Session scolaire requise.' });
    }
    if (!query || typeof query !== 'string' || !query.trim()) {
      return res.status(400).json({ error: 'MISSING_QUERY', message: 'Question requise.' });
    }
    try {
      const data = await getAppDataAsync(`aisearch-${Date.now().toString(36)}`);
      const scoped = data.timetable.filter((t) => t.schoolSessionId === sessionId);
      const vocab = {
        levels: ['A1', 'A2', 'B1', 'B2'],
        groups: [...new Set(scoped.map((t) => t.groupName).filter(Boolean))].sort(),
        teachers: [...new Set(scoped.map((t) => t.teacherName).filter((n) => n && n !== 'Non assigné'))].sort(),
      };
      try {
        const params = await parseSearchQuery(query, vocab);
        return res.json({ success: true, aiGenerated: true, params });
      } catch (aiErr: any) {
        const code = aiErr instanceof GeminiError ? aiErr.code : 'GEMINI_UNAVAILABLE';
        // Fallback contract: ordinary keyword search with a clear message.
        return res.json({
          success: true,
          aiGenerated: false,
          error: code,
          message: aiErr instanceof GeminiError ? aiErr.message : 'Recherche IA indisponible.',
          params: { keywords: query.trim().split(/\s+/).slice(0, 8), changedOnly: false },
        });
      }
    } catch (err: any) {
      console.error('[ai/parse-search] failed:', err?.message);
      return res.status(500).json({ error: 'AI_SEARCH_FAILED', message: 'Échec de la recherche IA.' });
    }
  });

  /**
   * POST /api/ai/match-group { requestId } — interpretation aid for a
   * student-entered group name. Deterministic matching runs first (no AI
   * call); Gemini is only a fallback, validated against the real candidate
   * list. Stores an advisory `groupMatchSuggestion` — never rewrites the
   * submitted group, never confirms decisions, never changes status.
   */
  router.post('/match-group', requireAuth, async (req, res) => {
    const userKey = String((req as any).user?.email || (req as any).ip || 'ai');
    const rl = checkAIRateLimit(`match:${userKey}`);
    if (!rl.allowed) {
      return res.status(429).json({ error: 'AI_RATE_LIMITED', message: 'Trop de requêtes IA. Réessayez dans un instant.' });
    }
    const { requestId } = req.body || {};
    if (!requestId || typeof requestId !== 'string') {
      return res.status(400).json({ error: 'MISSING_REQUEST_ID', message: 'Demande requise.' });
    }
    try {
      const opId = `aimg-${Date.now().toString(36)}`;
      const data = await getAppDataAsync(opId);
      const target = data.requests.find((r) => r.id === requestId);
      if (!target) {
        return res.status(404).json({ error: 'REQUEST_NOT_FOUND', message: 'Demande introuvable.' });
      }
      const scopedTimetable = data.timetable.filter((t) => t.schoolSessionId === target.schoolSessionId);
      const session = data.schoolSessions.find((s) => s.id === target.schoolSessionId);
      const submitted = (target.submittedGroup || target.regularGroupId || '').trim();
      if (!submitted && !target.groupCorrection?.resolvedGroup) {
        return res.json({ success: true, suggestion: null, reason: 'GROUP_MISSING' });
      }
      // Deterministic first: exact or structured Planning resolution needs no AI.
      const det = resolveGroupAgainstPlanning(target, scopedTimetable, session);
      const levelScoped = scopedTimetable.filter(
        (t) => !target.level || !t.level || levelsCompatible(t.level, target.level)
      );
      const candidates = distinctGroups(levelScoped.length > 0 ? levelScoped : scopedTimetable);
      const persist = async (suggestion: NonNullable<MakeUpRequest['groupMatchSuggestion']>) => {
        const current = await getAppDataAsync(`${opId}:save`);
        const merged = current.requests.map((r) =>
          r.id === target.id ? { ...r, groupMatchSuggestion: suggestion } : r
        );
        await saveAppDataAsync({ requests: merged }, `${opId}:save`);
        return merged.find((r) => r.id === target.id)!;
      };
      if (det.state === 'exact' || det.state === 'normalized') {
        const suggestion = {
          candidate: det.candidates[0],
          confidence: 1,
          explanation: 'Correspondance déterministe avec un groupe du Planning.',
          suggestedAt: new Date().toISOString(),
          source: 'deterministic' as const,
        };
        const saved = await persist(suggestion);
        return res.json({ success: true, aiGenerated: false, suggestion, request: saved });
      }
      // AI fallback (validated; low confidence or failure keeps review state).
      try {
        const ai = await suggestGroupMatch(
          {
            submittedGroup: submitted,
            level: target.level,
            sessionLabel: session?.shortCode || target.schoolSessionId,
          },
          candidates
        );
        if (!ai.candidate || ai.confidence < GROUP_MATCH_CONFIRM_THRESHOLD) {
          return res.json({
            success: true,
            aiGenerated: true,
            suggestion: null,
            reason: 'LOW_CONFIDENCE',
            detail: ai.explanation,
          });
        }
        const suggestion = {
          candidate: ai.candidate,
          confidence: ai.confidence,
          explanation: ai.explanation,
          suggestedAt: new Date().toISOString(),
          source: 'ai' as const,
        };
        const saved = await persist(suggestion);
        console.log(`[ai:${opId}] group suggestion for ${target.id}: ${ai.candidate}`);
        return res.json({ success: true, aiGenerated: true, suggestion, request: saved });
      } catch (aiErr: any) {
        const code = aiErr instanceof GeminiError ? aiErr.code : 'GEMINI_UNAVAILABLE';
        // Request retained untouched; review status unchanged.
        return res.status(code === 'GEMINI_NOT_CONFIGURED' ? 503 : 502).json({
          error: code,
          message: aiErr instanceof GeminiError ? aiErr.message : 'Suggestion IA impossible pour le moment.',
          suggestion: null,
        });
      }
    } catch (err: any) {
      console.error('[ai/match-group] failed:', err?.message);
      return res.status(500).json({ error: 'AI_MATCH_FAILED', message: 'Échec de la suggestion IA.' });
    }
  });

  /**
   * POST /api/ai/agent/chat — Multi-step conversational Gemini agent with live
   * database tool execution, structured makeup proposals, and confirmation-gated writes.
   */
  router.post('/agent/chat', requireAuth, async (req, res) => {
    const authUser = ((req as any).user || { email: 'admin@odak.local', name: 'Admin', role: 'Administrateur' }) as AuthenticatedUser;
    const userKey = String(authUser.email || (req as any).ip || 'ai');
    const rl = checkAIRateLimit(`agent:${userKey}`);
    if (!rl.allowed) {
      return res.status(429).json({
        error: 'AI_RATE_LIMITED',
        message: 'Trop de requêtes assistant. Réessayez dans un instant.',
      });
    }

    const { message, attachments, history, activeSessionId, language, stream } = req.body || {};
    const textMessage = typeof message === 'string' ? message : '';
    let validatedAttachments: ValidatedAgentAttachment[] = [];
    try {
      validatedAttachments = validateAgentAttachments(attachments);
    } catch (attErr: any) {
      return res.status(400).json({
        error: 'INVALID_ATTACHMENT',
        message: attErr instanceof GeminiError ? attErr.message : 'Pièce jointe invalide.',
      });
    }
    if (!textMessage.trim() && validatedAttachments.length === 0) {
      return res.status(400).json({
        error: 'MISSING_MESSAGE',
        message: 'Veuillez saisir un message ou joindre un fichier.',
      });
    }

    const lang: 'fr' | 'en' = language === 'en' ? 'en' : 'fr';
    const cleanHistory: AgentConversationMessage[] = Array.isArray(history)
      ? history
          .filter(
            (h: unknown): h is AgentConversationMessage =>
              Boolean(h && typeof h === 'object' && ((h as any).role === 'user' || (h as any).role === 'assistant') && typeof (h as any).text === 'string')
          )
          .slice(-14)
      : [];

    const artifacts: AgentArtifacts = {};
    const requestedSessionId = typeof activeSessionId === 'string' && activeSessionId.trim() ? activeSessionId.trim() : undefined;
    let activeSessionCode: string | undefined;
    if (requestedSessionId) {
      try {
        const snap = await getAppDataAsync(`ag-sess-${Date.now().toString(36)}`);
        activeSessionCode = snap.schoolSessions.find((s) => s.id === requestedSessionId)?.shortCode || undefined;
      } catch {
        /* fallback cleanly without session short code */
      }
    }
    const ctx: AgentToolContext = {
      user: authUser,
      activeSessionId: requestedSessionId,
      activeSessionCode,
      language: lang,
      artifacts,
    };

    const wantsStream = stream !== false;
    const abortController = new AbortController();
    let finished = false;
    res.on('close', () => {
      if (!finished && !res.writableEnded) {
        abortController.abort();
      }
    });

    if (wantsStream) {
      res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();
      const writeNdjson = (payload: unknown) => {
        if (!res.writableEnded && !abortController.signal.aborted) {
          res.write(`${JSON.stringify(payload)}\n`);
        }
      };
      const heartbeatTimer = setInterval(() => {
        writeNdjson({ type: 'heartbeat', ts: Date.now() });
      }, 4000);
      try {
        const result = await runORMAgentTurn({
          message: textMessage,
          attachments: validatedAttachments,
          history: cleanHistory,
          toolContext: ctx,
          todayAlgiers: getTodayInAlgiers(),
          tools: [{ functionDeclarations: ORM_AGENT_TOOL_DECLARATIONS }],
          executeTool: (name, args, c) => executeAgentTool(name, args, c),
          onEvent: (ev) => writeNdjson(ev),
          signal: abortController.signal,
        });
        finished = true;
        writeNdjson({ type: 'done', ...result });
        if (!res.writableEnded) res.end();
        return;
      } catch (err: any) {
        finished = true;
        if (err?.name === 'AbortError' || abortController.signal.aborted) {
          if (!res.writableEnded) res.end();
          return;
        }
        const code = err instanceof GeminiError ? err.code : 'AGENT_FAILED';
        const msg = err instanceof GeminiError ? err.message : 'Erreur lors de la réponse de l’assistant.';
        console.warn(`[ai/agent/chat] stream failed (${code}): ${err?.message || 'unknown'}`);
        writeNdjson({ type: 'error', error: code, message: msg });
        if (!res.writableEnded) res.end();
        return;
      } finally {
        finished = true;
        clearInterval(heartbeatTimer);
      }
    }

    try {
      const result = await runORMAgentTurn({
        message: textMessage,
        attachments: validatedAttachments,
        history: cleanHistory,
        toolContext: ctx,
        todayAlgiers: getTodayInAlgiers(),
        tools: [{ functionDeclarations: ORM_AGENT_TOOL_DECLARATIONS }],
        executeTool: (name, args, c) => executeAgentTool(name, args, c),
        signal: abortController.signal,
      });
      finished = true;
      return res.json({ success: true, ...result });
    } catch (err: any) {
      finished = true;
      if (err?.name === 'AbortError' || abortController.signal.aborted) {
        if (!res.writableEnded) res.end();
        return;
      }
      const code = err instanceof GeminiError ? err.code : 'AGENT_FAILED';
      const status = code === 'GEMINI_NOT_CONFIGURED' ? 503 : code === 'GEMINI_RATE_LIMITED' ? 429 : 502;
      return res.status(status).json({
        error: code,
        message: err instanceof GeminiError ? err.message : 'Erreur lors de la réponse de l’assistant.',
      });
    }
  });

  /**
   * POST /api/ai/agent/prepare-assignment — Builds a confirmation card directly
   * from an evaluated proposal card (still requires explicit /agent/confirm).
   */
  router.post('/agent/prepare-assignment', requireAuth, async (req, res) => {
    const authUser = ((req as any).user || { email: 'admin@odak.local', name: 'Admin', role: 'Administrateur' }) as AuthenticatedUser;
    const { items, activeSessionId, language } = req.body || {};
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'MISSING_ITEMS', message: 'Aucune proposition sélectionnée.' });
    }
    try {
      const ctx: AgentToolContext = {
        user: authUser,
        activeSessionId: typeof activeSessionId === 'string' ? activeSessionId : undefined,
        language: language === 'en' ? 'en' : 'fr',
        artifacts: {},
      };
      const out = await executeAgentTool('propose_makeup_assignments', { items }, ctx);
      if (!out.ok || !ctx.artifacts.pendingConfirmations?.[0]) {
        return res.status(422).json({
          error: out.error || 'PREPARE_FAILED',
          message: out.summary || 'Impossible de préparer la confirmation.',
          details: out.data,
        });
      }
      return res.json({ success: true, confirmation: ctx.artifacts.pendingConfirmations[0] });
    } catch (err: any) {
      return res.status(500).json({ error: 'PREPARE_FAILED', message: err?.message || 'Erreur serveur.' });
    }
  });

  /**
   * POST /api/ai/agent/confirm — Executes or cancels a user-scoped, single-use
   * pending mutation action after live revalidation.
   */
  router.post('/agent/confirm', requireAuth, async (req, res) => {
    const authUser = ((req as any).user || { email: 'admin@odak.local', name: 'Admin', role: 'Administrateur' }) as AuthenticatedUser;
    const { confirmationToken, cancel } = req.body || {};
    if (!confirmationToken || typeof confirmationToken !== 'string') {
      return res.status(400).json({ error: 'MISSING_TOKEN', message: 'Jeton de confirmation requis.' });
    }
    try {
      const outcome = await executePendingAgentAction(confirmationToken, authUser, { cancel: Boolean(cancel) });
      return res.status(outcome.status).json(outcome);
    } catch (err: any) {
      console.error('[ai/agent/confirm] failed:', err?.message);
      return res.status(500).json({ ok: false, error: 'CONFIRM_FAILED', message: 'Échec de la confirmation.' });
    }
  });

  /**
   * POST /api/ai/agent/transcribe — Server-side voice transcription using gemini-3.5-transcribe.
   */
  router.post('/agent/transcribe', requireAuth, async (req, res) => {
    const userKey = String((req as any).user?.email || (req as any).ip || 'ai');
    const rl = checkAIRateLimit(`transcribe:${userKey}`);
    if (!rl.allowed) {
      return res.status(429).json({
        error: 'AI_RATE_LIMITED',
        message: 'Trop de transcriptions vocales. Réessayez dans un instant.',
      });
    }
    const { audioBase64, mimeType, language } = req.body || {};
    if (typeof audioBase64 !== 'string' || !audioBase64.trim()) {
      return res.status(400).json({ error: 'MISSING_AUDIO', message: 'Enregistrement audio requis.' });
    }
    try {
      const langOpt: 'fr' | 'en' | 'ar' =
        language === 'en' ? 'en' : language === 'ar' ? 'ar' : 'fr';
      const out = await transcribeVoiceAudio(audioBase64, String(mimeType || 'audio/webm'), {
        language: langOpt,
      });
      return res.json({ success: true, ...out });
    } catch (err: any) {
      const code = err instanceof GeminiError ? err.code : 'GEMINI_UNAVAILABLE';
      const status =
        code === 'GEMINI_NOT_CONFIGURED'
          ? 503
          : code === 'GEMINI_BAD_RESPONSE'
          ? 400
          : code === 'GEMINI_RATE_LIMITED'
          ? 429
          : 502;
      return res.status(status).json({
        error: code,
        message: err instanceof GeminiError ? err.message : 'Transcription vocale indisponible.',
      });
    }
  });

  /**
   * POST /api/ai/agent/live-token — Issues a single-use constrained ephemeral token
   * for direct browser-to-Live WebSocket fallback (e.g., serverless deployments without WS upgrades).
   * Never exposes GEMINI_API_KEY.
   */
  router.post('/agent/live-token', requireAuth, async (req, res) => {
    const authUser = ((req as any).user || { email: 'admin@odak.local', name: 'Admin', role: 'Administrateur' }) as AuthenticatedUser;
    const userKey = String(authUser.email || (req as any).ip || 'ai');
    const rl = checkAIRateLimit(`livetok:${userKey}`);
    if (!rl.allowed) {
      return res.status(429).json({
        error: 'AI_RATE_LIMITED',
        message: 'Trop de tentatives d’appel vocal. Réessayez dans un instant.',
      });
    }

    const { activeSessionId, language } = req.body || {};
    const lang: 'fr' | 'en' = language === 'en' ? 'en' : 'fr';
    const sessionId =
      typeof activeSessionId === 'string' && activeSessionId.trim()
        ? activeSessionId.trim()
        : undefined;

    try {
      const tokenPayload = await createLiveVoiceEphemeralToken({
        user: authUser,
        activeSessionId: sessionId,
        language: lang,
      });
      return res.json({ success: true, ...tokenPayload });
    } catch (err: any) {
      const code = String(err?.code || 'LIVE_UNAVAILABLE');
      const status =
        code === 'GEMINI_NOT_CONFIGURED'
          ? 503
          : code === 'GEMINI_QUOTA_EXHAUSTED'
          ? 429
          : 502;
      const message =
        code === 'GEMINI_NOT_CONFIGURED'
          ? lang === 'en'
            ? 'Voice call unavailable: GEMINI_API_KEY is not configured on the server.'
            : 'Appel vocal indisponible : GEMINI_API_KEY non configurée côté serveur.'
          : code === 'GEMINI_AUTH_FAILED'
          ? lang === 'en'
            ? 'Voice assistant authentication failed. Check server API configuration.'
            : 'Authentification vocale refusée par le fournisseur IA. Vérifiez la configuration serveur.'
          : code === 'GEMINI_QUOTA_EXHAUSTED'
          ? lang === 'en'
            ? 'Voice quota reached. Please try again later.'
            : 'Quota vocal temporairement atteint. Réessayez plus tard.'
          : lang === 'en'
          ? 'Live voice assistant is temporarily unavailable. Please try again.'
          : 'L’appel vocal avec l’assistant est temporairement indisponible. Réessayez.';
      return res.status(status).json({ error: code, message });
    }
  });

  /**
   * POST /api/ai/agent/live-tool — Executes a strictly read-only ORM tool
   * when running via constrained ephemeral-token live voice fallback.
   */
  router.post('/agent/live-tool', requireAuth, async (req, res) => {
    const authUser = ((req as any).user || { email: 'admin@odak.local', name: 'Admin', role: 'Administrateur' }) as AuthenticatedUser;
    const { toolName, args, activeSessionId, language } = req.body || {};
    if (typeof toolName !== 'string' || !toolName.trim()) {
      return res.status(400).json({ error: 'MISSING_TOOL', message: 'Nom d’outil requis.' });
    }
    const lang: 'fr' | 'en' = language === 'en' ? 'en' : 'fr';
    const sessionId =
      typeof activeSessionId === 'string' && activeSessionId.trim()
        ? activeSessionId.trim()
        : undefined;

    try {
      const out = await executeLiveVoiceReadTool({
        toolName: toolName.trim(),
        args: args && typeof args === 'object' ? args : {},
        user: authUser,
        activeSessionId: sessionId,
        language: lang,
      });
      return res.json({ success: true, ...out });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        ok: false,
        error: 'TOOL_ERROR',
        summary: err?.message || 'Erreur lors de la consultation ORM.',
      });
    }
  });

  /**
   * POST /api/ai/treat-request — Reads a single makeup request alongside real
   * Planning lessons, dedicated MakeUpSlots, constraints, and conflicts, lets
   * Gemini decide the best validated session (or flag manual review), and
   * commits the decision atomically when a valid session is chosen.
   */
  router.post('/treat-request', requireAuth, async (req, res) => {
    const authUser = ((req as any).user || { email: 'coordinateur', name: 'Admin', role: 'Administrateur' }) as AuthenticatedUser;
    const userKey = String(authUser.email || (req as any).ip || 'ai');
    const rl = checkAIRateLimit(`treat:${userKey}`);
    if (!rl.allowed) {
      return res.status(429).json({
        error: 'AI_RATE_LIMITED',
        message: 'Trop de requêtes IA. Réessayez dans un instant.',
      });
    }

    const { requestId, language } = req.body || {};
    if (!requestId || typeof requestId !== 'string') {
      return res.status(400).json({ error: 'MISSING_REQUEST_ID', message: 'Identifiant de demande requis.' });
    }
    const lang: 'fr' | 'en' = language === 'en' ? 'en' : 'fr';

    try {
      const opId = `aitr-${Date.now().toString(36)}`;
      const data = await getAppDataAsync(opId);
      const target = data.requests.find((r) => r.id === requestId);
      if (!target) {
        return res.status(404).json({ error: 'REQUEST_NOT_FOUND', message: 'Demande introuvable.' });
      }
      const session = data.schoolSessions.find((s) => s.id === target.schoolSessionId);
      if (!session) {
        return res.status(422).json({ error: 'SESSION_MISMATCH', message: 'Session scolaire de la demande introuvable.' });
      }

      if (
        target.confirmedSlotId ||
        target.confirmedLesson ||
        target.status === 'CONFIRMED' ||
        target.status === 'APPROVED' ||
        target.status === 'CANCELLED' ||
        target.status === 'COMPLETED'
      ) {
        return res.json({
          success: true,
          treated: false,
          alreadyTreated: true,
          action: 'ALREADY_TREATED',
          reason:
            lang === 'en'
              ? 'This request has already been treated.'
              : 'Cette demande a déjà été traitée.',
          request: target,
          slots: data.slots,
        });
      }

      const rec = computeRecommendationForRequest(data, requestId, { eligibleOnly: true });
      if (!rec.ok) {
        return res.status(rec.status).json({ error: rec.error, message: rec.message });
      }
      const agentEval = evaluateMakeupRequestForAgent(target, data, { lang });

      const missedIso = (rec.payload.missedLesson?.date || target.missedDate || '').slice(0, 10);
      const isSameDayCand = (c: { date?: string; isSameDay?: boolean }) =>
        Boolean(c.isSameDay || (missedIso && /^\d{4}-\d{2}-\d{2}$/.test(missedIso) && (c.date || '').slice(0, 10) === missedIso));

      const candidateMap = new Map<string, AITreatmentCandidateInput>();
      const addCand = (c: AITreatmentCandidateInput) => {
        if (!candidateMap.has(c.candidateKey)) {
          candidateMap.set(c.candidateKey, c);
        }
      };

      const rawAgentCands = [
        ...(agentEval.bestCandidate ? [agentEval.bestCandidate] : []),
        ...agentEval.alternatives,
      ];
      for (const ac of rawAgentCands) {
        if (ac.sourceType === 'slot' && ac.slotId) {
          addCand({
            candidateKey: `slot:${ac.slotId}`,
            kind: 'slot',
            date: ac.date,
            dayName: ac.dayName,
            startTime: ac.startTime,
            endTime: ac.endTime,
            groupLabel: ac.groupName,
            teacherName: ac.teacherName,
            lessonTitle: ac.lessonTitle,
            level: ac.level,
            isSameDay: Boolean(ac.isSameDay),
            matchesPreference: ac.matchedPreferences.length > 0,
            satisfiesAfter: Boolean(rec.payload.preferredAfter && ac.date >= rec.payload.preferredAfter),
            capacityLabel: ac.capacityLabel,
            capacityVerified: ac.capacityVerified,
            explanation: ac.matchedPreferences.join(', ') || agentEval.conflictVerification.summary,
          });
        } else if (ac.sourceType === 'planning' && ac.lessonId) {
          addCand({
            candidateKey: `lesson:${ac.lessonId}`,
            kind: 'lesson',
            date: ac.date,
            dayName: ac.dayName,
            startTime: ac.startTime,
            endTime: ac.endTime,
            groupLabel: formatGroupWithLevel(ac.groupName, ac.level || target.level) || ac.groupName,
            teacherName: ac.teacherName,
            lessonTitle: ac.lessonTitle,
            level: ac.level,
            isSameDay: Boolean(ac.isSameDay),
            matchesPreference: ac.matchedPreferences.length > 0,
            satisfiesAfter: Boolean(rec.payload.preferredAfter && ac.date >= rec.payload.preferredAfter),
            capacityLabel: ac.capacityLabel,
            capacityVerified: ac.capacityVerified,
            explanation: ac.matchedPreferences.join(', ') || agentEval.conflictVerification.summary,
          });
        }
      }

      const slotPool = Array.isArray(rec.payload.candidates) ? rec.payload.candidates : [];
      const planningPool = Array.isArray(rec.payload.planningCandidates) ? rec.payload.planningCandidates : [];
      for (const s of [...slotPool].sort((a, b) => (isSameDayCand(a) === isSameDayCand(b) ? 0 : isSameDayCand(a) ? 1 : -1))) {
        if (!s.eligible) continue;
        addCand({
          candidateKey: `slot:${s.slotId}`,
          kind: 'slot',
          date: s.date,
          dayName: s.dayOfWeek,
          startTime: s.startTime,
          endTime: s.endTime,
          groupLabel: s.groupLabel,
          teacherName: s.teacherName,
          lessonTitle: s.groupLabel,
          level: s.level,
          isSameDay: isSameDayCand(s),
          matchesPreference: Boolean(s.matchesPreference),
          satisfiesAfter: Boolean(s.satisfiesAfter),
          explanation: s.explanation || '',
        });
      }
      for (const l of [...planningPool].sort((a, b) => (isSameDayCand(a) === isSameDayCand(b) ? 0 : isSameDayCand(a) ? 1 : -1))) {
        if (!l.eligible) continue;
        addCand({
          candidateKey: `lesson:${l.lessonId}`,
          kind: 'lesson',
          date: l.date,
          dayName: l.dayName,
          startTime: l.startTime,
          endTime: l.endTime,
          groupLabel: formatGroupWithLevel(l.groupName, l.level || target.level) || l.groupName,
          teacherName: l.teacherName,
          lessonTitle: l.lessonTitle || '',
          level: l.level,
          isSameDay: isSameDayCand(l),
          matchesPreference: Boolean(l.matchesPreference),
          satisfiesAfter: Boolean(l.satisfiesAfter),
          capacityVerified: l.capacityVerified,
          conflictUnverified: l.conflictUnverified,
          explanation: l.explanation || '',
        });
      }

      const allCandidates = [...candidateMap.values()].sort((a, b) =>
        a.isSameDay === b.isSameDay ? 0 : a.isSameDay ? 1 : -1
      );

      const baseInput = buildAnalysisInput(target, session.shortCode);
      const missedLessonObj = rec.payload.missedLesson;
      const missedLessonDetails = missedLessonObj?.found
        ? `${missedLessonObj.dayName || ''} ${missedLessonObj.date || ''} ${missedLessonObj.startTime || ''} · ${missedLessonObj.teacherName || ''} · ${missedLessonObj.lessonTitle || ''}`.trim()
        : undefined;

      const model = getGeminiModel();
      let aiDecision;
      try {
        aiDecision = await treatRequestWithAI(
          {
            ...baseInput,
            resolvedGroups: rec.payload.groupMatch?.candidates || [],
            missedLessonFound: Boolean(missedLessonObj?.found),
            missedLessonDetails,
            extractedHardRequirements: agentEval.extractedConstraints.hardRequirements,
            extractedPreferences: agentEval.extractedConstraints.preferences,
            extractedAmbiguities: agentEval.extractedConstraints.ambiguityNotes,
            noSessionExplanation: rec.payload.noSessionExplanation || agentEval.rejectedSummary,
            language: lang,
          },
          allCandidates
        );
      } catch (aiErr: any) {
        const code = aiErr instanceof GeminiError ? aiErr.code : 'GEMINI_UNAVAILABLE';
        const status = code === 'GEMINI_NOT_CONFIGURED' ? 503 : 502;
        return res.status(status).json({
          error: code,
          message:
            aiErr instanceof GeminiError
              ? aiErr.message
              : lang === 'en'
                ? 'AI treatment unavailable right now.'
                : 'Traitement IA indisponible pour le moment.',
        });
      }

      const analysis: RequestAIAnalysis = {
        requestId: target.id,
        schoolSessionId: target.schoolSessionId,
        status: 'AVAILABLE',
        model,
        schemaVersion: AI_ANALYSIS_SCHEMA_VERSION,
        analyzedAt: new Date().toISOString(),
        sourceHash: computeRequestSourceHash(target),
        summary: aiDecision.summary,
        missingInformation: aiDecision.missingInformation,
        ambiguities: aiDecision.ambiguities,
        suggestedQuestions: aiDecision.suggestedQuestions,
        needsManualContact: aiDecision.decision === 'NEEDS_REVIEW' ? aiDecision.needsManualContact : false,
        contactReason: aiDecision.decision === 'NEEDS_REVIEW' ? aiDecision.contactReason : undefined,
        retryCount: target.aiAnalysis?.retryCount || 0,
      };

      const todayIso = getTodayInAlgiers();
      const performedBy = `${authUser.email || 'coordinateur'} (IA)`;

      if (aiDecision.decision === 'SCHEDULE' && aiDecision.chosenCandidateKey) {
        const commitOp = `${opId}-c`;
        const freshData = await getAppDataAsync(commitOp);
        const freshTarget = freshData.requests.find((r) => r.id === target.id);
        const freshSession = freshTarget
          ? freshData.schoolSessions.find((s) => s.id === freshTarget.schoolSessionId)
          : undefined;
        if (!freshTarget || !freshSession) {
          return res.status(404).json({ error: 'REQUEST_NOT_FOUND', message: 'Demande introuvable.' });
        }

        const key = aiDecision.chosenCandidateKey;
        if (key.startsWith('lesson:')) {
          const lessonId = key.slice('lesson:'.length);
          const check = validatePlanningConfirm(freshTarget, freshData.timetable, lessonId, freshSession, todayIso);
          if (check.ok && !check.duplicate) {
            const lesson = freshData.timetable.find((l) => l.id === check.lessonId)!;
            const prevSlotId = freshTarget.confirmedSlotId;
            const nextSlots = prevSlotId
              ? freshData.slots.map((s) => (s.id === prevSlotId ? { ...s, bookedCount: Math.max(0, s.bookedCount - 1) } : s))
              : freshData.slots;
            const updatedReq: MakeUpRequest = {
              ...freshTarget,
              status: 'APPROVED',
              sourceStatus: check.scheduledDate === todayIso ? 'planned_today' : 'planned_other_day',
              scheduledDate: check.scheduledDate,
              proposedSlotId: undefined,
              confirmedSlotId: undefined,
              confirmedLesson: {
                lessonId: lesson.id,
                date: lesson.date || check.scheduledDate || '',
                dayName: lesson.dayName,
                startTime: lesson.startTime,
                endTime: lesson.endTime,
                groupName: lesson.groupName,
                teacherName: lesson.teacherName,
                lessonTitle: lesson.lessonTitle || '',
              },
              availabilityStatus: 'BOOKING_APPROVED',
              aiAnalysis: analysis,
              auditLog: [
                {
                  id: `aud-${Date.now().toString(36)}`,
                  timestamp: new Date().toLocaleString(),
                  atISO: new Date().toISOString(),
                  action: 'TREATMENT_DECISION',
                  performedBy,
                  details: `Traité par IA (${check.scheduledDate}) — Planning ${lesson.groupName} ${lesson.date} ${lesson.startTime} (${lesson.teacherName}). ${aiDecision.reason}`.slice(0, 500),
                },
                ...freshTarget.auditLog,
              ],
            };
            const saved = await saveAppDataAsync(
              { requests: freshData.requests.map((r) => (r.id === freshTarget.id ? updatedReq : r)), slots: nextSlots },
              commitOp
            );
            const persistedReq = saved.requests.find((r) => r.id === freshTarget.id)!;
            console.log(`[ai:${opId}] treated ${freshTarget.id} -> lesson ${lesson.id} (${check.scheduledDate})`);
            return res.json({
              success: true,
              treated: true,
              action: 'SCHEDULE',
              reason: aiDecision.reason,
              selectedCandidate: {
                kind: 'lesson',
                id: lesson.id,
                label: `${lesson.dayName} ${lesson.date} · ${lesson.startTime}-${lesson.endTime} · ${lesson.groupName} (${lesson.teacherName})`,
                date: check.scheduledDate || lesson.date || '',
              },
              analysis,
              request: persistedReq,
              slots: saved.slots,
            });
          }
        } else if (key.startsWith('slot:')) {
          const slotId = key.slice('slot:'.length);
          const check = validateTreatmentConfirm(freshTarget, freshData.slots, 'scheduled', slotId, undefined, todayIso);
          if (check.ok && !check.duplicate) {
            const slot = freshData.slots.find((s) => s.id === check.slotId)!;
            const prevSlotId = freshTarget.confirmedSlotId;
            const nextSlots = freshData.slots.map((s) => {
              if (s.id === slot.id && s.id !== prevSlotId) return { ...s, bookedCount: s.bookedCount + 1 };
              if (prevSlotId && s.id === prevSlotId) return { ...s, bookedCount: Math.max(0, s.bookedCount - 1) };
              return s;
            });
            const updatedReq: MakeUpRequest = {
              ...freshTarget,
              status: 'APPROVED',
              sourceStatus: check.scheduledDate === todayIso ? 'planned_today' : 'planned_other_day',
              scheduledDate: check.scheduledDate,
              proposedSlotId: slot.id,
              confirmedSlotId: slot.id,
              confirmedLesson: undefined,
              availabilityStatus: 'BOOKING_APPROVED',
              aiAnalysis: analysis,
              auditLog: [
                {
                  id: `aud-${Date.now().toString(36)}`,
                  timestamp: new Date().toLocaleString(),
                  atISO: new Date().toISOString(),
                  action: 'TREATMENT_DECISION',
                  performedBy,
                  details: `Traité par IA (${check.scheduledDate}) — créneau ${slot.dayOfWeek} ${slot.date} ${slot.startTime} (${slot.teacherName}). ${aiDecision.reason}`.slice(0, 500),
                },
                ...freshTarget.auditLog,
              ],
            };
            const saved = await saveAppDataAsync(
              { requests: freshData.requests.map((r) => (r.id === freshTarget.id ? updatedReq : r)), slots: nextSlots },
              commitOp
            );
            const persistedReq = saved.requests.find((r) => r.id === freshTarget.id)!;
            console.log(`[ai:${opId}] treated ${freshTarget.id} -> slot ${slot.id} (${check.scheduledDate})`);
            return res.json({
              success: true,
              treated: true,
              action: 'SCHEDULE',
              reason: aiDecision.reason,
              selectedCandidate: {
                kind: 'slot',
                id: slot.id,
                label: `${slot.dayOfWeek} ${slot.date} · ${slot.startTime}-${slot.endTime} · ${slot.teacherName}`,
                date: check.scheduledDate || slot.date,
              },
              analysis,
              request: persistedReq,
              slots: saved.slots,
            });
          }
        }
      }

      // NEEDS_REVIEW or fallback when fresh validation declined the candidate:
      // save AI analysis without altering request status or fabricating a slot.
      const saved = await saveAppDataAsync(
        { requests: data.requests.map((r) => (r.id === target.id ? { ...r, aiAnalysis: analysis } : r)) },
        opId
      );
      const savedReq = saved.requests.find((r) => r.id === target.id)!;
      console.log(`[ai:${opId}] reviewed ${target.id} -> NEEDS_REVIEW`);
      return res.json({
        success: true,
        treated: false,
        action: 'NEEDS_REVIEW',
        reason: aiDecision.reason,
        analysis,
        request: savedReq,
        slots: saved.slots,
      });
    } catch (err: any) {
      console.error('[ai/treat-request] failed:', err?.message);
      return res.status(500).json({ error: 'AI_TREAT_FAILED', message: 'Échec du traitement IA de la demande.' });
    }
  });

  return router;
}
