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
  ORM_VOICE_AGENT_TOOL_DECLARATIONS,
} from './agentTools.ts';
import {
  AgentConversationMessage,
  AnalysisSourceInput,
  analyzeRequest,
  checkAIRateLimit,
  explainSchedulingOutcome,
  formatReplyForSpeech,
  getGeminiConfigState,
  getGeminiModel,
  GeminiError,
  GROUP_MATCH_CONFIRM_THRESHOLD,
  parseSearchQuery,
  runORMAgentTurn,
  suggestGroupMatch,
  summarizeWorkload,
  synthesizeVoiceSpeech,
  transcribeVoiceAudio,
  validateAgentAttachments,
  ValidatedAgentAttachment,
  ValidatedProposalInput,
} from './geminiService.ts';
import { AuthenticatedUser } from './auth.ts';
import { AppDataPayload, getAppDataAsync, saveAppDataAsync } from './dataStore.ts';
import { classifyDbError, sanitizeDbErrorMessage } from './dbConfig.ts';
import {
  getUserChatHistoryAsync,
  getUserChatHistoryVersionAsync,
  syncUserChatHistoryAsync,
} from './agentChatStore.ts';
import { apiRateLimit } from './rateLimit.ts';
import {
  createLiveVoiceEphemeralToken,
  executeLiveVoiceReadTool,
} from './liveVoiceService.ts';
import { treatBatchAutomatically, treatRequestAutomatically } from './aiTreatmentEngine.ts';
import { evaluateCandidateSlots, DEFAULT_SCHEDULING_CONFIG } from '../services/schedulingEngine.ts';
import {
  computeIntelligenceCounts,
  computeRequestSourceHash,
  needsAnalysis,
} from '../services/aiAnalysisUtils.ts';
import { distinctGroups, levelsCompatible, resolveGroupAgainstPlanning } from '../services/planningManage.ts';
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

  const historySyncLimit = apiRateLimit({ windowMs: 60 * 1000, max: 180, keyPrefix: 'ai-history' });

  /** GET /api/ai/status — readiness probe, never leaks the key. */
  router.get('/status', requireAuth, (_req, res) => {
    res.json({ ...getGeminiConfigState(), scope: 'request-analysis' });
  });

  /**
   * GET /api/ai/agent/history — Reads unified chat threads for the signed-in user
   * so PC and mobile share one consistent conversation archive.
   */
  router.get('/agent/history', requireAuth, async (req, res) => {
    const email = String((req as any).user?.email || '').trim();
    if (!email) {
      return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Utilisateur authentifié requis.' });
    }
    try {
      const ifNoneMatch =
        typeof req.headers['if-none-match'] === 'string'
          ? req.headers['if-none-match'].trim()
          : '';
      if (ifNoneMatch) {
        const version = await getUserChatHistoryVersionAsync(email);
        if (version) {
          const currentEtag = `"orm-chat-${version}"`;
          const tags = ifNoneMatch.split(',').map((t) => t.trim());
          if (tags.includes(currentEtag) || tags.includes(`W/${currentEtag}`) || tags.includes('*')) {
            res.setHeader('ETag', currentEtag);
            res.setHeader('Cache-Control', 'no-cache');
            return res.status(304).end();
          }
        }
      }
      const history = await getUserChatHistoryAsync(email);
      res.setHeader('ETag', `"orm-chat-${history.updatedAt}"`);
      res.setHeader('Cache-Control', 'no-cache');
      return res.json({
        success: true,
        conversations: history.conversations,
        activeConversationId: history.activeConversationId,
        deletedIds: history.deletedConversations.map((d) => d.id),
        updatedAt: history.updatedAt,
      });
    } catch (err: any) {
      const classified = classifyDbError(err);
      console.error('[ai/agent/history] GET failed:', sanitizeDbErrorMessage(err));
      const status =
        classified.httpStatus === 400 || classified.httpStatus === 413 || classified.isOutage
          ? classified.httpStatus
          : 500;
      return res.status(status).json({
        error:
          status === 503
            ? classified.code
            : status === 400 || status === 413
              ? classified.code
              : 'HISTORY_READ_FAILED',
        retryable: classified.retryable,
        message:
          status === 503
            ? classified.message
            : status === 400
              ? classified.message
              : 'Impossible de charger l’historique de conversation.',
      });
    }
  });

  /**
   * PUT /api/ai/agent/history — Merges & persists unified chat threads for the
   * signed-in user across PC and mobile without splitting by viewport/device.
   */
  router.put('/agent/history', requireAuth, historySyncLimit, async (req, res) => {
    const email = String((req as any).user?.email || '').trim();
    if (!email) {
      return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Utilisateur authentifié requis.' });
    }
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({ error: 'INVALID_PAYLOAD', message: 'Corps de requête invalide.' });
    }
    if (body.conversations !== undefined && (!Array.isArray(body.conversations) || body.conversations.length > 100)) {
      return res.status(400).json({ error: 'INVALID_CONVERSATIONS', message: 'Liste de conversations invalide.' });
    }
    if (
      body.deletedIds !== undefined &&
      (!Array.isArray(body.deletedIds) ||
        body.deletedIds.length > 100 ||
        body.deletedIds.some((id: unknown) => typeof id !== 'string'))
    ) {
      return res.status(400).json({ error: 'INVALID_DELETED_IDS', message: 'Identifiants supprimés invalides.' });
    }
    if (
      body.activeConversationId !== undefined &&
      body.activeConversationId !== null &&
      (typeof body.activeConversationId !== 'string' || body.activeConversationId.length > 128)
    ) {
      return res.status(400).json({ error: 'INVALID_ACTIVE_ID', message: 'Identifiant actif invalide.' });
    }
    try {
      const saved = await syncUserChatHistoryAsync(email, {
        conversations: body.conversations,
        activeConversationId: body.activeConversationId,
        deletedIds: body.deletedIds,
      });
      res.setHeader('ETag', `"orm-chat-${saved.updatedAt}"`);
      res.setHeader('Cache-Control', 'no-cache');
      return res.json({
        success: true,
        conversations: saved.conversations,
        activeConversationId: saved.activeConversationId,
        deletedIds: saved.deletedConversations.map((d) => d.id),
        updatedAt: saved.updatedAt,
      });
    } catch (err: any) {
      const classified = classifyDbError(err);
      console.error('[ai/agent/history] PUT failed:', sanitizeDbErrorMessage(err));
      const status =
        classified.httpStatus === 400 || classified.httpStatus === 413 || classified.isOutage
          ? classified.httpStatus
          : 500;
      return res.status(status).json({
        error:
          status === 503
            ? classified.code
            : status === 400 || status === 413
              ? classified.code
              : 'HISTORY_WRITE_FAILED',
        retryable: classified.retryable,
        message:
          status === 503
            ? classified.message
            : status === 413
              ? 'Historique de conversation trop volumineux.'
              : status === 400
                ? classified.message
                : 'Impossible d’enregistrer l’historique de conversation.',
      });
    }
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
          opId,
          { baseData: data }
        );
        const saved = updated.requests.find((r) => r.id === target.id)!;
        console.log(`[ai:${opId}] analyzed ${target.id} with ${model}`);
        return res.json({ success: true, cached: false, analysis, request: saved });
      } catch (aiErr: any) {
        const code = aiErr instanceof GeminiError ? aiErr.code : 'GEMINI_UNAVAILABLE';
        const failure = failedAnalysis(target, model, code, code === 'GEMINI_NOT_CONFIGURED');
        await saveAppDataAsync(
          { requests: data.requests.map((r) => (r.id === target.id ? { ...r, aiAnalysis: failure } : r)) },
          opId,
          { baseData: data }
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
      const analysisUpdates = new Map<string, RequestAIAnalysis>();
      // Sequential: protects quota, avoids duplicate-call stampedes, commits once at end.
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
          analysisUpdates.set(target.id, analysis);
          results.push({ requestId: target.id, ok: true });
        } catch (aiErr: any) {
          const code = aiErr instanceof GeminiError ? aiErr.code : 'GEMINI_UNAVAILABLE';
          analysisUpdates.set(
            target.id,
            failedAnalysis(target, model, code, code === 'GEMINI_NOT_CONFIGURED')
          );
          results.push({ requestId: target.id, ok: false, error: code });
          // Stop the batch on config/auth failures — retrying is pointless.
          if (code === 'GEMINI_NOT_CONFIGURED' || code === 'GEMINI_AUTH_FAILED' || code === 'GEMINI_QUOTA_EXHAUSTED') break;
        }
      }
      let finalRequests = data.requests;
      if (analysisUpdates.size > 0) {
        const current = await getAppDataAsync(`${opId}:commit`);
        const saved = await saveAppDataAsync(
          {
            requests: current.requests.map((r) => {
              const nextAnalysis = analysisUpdates.get(r.id);
              return nextAnalysis ? { ...r, aiAnalysis: nextAnalysis } : r;
            }),
          },
          `${opId}:commit`,
          { baseData: current }
        );
        finalRequests = saved.requests;
      }
      console.log(`[ai:${opId}] batch done: ${results.filter((r) => r.ok).length}/${results.length} ok`);
      return res.json({ success: true, results, requests: finalRequests });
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
      const persist = async (
        suggestion: NonNullable<MakeUpRequest['groupMatchSuggestion']>,
        reRead: boolean
      ) => {
        const current = reRead ? await getAppDataAsync(`${opId}:save`) : data;
        const merged = current.requests.map((r) =>
          r.id === target.id ? { ...r, groupMatchSuggestion: suggestion } : r
        );
        await saveAppDataAsync({ requests: merged }, `${opId}:save`, { baseData: current });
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
        const saved = await persist(suggestion, false);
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
        const saved = await persist(suggestion, true);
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
    let turnDataPromise: Promise<AppDataPayload> | null = null;
    const getTurnData = () => (turnDataPromise ??= getAppDataAsync(`ag-turn-${Date.now().toString(36)}`));
    let activeSessionCode: string | undefined;
    if (requestedSessionId) {
      try {
        const snap = await getTurnData();
        activeSessionCode = snap.schoolSessions.find((s) => s.id === requestedSessionId)?.shortCode || undefined;
      } catch {
        turnDataPromise = null;
      }
    }
    const ctx: AgentToolContext = {
      user: authUser,
      activeSessionId: requestedSessionId,
      activeSessionCode,
      language: lang,
      artifacts,
      getTurnData,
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
      const rawMsg = err instanceof GeminiError ? err.message : '';
      const safeMsg =
        rawMsg && !/gemini|generativelanguage|googleapis|_api_key/i.test(rawMsg)
          ? rawMsg
          : 'Transcription vocale indisponible pour le moment.';
      return res.status(status).json({
        error: code,
        message: safeMsg,
      });
    }
  });

  /**
   * POST /api/ai/agent/tts — Server-side speech synthesis via v1beta Interactions API.
   */
  router.post('/agent/tts', requireAuth, async (req, res) => {
    const userKey = String((req as any).user?.email || (req as any).ip || 'ai');
    const rl = checkAIRateLimit(`tts:${userKey}`);
    if (!rl.allowed) {
      return res.status(429).json({
        error: 'AI_RATE_LIMITED',
        message: 'Trop de requêtes audio. Réessayez dans un instant.',
      });
    }
    const { text, language, voiceName } = req.body || {};
    if (typeof text !== 'string' || !text.trim()) {
      return res.status(400).json({ error: 'MISSING_TEXT', message: 'Texte requis pour la synthèse vocale.' });
    }
    try {
      const out = await synthesizeVoiceSpeech(text, {
        language: language === 'en' ? 'en' : 'fr',
        voiceName:
          voiceName === 'Puck' || voiceName === 'Charon' || voiceName === 'Kore' || voiceName === 'Fenrir' || voiceName === 'Zephyr'
            ? voiceName
            : 'Kore',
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
      console.warn(`[ai/agent/tts] failed (${code}):`, err?.message || 'unknown');
      const rawMsg = err instanceof GeminiError ? err.message : '';
      const safeMsg =
        rawMsg && !/gemini|generativelanguage|googleapis|_api_key/i.test(rawMsg)
          ? rawMsg
          : 'Synthèse vocale indisponible.';
      return res.status(status).json({
        error: code,
        message: safeMsg,
      });
    }
  });

  /**
   * POST /api/ai/agent/voice-turn — Atomic end-to-end voice turn:
   * 1) Transcribe captured user audio (gemini-3.5-transcribe) or accept transcript text
   * 2) Execute full grounded ORM AI turn (runORMAgentTurn + ORM tools + conversation history)
   * 3) Format concise spoken text and synthesize WAV audio (gemini-3.8-flash-lite-tts v1beta)
   */
  router.post('/agent/voice-turn', requireAuth, async (req, res) => {
    const authUser = ((req as any).user || { email: 'admin@odak.local', name: 'Admin', role: 'Administrateur' }) as AuthenticatedUser;
    const userKey = String(authUser.email || (req as any).ip || 'ai');
    const rl = checkAIRateLimit(`voiceturn:${userKey}`);
    if (!rl.allowed) {
      return res.status(429).json({
        error: 'AI_RATE_LIMITED',
        message: 'Trop de requêtes vocales. Réessayez dans un instant.',
      });
    }

    const { audioBase64, mimeType, transcript: rawTranscript, history, activeSessionId, language } = req.body || {};
    const lang: 'fr' | 'en' = language === 'en' ? 'en' : 'fr';

    const hasAudio = typeof audioBase64 === 'string' && audioBase64.trim().length > 0;
    const hasText = typeof rawTranscript === 'string' && rawTranscript.trim().length > 0;
    if (!hasAudio && !hasText) {
      return res.status(400).json({
        error: 'MISSING_AUDIO',
        message: lang === 'en' ? 'Audio recording is required.' : 'Enregistrement audio requis.',
      });
    }

    const abortController = new AbortController();
    let finished = false;
    res.on('close', () => {
      if (!finished && !res.writableEnded) {
        abortController.abort();
      }
    });

    try {
      let userTranscript = hasText ? rawTranscript.trim() : '';
      let transcribeModel = 'text-input';

      if (!userTranscript && hasAudio) {
        try {
          const tx = await transcribeVoiceAudio(audioBase64, String(mimeType || 'audio/webm'), {
            language: lang,
          });
          userTranscript = tx.transcript.trim();
          transcribeModel = tx.model;
        } catch (txErr: any) {
          if (
            txErr instanceof GeminiError &&
            txErr.code === 'GEMINI_BAD_RESPONSE' &&
            txErr.message.includes('Aucune parole')
          ) {
            finished = true;
            return res.json({
              success: true,
              noSpeech: true,
              transcript: '',
              replyText: '',
              speechText: '',
              audioBase64: null,
              audioMimeType: null,
              toolSteps: [],
              artifacts: {},
            });
          }
          throw txErr;
        }
      }

      if (!userTranscript) {
        finished = true;
        return res.json({
          success: true,
          noSpeech: true,
          transcript: '',
          replyText: '',
          speechText: '',
          audioBase64: null,
          audioMimeType: null,
          toolSteps: [],
          artifacts: {},
        });
      }

      const cleanHistory: AgentConversationMessage[] = Array.isArray(history)
        ? history
            .filter(
              (h: unknown): h is AgentConversationMessage =>
                Boolean(h && typeof h === 'object' && ((h as any).role === 'user' || (h as any).role === 'assistant') && typeof (h as any).text === 'string')
            )
            .slice(-14)
        : [];

      const artifacts: AgentArtifacts = {};
      const requestedSessionId =
        typeof activeSessionId === 'string' && activeSessionId.trim() ? activeSessionId.trim() : undefined;
      let turnDataPromise: Promise<AppDataPayload> | null = null;
      const getTurnData = () => (turnDataPromise ??= getAppDataAsync(`agv-turn-${Date.now().toString(36)}`));
      let activeSessionCode: string | undefined;
      if (requestedSessionId) {
        try {
          const snap = await getTurnData();
          activeSessionCode = snap.schoolSessions.find((s) => s.id === requestedSessionId)?.shortCode || undefined;
        } catch {
          turnDataPromise = null;
        }
      }

      const ctx: AgentToolContext = {
        user: authUser,
        activeSessionId: requestedSessionId,
        activeSessionCode,
        language: lang,
        voiceMode: true,
        artifacts,
        getTurnData,
        onDataMutated: (freshData) => {
          turnDataPromise = Promise.resolve(freshData);
        },
      };

      const agentRes = await runORMAgentTurn({
        message: userTranscript,
        history: cleanHistory,
        toolContext: ctx,
        todayAlgiers: getTodayInAlgiers(),
        tools: [{ functionDeclarations: ORM_VOICE_AGENT_TOOL_DECLARATIONS }],
        executeTool: (name, args, c) => executeAgentTool(name, args, c),
        signal: abortController.signal,
        voiceMode: true,
      });

      if (abortController.signal.aborted) {
        finished = true;
        return;
      }

      const replyText = agentRes.text || '';
      let speechText = formatReplyForSpeech(replyText);
      let ttsAudioBase64: string | null = null;
      let ttsMimeType: string | null = null;
      let ttsModel: string | null = null;
      let ttsWarning: string | undefined;

      if (speechText) {
        try {
          const ttsOut = await synthesizeVoiceSpeech(replyText, {
            language: lang,
            voiceName: 'Kore',
          });
          ttsAudioBase64 = ttsOut.audioBase64;
          ttsMimeType = ttsOut.mimeType;
          speechText = ttsOut.speechText;
          ttsModel = ttsOut.model;
        } catch (ttsErr: any) {
          ttsWarning =
            ttsErr instanceof GeminiError
              ? ttsErr.message
              : lang === 'en'
              ? 'Voice audio playback unavailable.'
              : 'Synthèse audio indisponible pour ce tour.';
          console.warn('[ai/agent/voice-turn] TTS warning (text still returned):', ttsWarning);
        }
      }

      finished = true;
      return res.json({
        success: true,
        noSpeech: false,
        transcript: userTranscript,
        transcribeModel,
        replyText,
        speechText,
        audioBase64: ttsAudioBase64,
        audioMimeType: ttsMimeType,
        ttsModel,
        ttsWarning,
        model: agentRes.model,
        toolSteps: agentRes.toolSteps,
        artifacts: agentRes.artifacts,
        updatedLesson: agentRes.artifacts?.updatedLesson,
        updatedLessons: agentRes.artifacts?.updatedLessons,
        appliedMutations: agentRes.artifacts?.appliedMutations,
      });
    } catch (err: any) {
      finished = true;
      if (err?.name === 'AbortError' || abortController.signal.aborted) {
        if (!res.writableEnded) res.end();
        return;
      }
      const code = err instanceof GeminiError ? err.code : 'VOICE_TURN_FAILED';
      const status =
        code === 'GEMINI_NOT_CONFIGURED'
          ? 503
          : code === 'GEMINI_RATE_LIMITED' || code === 'GEMINI_QUOTA_EXHAUSTED'
          ? 429
          : code === 'GEMINI_BAD_RESPONSE'
          ? 400
          : 502;
      console.warn(`[ai/agent/voice-turn] failed (${code}):`, err?.message || 'unknown');
      const rawMsg = err instanceof GeminiError ? err.message : '';
      const safeMsg =
        rawMsg && !/gemini|generativelanguage|googleapis|_api_key/i.test(rawMsg)
          ? rawMsg
          : lang === 'en'
          ? 'Voice turn processing failed. Please try again.'
          : 'Le traitement vocal a échoué. Réessayez.';
      return res.status(status).json({
        error: code,
        message: safeMsg,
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
            ? 'Voice call unavailable: AI service is not configured on the server.'
            : 'Appel vocal indisponible : service IA non configuré côté serveur.'
          : code === 'GEMINI_AUTH_FAILED'
          ? lang === 'en'
            ? 'Voice assistant authentication failed. Check server API configuration.'
            : 'Authentification vocale refusée par le service IA. Vérifiez la configuration serveur.'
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
   * POST /api/ai/treat-request — Directly executes automatic multi-lesson AI
   * treatment (1, 2, 3, 6, or N missed lessons), persisting validated
   * replacement sessions per lesson with exclusive locking and retry support.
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
      const outcome = await treatRequestAutomatically(requestId, {
        language: lang,
        performedBy: `${authUser.email || 'coordinateur'} (IA)`,
      });

      if (outcome.error === 'REQUEST_NOT_FOUND') {
        return res.status(404).json({ error: outcome.error, message: outcome.reason });
      }
      if (outcome.error === 'SESSION_MISMATCH') {
        return res.status(422).json({ error: outcome.error, message: outcome.reason });
      }

      return res.json({
        ...outcome,
        message: outcome.reason,
      });
    } catch (err: any) {
      console.error('[ai/treat-request] failed:', err?.message);
      return res.status(500).json({ error: 'AI_TREAT_FAILED', message: 'Échec du traitement IA de la demande.' });
    }
  });

  /**
   * POST /api/ai/treat-batch — Executes automatic multi-lesson AI treatment
   * sequentially across multiple selected/pending requests, preventing double-booking
   * across requests and returning a full treatment report.
   */
  router.post('/treat-batch', requireAuth, async (req, res) => {
    const authUser = ((req as any).user || { email: 'coordinateur', name: 'Admin', role: 'Administrateur' }) as AuthenticatedUser;
    const userKey = String(authUser.email || (req as any).ip || 'ai');
    const rl = checkAIRateLimit(`treatbatch:${userKey}`);
    if (!rl.allowed) {
      return res.status(429).json({
        error: 'AI_RATE_LIMITED',
        message: 'Trop de requêtes IA. Réessayez dans un instant.',
      });
    }

    const { requestIds, sessionId, language } = req.body || {};
    const lang: 'fr' | 'en' = language === 'en' ? 'en' : 'fr';

    try {
      let targetIds: string[] = [];
      if (Array.isArray(requestIds) && requestIds.length > 0) {
        const seen = new Set<string>();
        targetIds = requestIds
          .filter((x: unknown): x is string => typeof x === 'string' && x.trim().length > 0)
          .filter((id) => {
            if (seen.has(id)) return false;
            seen.add(id);
            return true;
          })
          .slice(0, 50);
      } else {
        const data = await getAppDataAsync(`aitb-${Date.now().toString(36)}`);
        targetIds = data.requests
          .filter((r) => !sessionId || r.schoolSessionId === sessionId)
          .filter((r) => {
            const fullyDone =
              r.aiTreatmentState?.status === 'TREATED' ||
              r.status === 'CANCELLED' ||
              r.status === 'COMPLETED' ||
              ((r.status === 'APPROVED' || r.status === 'CONFIRMED') &&
                !(r.unresolvedLessons && r.unresolvedLessons.length > 0) &&
                Boolean(r.confirmedSlotId || r.confirmedLesson || (r.confirmedLessons && r.confirmedLessons.length > 0)));
            return !fullyDone;
          })
          .slice(0, 50)
          .map((r) => r.id);
      }

      if (targetIds.length === 0) {
        return res.json({
          success: true,
          requestsProcessed: 0,
          requestsFullyTreated: 0,
          requestsPartiallyTreated: 0,
          requestsFailed: 0,
          requestsSkippedAlreadyTreated: 0,
          totalLessonsAssigned: 0,
          totalLessonsUnresolved: 0,
          results: [],
          requests: [],
          slots: [],
        });
      }

      const report = await treatBatchAutomatically(targetIds, {
        language: lang,
        performedBy: `${authUser.email || 'coordinateur'} (IA)`,
      });
      return res.json({
        ...report,
        ok: true,
      });
    } catch (err: any) {
      console.error('[ai/treat-batch] failed:', err?.message);
      return res.status(500).json({ error: 'AI_TREAT_BATCH_FAILED', message: 'Échec du traitement IA par lot.' });
    }
  });

  return router;
}
