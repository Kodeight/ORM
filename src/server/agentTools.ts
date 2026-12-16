/**
 * @file agentTools.ts
 * Explicit, allowlisted server-side tool registry for ORM's Gemini AI Agent.
 *
 * Security & DB Integrity Contract:
 * - Zero raw SQL, zero direct ORM schema/migration calls, zero delete/drop/reset tools.
 * - Read & analysis tools execute immediately against real persistent records via
 *   existing domain helpers.
 * - State-modifying tools NEVER auto-commit inside a model turn: they validate inputs
 *   & conflicts, create a user-scoped, single-use confirmation action with a preview,
 *   and only execute upon explicit user confirmation via `executePendingAgentAction`,
 *   which revalidates live records immediately prior to saving.
 */

import { Type, type FunctionDeclaration } from '@google/genai';
import { AppDataPayload, getAppDataAsync, saveAppDataAsync } from './dataStore.ts';
import { AuthenticatedUser } from './auth.ts';
import { getTodayInAlgiers } from '../services/sessionService.ts';
import { extractMentionedDates } from '../services/dateText.ts';
import {
  applyLessonUpdateToState,
  categorizeRequest,
  distinctGroups,
  distinctTeachers,
  filterPlanningLessons,
  formatGroupWithLevel,
  isAwaitingTreatment,
  LessonUpdateError,
  levelsCompatible,
  normalizeGroupName,
  parseGroupCode,
  parseLessonQuery,
  resolveGroupAgainstPlanning,
  stripSessionLabel,
  textMatchesLessonSpecifier,
} from '../services/planningManage.ts';
import { computeIntelligenceCounts } from '../services/aiAnalysisUtils.ts';
import {
  baseLevel,
  lessonIdentitiesMatch,
  lessonIdentity,
  rangesOverlap,
  validatePlanningConfirm,
  validateTreatmentConfirm,
} from './treatmentRoutes.ts';
import {
  AgentMakeupProposal,
  analyzeMakeupRequestsBatch,
  BulkMakeupProposalReport,
  evaluateMakeupRequestForAgent,
} from './makeupAgentMatching.ts';
import { resolveManualSyncTargets, stampSyncStatus, syncSessionFromSheet } from './sheetsSync.ts';
import { MakeUpRequest, MakeUpSlot, TimetableSlot } from '../types/index.ts';

if (typeof window !== 'undefined') {
  throw new Error('FATAL: src/server/agentTools.ts is server-only.');
}

// ---------------------------------------------------------------------------
// Public Agent Artifacts & Pending Confirmation Contracts
// ---------------------------------------------------------------------------

export type PendingActionKind =
  | 'ASSIGN_MAKEUPS'
  | 'PLANNING_LESSON_UPDATE'
  | 'SYNC_SHEETS';

export interface PendingConfirmationSummary {
  confirmationToken: string;
  kind: PendingActionKind;
  title: string;
  description: string;
  warnings: string[];
  items: Array<{
    id: string;
    label: string;
    detail: string;
  }>;
  expiresAt: string;
}

export interface AgentArtifacts {
  proposals?: AgentMakeupProposal[];
  bulkSummary?: BulkMakeupProposalReport['counts'];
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
  pendingConfirmations?: PendingConfirmationSummary[];
  updatedLesson?: TimetableSlot;
  updatedLessons?: TimetableSlot[];
  appliedMutations?: Array<{
    kind: 'PLANNING_LESSON_UPDATE' | 'ASSIGN_MAKEUPS';
    message: string;
    lessonId?: string;
    requestIds?: string[];
  }>;
}

export interface AgentToolContext {
  user: AuthenticatedUser;
  activeSessionId?: string;
  activeSessionCode?: string;
  language: 'fr' | 'en';
  referenceDate?: Date;
  voiceMode?: boolean;
  /** Mutable bag populated with structured artifacts for the UI response. */
  artifacts: AgentArtifacts;
  /** Optional per-turn memoized read loader to eliminate repeated reads across multi-tool turns. */
  getTurnData?: () => Promise<AppDataPayload>;
  /** Optional store override for tests or injected persistence adapters. */
  store?: {
    get: (opId: string) => Promise<AppDataPayload>;
    save: (patch: Partial<AppDataPayload>, opId: string) => Promise<AppDataPayload>;
  };
  /** Called immediately after a direct mutation commits so same-turn reads observe fresh state. */
  onDataMutated?: (freshData: AppDataPayload) => void;
}

export interface ToolExecutionResult {
  ok: boolean;
  data?: unknown;
  error?: string;
  summary: string;
}

// ---------------------------------------------------------------------------
// In-Memory User-Scoped Pending Confirmation Store (single-use + TTL)
// ---------------------------------------------------------------------------

interface StoredPendingAction {
  token: string;
  userEmail: string;
  kind: PendingActionKind;
  status: 'PENDING' | 'EXECUTING' | 'EXECUTED' | 'CANCELLED';
  createdAtMs: number;
  expiresAtMs: number;
  summary: PendingConfirmationSummary;
  payload:
    | {
        kind: 'ASSIGN_MAKEUPS';
        items: Array<{
          requestId: string;
          decision: 'scheduled' | 'rejected';
          lessonId?: string;
          slotId?: string;
          scheduledDate?: string;
        }>;
      }
    | {
        kind: 'PLANNING_LESSON_UPDATE';
        lessonId: string;
        schoolSessionId: string;
        baseUpdatedAt?: string;
        patch: Record<string, string>;
      }
    | {
        kind: 'SYNC_SHEETS';
        sessionIds: string[];
      };
}

const PENDING_ACTION_TTL_MS = 15 * 60 * 1000;
const pendingActions = new Map<string, StoredPendingAction>();

function pruneExpiredPendingActions() {
  const now = Date.now();
  for (const [k, v] of pendingActions.entries()) {
    if (v.expiresAtMs <= now || (v.status !== 'PENDING' && now - v.createdAtMs > PENDING_ACTION_TTL_MS)) {
      pendingActions.delete(k);
    }
  }
}

function registerPendingAction(
  userEmail: string,
  kind: PendingActionKind,
  title: string,
  description: string,
  warnings: string[],
  items: Array<{ id: string; label: string; detail: string }>,
  payload: StoredPendingAction['payload']
): PendingConfirmationSummary {
  pruneExpiredPendingActions();
  const now = Date.now();
  const token = `act-${now.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const expiresAtMs = now + PENDING_ACTION_TTL_MS;
  const summary: PendingConfirmationSummary = {
    confirmationToken: token,
    kind,
    title,
    description,
    warnings,
    items,
    expiresAt: new Date(expiresAtMs).toISOString(),
  };
  pendingActions.set(token, {
    token,
    userEmail: userEmail.toLowerCase(),
    kind,
    status: 'PENDING',
    createdAtMs: now,
    expiresAtMs,
    summary,
    payload,
  });
  return summary;
}

export function resetPendingAgentActionsForTests(): void {
  pendingActions.clear();
}

export function getPendingActionForTests(token: string) {
  return pendingActions.get(token) || null;
}

// ---------------------------------------------------------------------------
// Gemini FunctionDeclarations (allowlisted tools only)
// ---------------------------------------------------------------------------

export const ORM_AGENT_TOOL_DECLARATIONS: FunctionDeclaration[] = [
  {
    name: 'get_workspace_overview',
    description:
      'Get real counts, status breakdown, level distribution, teacher count, and active session info from the ORM database. Always call this before stating numbers or analytics.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        sessionId: { type: Type.STRING, description: 'Optional schoolSessionId. Defaults to active session.' },
      },
    },
  },
  {
    name: 'list_sessions',
    description:
      'List all school sessions in ORM with codes, dates, statuses, and spreadsheet sync status.',
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
  {
    name: 'search_planning',
    description:
      'Search real planning/timetable lessons strictly scoped by session, level (A1/A2/B1/B2), group, teacher, dates array, date range, weekday, or keywords.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        sessionId: { type: Type.STRING, description: 'School session ID (optional, defaults to active session).' },
        level: { type: Type.STRING, description: 'Level filter such as A1, A2, B1, B2.' },
        group: { type: Type.STRING, description: 'Exact or partial group name.' },
        teacher: { type: Type.STRING, description: 'Teacher name filter.' },
        dates: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: 'Optional list of dates (YYYY-MM-DD or French dates like "3 decembre") to fetch in one batch.',
        },
        dateFrom: { type: Type.STRING, description: 'Start date ISO YYYY-MM-DD.' },
        dateTo: { type: Type.STRING, description: 'End date ISO YYYY-MM-DD.' },
        weekday: { type: Type.STRING, description: 'French or English weekday name (e.g. Lundi, Monday).' },
        query: { type: Type.STRING, description: 'Keywords or exact lesson identifier (e.g., "Lektion 6", "Kapitel 2", teacher, group, time).' },
        searchMode: {
          type: Type.STRING,
          description: 'Optional: "exact" (default when searching for a specific lesson like "Lektion 6" — returns strictly exact matches and never substitutes nearby lessons) or "similar" (ONLY when user explicitly asks for similar/related/nearby lessons).',
        },
        limit: { type: Type.NUMBER, description: 'Max lessons to return (default 25, max 80).' },
      },
    },
  },
  {
    name: 'find_makeup_slots_for_dates',
    description:
      'FAST BATCHED TOOL: Find valid makeup sessions for a student group/level across ONE OR MULTIPLE missed dates or lesson titles in a SINGLE call. Scopes strictly to the active session and compatible level, identifies the missed lesson on each date, finds matching future same-level Planning lessons & MakeUpSlots, and checks own-group + teacher schedule conflicts.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        sessionId: { type: Type.STRING, description: 'School session ID (defaults to active session).' },
        groupName: { type: Type.STRING, description: 'Student regular group name (e.g., B1D, B1D decembre, A1A-DEC26).' },
        level: { type: Type.STRING, description: 'Student level (e.g., B1, A2, A1.1) — inferred from groupName if omitted.' },
        missedDates: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: 'List of missed dates in one batch (e.g. ["3 decembre", "7 decembre", "2026-12-19"] or ["3", "7", "19"]).',
        },
        missedLessonTitles: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: 'Optional list of missed lesson titles/numbers when dates are omitted or ambiguous.',
        },
      },
    },
  },
  {
    name: 'check_schedule_conflicts',
    description:
      'Check if a group already has a lesson on a given date OR if a teacher already teaches an overlapping lesson on that date/time.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        sessionId: { type: Type.STRING },
        date: { type: Type.STRING, description: 'Target ISO date YYYY-MM-DD.' },
        startTime: { type: Type.STRING, description: 'Start time HH:MM (optional for full-day group check).' },
        endTime: { type: Type.STRING, description: 'End time HH:MM.' },
        groupName: { type: Type.STRING, description: 'Student or target group name to check.' },
        teacherName: { type: Type.STRING, description: 'Teacher name to check for double-booking.' },
      },
      required: ['date'],
    },
  },
  {
    name: 'search_requests',
    description:
      'Search makeup requests in ORM by student name, ID, level, group, status, or untreated state. Returns real stored fields including verbatim Date du cours manqué (`missedDateRaw`).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        sessionId: { type: Type.STRING },
        query: { type: Type.STRING, description: 'Search text across student name, ID, group, lesson, or message.' },
        level: { type: Type.STRING },
        status: { type: Type.STRING },
        onlyUntreated: { type: Type.BOOLEAN, description: 'True to return only untreated/pending requests.' },
        limit: { type: Type.NUMBER, description: 'Max results (default 20, max 50).' },
      },
    },
  },
  {
    name: 'search_students',
    description: 'Search students across the student directory and requests.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        sessionId: { type: Type.STRING },
        query: { type: Type.STRING },
        level: { type: Type.STRING },
        limit: { type: Type.NUMBER },
      },
    },
  },
  {
    name: 'analyze_makeup_requests',
    description:
      'Run the full intelligent makeup-matching engine strictly scoped by session, optional level, group, dates, or request IDs. Parses student messages (`missedDateRaw` + `reason`) for dates, hard constraints, and preferences, checks Planning and MakeUpSlot candidates, enforces original-group same-date conflict & teacher conflict rules, and returns compact proposals with rejection reasons.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        sessionId: { type: Type.STRING },
        level: { type: Type.STRING, description: 'Optional level filter (e.g. A1, A2, B1, B1D, B2) applied before evaluation.' },
        group: { type: Type.STRING, description: 'Optional student group filter applied before evaluation.' },
        dates: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: 'Optional missed dates (YYYY-MM-DD or French dates) to narrow requests before evaluation.',
        },
        requestIds: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: 'Optional list of specific request IDs to analyze.',
        },
        onlyUntreated: { type: Type.BOOLEAN, description: 'Analyze untreated requests when requestIds omitted (default true).' },
        limit: { type: Type.NUMBER, description: 'Max requests to evaluate in bulk (default 15, max 50).' },
      },
    },
  },
  {
    name: 'get_sync_status',
    description: 'Check Google Sheets automatic/manual sync status and recent sync runs per session.',
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
  {
    name: 'propose_makeup_assignments',
    description:
      'Prepare a confirmation proposal to assign validated makeup sessions (or reject requests) for one or more students. NEVER modifies the database immediately — generates a confirmation card requiring explicit user confirmation.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        items: {
          type: Type.ARRAY,
          description: 'Up to 50 validated assignment items.',
          items: {
            type: Type.OBJECT,
            properties: {
              requestId: { type: Type.STRING },
              decision: { type: Type.STRING, description: 'scheduled or rejected (default scheduled).' },
              lessonId: { type: Type.STRING, description: 'Real Planning lesson ID when assigning a planning lesson.' },
              slotId: { type: Type.STRING, description: 'Real MakeUpSlot ID when assigning a dedicated slot.' },
              scheduledDate: { type: Type.STRING, description: 'ISO YYYY-MM-DD date.' },
            },
            required: ['requestId'],
          },
        },
      },
      required: ['items'],
    },
  },
  {
    name: 'propose_planning_lesson_update',
    description:
      'Prepare a confirmation proposal to modify an existing Planning lesson (date, startTime, endTime, teacherName, lessonTitle, or category). Validates conflicts first and requires explicit user confirmation before writing.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        lessonId: { type: Type.STRING, description: 'ID of the existing TimetableSlot lesson.' },
        schoolSessionId: { type: Type.STRING },
        date: { type: Type.STRING, description: 'New YYYY-MM-DD date (optional).' },
        startTime: { type: Type.STRING, description: 'New HH:MM start time (optional).' },
        endTime: { type: Type.STRING, description: 'New HH:MM end time (optional).' },
        teacherName: { type: Type.STRING, description: 'New teacher name (optional).' },
        lessonTitle: { type: Type.STRING, description: 'New lesson title (optional).' },
        category: { type: Type.STRING, description: 'New category (optional).' },
      },
      required: ['lessonId'],
    },
  },
  {
    name: 'propose_sheets_sync',
    description:
      'Prepare a confirmation proposal to trigger a read-only Google Sheets sync for a configured school session. Requires explicit user confirmation before connecting to Google Sheets.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        schoolSessionId: { type: Type.STRING, description: 'Session ID to sync (defaults to active session).' },
      },
    },
  },
];

export const UPDATE_PLANNING_LESSON_DECLARATION: FunctionDeclaration = {
  name: 'update_planning_lesson',
  description:
    'VOICE OPERATIONAL TOOL: Directly update and persist an existing Planning lesson (date YYYY-MM-DD, startTime 24h HH:MM, endTime 24h HH:MM, teacherName, lessonTitle, or category). Always call search_planning first to obtain the exact lessonId and schoolSessionId, then call update_planning_lesson to commit the change immediately.',
  parameters: {
    type: Type.OBJECT,
    properties: {
      lessonId: { type: Type.STRING, description: 'Exact ID of the existing TimetableSlot lesson from search_planning.' },
      schoolSessionId: { type: Type.STRING, description: 'School session ID owning the lesson.' },
      date: { type: Type.STRING, description: 'New YYYY-MM-DD date (optional).' },
      startTime: { type: Type.STRING, description: 'New 24-hour HH:MM start time (e.g. "19:00" for 7:00 PM) (optional).' },
      endTime: { type: Type.STRING, description: 'New 24-hour HH:MM end time (optional).' },
      teacherName: { type: Type.STRING, description: 'New teacher name (optional).' },
      lessonTitle: { type: Type.STRING, description: 'New lesson title (optional).' },
      category: { type: Type.STRING, description: 'New category (optional).' },
    },
    required: ['lessonId'],
  },
};

export const ORM_VOICE_AGENT_TOOL_DECLARATIONS: FunctionDeclaration[] = [
  ...ORM_AGENT_TOOL_DECLARATIONS,
  UPDATE_PLANNING_LESSON_DECLARATION,
];

// ---------------------------------------------------------------------------
// Tool Handlers
// ---------------------------------------------------------------------------

function resolveSessionScope(data: AppDataPayload, requestedSessionId: unknown, fallbackActiveId?: string) {
  const id = typeof requestedSessionId === 'string' && requestedSessionId.trim()
    ? requestedSessionId.trim()
    : fallbackActiveId || data.activeSessionId || data.schoolSessions[0]?.id || '';
  const session = data.schoolSessions.find((s) => s.id === id) || data.schoolSessions[0];
  return { sessionId: session?.id || id, session };
}

function inferSessionDateOptions(
  scopedTimetable: Array<{ date?: string }>,
  session?: { startDate?: string; endDate?: string },
  referenceDate?: Date
) {
  const counts = new Map<string, number>();
  for (const l of scopedTimetable) {
    if (l.date && /^\d{4}-\d{2}-\d{2}$/.test(l.date)) {
      const ym = l.date.slice(0, 7);
      counts.set(ym, (counts.get(ym) || 0) + 1);
    }
  }
  let bestYm = '';
  let bestCount = 0;
  for (const [ym, c] of counts.entries()) {
    if (c > bestCount) {
      bestCount = c;
      bestYm = ym;
    }
  }
  if (!bestYm) {
    const candidate = session?.endDate || session?.startDate || '';
    if (/^\d{4}-\d{2}-\d{2}$/.test(candidate)) bestYm = candidate.slice(0, 7);
  }
  if (bestYm && /^\d{4}-\d{2}$/.test(bestYm)) {
    return {
      allowBareDay: true,
      defaultYear: parseInt(bestYm.slice(0, 4), 10),
      defaultMonth: parseInt(bestYm.slice(5, 7), 10),
      referenceDate,
    };
  }
  return { allowBareDay: true, referenceDate };
}

function inferBatchDateOptions(
  rawItems: string[],
  baseOpts: ReturnType<typeof inferSessionDateOptions>
) {
  const joined = rawItems.join(' ');
  const explicit = extractMentionedDates(joined, {
    ...baseOpts,
    allowBareDay: false,
  });
  if (explicit.length > 0) {
    const months = new Set(explicit.map((d) => d.slice(0, 7)));
    if (months.size === 1) {
      const ym = explicit[0].slice(0, 7);
      return {
        ...baseOpts,
        defaultYear: parseInt(ym.slice(0, 4), 10),
        defaultMonth: parseInt(ym.slice(5, 7), 10),
      };
    }
  }
  return baseOpts;
}

export async function executeAgentTool(
  toolName: string,
  rawArgs: Record<string, unknown>,
  ctx: AgentToolContext,
  dataOverride?: AppDataPayload
): Promise<ToolExecutionResult> {
  const data =
    dataOverride ||
    (ctx.getTurnData
      ? await ctx.getTurnData()
      : await getAppDataAsync(`agent-tool-${toolName}`));
  const todayISO = getTodayInAlgiers(ctx.referenceDate);

  switch (toolName) {
    case 'get_workspace_overview': {
      const { sessionId, session } = resolveSessionScope(data, rawArgs.sessionId, ctx.activeSessionId);
      const scopedReqs = data.requests.filter((r) => !sessionId || r.schoolSessionId === sessionId);
      const scopedLessons = data.timetable.filter((t) => !sessionId || t.schoolSessionId === sessionId);
      const scopedSlots = data.slots.filter((s) => !sessionId || s.schoolSessionId === sessionId);
      const intel = computeIntelligenceCounts(data.requests, sessionId || undefined);

      let untreated = 0;
      let plannedToday = 0;
      let plannedOther = 0;
      let rejected = 0;
      let needsReview = 0;
      const byLevel: Record<string, number> = {};
      for (const r of scopedReqs) {
        const cat = categorizeRequest(r, scopedLessons, todayISO);
        if (cat === 'UNTREATED') untreated += 1;
        else if (cat === 'PLANNED_TODAY') plannedToday += 1;
        else if (cat === 'PLANNED_OTHER') plannedOther += 1;
        else if (cat === 'REJECTED') rejected += 1;
        else if (cat === 'NEEDS_REVIEW') needsReview += 1;
        const lv = (r.level || 'N/A').toUpperCase();
        byLevel[lv] = (byLevel[lv] || 0) + 1;
      }

      const metrics = [
        { label: 'Session active', value: session ? `${session.shortCode} (${session.name})` : 'Aucune' },
        { label: 'Total demandes', value: scopedReqs.length },
        { label: 'Non traitées', value: untreated },
        { label: 'Programmées aujourd’hui', value: plannedToday },
        { label: 'Programmées autre jour', value: plannedOther },
        { label: 'Rejetées', value: rejected },
        { label: 'À vérifier', value: needsReview },
        { label: 'Cours Planning', value: scopedLessons.length },
        { label: 'Groupes Planning', value: distinctGroups(scopedLessons).length },
        { label: 'Enseignants Planning', value: distinctTeachers(scopedLessons).length },
        { label: 'Créneaux rattrapage', value: scopedSlots.length },
      ];
      ctx.artifacts.report = {
        title: `Rapport d'activité — ${session?.shortCode || 'ORM'}`,
        sessionCode: session?.shortCode || '—',
        metrics,
      };
      const allGroups = distinctGroups(scopedLessons);
      const allTeachers = distinctTeachers(scopedLessons);
      const groupLevelMap = new Map<string, string>();
      for (const l of scopedLessons) {
        if (l.groupName && l.level && !groupLevelMap.has(l.groupName)) {
          groupLevelMap.set(l.groupName, l.level);
        }
      }
      const planningGroupCodes = [
        ...new Set(allGroups.map((g) => formatGroupWithLevel(g, groupLevelMap.get(g))).filter(Boolean)),
      ];
      return {
        ok: true,
        summary: `Vue d'ensemble ${session?.shortCode || ''} : ${scopedReqs.length} demandes (${untreated} non traitées, ${needsReview} à vérifier).`,
        data: {
          todayAlgiers: todayISO,
          session: session
            ? { id: session.id, name: session.name, shortCode: session.shortCode, startDate: session.startDate, endDate: session.endDate, status: session.status }
            : null,
          counts: {
            totalRequests: scopedReqs.length,
            untreated,
            plannedToday,
            plannedOther,
            rejected,
            needsReview,
            awaitingTreatmentQueue: scopedReqs.filter(isAwaitingTreatment).length,
            intel,
            byLevel,
            planningLessons: scopedLessons.length,
            planningGroupCount: allGroups.length,
            planningGroups: allGroups,
            planningGroupCodes,
            planningTeacherCount: allTeachers.length,
            planningTeachers: allTeachers,
            makeupSlots: scopedSlots.length,
          },
          planningGroups: allGroups,
          planningGroupCodes,
        },
      };
    }

    case 'list_sessions': {
      const sessions = data.schoolSessions.map((s) => ({
        id: s.id,
        name: s.name,
        shortCode: s.shortCode,
        startDate: s.startDate,
        endDate: s.endDate,
        status: s.status,
        spreadsheetConfigured: Boolean(s.spreadsheetId?.trim()),
        lastSyncedAt: s.lastSyncedAt || null,
        lastSyncResult: s.lastSyncResult || null,
        requestCount: data.requests.filter((r) => r.schoolSessionId === s.id).length,
        planningLessonCount: data.timetable.filter((t) => t.schoolSessionId === s.id).length,
      }));
      return {
        ok: true,
        summary: `${sessions.length} session(s) trouvée(s).`,
        data: { activeSessionId: data.activeSessionId, sessions },
      };
    }

    case 'search_planning': {
      const hasExplicitSession = typeof rawArgs.sessionId === 'string' && rawArgs.sessionId.trim().length > 0;
      const { sessionId, session } = resolveSessionScope(data, rawArgs.sessionId, ctx.activeSessionId);
      const limit = Math.min(Math.max(Number(rawArgs.limit) || 50, 1), 200);
      const sessTimetable = data.timetable.filter((t) => !sessionId || t.schoolSessionId === sessionId);
      const defaultDateOpts = inferSessionDateOptions(sessTimetable, session, ctx.referenceDate);

      const rawQuery = typeof rawArgs.query === 'string' ? rawArgs.query.trim() : '';
      const parsedLesson = parseLessonQuery(rawQuery);
      const requestedMode: 'exact' | 'similar' =
        rawArgs.searchMode === 'similar' || (rawArgs.searchMode !== 'exact' && parsedLesson.isExploratorySimilar)
          ? 'similar'
          : 'exact';

      const lessonMatchesGroupInput = (l: TimetableSlot, rawGroupArg: string): boolean => {
        const gq = rawGroupArg.trim().toLowerCase();
        const gNorm = normalizeGroupName(rawGroupArg).toLowerCase();
        const gCore = stripSessionLabel(normalizeGroupName(rawGroupArg)).toLowerCase();
        const gFlat = gCore.replace(/\s+/g, '');
        const candidates = [l.groupName || '', formatGroupWithLevel(l.groupName, l.level)].filter(Boolean);
        return candidates.some((cand) => {
          const cl = cand.toLowerCase();
          const cNorm = normalizeGroupName(cand).toLowerCase();
          const cCore = stripSessionLabel(normalizeGroupName(cand)).toLowerCase();
          const cFlat = cCore.replace(/\s+/g, '');
          return (
            cl.includes(gq) ||
            (Boolean(gNorm) && cNorm === gNorm) ||
            (Boolean(gCore) && cCore === gCore) ||
            (Boolean(gFlat) && cFlat === gFlat)
          );
        });
      };

      const applyNonQueryFilters = (sourceSlots: TimetableSlot[], targetSessionId?: string) => {
        let filtered = filterPlanningLessons(sourceSlots, {
          schoolSessionId: targetSessionId || undefined,
          level: typeof rawArgs.level === 'string' && rawArgs.level.trim() ? rawArgs.level.trim() : undefined,
          dateFrom: typeof rawArgs.dateFrom === 'string' && rawArgs.dateFrom.trim() ? rawArgs.dateFrom.trim() : undefined,
          dateTo: typeof rawArgs.dateTo === 'string' && rawArgs.dateTo.trim() ? rawArgs.dateTo.trim() : undefined,
        });

        if (Array.isArray(rawArgs.dates) && rawArgs.dates.length > 0) {
          const rawDates = rawArgs.dates.filter((x): x is string => typeof x === 'string' && Boolean(x.trim()));
          const batchDateOpts = inferBatchDateOptions(rawDates, defaultDateOpts);
          const wantedDates = new Set<string>();
          for (const item of rawDates) {
            for (const d of extractMentionedDates(item, batchDateOpts)) {
              wantedDates.add(d);
            }
          }
          if (wantedDates.size > 0) {
            filtered = filtered.filter((l) => l.date && wantedDates.has(l.date));
          }
        }

        if (typeof rawArgs.group === 'string' && rawArgs.group.trim()) {
          const rawGrp = rawArgs.group.trim();
          filtered = filtered.filter((l) => lessonMatchesGroupInput(l, rawGrp));
        }
        if (typeof rawArgs.teacher === 'string' && rawArgs.teacher.trim()) {
          const tq = rawArgs.teacher.trim().toLowerCase();
          filtered = filtered.filter((l) => (l.teacherName || '').toLowerCase().includes(tq));
        }
        if (typeof rawArgs.weekday === 'string' && rawArgs.weekday.trim()) {
          const wq = rawArgs.weekday.trim().toLowerCase();
          filtered = filtered.filter((l) => (l.dayName || '').toLowerCase().includes(wq));
        }
        return filtered;
      };

      let baseScoped = applyNonQueryFilters(data.timetable, sessionId);
      let lessons = rawQuery ? filterPlanningLessons(baseScoped, { query: rawQuery }) : baseScoped;

      // Cross-session recovery when no explicit sessionId was requested and the active
      // session returned 0 matches for a requested group/teacher/query (prevents silent misses).
      let searchedAllSessionsFallback = false;
      const hasCriteria = Boolean(
        (typeof rawArgs.group === 'string' && rawArgs.group.trim()) ||
          rawQuery ||
          (typeof rawArgs.teacher === 'string' && rawArgs.teacher.trim()) ||
          (typeof rawArgs.level === 'string' && rawArgs.level.trim())
      );
      if (!hasExplicitSession && lessons.length === 0 && hasCriteria) {
        const allBase = applyNonQueryFilters(data.timetable, undefined);
        const allLessons = rawQuery ? filterPlanningLessons(allBase, { query: rawQuery }) : allBase;
        if (allLessons.length > 0) {
          baseScoped = allBase;
          lessons = allLessons;
          searchedAllSessionsFallback = true;
        }
      }

      let approximateMatches = false;
      let exactMatchesCount = lessons.length;
      if (requestedMode === 'similar' && parsedLesson.isLessonQuery) {
        approximateMatches = true;
        const exactIds = new Set(lessons.map((l) => l.id));
        const spec = parsedLesson.specifiers[0];
        const neighborNums = [spec.number - 1, spec.number + 1].filter((n) => n > 0);
        const similarOnes = baseScoped.filter((l) => {
          if (exactIds.has(l.id)) return false;
          const title = l.lessonTitle || '';
          return neighborNums.some((num) =>
            textMatchesLessonSpecifier(title, { ...spec, number: num, rangeEnd: undefined })
          );
        });
        lessons = [...lessons, ...similarOnes];
      }

      lessons.sort((a, b) => (a.date || '').localeCompare(b.date || '') || a.startTime.localeCompare(b.startTime));

      if (parsedLesson.isLessonQuery && requestedMode === 'exact' && lessons.length === 0) {
        const emptyFr = `Aucune séance correspondant exactement à ${parsedLesson.displayLabel} n'a été trouvée dans le planning.`;
        const emptyEn = `No session matching exact ${parsedLesson.displayLabel} was found in the planning.`;
        ctx.artifacts.planningResults = [];
        return {
          ok: true,
          summary: ctx.language === 'en' ? emptyEn : emptyFr,
          data: {
            totalMatches: 0,
            exactMatch: true,
            searchMode: 'exact',
            exactQuery: parsedLesson.displayLabel,
            lessons: [],
            noExactMatchMessageFr: emptyFr,
            noExactMatchMessageEn: emptyEn,
          },
        };
      }

      const slice = lessons.slice(0, limit).map((l) => ({
        id: l.id,
        schoolSessionId: l.schoolSessionId,
        date: l.date || '',
        dayName: l.dayName,
        startTime: l.startTime,
        endTime: l.endTime,
        groupName: l.groupName,
        displayGroup: formatGroupWithLevel(l.groupName, l.level),
        level: l.level,
        teacherName: l.teacherName,
        lessonTitle: l.lessonTitle || '',
        category: l.category || '',
        updatedAt: l.updatedAt || '',
        capacity:
          typeof l.currentCapacity === 'number' && typeof l.maxCapacity === 'number'
            ? `${l.currentCapacity}/${l.maxCapacity}`
            : 'N/A',
      }));
      ctx.artifacts.planningResults = slice;
      const groupsStudied = [...new Set(lessons.map((l) => l.groupName).filter(Boolean))];
      return {
        ok: true,
        summary:
          parsedLesson.isLessonQuery && requestedMode === 'exact'
            ? `${lessons.length} séance(s) exacte(s) pour ${parsedLesson.displayLabel} trouvée(s) (${groupsStudied.length} groupe(s)).`
            : `${lessons.length} séance(s) Planning trouvée(s) (${slice.length} affichée(s)).`,
        data: {
          totalMatches: lessons.length,
          exactMatch: parsedLesson.isLessonQuery && requestedMode === 'exact',
          searchMode: requestedMode,
          approximateMatches,
          exactMatchesCount: approximateMatches ? exactMatchesCount : lessons.length,
          exactQuery: parsedLesson.isLessonQuery ? parsedLesson.displayLabel : undefined,
          searchedAllSessionsFallback,
          groupsStudied,
          lessons: slice,
        },
      };
    }

    case 'find_makeup_slots_for_dates': {
      const hasExplicitSession = typeof rawArgs.sessionId === 'string' && rawArgs.sessionId.trim().length > 0;
      let { sessionId, session } = resolveSessionScope(data, rawArgs.sessionId, ctx.activeSessionId);
      let scopedTimetable = data.timetable.filter((t) => !sessionId || t.schoolSessionId === sessionId);
      let scopedSlots = data.slots.filter((s) => (!sessionId || s.schoolSessionId === sessionId) && s.isActive);

      const rawGroup = typeof rawArgs.groupName === 'string' ? rawArgs.groupName.trim() : '';
      const parsedGroup = rawGroup ? parseGroupCode(rawGroup, typeof rawArgs.level === 'string' ? rawArgs.level : undefined) : null;
      const inferredLevel = (
        (typeof rawArgs.level === 'string' && rawArgs.level.trim()) ||
        (parsedGroup?.explicitLevel ? parsedGroup.level : '') ||
        ''
      ).trim();

      const matchGroupsInSlots = (slotsPool: TimetableSlot[]): string[] => {
        if (!rawGroup) return [];
        const gm = resolveGroupAgainstPlanning(
          { submittedGroup: rawGroup, level: inferredLevel || undefined },
          slotsPool,
          session
        );
        if (gm.candidates && gm.candidates.length > 0) return [...gm.candidates];
        const targetCore = stripSessionLabel(normalizeGroupName(rawGroup));
        const targetFlat = targetCore.replace(/\s+/g, '');
        const directMatches = distinctGroups(slotsPool).filter((g) => {
          const sample = slotsPool.find((s) => s.groupName === g);
          const disp = formatGroupWithLevel(g, sample?.level);
          return [g, disp].some((cand) => {
            const cCore = stripSessionLabel(normalizeGroupName(cand));
            return (targetCore && cCore === targetCore) || (targetFlat && cCore.replace(/\s+/g, '') === targetFlat);
          });
        });
        return directMatches;
      };

      let resolvedGroups = matchGroupsInSlots(scopedTimetable);
      if (!hasExplicitSession && rawGroup && resolvedGroups.length === 0) {
        const crossHits = matchGroupsInSlots(data.timetable);
        if (crossHits.length > 0) {
          const matchedSlot = data.timetable.find((s) => crossHits.includes(s.groupName));
          if (matchedSlot?.schoolSessionId) {
            sessionId = matchedSlot.schoolSessionId;
            session = data.schoolSessions.find((s) => s.id === sessionId) || session;
            scopedTimetable = data.timetable.filter((t) => t.schoolSessionId === sessionId);
            scopedSlots = data.slots.filter((s) => s.schoolSessionId === sessionId && s.isActive);
            resolvedGroups = matchGroupsInSlots(scopedTimetable);
          }
        }
      }

      const ownGroupSet = new Set(resolvedGroups.map((g) => g.toLowerCase()));
      const effectiveLevel =
        inferredLevel ||
        scopedTimetable.find((l) => ownGroupSet.has((l.groupName || '').toLowerCase()))?.level ||
        '';
      const targetBase = baseLevel(effectiveLevel);

      // Strictly narrow timetable to compatible level for candidate matching, while keeping full session for teacher overlap
      const levelTimetable = targetBase
        ? scopedTimetable.filter((t) => baseLevel(t.level) === targetBase)
        : scopedTimetable;

      // Index own-group lessons & teacher lessons by date in a single O(N) pass
      const ownByDate = new Map<string, TimetableSlot[]>();
      const teacherByDate = new Map<string, TimetableSlot[]>();
      for (const l of scopedTimetable) {
        if (!l.date) continue;
        if (ownGroupSet.has((l.groupName || '').toLowerCase())) {
          const arr = ownByDate.get(l.date) || [];
          arr.push(l);
          ownByDate.set(l.date, arr);
        }
        if (l.teacherName && l.teacherName !== 'Non assigné') {
          const arr = teacherByDate.get(l.date) || [];
          arr.push(l);
          teacherByDate.set(l.date, arr);
        }
      }

      // Resolve date defaults using dominant session calendar month, overridden by any explicit month in the batch
      const rawMissedDates = Array.isArray(rawArgs.missedDates)
        ? rawArgs.missedDates.filter((x): x is string => typeof x === 'string' && Boolean(x.trim()))
        : [];
      const dateOpts = inferBatchDateOptions(
        rawMissedDates,
        inferSessionDateOptions(scopedTimetable, session, ctx.referenceDate)
      );
      const parsedMissedDates: string[] = [];
      for (const rawD of rawMissedDates) {
        for (const iso of extractMentionedDates(rawD, dateOpts)) {
          if (!parsedMissedDates.includes(iso)) parsedMissedDates.push(iso);
        }
      }

      const rawTitles = Array.isArray(rawArgs.missedLessonTitles)
        ? rawArgs.missedLessonTitles.filter((x): x is string => typeof x === 'string' && Boolean(x.trim()))
        : [];

      const hasOwnGroupConflict = (candDate: string, candStart: string, candEnd: string, excludeId?: string): boolean => {
        if (ownGroupSet.size === 0) return false;
        const hasTime = (t?: string) => /^\d{1,2}[:hH]\d{2}/.test((t || '').trim());
        if (!hasTime(candStart)) return false;
        const ownDay = ownByDate.get(candDate) || [];
        return ownDay.some(
          (o) => o.id !== excludeId && hasTime(o.startTime) && rangesOverlap(candStart, candEnd, o.startTime, o.endTime)
        );
      };

      const hasTeacherConflict = (
        candDate: string,
        candStart: string,
        candEnd: string,
        teacherName: string,
        excludeId?: string
      ): boolean => {
        if (!teacherName || teacherName === 'Non assigné') return false;
        const tLower = teacherName.toLowerCase();
        const dayLessons = teacherByDate.get(candDate) || [];
        return dayLessons.some(
          (o) =>
            o.id !== excludeId &&
            (o.teacherName || '').toLowerCase() === tLower &&
            rangesOverlap(candStart, candEnd, o.startTime, o.endTime)
        );
      };

      const findCandidatesForLesson = (
        identity: string | null,
        missedDate: string | null,
        missedTeacher: string | null
      ) => {
        const candidates: Array<{
          sourceType: 'planning' | 'slot';
          id: string;
          date: string;
          dayName: string;
          startTime: string;
          endTime: string;
          groupName: string;
          level: string;
          teacherName: string;
          lessonTitle: string;
          capacity: string;
          _score: number;
          _lessonRef?: TimetableSlot;
        }> = [];

        for (const l of levelTimetable) {
          if (!l.date || !/^\d{4}-\d{2}-\d{2}$/.test(l.date)) continue;
          if (l.date < todayISO) continue;
          if (session?.startDate && l.date < session.startDate) continue;
          if (session?.endDate && l.date > session.endDate) continue;
          if (missedDate && l.date === missedDate) continue;
          if (identity && !lessonIdentitiesMatch(lessonIdentity(l.lessonNumber, l.lessonTitle || ''), identity)) continue;
          if (hasOwnGroupConflict(l.date, l.startTime, l.endTime, l.id)) continue;
          if (hasTeacherConflict(l.date, l.startTime, l.endTime, l.teacherName, l.id)) continue;

          const distDays = missedDate
            ? Math.abs(Math.round((Date.parse(`${l.date}T12:00:00Z`) - Date.parse(`${missedDate}T12:00:00Z`)) / 86400000))
            : 0;
          const sameTeacher = Boolean(missedTeacher && l.teacherName.toLowerCase() === missedTeacher.toLowerCase());
          const score = 1000 - Math.min(distDays, 90) * 5 + (sameTeacher ? 30 : 0);

          candidates.push({
            sourceType: 'planning',
            id: l.id,
            date: l.date,
            dayName: l.dayName,
            startTime: l.startTime,
            endTime: l.endTime,
            groupName: l.groupName,
            level: l.level,
            teacherName: l.teacherName,
            lessonTitle: l.lessonTitle || '',
            capacity:
              typeof l.maxCapacity === 'number' && l.maxCapacity > 0
                ? `${l.currentCapacity ?? 0}/${l.maxCapacity}`
                : 'À confirmer',
            _score: score,
            _lessonRef: l,
          });
        }

        for (const s of scopedSlots) {
          if (targetBase && baseLevel(s.level) !== targetBase) continue;
          if (!s.date || s.date < todayISO) continue;
          if (missedDate && s.date === missedDate) continue;
          if (identity && !lessonIdentitiesMatch(lessonIdentity(undefined, s.lessonTitle || ''), identity)) continue;
          if (hasOwnGroupConflict(s.date, s.startTime, s.endTime)) continue;
          if (hasTeacherConflict(s.date, s.startTime, s.endTime, s.teacherName)) continue;

          const distDays = missedDate
            ? Math.abs(Math.round((Date.parse(`${s.date}T12:00:00Z`) - Date.parse(`${missedDate}T12:00:00Z`)) / 86400000))
            : 0;
          candidates.push({
            sourceType: 'slot',
            id: s.id,
            date: s.date,
            dayName: s.dayOfWeek,
            startTime: s.startTime,
            endTime: s.endTime,
            groupName: `Créneau ${s.level}`,
            level: s.level,
            teacherName: s.teacherName,
            lessonTitle: s.lessonTitle,
            capacity: `${s.bookedCount}/${s.maxCapacity}`,
            _score: 980 - Math.min(distDays, 90) * 5,
          });
        }

        candidates.sort((a, b) => b._score - a._score || a.date.localeCompare(b.date) || a.startTime.localeCompare(b.startTime));
        return candidates;
      };

      const collectedPlanningArtifactMap = new Map<string, TimetableSlot>();
      const perDateResults = parsedMissedDates.map((d) => {
        const ownDayLessons = ownByDate.get(d) || [];
        const levelDayLessons = ownDayLessons.length > 0
          ? ownDayLessons
          : levelTimetable.filter((l) => l.date === d);

        if (levelDayLessons.length === 0) {
          return {
            missedDate: d,
            missedLessonFound: false,
            note: ownGroupSet.size > 0
              ? `Aucun cours trouvé pour ${resolvedGroups.join('/')} le ${d} dans le Planning ${session?.shortCode || ''}.`
              : `Aucun cours de niveau ${effectiveLevel || '?'} trouvé le ${d} dans le Planning.`,
            options: [] as Array<Record<string, unknown>>,
          };
        }

        const primaryMissed = levelDayLessons[0];
        const identity = lessonIdentity(primaryMissed.lessonNumber, primaryMissed.lessonTitle || '');
        const cands = findCandidatesForLesson(identity, d, primaryMissed.teacherName || null);
        const top = cands.slice(0, 6);
        for (const item of top) {
          if (item._lessonRef) collectedPlanningArtifactMap.set(item._lessonRef.id, item._lessonRef);
        }
        return {
          missedDate: d,
          missedLessonFound: true,
          missedLesson: {
            groupName: primaryMissed.groupName,
            lessonTitle: primaryMissed.lessonTitle || '',
            lessonNumber: primaryMissed.lessonNumber,
            teacherName: primaryMissed.teacherName,
            startTime: primaryMissed.startTime,
            endTime: primaryMissed.endTime,
          },
          totalOptions: cands.length,
          options: top.map(({ _score, _lessonRef, ...rest }) => rest),
          note:
            cands.length === 0
              ? `Aucune séance de rattrapage sans conflit trouvée pour « ${primaryMissed.lessonTitle || identity || d} » (${effectiveLevel}).`
              : undefined,
        };
      });

      const titleResults = rawTitles.map((title) => {
        const identity = lessonIdentity(undefined, title);
        const cands = findCandidatesForLesson(identity, null, null);
        const top = cands.slice(0, 6);
        for (const item of top) {
          if (item._lessonRef) collectedPlanningArtifactMap.set(item._lessonRef.id, item._lessonRef);
        }
        return {
          requestedLesson: title,
          totalOptions: cands.length,
          options: top.map(({ _score, _lessonRef, ...rest }) => rest),
        };
      });

      const artifactLessons = [...collectedPlanningArtifactMap.values()]
        .sort((a, b) => (a.date || '').localeCompare(b.date || '') || a.startTime.localeCompare(b.startTime))
        .slice(0, 30)
        .map((l) => ({
          id: l.id,
          date: l.date || '',
          dayName: l.dayName,
          startTime: l.startTime,
          endTime: l.endTime,
          groupName: l.groupName,
          level: l.level,
          teacherName: l.teacherName,
          lessonTitle: l.lessonTitle || '',
        }));
      if (artifactLessons.length > 0) {
        ctx.artifacts.planningResults = artifactLessons;
      }

      const resolvedCount = perDateResults.filter((r) => r.options.length > 0).length;
      return {
        ok: true,
        summary: `Recherche groupée (${session?.shortCode || sessionId}, ${resolvedGroups.join('/') || rawGroup || effectiveLevel}) : ${parsedMissedDates.length} date(s) vérifiée(s), créneaux trouvés pour ${resolvedCount}/${parsedMissedDates.length || titleResults.length}.`,
        data: {
          sessionCode: session?.shortCode || sessionId,
          requestedGroup: rawGroup || null,
          resolvedGroups,
          level: effectiveLevel || null,
          perDateResults,
          ...(titleResults.length > 0 ? { titleResults } : {}),
        },
      };
    }

    case 'check_schedule_conflicts': {
      const { sessionId } = resolveSessionScope(data, rawArgs.sessionId, ctx.activeSessionId);
      const date = typeof rawArgs.date === 'string' ? rawArgs.date.trim() : '';
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return { ok: false, error: 'INVALID_DATE', summary: 'Date invalide (format AAAA-MM-JJ requis).' };
      }
      const startTime = typeof rawArgs.startTime === 'string' ? rawArgs.startTime.trim() : '';
      const endTime = typeof rawArgs.endTime === 'string' ? rawArgs.endTime.trim() : '';
      const groupName = typeof rawArgs.groupName === 'string' ? rawArgs.groupName.trim() : '';
      const teacherName = typeof rawArgs.teacherName === 'string' ? rawArgs.teacherName.trim() : '';
      const excludeLessonId = typeof rawArgs.excludeLessonId === 'string' ? rawArgs.excludeLessonId.trim() : '';

      const scoped = data.timetable.filter(
        (t) => (!sessionId || t.schoolSessionId === sessionId) && t.date === date && t.id !== excludeLessonId
      );

      const groupConflicts = groupName
        ? scoped.filter((t) => (t.groupName || '').toLowerCase() === groupName.toLowerCase())
        : [];
      const teacherConflicts = teacherName
        ? scoped.filter((t) => {
            const tn = (t.teacherName || '').toLowerCase();
            const qn = teacherName.toLowerCase();
            if (!tn || tn === 'non assigné' || (!tn.includes(qn) && !qn.includes(tn))) return false;
            if (!startTime) return true;
            return rangesOverlap(startTime, endTime, t.startTime, t.endTime);
          })
        : [];

      return {
        ok: true,
        summary: `Vérification conflits le ${date} : ${groupConflicts.length} conflit(s) groupe, ${teacherConflicts.length} conflit(s) enseignant.`,
        data: {
          date,
          hasGroupConflict: groupConflicts.length > 0,
          groupConflicts: groupConflicts.map((l) => ({
            id: l.id,
            groupName: l.groupName,
            startTime: l.startTime,
            endTime: l.endTime,
            teacherName: l.teacherName,
            lessonTitle: l.lessonTitle || '',
          })),
          hasTeacherConflict: teacherConflicts.length > 0,
          teacherConflicts: teacherConflicts.map((l) => ({
            id: l.id,
            groupName: l.groupName,
            startTime: l.startTime,
            endTime: l.endTime,
            teacherName: l.teacherName,
            lessonTitle: l.lessonTitle || '',
          })),
        },
      };
    }

    case 'search_requests': {
      const { sessionId } = resolveSessionScope(data, rawArgs.sessionId, ctx.activeSessionId);
      const limit = Math.min(Math.max(Number(rawArgs.limit) || 20, 1), 50);
      const q = typeof rawArgs.query === 'string' ? rawArgs.query.trim().toLowerCase() : '';
      const levelFilter = typeof rawArgs.level === 'string' ? rawArgs.level.trim().toUpperCase() : '';
      const statusFilter = typeof rawArgs.status === 'string' ? rawArgs.status.trim().toUpperCase() : '';
      const onlyUntreated = rawArgs.onlyUntreated === true;

      let reqs = data.requests.filter((r) => !sessionId || r.schoolSessionId === sessionId);
      if (levelFilter) {
        reqs = reqs.filter((r) => levelsCompatible(r.level, levelFilter));
      }
      if (statusFilter) {
        reqs = reqs.filter((r) => (r.status || '').toUpperCase() === statusFilter);
      }
      if (onlyUntreated) {
        reqs = reqs.filter(
          (r) =>
            (r.status === 'NEW' || r.status === 'READY_FOR_REVIEW' || r.status === 'NEEDS_REVIEW' || r.status === 'AWAITING_STUDENT') &&
            isAwaitingTreatment(r)
        );
      }
      if (q) {
        reqs = reqs.filter((r) => {
          const hay = [
            r.id,
            r.studentName,
            r.regularGroupId,
            r.submittedGroup || '',
            r.level,
            r.missedLessonTitle,
            r.missedDate,
            r.missedDateRaw || '',
            r.reason,
          ]
            .join(' ')
            .toLowerCase();
          return hay.includes(q);
        });
      }

      const slice = reqs.slice(0, limit).map((r) => ({
        id: r.id,
        studentName: r.studentName,
        level: r.level,
        group: r.groupCorrection?.resolvedGroup || r.submittedGroup || r.regularGroupId || '',
        submittedGroup: r.submittedGroup || r.regularGroupId || '',
        missedLessonTitle: r.missedLessonTitle,
        missedLessonNumber: r.missedLessonNumber,
        missedDate: r.missedDate,
        missedDateRaw: r.missedDateRaw || '',
        reason: r.reason || '',
        status: r.status,
        sourceStatus: r.sourceStatus || null,
        scheduledDate: r.scheduledDate || null,
        confirmedLesson: r.confirmedLesson || null,
      }));
      return {
        ok: true,
        summary: `${reqs.length} demande(s) trouvée(s) (${slice.length} retournée(s)).`,
        data: { totalMatches: reqs.length, requests: slice },
      };
    }

    case 'search_students': {
      const { sessionId } = resolveSessionScope(data, rawArgs.sessionId, ctx.activeSessionId);
      const limit = Math.min(Math.max(Number(rawArgs.limit) || 20, 1), 40);
      const q = typeof rawArgs.query === 'string' ? rawArgs.query.trim().toLowerCase() : '';
      const levelFilter = typeof rawArgs.level === 'string' ? rawArgs.level.trim().toUpperCase() : '';

      const byName = new Map<
        string,
        { fullName: string; level: string; group: string; requestCount: number; requestIds: string[] }
      >();
      for (const s of data.students) {
        if (sessionId && s.schoolSessionId !== sessionId) continue;
        byName.set(s.fullName.toLowerCase(), {
          fullName: s.fullName,
          level: s.level,
          group: s.regularGroupId,
          requestCount: 0,
          requestIds: [],
        });
      }
      for (const r of data.requests) {
        if (sessionId && r.schoolSessionId !== sessionId) continue;
        const k = (r.studentName || '').trim().toLowerCase();
        if (!k) continue;
        const cur = byName.get(k);
        if (cur) {
          cur.requestCount += 1;
          cur.requestIds.push(r.id);
        } else {
          byName.set(k, {
            fullName: r.studentName,
            level: r.level,
            group: r.groupCorrection?.resolvedGroup || r.submittedGroup || r.regularGroupId || '',
            requestCount: 1,
            requestIds: [r.id],
          });
        }
      }
      let list = [...byName.values()];
      if (levelFilter) list = list.filter((s) => levelsCompatible(s.level, levelFilter));
      if (q) {
        list = list.filter(
          (s) => s.fullName.toLowerCase().includes(q) || s.group.toLowerCase().includes(q)
        );
      }
      const slice = list.slice(0, limit);
      return {
        ok: true,
        summary: `${list.length} élève(s) trouvé(s).`,
        data: { totalMatches: list.length, students: slice },
      };
    }

    case 'analyze_makeup_requests': {
      const { sessionId, session } = resolveSessionScope(data, rawArgs.sessionId, ctx.activeSessionId);
      const requestIds = Array.isArray(rawArgs.requestIds)
        ? rawArgs.requestIds.filter((x): x is string => typeof x === 'string' && Boolean(x.trim()))
        : undefined;
      const scopedTimetable = data.timetable.filter((t) => !sessionId || t.schoolSessionId === sessionId);
      const rawDates = Array.isArray(rawArgs.dates)
        ? rawArgs.dates.filter((x): x is string => typeof x === 'string' && Boolean(x.trim()))
        : [];
      const batchDateOpts = inferBatchDateOptions(
        rawDates,
        inferSessionDateOptions(scopedTimetable, session, ctx.referenceDate)
      );
      const parsedDates = rawDates.flatMap((item) => extractMentionedDates(item, batchDateOpts));

      const report = analyzeMakeupRequestsBatch(data, {
        sessionId: sessionId || undefined,
        requestIds,
        level: typeof rawArgs.level === 'string' && rawArgs.level.trim() ? rawArgs.level.trim() : undefined,
        group: typeof rawArgs.group === 'string' && rawArgs.group.trim() ? rawArgs.group.trim() : undefined,
        dates: parsedDates.length > 0 ? parsedDates : undefined,
        onlyUntreated: rawArgs.onlyUntreated !== false,
        limit: typeof rawArgs.limit === 'number' ? rawArgs.limit : 15,
        referenceDate: ctx.referenceDate,
        lang: ctx.language,
      });
      ctx.artifacts.proposals = report.proposals;
      ctx.artifacts.bulkSummary = report.counts;

      // Return compact minimal fields to Gemini while preserving full details in ctx.artifacts.proposals
      const compactProposals = report.proposals.map((p) => ({
        requestId: p.requestId,
        studentName: p.studentName,
        level: p.level,
        originalGroup: p.originalGroup,
        resolvedGroup: p.resolvedGroup,
        missedLesson: p.missedLesson,
        originalMissedDate: p.originalMissedDate,
        status: p.status,
        bestCandidate: p.bestCandidate
          ? {
              sourceType: p.bestCandidate.sourceType,
              lessonId: p.bestCandidate.lessonId,
              slotId: p.bestCandidate.slotId,
              date: p.bestCandidate.date,
              dayName: p.bestCandidate.dayName,
              startTime: p.bestCandidate.startTime,
              endTime: p.bestCandidate.endTime,
              groupName: p.bestCandidate.groupName,
              teacherName: p.bestCandidate.teacherName,
              lessonTitle: p.bestCandidate.lessonTitle,
              capacityLabel: p.bestCandidate.capacityLabel,
            }
          : null,
        alternativesCount: p.alternatives.length,
        rejectedSummary: p.rejectedSummary.slice(0, 2),
        reason: p.reason,
      }));
      return {
        ok: true,
        summary: `Analyse de ${report.counts.total} demande(s) : ${report.counts.suitable} adaptée(s), ${report.counts.needsReview} à vérifier, ${report.counts.noSuitable} sans séance, ${report.counts.unclear} message ambigu.`,
        data: {
          sessionId: report.sessionId,
          sessionCode: report.sessionCode,
          counts: report.counts,
          proposals: compactProposals,
        },
      };
    }

    case 'get_sync_status': {
      const sessions = (data.schoolSessions || []).map((s) => ({
        id: s.id,
        shortCode: s.shortCode,
        name: s.name,
        spreadsheetConfigured: Boolean(s.spreadsheetId?.trim()),
        lastSyncedAt: s.lastSyncedAt || null,
        lastSyncResult: s.lastSyncResult || null,
        recentRuns: (s.syncHistory || []).slice(-3),
      }));
      return {
        ok: true,
        summary: `Statut sync pour ${sessions.length} session(s) (cron: ${Boolean(process.env.CRON_SECRET?.trim())}).`,
        data: {
          cronConfigured: Boolean((process.env.CRON_SECRET || '').trim()),
          sessions,
        },
      };
    }

    case 'propose_makeup_assignments': {
      const rawItems = Array.isArray(rawArgs.items) ? rawArgs.items : [];
      if (rawItems.length === 0) {
        return { ok: false, error: 'MISSING_ITEMS', summary: 'Aucune affectation fournie à proposer.' };
      }
      if (rawItems.length > 50) {
        return { ok: false, error: 'TOO_MANY_ITEMS', summary: 'Maximum 50 demandes par proposition.' };
      }

      const validItems: Array<{
        requestId: string;
        decision: 'scheduled' | 'rejected';
        lessonId?: string;
        slotId?: string;
        scheduledDate?: string;
      }> = [];
      const previewItems: Array<{ id: string; label: string; detail: string }> = [];
      const warnings: string[] = [];

      for (const raw of rawItems) {
        if (!raw || typeof raw !== 'object') continue;
        const rObj = raw as Record<string, unknown>;
        const requestId = typeof rObj.requestId === 'string' ? rObj.requestId.trim() : '';
        const decision: 'scheduled' | 'rejected' = rObj.decision === 'rejected' ? 'rejected' : 'scheduled';
        const lessonId = typeof rObj.lessonId === 'string' ? rObj.lessonId.trim() : undefined;
        const slotId = typeof rObj.slotId === 'string' ? rObj.slotId.trim() : undefined;
        const scheduledDate = typeof rObj.scheduledDate === 'string' ? rObj.scheduledDate.trim() : undefined;

        const target = data.requests.find((r) => r.id === requestId);
        if (!target) {
          warnings.push(`Demande ${requestId || '?'} introuvable — ignorée.`);
          continue;
        }
        const session = data.schoolSessions.find((s) => s.id === target.schoolSessionId);
        if (!session) {
          warnings.push(`Session de ${target.studentName} introuvable — ignorée.`);
          continue;
        }

        if (decision === 'rejected') {
          const check = validateTreatmentConfirm(target, data.slots, 'rejected', slotId, scheduledDate);
          if (!check.ok) {
            warnings.push(`${target.studentName}: ${check.message}`);
            continue;
          }
          validItems.push({ requestId, decision: 'rejected' });
          previewItems.push({
            id: requestId,
            label: `${target.studentName} (${target.level})`,
            detail: 'Rejeter la demande',
          });
          continue;
        }

        if (lessonId) {
          const check = validatePlanningConfirm(target, data.timetable, lessonId, session, todayISO);
          if (!check.ok) {
            warnings.push(`${target.studentName}: ${check.message}`);
            continue;
          }
          const lesson = data.timetable.find((l) => l.id === lessonId)!;
          // Also check strict makeup rules via evaluateMakeupRequestForAgent
          const prop = evaluateMakeupRequestForAgent(target, data, {
            referenceDate: ctx.referenceDate,
            lang: ctx.language,
          });
          const sameCandidate =
            (prop.bestCandidate?.lessonId === lessonId) ||
            prop.alternatives.some((a) => a.lessonId === lessonId);
          if (!sameCandidate && prop.status === 'No suitable session found') {
            warnings.push(`${target.studentName}: conflit ou contrainte détectée pour ${lesson.groupName} le ${lesson.date}.`);
          }
          validItems.push({ requestId, decision: 'scheduled', lessonId, scheduledDate: check.scheduledDate });
          previewItems.push({
            id: requestId,
            label: `${target.studentName} (${target.level})`,
            detail: `Séance Planning ${lesson.groupName} · ${lesson.date} ${lesson.startTime}-${lesson.endTime} (${lesson.teacherName})`,
          });
        } else if (slotId) {
          const check = validateTreatmentConfirm(target, data.slots, 'scheduled', slotId, scheduledDate, todayISO);
          if (!check.ok) {
            warnings.push(`${target.studentName}: ${check.message}`);
            continue;
          }
          const slot = data.slots.find((s) => s.id === slotId)!;
          validItems.push({ requestId, decision: 'scheduled', slotId, scheduledDate: check.scheduledDate });
          previewItems.push({
            id: requestId,
            label: `${target.studentName} (${target.level})`,
            detail: `Créneau rattrapage ${slot.lessonTitle} · ${check.scheduledDate} ${slot.startTime}-${slot.endTime} (${slot.teacherName})`,
          });
        } else {
          warnings.push(`${target.studentName}: aucun identifiant de séance (lessonId ou slotId) fourni.`);
        }
      }

      if (validItems.length === 0) {
        return {
          ok: false,
          error: 'NO_VALID_ASSIGNMENTS',
          summary: `Aucune affectation valide à confirmer (${warnings.join(' | ')}).`,
          data: { warnings },
        };
      }

      const conf = registerPendingAction(
        ctx.user.email,
        'ASSIGN_MAKEUPS',
        `Confirmer ${validItems.length} attribution(s) de rattrapage`,
        `Cette action enregistrera ${validItems.length} décision(s) de traitement après revalidation des conflits et capacités.`,
        warnings,
        previewItems,
        { kind: 'ASSIGN_MAKEUPS', items: validItems }
      );
      ctx.artifacts.pendingConfirmations = [...(ctx.artifacts.pendingConfirmations || []), conf];
      return {
        ok: true,
        summary: `Proposition d'attribution préparée pour ${validItems.length} élève(s). En attente de confirmation explicite.`,
        data: conf,
      };
    }

    case 'update_planning_lesson':
    case 'propose_planning_lesson_update': {
      const directCommit = toolName === 'update_planning_lesson' || Boolean(ctx.voiceMode);
      const lessonId = typeof rawArgs.lessonId === 'string' ? rawArgs.lessonId.trim() : '';
      if (!lessonId) {
        return { ok: false, error: 'MISSING_LESSON_ID', summary: 'lessonId requis pour modifier un cours.' };
      }
      const existing = data.timetable.find((t) => t.id === lessonId);
      if (!existing) {
        return { ok: false, error: 'LESSON_NOT_FOUND', summary: `Leçon ${lessonId} introuvable dans le Planning.` };
      }
      const sessionId =
        typeof rawArgs.schoolSessionId === 'string' && rawArgs.schoolSessionId.trim()
          ? rawArgs.schoolSessionId.trim()
          : existing.schoolSessionId;

      const normalizeVoiceTimeInput = (raw: string): string => {
        const s = raw.trim();
        const ampm = /^(\d{1,2})(?::(\d{2}))?\s*(AM|PM)$/i.exec(s);
        if (ampm) {
          let h = parseInt(ampm[1], 10);
          const m = ampm[2] ? parseInt(ampm[2], 10) : 0;
          const mer = ampm[3].toUpperCase();
          if (mer === 'PM' && h < 12) h += 12;
          if (mer === 'AM' && h === 12) h = 0;
          return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
        }
        const frenchH = /^(\d{1,2})\s*h\s*(\d{2})?$/i.exec(s);
        if (frenchH) {
          const h = parseInt(frenchH[1], 10);
          const m = frenchH[2] ? parseInt(frenchH[2], 10) : 0;
          return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
        }
        return s;
      };

      const patch: Record<string, string> = {};
      for (const k of ['date', 'startTime', 'endTime', 'teacherName', 'lessonTitle', 'category'] as const) {
        if (typeof rawArgs[k] === 'string' && (rawArgs[k] as string).trim()) {
          const rawVal = (rawArgs[k] as string).trim();
          patch[k] = k === 'startTime' || k === 'endTime' ? normalizeVoiceTimeInput(rawVal) : rawVal;
        }
      }

      try {
        const dryRun = applyLessonUpdateToState(data.timetable, {
          lessonId,
          schoolSessionId: sessionId,
          baseUpdatedAt: existing.updatedAt,
          patch,
          performedBy: `${ctx.user.email} (ORM Assistant)`,
        });

        // Check group & teacher conflicts at target date/time
        const warnings: string[] = [];
        const nextL = dryRun.lesson;
        if (nextL.date) {
          const sameDateOthers = data.timetable.filter(
            (o) => o.schoolSessionId === sessionId && o.id !== lessonId && o.date === nextL.date
          );
          const groupClash = sameDateOthers.find(
            (o) => (o.groupName || '').toLowerCase() === (nextL.groupName || '').toLowerCase() &&
              rangesOverlap(nextL.startTime, nextL.endTime, o.startTime, o.endTime)
          );
          if (groupClash) {
            warnings.push(
              `Attention conflit groupe : ${nextL.groupName} a déjà « ${groupClash.lessonTitle} » le ${nextL.date} (${groupClash.startTime}-${groupClash.endTime}).`
            );
          }
          if (nextL.teacherName && nextL.teacherName !== 'Non assigné') {
            const teacherClash = sameDateOthers.find(
              (o) =>
                (o.teacherName || '').toLowerCase() === nextL.teacherName.toLowerCase() &&
                rangesOverlap(nextL.startTime, nextL.endTime, o.startTime, o.endTime)
            );
            if (teacherClash) {
              warnings.push(
                `Attention conflit enseignant : ${nextL.teacherName} enseigne déjà ${teacherClash.groupName} le ${nextL.date} (${teacherClash.startTime}-${teacherClash.endTime}).`
              );
            }
          }
        }

        if (directCommit) {
          const opId = `agt-voice-ttu-${Date.now().toString(36)}`;
          const loadStore = ctx.store?.get || getAppDataAsync;
          const saveStore = ctx.store?.save || saveAppDataAsync;
          const liveData = await loadStore(opId);
          const committed = applyLessonUpdateToState(liveData.timetable, {
            lessonId,
            schoolSessionId: sessionId,
            baseUpdatedAt: liveData.timetable.find((t) => t.id === lessonId)?.updatedAt ?? existing.updatedAt,
            patch,
            performedBy: `${ctx.user.email} (ORM Assistant)`,
          });
          const saved = await saveStore({ timetable: committed.timetable }, opId);
          ctx.onDataMutated?.(saved);
          const verified = saved.timetable.find((l) => l.id === lessonId) || committed.lesson;
          const msg =
            ctx.language === 'en'
              ? `Updated ${verified.groupName}: ${verified.date} ${verified.startTime}-${verified.endTime} (${verified.teacherName}).`
              : `Séance ${verified.groupName} mise à jour : ${verified.date} ${verified.startTime}-${verified.endTime} (${verified.teacherName}).`;
          ctx.artifacts.updatedLesson = verified;
          ctx.artifacts.updatedLessons = [
            ...(ctx.artifacts.updatedLessons || []).filter((l) => l.id !== verified.id),
            verified,
          ];
          ctx.artifacts.appliedMutations = [
            ...(ctx.artifacts.appliedMutations || []),
            { kind: 'PLANNING_LESSON_UPDATE', message: msg, lessonId: verified.id },
          ];
          return {
            ok: true,
            summary: msg,
            data: {
              executed: true,
              lesson: verified,
              warnings,
              message: msg,
            },
          };
        }

        const changesSummary = Object.entries(patch)
          .map(([k, v]) => `${k} → ${v}`)
          .join(', ');

        const conf = registerPendingAction(
          ctx.user.email,
          'PLANNING_LESSON_UPDATE',
          `Modifier le cours ${existing.groupName} (${existing.lessonTitle || existing.id})`,
          `Changements proposés : ${changesSummary}.`,
          warnings,
          [
            {
              id: lessonId,
              label: `${existing.groupName} · ${existing.date || '—'} ${existing.startTime}`,
              detail: `Nouveau : ${nextL.date || '—'} ${nextL.startTime}-${nextL.endTime} · ${nextL.teacherName} · ${nextL.lessonTitle || ''}`,
            },
          ],
          {
            kind: 'PLANNING_LESSON_UPDATE',
            lessonId,
            schoolSessionId: sessionId,
            baseUpdatedAt: existing.updatedAt,
            patch,
          }
        );
        ctx.artifacts.pendingConfirmations = [...(ctx.artifacts.pendingConfirmations || []), conf];
        return {
          ok: true,
          summary: `Modification Planning préparée pour ${existing.groupName}. Confirmation utilisateur requise.`,
          data: conf,
        };
      } catch (err: any) {
        return {
          ok: false,
          error: err instanceof LessonUpdateError ? err.code : 'INVALID_PATCH',
          summary: err?.message || 'Modification Planning invalide.',
        };
      }
    }

    case 'propose_sheets_sync': {
      const { sessionId } = resolveSessionScope(data, rawArgs.schoolSessionId, ctx.activeSessionId);
      const resolved = resolveManualSyncTargets(
        (data.schoolSessions || []).map((s) => ({
          id: s.id,
          shortCode: s.shortCode,
          spreadsheetId: s.spreadsheetId,
        })),
        {
          schoolSessionId: sessionId || undefined,
          activeSessionId: data.activeSessionId,
        }
      );
      if (!resolved.ok) {
        return { ok: false, error: resolved.error, summary: resolved.message };
      }

      const conf = registerPendingAction(
        ctx.user.email,
        'SYNC_SHEETS',
        'Synchroniser depuis Google Sheets (lecture seule)',
        `Importera les nouvelles demandes et actualisera les lignes de ${resolved.sessions.map((s) => s.shortCode).join(', ')} sans modifier le tableur Google.`,
        [],
        resolved.sessions.map((s) => ({
          id: s.id,
          label: s.shortCode,
          detail: 'Synchronisation lecture seule depuis le tableur configuré',
        })),
        {
          kind: 'SYNC_SHEETS',
          sessionIds: resolved.sessions.map((s) => s.id),
        }
      );
      ctx.artifacts.pendingConfirmations = [...(ctx.artifacts.pendingConfirmations || []), conf];
      return {
        ok: true,
        summary: `Synchronisation Google Sheets prête pour ${resolved.sessions.map((s) => s.shortCode).join(', ')}. En attente de confirmation.`,
        data: conf,
      };
    }

    default:
      return {
        ok: false,
        error: 'UNKNOWN_TOOL',
        summary: `Outil « ${toolName} » non autorisé ou inexistant.`,
      };
  }
}

// ---------------------------------------------------------------------------
// Explicit Confirmation Executor (Revalidates Live State Immediately Before Commit)
// ---------------------------------------------------------------------------

export interface ConfirmExecutionOutcome {
  ok: boolean;
  status: number;
  error?: string;
  cancelled?: boolean;
  message: string;
  kind?: PendingActionKind;
  results?: Array<{ id: string; ok: boolean; duplicate?: boolean; message: string }>;
  updatedRequests?: MakeUpRequest[];
  updatedSlots?: MakeUpSlot[];
  updatedLesson?: TimetableSlot;
}

export async function executePendingAgentAction(
  confirmationToken: string,
  user: AuthenticatedUser,
  opts?: {
    cancel?: boolean;
    referenceDate?: Date;
    syncRunner?: typeof syncSessionFromSheet;
    store?: {
      get: (opId: string) => Promise<AppDataPayload>;
      save: (patch: Partial<AppDataPayload>, opId: string) => Promise<AppDataPayload>;
    };
  }
): Promise<ConfirmExecutionOutcome> {
  pruneExpiredPendingActions();
  const action = pendingActions.get(confirmationToken);
  if (!action) {
    return {
      ok: false,
      status: 404,
      error: 'CONFIRMATION_NOT_FOUND',
      message: 'Cette confirmation a expiré ou n’existe plus.',
    };
  }
  if (action.userEmail !== user.email.toLowerCase()) {
    return {
      ok: false,
      status: 403,
      error: 'FORBIDDEN_CONFIRMATION',
      message: 'Cette action appartient à un autre utilisateur.',
    };
  }
  if (action.status === 'EXECUTED') {
    return {
      ok: true,
      status: 200,
      kind: action.kind,
      message: 'Cette action a déjà été exécutée.',
      results: [{ id: action.token, ok: true, duplicate: true, message: 'Déjà exécutée.' }],
    };
  }
  if (action.status === 'EXECUTING') {
    return {
      ok: false,
      status: 409,
      error: 'EXECUTION_IN_PROGRESS',
      message: 'Exécution déjà en cours — patientez un instant.',
    };
  }
  if (action.status === 'CANCELLED') {
    return {
      ok: false,
      status: 409,
      error: 'ACTION_CANCELLED',
      cancelled: true,
      message: 'Cette action a été annulée.',
    };
  }
  if (opts?.cancel) {
    action.status = 'CANCELLED';
    return {
      ok: true,
      status: 200,
      kind: action.kind,
      cancelled: true,
      message: 'Action annulée. Aucune donnée modifiée.',
    };
  }

  action.status = 'EXECUTING';
  const todayISO = getTodayInAlgiers(opts?.referenceDate);
  const performedBy = `${user.email} (Assistant ORM)`;
  const loadStore = opts?.store?.get || getAppDataAsync;
  const saveStore = opts?.store?.save || saveAppDataAsync;

  try {
    if (action.payload.kind === 'PLANNING_LESSON_UPDATE') {
      const p = action.payload;
      const opId = `agt-ttu-${Date.now().toString(36)}`;
      const liveData = await loadStore(opId);
      try {
        const out = applyLessonUpdateToState(liveData.timetable, {
          lessonId: p.lessonId,
          schoolSessionId: p.schoolSessionId,
          baseUpdatedAt: p.baseUpdatedAt,
          patch: p.patch,
          performedBy,
        });
        const saved = await saveStore({ timetable: out.timetable }, opId);
        const verified = saved.timetable.find((l) => l.id === p.lessonId) || out.lesson;
        action.status = 'EXECUTED';
        return {
          ok: true,
          status: 200,
          kind: 'PLANNING_LESSON_UPDATE',
          message: `Leçon ${verified.groupName} mise à jour (${verified.date} ${verified.startTime}-${verified.endTime}).`,
          updatedLesson: verified,
          results: [{ id: p.lessonId, ok: true, message: 'Modification enregistrée.' }],
        };
      } catch (err: any) {
        action.status = 'PENDING';
        return {
          ok: false,
          status: err instanceof LessonUpdateError && err.code === 'STALE_CONFLICT' ? 409 : 422,
          error: err instanceof LessonUpdateError ? err.code : 'LESSON_UPDATE_FAILED',
          message: err?.message || 'Échec de la mise à jour du cours.',
        };
      }
    }

    if (action.payload.kind === 'ASSIGN_MAKEUPS') {
      const items = action.payload.items;
      const results: Array<{ id: string; ok: boolean; duplicate?: boolean; message: string }> = [];
      const updatedRequests: MakeUpRequest[] = [];
      let latestSlots: MakeUpSlot[] | undefined;

      for (const item of items) {
        const opId = `agt-mk-${Date.now().toString(36)}-${results.length}`;
        const liveData = await loadStore(opId);
        const target = liveData.requests.find((r) => r.id === item.requestId);
        if (!target) {
          results.push({ id: item.requestId, ok: false, message: 'Demande introuvable lors de la revalidation.' });
          continue;
        }
        const session = liveData.schoolSessions.find((s) => s.id === target.schoolSessionId);

        if (item.decision === 'rejected') {
          const check = validateTreatmentConfirm(target, liveData.slots, 'rejected');
          if (!check.ok) {
            results.push({ id: item.requestId, ok: false, message: check.message || 'Revalidation refusée.' });
            continue;
          }
          if (check.duplicate) {
            results.push({ id: item.requestId, ok: true, duplicate: true, message: 'Déjà rejetée.' });
            continue;
          }
          const prevSlotId = target.confirmedSlotId;
          const nextSlots = prevSlotId
            ? liveData.slots.map((s) => (s.id === prevSlotId ? { ...s, bookedCount: Math.max(0, s.bookedCount - 1) } : s))
            : liveData.slots;
          const updated: MakeUpRequest = {
            ...target,
            status: 'CANCELLED',
            sourceStatus: 'rejected',
            confirmedSlotId: undefined,
            confirmedLesson: undefined,
            auditLog: [
              {
                id: `aud-${Date.now().toString(36)}`,
                timestamp: new Date().toLocaleString(),
                atISO: new Date().toISOString(),
                action: 'TREATMENT_DECISION',
                performedBy,
                details: 'Demande rejetée via Assistant ORM après confirmation utilisateur.',
              },
              ...target.auditLog,
            ],
          };
          const saved = await saveStore(
            { requests: liveData.requests.map((r) => (r.id === target.id ? updated : r)), slots: nextSlots },
            opId
          );
          updatedRequests.push(saved.requests.find((r) => r.id === target.id)!);
          latestSlots = saved.slots;
          results.push({ id: item.requestId, ok: true, message: `${target.studentName} : rejet enregistré.` });
          continue;
        }

        if (item.lessonId) {
          if (!session) {
            results.push({ id: item.requestId, ok: false, message: 'Session scolaire introuvable.' });
            continue;
          }
          const check = validatePlanningConfirm(target, liveData.timetable, item.lessonId, session, todayISO);
          if (!check.ok) {
            results.push({ id: item.requestId, ok: false, message: check.message || 'Leçon non valide.' });
            continue;
          }
          if (check.duplicate) {
            results.push({ id: item.requestId, ok: true, duplicate: true, message: 'Déjà attribuée à cette leçon.' });
            continue;
          }
          const lesson = liveData.timetable.find((l) => l.id === check.lessonId)!;
          const dayScope = check.scheduledDate === todayISO ? 'planned_today' : 'planned_other_day';
          const prevSlotId = target.confirmedSlotId;
          const nextSlots = prevSlotId
            ? liveData.slots.map((s) => (s.id === prevSlotId ? { ...s, bookedCount: Math.max(0, s.bookedCount - 1) } : s))
            : liveData.slots;
          const updated: MakeUpRequest = {
            ...target,
            status: 'APPROVED',
            sourceStatus: dayScope,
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
            auditLog: [
              {
                id: `aud-${Date.now().toString(36)}`,
                timestamp: new Date().toLocaleString(),
                atISO: new Date().toISOString(),
                action: 'TREATMENT_DECISION',
                performedBy,
                details: `Rattrapage attribué le ${check.scheduledDate} — ${lesson.groupName} ${lesson.startTime} (${lesson.teacherName}) via Assistant ORM.`,
              },
              ...target.auditLog,
            ],
          };
          const saved = await saveStore(
            { requests: liveData.requests.map((r) => (r.id === target.id ? updated : r)), slots: nextSlots },
            opId
          );
          updatedRequests.push(saved.requests.find((r) => r.id === target.id)!);
          latestSlots = saved.slots;
          results.push({
            id: item.requestId,
            ok: true,
            message: `${target.studentName} → ${lesson.groupName} (${lesson.date} ${lesson.startTime}) confirmé.`,
          });
          continue;
        }

        if (item.slotId) {
          const check = validateTreatmentConfirm(
            target,
            liveData.slots,
            'scheduled',
            item.slotId,
            item.scheduledDate,
            todayISO
          );
          if (!check.ok) {
            results.push({ id: item.requestId, ok: false, message: check.message || 'Créneau invalide.' });
            continue;
          }
          if (check.duplicate) {
            results.push({ id: item.requestId, ok: true, duplicate: true, message: 'Déjà attribuée à ce créneau.' });
            continue;
          }
          const slot = liveData.slots.find((s) => s.id === check.slotId)!;
          const dayScope = check.scheduledDate === todayISO ? 'planned_today' : 'planned_other_day';
          const prevSlotId = target.confirmedSlotId;
          const nextSlots = liveData.slots.map((s) => {
            if (s.id === slot.id && s.id !== prevSlotId) return { ...s, bookedCount: s.bookedCount + 1 };
            if (prevSlotId && s.id === prevSlotId) return { ...s, bookedCount: Math.max(0, s.bookedCount - 1) };
            return s;
          });
          const updated: MakeUpRequest = {
            ...target,
            status: 'APPROVED',
            sourceStatus: dayScope,
            scheduledDate: check.scheduledDate,
            proposedSlotId: slot.id,
            confirmedSlotId: slot.id,
            confirmedLesson: undefined,
            availabilityStatus: 'BOOKING_APPROVED',
            auditLog: [
              {
                id: `aud-${Date.now().toString(36)}`,
                timestamp: new Date().toLocaleString(),
                atISO: new Date().toISOString(),
                action: 'TREATMENT_DECISION',
                performedBy,
                details: `Rattrapage attribué le ${check.scheduledDate} — créneau ${slot.lessonTitle} ${slot.startTime} (${slot.teacherName}) via Assistant ORM.`,
              },
              ...target.auditLog,
            ],
          };
          const saved = await saveStore(
            { requests: liveData.requests.map((r) => (r.id === target.id ? updated : r)), slots: nextSlots },
            opId
          );
          updatedRequests.push(saved.requests.find((r) => r.id === target.id)!);
          latestSlots = saved.slots;
          results.push({
            id: item.requestId,
            ok: true,
            message: `${target.studentName} → ${slot.lessonTitle} (${check.scheduledDate}) confirmé.`,
          });
        }
      }

      action.status = 'EXECUTED';
      const okCount = results.filter((r) => r.ok).length;
      const failCount = results.length - okCount;
      return {
        ok: okCount > 0 || failCount === 0,
        status: 200,
        kind: 'ASSIGN_MAKEUPS',
        message:
          failCount === 0
            ? `${okCount} attribution(s) enregistrée(s) avec succès.`
            : `${okCount} réussie(s), ${failCount} en échec.`,
        results,
        updatedRequests,
        updatedSlots: latestSlots,
      };
    }

    if (action.payload.kind === 'SYNC_SHEETS') {
      const liveData = await loadStore(`agt-sync-${Date.now().toString(36)}`);
      const runSync = opts?.syncRunner || syncSessionFromSheet;
      const collector: { lastData?: AppDataPayload } = { lastData: liveData };
      const syncResults = [];
      for (const sid of action.payload.sessionIds) {
        const s = liveData.schoolSessions.find((sess) => sess.id === sid);
        if (!s || !s.spreadsheetId) continue;
        syncResults.push(
          await runSync(
            {
              id: s.id,
              shortCode: s.shortCode,
              spreadsheetId: s.spreadsheetId,
              worksheetName: '',
            },
            !opts?.syncRunner ? { deferStamp: true, collector } : undefined
          )
        );
      }
      if (syncResults.length > 0 && !opts?.syncRunner) {
        await stampSyncStatus(syncResults, {
          appendHistory: true,
          baseData: collector.lastData,
        });
      }
      action.status = 'EXECUTED';
      return {
        ok: true,
        status: 200,
        kind: 'SYNC_SHEETS',
        message:
          syncResults.length === 0
            ? 'Aucune session configurée à synchroniser.'
            : syncResults
                .map(
                  (r) =>
                    `${r.shortCode}: ${r.outcome} (${r.fresh} nouvelle(s), ${r.refreshed} actualisée(s), ${r.conflicts} conflit(s))`
                )
                .join(' · '),
        results: syncResults.map((r) => ({
          id: r.sessionId,
          ok: r.outcome === 'synced',
          message:
            r.outcome === 'synced'
              ? `${r.fresh} nouvelle(s), ${r.refreshed} actualisée(s), ${r.unchanged} inchangée(s)`
              : `Échec (${r.errorCode || r.skipReason || 'SYNC_FAILED'})`,
        })),
      };
    }

    action.status = 'EXECUTED';
    return { ok: false, status: 400, error: 'UNSUPPORTED_ACTION', message: 'Action inconnue.' };
  } catch (err: any) {
    action.status = 'PENDING';
    return {
      ok: false,
      status: 500,
      error: 'EXECUTION_FAILED',
      message: err?.message || 'Échec de l’exécution de l’action confirmée.',
    };
  }
}
