/**
 * @file sheetsSync.ts
 * Server-side automatic Google Sheets → ORM synchronization.
 *
 * Triggered by Vercel Cron (`GET /api/cron/sheets-sync`) or manually via
 * `POST /api/sheets/sync`, independent of whether ORM is open in a browser.
 * The client's existing 30s polling picks up synced records without refresh.
 *
 * Uses the SAME pure pipeline as manual import (header mapping +
 * request builder + reconciliation), so automatic and manual imports
 * produce identical records. Read-only on the sheet. Decisions preserved.
 */
import { fetchSheetRowsWithColors } from './googleSheets.ts';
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
  fresh: number;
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
    fresh: 0,
    conflicts: 0,
    skippedRows: 0,
    failedRows: 0,
  };

  const spreadsheetId = (session.spreadsheetId || '').trim();
  const worksheetName = (session.worksheetName || '').trim();
  if (!spreadsheetId || !worksheetName) {
    return {
      ...base,
      outcome: 'skipped',
      skipReason: 'SESSION_NOT_CONFIGURED',
    };
  }

  try {
    const fetched = await fetchSheetRowsWithColors(spreadsheetId, worksheetName);
    const report = mapSheetRowsToPreview(fetched.rows, session.shortCode);
    const validRows = report.rows.filter((r) => r.isValid);
    const rejectedRows = report.rows.filter((r) => !r.isValid);

    const incoming = validRows.map((r) =>
      previewRowToRequest(r, {
        sessionId: session.id,
        sessionShortCode: session.shortCode,
        performedBy: 'Synchronisation automatique',
        tabLabel: fetched.sheetTitle || worksheetName,
      })
    );

    const current = await getAppDataAsync('sheets-sync:base');
    const scoped = current.requests.filter((rq) => rq.schoolSessionId === session.id);
    const { nextRequests, nextExceptions, freshCount, conflictCount } = reconcileImport(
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
      fresh: freshCount,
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
  return { completedAt: new Date().toISOString(), sessions };
}
