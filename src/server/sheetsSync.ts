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
import { fetchSheetRowsWithColors } from './googleSheets.ts';
import { runSheetsImport } from './sheetsRoutes.ts';
import { listWorksheets } from './googleSheets.ts';
import { mapSheetRowsToPreview, previewRowToRequest } from '../services/sheetsPreview.ts';
import { reconcileImport, repairFabricatedImportFields } from '../services/planningManage.ts';
import { getAppDataAsync, saveAppDataAsync } from './dataStore.ts';

if (typeof window !== 'undefined') {
  throw new Error('FATAL: src/server/sheetsSync.ts is server-only and must never be loaded in browser bundles.');
}

export interface SyncSessionConfig {
  id: string;
  shortCode: string;
  spreadsheetId?: string;
  worksheetName?: string;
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
  conflicts: number;
  skippedRows: number;
  failedRows: number;
  skipReason?: string;
  errorCode?: string;
}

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
 * Syncs one configured session. Never throws: failures are reported per
 * session so one broken spreadsheet cannot block the others.
 */
export async function syncSessionFromSheet(
  session: SyncSessionConfig
): Promise<SessionSyncResult> {
  const base: SessionSyncResult = {
    sessionId: session.id,
    shortCode: session.shortCode,
    outcome: 'synced',
    inspected: 0,
    valid: 0,
    fresh: 0,
    refreshed: 0,
    conflicts: 0,
    skippedRows: 0,
    failedRows: 0,
  };

  const spreadsheetId = (session.spreadsheetId || '').trim();
  if (!spreadsheetId) {
    return {
      ...base,
      outcome: 'skipped',
      skipReason: 'SESSION_NOT_CONFIGURED',
    };
  }

  try {
    // Same core as manual import: tab optional with honest fallback.
    const imported = await runSheetsImport(
      {
        spreadsheetId,
        worksheetName: (session.worksheetName || '').trim(),
        schoolSessionId: session.id,
      },
      {
        fetchRows: (id, tab) => fetchWithRetry(id, tab),
        findSession: async (id: string) =>
          id === session.id
            ? { id: session.id, spreadsheetId: session.spreadsheetId }
            : null,
        listTabs: async (id: string) => listWorksheets(id),
      }
    );
    const report = mapSheetRowsToPreview(imported.rows, session.shortCode);
    const validRows = report.rows.filter((r) => r.isValid);
    const rejectedRows = report.rows.filter((r) => !r.isValid);

    const incoming = validRows.map((r) =>
      previewRowToRequest(r, {
        sessionId: session.id,
        sessionShortCode: session.shortCode,
        performedBy: 'Synchronisation automatique',
        tabLabel: imported.worksheetResolved || imported.source.sheetTitle || session.worksheetName || '',
      })
    );

    const current = await getAppDataAsync('sheets-sync:base');
    const scoped = current.requests.filter((rq) => rq.schoolSessionId === session.id);
    const { nextRequests, nextExceptions, freshCount, conflictCount, refreshedCount } = reconcileImport(
      scoped,
      incoming,
      current.exceptions.filter((e) => e.schoolSessionId === session.id)
    );

    // Merge back without touching other sessions' records.
    const incomingIds = new Set(incoming.map((r) => r.id));
    const untouched = current.requests.filter(
      (rq) => rq.schoolSessionId !== session.id || !incomingIds.has(rq.id)
    );
    // nextRequests already contains fresh + updated scoped records.
    const scopedIds = new Set(scoped.map((r) => r.id));
    const mergedScoped = nextRequests.filter((rq) => scopedIds.has(rq.id) || incomingIds.has(rq.id));
    const otherExceptions = current.exceptions.filter((e) => e.schoolSessionId !== session.id);
    // Same audited legacy repair as the client load path.
    const repaired = repairFabricatedImportFields([...untouched, ...mergedScoped]);

    await saveAppDataAsync(
      { requests: repaired.requests, exceptions: [...otherExceptions, ...nextExceptions] },
      'sheets-sync:write'
    );

    return {
      ...base,
      inspected: report.totalRead,
      valid: validRows.length,
      fresh: freshCount,
      refreshed: refreshedCount,
      conflicts: conflictCount,
      skippedRows: rejectedRows.length,
      failedRows: 0,
    };
  } catch (err: any) {
    return {
      ...base,
      outcome: 'failed',
      errorCode: err?.code || err?.message || 'SYNC_FAILED',
    };
  }
}

/**
 * Syncs every school session that has a spreadsheet configured.
 * Sessions without configuration are reported as skipped, never failed.
 * Persists per-session last-sync status for the UI status display.
 */
export async function syncAllSessionsFromSheets(): Promise<SheetsSyncSummary> {
  const data = await getAppDataAsync('sheets-sync:list');
  const sessions: SessionSyncResult[] = [];
  for (const s of data.schoolSessions || []) {
    sessions.push(
      await syncSessionFromSheet({
        id: s.id,
        shortCode: s.shortCode,
        spreadsheetId: (s as { spreadsheetId?: string }).spreadsheetId,
        worksheetName: (s as { worksheetName?: string }).worksheetName,
      })
    );
  }
  const completedAt = new Date().toISOString();
  try {
    const latest = await getAppDataAsync('sheets-sync:stamp');
    const byId = new Map(sessions.map((r) => [r.sessionId, r]));
    const stamped = (latest.schoolSessions || []).map((s) => {
      const r = byId.get(s.id);
      if (!r) return s;
      const summary =
        r.outcome === 'synced'
          ? `OK ${r.fresh} nouvelles, ${r.refreshed} actualisée(s), ${r.conflicts} conflit(s), ${r.skippedRows} ignorée(s) sur ${r.inspected}`
          : r.outcome === 'skipped'
            ? `Ignorée (${r.skipReason || 'non configurée'})`
            : `Échec (${r.errorCode || 'SYNC_FAILED'})`;
      return { ...s, lastSyncedAt: completedAt, lastSyncResult: summary };
    });
    await saveAppDataAsync({ schoolSessions: stamped }, 'sheets-sync:stamp');
  } catch {
    // Status stamping is best-effort; record sync already persisted.
  }
  return { completedAt, sessions };
}
