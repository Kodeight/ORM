/**
 * @file sheetsSync.ts
 * Server-side automatic Google Sheets → ORM synchronization.
 *
 * Triggered by Vercel Cron (`GET /api/cron/sheets-sync`) or manually via
 * `POST /api/sheets/sync`, independent of whether ORM is open in a browser.
 * The client's existing 30s polling picks up synced records without refresh.
 *
 * Uses the SAME pipeline as manual import (runSheetsImport with tab
 * fallback + header mapping + request builder + reconciliation), so
 * automatic and manual imports produce identical records. Read-only on the
 * sheet. Decisions preserved. Transient Google failures are retried.
 */
import {
  extractSpreadsheetId,
  fetchSheetRowsWithColors,
  isPlaceholderSpreadsheetId,
} from './googleSheets.ts';
import { runSheetsImport } from './sheetsRoutes.ts';
import { listWorksheets } from './googleSheets.ts';
import { mapSheetRowsToPreview, previewRowToRequest } from '../services/sheetsPreview.ts';
import {
  collapseExactDuplicateIds,
  reconcileImport,
  repairFabricatedImportFields,
  restoreAutoReleasedRejections,
} from '../services/planningManage.ts';
import { AppDataPayload, getAppDataAsync, saveAppDataAsync } from './dataStore.ts';
import type { MakeUpRequest, SchoolSession, SessionSyncHistoryEntry } from '../types/index.ts';

if (typeof window !== 'undefined') {
  throw new Error('FATAL: src/server/sheetsSync.ts is server-only and must never be loaded in browser bundles.');
}

export interface SyncSessionConfig {
  id: string;
  shortCode: string;
  spreadsheetId?: string;
  worksheetName?: string;
}

export type SyncTargetResolution =
  | { ok: true; session: SyncSessionConfig }
  | { ok: false; status: number; error: string; message: string };

/**
 * Resolves the one session a manual sync is allowed to touch. Pure so the
 * route cannot fall back to "sync everything" when the selected session is
 * missing, unknown, or has no real spreadsheet saved.
 */
export function resolveSyncTarget(
  sessions: SyncSessionConfig[],
  rawSessionId: unknown
): SyncTargetResolution {
  if (typeof rawSessionId !== 'string' || !rawSessionId.trim()) {
    return {
      ok: false,
      status: 400,
      error: 'MISSING_SESSION_ID',
      message: 'Sélectionnez la session à synchroniser.',
    };
  }
  const session = sessions.find((s) => s.id === rawSessionId.trim());
  if (!session) {
    return {
      ok: false,
      status: 404,
      error: 'SESSION_NOT_FOUND',
      message: "La session sélectionnée n'existe plus.",
    };
  }
  const spreadsheetId = extractSpreadsheetId(session.spreadsheetId);
  if (!spreadsheetId) {
    return {
      ok: false,
      status: 400,
      error: 'SESSION_NOT_CONFIGURED',
      message:
        "Aucun tableur Google n'est enregistré pour cette session. Enregistrez son URL dans Importer avant de synchroniser.",
    };
  }
  if (isPlaceholderSpreadsheetId(spreadsheetId)) {
    return {
      ok: false,
      status: 400,
      error: 'SHEETS_PLACEHOLDER_ID',
      message:
        "Le tableur enregistré est un exemple ou un espace réservé. Enregistrez l'URL du vrai tableur de la session.",
    };
  }
  return { ok: true, session: { ...session, spreadsheetId } };
}

export type ManualSyncTargetsResolution =
  | { ok: true; sessions: SyncSessionConfig[] }
  | { ok: false; status: number; error: string; message: string };

export interface ManualSyncResolveInput {
  schoolSessionId?: unknown;
  spreadsheetId?: unknown;
  activeSessionId?: unknown;
}

/**
 * Resolves manual sync target(s) without letting a missing Session ID block a
 * valid spreadsheet link.
 * - Explicit non-empty `schoolSessionId`: resolves that exact session (and accepts
 *   an explicit `spreadsheetId` if the session has none saved yet).
 * - Omitted/empty `schoolSessionId` with `spreadsheetId`: validates the spreadsheet
 *   directly and binds it to the matching/active session or a safe fallback scope.
 * - Neither `schoolSessionId` nor `spreadsheetId`: syncs the configured active
 *   session or all configured sessions.
 */
export function resolveManualSyncTargets(
  sessions: SyncSessionConfig[],
  input: ManualSyncResolveInput
): ManualSyncTargetsResolution {
  const trimmedSessionId =
    typeof input.schoolSessionId === 'string' ? input.schoolSessionId.trim() : '';
  const bodySheetId =
    typeof input.spreadsheetId === 'string' ? extractSpreadsheetId(input.spreadsheetId) : '';

  if (trimmedSessionId) {
    const session = sessions.find((s) => s.id === trimmedSessionId);
    if (!session) {
      return {
        ok: false,
        status: 404,
        error: 'SESSION_NOT_FOUND',
        message: "La session sélectionnée n'existe plus.",
      };
    }
    const savedSheetId = extractSpreadsheetId(session.spreadsheetId);
    const chosenId = savedSheetId || bodySheetId;
    if (!chosenId) {
      return {
        ok: false,
        status: 400,
        error: 'SESSION_NOT_CONFIGURED',
        message:
          "Aucun tableur Google n'est enregistré pour cette session. Enregistrez son URL dans Importer avant de synchroniser.",
      };
    }
    if (isPlaceholderSpreadsheetId(chosenId)) {
      return {
        ok: false,
        status: 400,
        error: 'SHEETS_PLACEHOLDER_ID',
        message:
          "Le tableur enregistré est un exemple ou un espace réservé. Enregistrez l'URL du vrai tableur de la session.",
      };
    }
    return { ok: true, sessions: [{ ...session, spreadsheetId: chosenId }] };
  }

  if (typeof input.spreadsheetId === 'string' && input.spreadsheetId.trim()) {
    if (!bodySheetId) {
      return {
        ok: false,
        status: 400,
        error: 'MISSING_SPREADSHEET_ID',
        message: 'ID du tableur Google requis.',
      };
    }
    if (isPlaceholderSpreadsheetId(bodySheetId)) {
      return {
        ok: false,
        status: 400,
        error: 'SHEETS_PLACEHOLDER_ID',
        message:
          "Le tableur fourni est un exemple ou un espace réservé. Renseignez l'URL du vrai tableur.",
      };
    }
    const activeId =
      typeof input.activeSessionId === 'string' ? input.activeSessionId.trim() : '';
    const matched =
      sessions.find((s) => extractSpreadsheetId(s.spreadsheetId) === bodySheetId) ||
      (activeId ? sessions.find((s) => s.id === activeId) : undefined) ||
      sessions[0];
    const target: SyncSessionConfig = matched
      ? { ...matched, spreadsheetId: bodySheetId }
      : { id: activeId || 'sess-default', shortCode: 'SESS', spreadsheetId: bodySheetId };
    return { ok: true, sessions: [target] };
  }

  const configured = sessions
    .map((s) => ({ ...s, spreadsheetId: extractSpreadsheetId(s.spreadsheetId) }))
    .filter((s) => Boolean(s.spreadsheetId) && !isPlaceholderSpreadsheetId(s.spreadsheetId));

  if (configured.length === 0) {
    return {
      ok: false,
      status: 400,
      error: 'SESSION_NOT_CONFIGURED',
      message:
        "Aucun tableur Google n'est enregistré. Renseignez un lien Google Sheet dans Importer avant de synchroniser.",
    };
  }

  const activeId =
    typeof input.activeSessionId === 'string' ? input.activeSessionId.trim() : '';
  const activeConfigured = activeId ? configured.find((s) => s.id === activeId) : undefined;
  return {
    ok: true,
    sessions: activeConfigured ? [activeConfigured] : configured,
  };
}

export interface RejectedSample {
  row: number;
  errors: string[];
}

export interface SessionSyncResult {
  sessionId: string;
  shortCode: string;
  /** Outcome: synced | skipped (no config) | failed (error). */
  outcome: 'synced' | 'skipped' | 'failed';
  inspected: number;
  /** Valid rows mapped to requests (fresh + matched-existing). */
  valid: number;
  fresh: number;
  /** Existing rows whose source fields were backfilled/refreshed. */
  refreshed: number;
  /** Existing rows with no source-field/color change (nothing written). */
  unchanged: number;
  conflicts: number;
  skippedRows: number;
  failedRows: number;
  /** Worksheet tab actually read (empty when nothing was read). */
  tab: string;
  /** First invalid rows (row numbers + generic reasons, no student data). */
  rejectedSample: RejectedSample[];
  skipReason?: string;
  errorCode?: string;
}

export type { SessionSyncHistoryEntry, SessionSyncHistoryEntry as SyncHistoryEntry };

const SYNC_HISTORY_CAP = 10;

export interface SheetsSyncSummary {
  completedAt: string;
  sessions: SessionSyncResult[];
}

const TRANSIENT_CODES = new Set([
  'SHEETS_RATE_LIMITED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'fetch failed',
]);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** True for retryable transient failures (rate limits, network blips). Exported for tests. */
export function isSyncErrorTransient(err: any): boolean {
  const code = String(err?.code || err?.cause?.code || '');
  const msg = String(err?.message || '');
  if (TRANSIENT_CODES.has(code)) return true;
  return /rate limit|quota exceeded|too many requests|timeout|timed out|temporar|network|fetch failed|econnreset|enotfound|eai_again/i.test(
    msg
  );
}

function isTransient(err: any): boolean {
  return isSyncErrorTransient(err);
}

/** Retries transient Google fetch failures (2 retries, backoff). */
async function fetchWithRetry(
  sheetId: string,
  tab: string,
  attempts = 3
): Promise<Awaited<ReturnType<typeof fetchSheetRowsWithColors>>> {
  let lastErr: any = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await fetchSheetRowsWithColors(sheetId, tab);
    } catch (err: any) {
      lastErr = err;
      if (!isTransient(err) || attempt === attempts) throw err;
      await sleep(1000 * attempt);
    }
  }
  throw lastErr;
}

/**
 * Pure merge of one session's reconciliation result into the full store.
 * `nextRequests` already contains every scoped record exactly once (fresh +
 * preserved existing); only other sessions are appended. Exact same-ID
 * copies are collapsed. Exported for regression tests.
 */
export function mergeSessionRequests(
  currentRequests: MakeUpRequest[],
  sessionId: string,
  nextRequests: MakeUpRequest[]
): { requests: MakeUpRequest[]; collapsedCount: number } {
  const otherRequests = currentRequests.filter((rq) => rq.schoolSessionId !== sessionId);
  return collapseExactDuplicateIds([...otherRequests, ...nextRequests]);
}

export interface SyncExecutionOptions {
  deferStamp?: boolean;
  collector?: { lastData?: AppDataPayload };
}

function buildSyncHistoryEntry(result: SessionSyncResult): SessionSyncHistoryEntry {
  return {
    at: new Date().toISOString(),
    tab: result.tab,
    inspected: result.inspected,
    fresh: result.fresh,
    refreshed: result.refreshed,
    conflicts: result.conflicts,
    skipped: result.skippedRows,
    outcome: result.outcome,
    errorCode: result.errorCode,
  };
}

function withAppendedHistory(
  sessions: SchoolSession[],
  result: SessionSyncResult,
  entry: SessionSyncHistoryEntry
): SchoolSession[] {
  return sessions.map((s) => {
    if (s.id !== result.sessionId) return s;
    const history = appendSyncHistory(
      ((s as { syncHistory?: SessionSyncHistoryEntry[] }).syncHistory) || [],
      entry
    );
    return { ...s, syncHistory: history };
  });
}

/**
 * Syncs one configured session. Never throws: failures are reported per
 * session so one broken spreadsheet cannot block the others.
 */
export async function syncSessionFromSheet(
  session: SyncSessionConfig,
  options?: SyncExecutionOptions
): Promise<SessionSyncResult> {
  const base: SessionSyncResult = {
    sessionId: session.id,
    shortCode: session.shortCode,
    outcome: 'synced',
    inspected: 0,
    valid: 0,
    fresh: 0,
    refreshed: 0,
    unchanged: 0,
    conflicts: 0,
    skippedRows: 0,
    failedRows: 0,
    tab: '',
    rejectedSample: [],
  };

  const spreadsheetId = extractSpreadsheetId(session.spreadsheetId);
  if (!spreadsheetId) {
    return {
      ...base,
      outcome: 'skipped',
      skipReason: 'SESSION_NOT_CONFIGURED',
    };
  }
  if (isPlaceholderSpreadsheetId(spreadsheetId)) {
    return {
      ...base,
      outcome: 'skipped',
      skipReason: 'SHEETS_PLACEHOLDER_ID',
    };
  }

  try {
    // Same core as manual import: tab optional with honest fallback.
    const imported = await runSheetsImport(
      {
        spreadsheetId,
        // Worksheet selection is automatic (form responses tab); any legacy
        // stored tab name is ignored so a "Class Data" dump is never read.
        worksheetName: '',
        schoolSessionId: session.id,
      },
      {
        fetchRows: (id, tab) => fetchWithRetry(id, tab),
        findSession: async (id: string) =>
          id === session.id ? { id: session.id, spreadsheetId } : null,
        listTabs: async (id: string) => listWorksheets(id),
      }
    );
    const report = mapSheetRowsToPreview(imported.rows, session.shortCode);
    const validRows = report.rows.filter((r) => r.isValid);
    const rejectedRows = report.rows.filter((r) => !r.isValid);
    const tabLabel = imported.worksheetResolved || imported.source.sheetTitle || '';

    // One malformed row must never abort the whole batch: isolate failures.
    const incoming: ReturnType<typeof previewRowToRequest>[] = [];
    let failedRows = 0;
    for (const r of validRows) {
      try {
        incoming.push(
          previewRowToRequest(r, {
            sessionId: session.id,
            sessionShortCode: session.shortCode,
            performedBy: 'Synchronisation automatique',
            tabLabel,
          })
        );
      } catch {
        failedRows += 1;
      }
    }
    const rejectedSample: RejectedSample[] = rejectedRows.slice(0, 3).map((r) => ({
      row: r.rowNumber,
      errors: (r.validationErrors || []).slice(0, 3),
    }));

    const current = await getAppDataAsync('sheets-sync:base');
    // Repair legacy duplicates and reverse the short-lived auto-release
    // before reconciling, so a previously rejected red row cannot be
    // reported or persisted as non traitée on this sync.
    const collapsed = collapseExactDuplicateIds(current.requests);
    const normalized = restoreAutoReleasedRejections(collapsed.requests);
    const currentRequests = normalized.requests;
    const scoped = currentRequests.filter((rq) => rq.schoolSessionId === session.id);
    const prevExceptions = current.exceptions.filter((e) => e.schoolSessionId === session.id);
    const {
      nextRequests,
      nextExceptions,
      freshCount,
      conflictCount,
      refreshedCount,
      unchangedCount,
    } = reconcileImport(scoped, incoming, prevExceptions);

    // The previous merge appended scoped records absent from the latest
    // fetch a SECOND time, so every sync duplicated them and new rows never
    // surfaced cleanly. `mergeSessionRequests` appends other sessions only.
    const merged = mergeSessionRequests(currentRequests, session.id, nextRequests);
    const otherExceptions = current.exceptions.filter((e) => e.schoolSessionId !== session.id);
    // Same audited legacy repair as the client load path.
    const repaired = repairFabricatedImportFields(merged.requests);

    const exceptionsChanged =
      nextExceptions.length !== prevExceptions.length ||
      JSON.stringify(nextExceptions) !== JSON.stringify(prevExceptions);
    const dataChanged =
      freshCount > 0 ||
      refreshedCount > 0 ||
      conflictCount > 0 ||
      collapsed.collapsedCount > 0 ||
      normalized.restoredCount > 0 ||
      merged.collapsedCount > 0 ||
      repaired.repairedCount > 0 ||
      exceptionsChanged;

    const result: SessionSyncResult = {
      ...base,
      inspected: report.totalRead,
      valid: validRows.length,
      fresh: freshCount,
      refreshed: refreshedCount,
      unchanged: unchangedCount,
      conflicts: conflictCount,
      skippedRows: rejectedRows.length,
      failedRows,
      tab: tabLabel,
      rejectedSample,
    };

    if (options?.deferStamp) {
      if (dataChanged) {
        const saved = await saveAppDataAsync(
          {
            requests: repaired.requests,
            exceptions: [...otherExceptions, ...nextExceptions],
          },
          'sheets-sync:write',
          { baseData: current }
        );
        if (options.collector) options.collector.lastData = saved;
      } else if (options.collector) {
        options.collector.lastData = current;
      }
      return result;
    }

    const stampedSessions = withAppendedHistory(
      current.schoolSessions || [],
      result,
      buildSyncHistoryEntry(result)
    );
    const saved = await saveAppDataAsync(
      {
        ...(dataChanged
          ? {
              requests: repaired.requests,
              exceptions: [...otherExceptions, ...nextExceptions],
            }
          : {}),
        schoolSessions: stampedSessions,
      },
      'sheets-sync:write',
      { baseData: current }
    );
    if (options?.collector) options.collector.lastData = saved;
    return result;
  } catch (err: any) {
    const failed: SessionSyncResult = {
      ...base,
      outcome: 'failed',
      errorCode: err?.code || err?.message || 'SYNC_FAILED',
    };
    if (!options?.deferStamp) {
      await stampSyncHistory(failed);
    }
    return failed;
  }
}

/** Pure bounded history append (last N runs). Exported for tests. */
export function appendSyncHistory(
  prev: SessionSyncHistoryEntry[] | undefined,
  entry: SessionSyncHistoryEntry
): SessionSyncHistoryEntry[] {
  return [...(prev || []), entry].slice(-SYNC_HISTORY_CAP);
}

/**
 * Appends a bounded per-session sync-history entry (last runs with tab +
 * counts + outcome) so every sync is observable from the Imports UI.
 * Best-effort: history stamping never fails the sync itself.
 */
async function stampSyncHistory(result: SessionSyncResult): Promise<void> {
  try {
    const latest = await getAppDataAsync('sheets-sync:history');
    const stamped = withAppendedHistory(
      latest.schoolSessions || [],
      result,
      buildSyncHistoryEntry(result)
    );
    await saveAppDataAsync({ schoolSessions: stamped }, 'sheets-sync:history', { baseData: latest });
  } catch {
    // History stamping is best-effort; the synced records already persisted.
  }
}

/** Human-readable, secret-free sync outcome for the session status card. */
export function formatSyncResultSummary(r: SessionSyncResult): string {
  return r.outcome === 'synced'
    ? `OK ${r.fresh} nouvelles, ${r.refreshed} actualisée(s), ${r.unchanged} inchangée(s), ${r.conflicts} conflit(s), ${r.skippedRows} ignorée(s) sur ${r.inspected}`
    : r.outcome === 'skipped'
      ? `Ignorée (${r.skipReason || 'non configurée'})`
      : `Échec (${r.errorCode || 'SYNC_FAILED'})`;
}

/**
 * Persists per-session last-sync status for the UI status display. Works for
 * one selected session (manual header sync) or the inactive cron sweep.
 * Best-effort: a status write can never invalidate synced records.
 */
export async function stampSyncStatus(
  results: SessionSyncResult[],
  options?: { appendHistory?: boolean; baseData?: AppDataPayload }
): Promise<string> {
  const completedAt = new Date().toISOString();
  try {
    const latest = options?.baseData ?? (await getAppDataAsync('sheets-sync:stamp'));
    const byId = new Map(results.map((r) => [r.sessionId, r]));
    const stamped = (latest.schoolSessions || []).map((s) => {
      const r = byId.get(s.id);
      if (!r) return s;
      const history = options?.appendHistory
        ? appendSyncHistory(
            ((s as { syncHistory?: SessionSyncHistoryEntry[] }).syncHistory) || [],
            buildSyncHistoryEntry(r)
          )
        : (s as { syncHistory?: SessionSyncHistoryEntry[] }).syncHistory;
      return {
        ...s,
        ...(history ? { syncHistory: history } : {}),
        lastSyncedAt: completedAt,
        lastSyncResult: formatSyncResultSummary(r),
      };
    });
    await saveAppDataAsync({ schoolSessions: stamped }, 'sheets-sync:stamp', { baseData: latest });
  } catch {
    // Status stamping is best-effort; the record sync already persisted.
  }
  return completedAt;
}

/**
 * Syncs every school session that has a spreadsheet configured.
 * Sessions without configuration are reported as skipped, never failed.
 * Persists per-session last-sync status for the UI status display.
 */
export async function syncAllSessionsFromSheets(): Promise<SheetsSyncSummary> {
  const data = await getAppDataAsync('sheets-sync:list');
  const collector: { lastData?: AppDataPayload } = { lastData: data };
  const sessions: SessionSyncResult[] = [];
  for (const s of data.schoolSessions || []) {
    sessions.push(
      await syncSessionFromSheet(
        {
          id: s.id,
          shortCode: s.shortCode,
          spreadsheetId: (s as { spreadsheetId?: string }).spreadsheetId,
          worksheetName: '',
        },
        { deferStamp: true, collector }
      )
    );
  }
  const completedAt = await stampSyncStatus(sessions, {
    appendHistory: true,
    baseData: collector.lastData,
  });
  return { completedAt, sessions };
}
