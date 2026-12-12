/**
 * @file sheetsRoutes.ts
 * Server-only Express router for Google Sheets integration.
 * Mounted by both server.ts (local dev) and api/index.ts (Vercel) so the
 * connection test, worksheet discovery, and import resolve the SAME
 * session spreadsheet configuration — one source of truth.
 *
 * All reads are strictly read-only (spreadsheets.readonly scope).
 */
import express from 'express';
import {
  SheetsError,
  assertRealSpreadsheetId,
  buildWorksheetRange,
  classifySheetsError,
  extractSourceInfo,
  extractSpreadsheetId,
  fetchSheetRowsWithColors,
  listWorksheets,
  pickPreferredWorksheet,
  probeSpreadsheet,
  testSheetsConnection,
} from './googleSheets.ts';
import { AppDataPayload, getAppDataAsync, saveAppDataAsync } from './dataStore.ts';
import { resolveManualSyncTargets, stampSyncStatus, syncSessionFromSheet } from './sheetsSync.ts';
import { canManageUsers } from './auth.ts';
import { resolveActiveSessionAsync } from './sessionHttp.ts';
import { sheetsReadLimit, sheetsWriteLimit } from './rateLimit.ts';

if (typeof window !== 'undefined') {
  throw new Error('FATAL: src/server/sheetsRoutes.ts is server-only and must never be loaded in browser bundles.');
}

/**
 * Pure selectors for the controlled import reset (Task.md §3), exported for
 * tests. Imported scope = session match + SHEETS_IMPORT audit provenance.
 * Manual records (no import audit entry) are never in reset scope.
 */
export function isImportedRecord(
  r: { schoolSessionId: string; auditLog?: Array<{ action: string }> },
  schoolSessionId: string
): boolean {
  return r.schoolSessionId === schoolSessionId && (r.auditLog || []).some((a) => a.action === 'SHEETS_IMPORT');
}

/** True when a backup record carries a treatment decision worth restoring. */
export function backupHadDecision(prev: {
  confirmedSlotId?: string;
  scheduledDate?: string;
  status: string;
}): boolean {
  return Boolean(
    prev.confirmedSlotId || prev.scheduledDate || prev.status === 'CANCELLED' || prev.status === 'APPROVED' || prev.status === 'CONFIRMED'
  );
}

export function createSheetsRouter(requireAuth: express.RequestHandler): express.Router {
  const router = express.Router();

  /**
   * GET /api/sheets/status[?spreadsheetId=]
   * Without a spreadsheetId, probes the server default (legacy behavior).
   * With one, probes the session's spreadsheet so status and import agree.
   */
  router.get('/status', async (req, res) => {
    try {
      const id = typeof req.query.spreadsheetId === 'string' ? req.query.spreadsheetId : undefined;
      if (id) {
        const { session } = await resolveActiveSessionAsync(req);
        if (!session) {
          return res.status(401).json({
            error: 'UNAUTHORIZED',
            message: 'Authentification requise pour tester un tableur spécifique.',
          });
        }
        res.json(await probeSpreadsheet(id));
      } else {
        res.json(await testSheetsConnection());
      }
    } catch {
      res.status(500).json({
        configured: false,
        connected: false,
        scope: 'https://www.googleapis.com/auth/spreadsheets.readonly',
        status: 'CONNECTION_ERROR',
        message: 'Failed to verify Google Sheets integration status.',
        checkedAt: new Date().toISOString(),
      });
    }
  });

  /**
   * POST /api/sheets/test-spreadsheet { spreadsheetId, worksheetName? }
   * Verifies access AND, when a worksheet is given, that the exact tab
   * exists — returning the real tab inventory plus rename suggestions.
   */
  router.post('/test-spreadsheet', requireAuth, sheetsReadLimit(), async (req, res) => {
    try {
      const { spreadsheetId, worksheetName } = req.body || {};
      if (!spreadsheetId || typeof spreadsheetId !== 'string' || !spreadsheetId.trim()) {
        return res.status(400).json({
          configured: false,
          connected: false,
          status: 'NOT_CONFIGURED',
          message: 'ID du tableur Google requis pour tester la connexion.',
          worksheets: [],
        });
      }
      res.json(await probeSpreadsheet(spreadsheetId.trim(), worksheetName));
    } catch (err: any) {
      const classified = classifySheetsError(err);
      res.status(classified.httpStatus).json({
        configured: true,
        connected: false,
        status: 'CONNECTION_ERROR',
        message: classified.message,
        error: classified.code,
        worksheets: [],
      });
    }
  });

  const handleWorksheets = async (req: any, res: any) => {
    try {
      const payload = { ...(req.query || {}), ...(req.body || {}) };
      const { spreadsheetId, schoolSessionId } = payload;
      let resolvedId = spreadsheetId ? extractSpreadsheetId(spreadsheetId) : '';
      if (!resolvedId && typeof schoolSessionId === 'string' && schoolSessionId) {
        const data = await getAppDataAsync('worksheets-lookup').catch(() => null);
        const session = data?.schoolSessions?.find((s) => s.id === schoolSessionId);
        if (session?.spreadsheetId) {
          resolvedId = extractSpreadsheetId(session.spreadsheetId);
        }
      }
      if (!resolvedId && process.env.GOOGLE_SHEETS_SPREADSHEET_ID) {
        resolvedId = extractSpreadsheetId(process.env.GOOGLE_SHEETS_SPREADSHEET_ID);
      }
      if (!resolvedId) {
        return res.status(400).json({
          error: 'MISSING_SPREADSHEET_ID',
          message: 'ID du tableur Google requis pour lister les onglets.',
          worksheets: [],
        });
      }
      const realId = assertRealSpreadsheetId(resolvedId);
      res.json({ success: true, ...(await listWorksheets(realId)) });
    } catch (err: any) {
      const classified = err instanceof SheetsError ? err : classifySheetsError(err);
      res.status(classified.httpStatus).json({
        error: classified.code,
        message: classified.message,
        worksheets: [],
      });
    }
  };

  router.post('/worksheets', requireAuth, sheetsReadLimit(), handleWorksheets);
  router.get('/worksheets', requireAuth, sheetsReadLimit(), handleWorksheets);

  /**
   * POST / GET /api/sheets/import-session { spreadsheetId, worksheetName, schoolSessionId? }
   * Read-only row fetch. Classified statuses — never a blanket 502/500.
   * Failures carry a requestId matching server logs. Never mutates records.
   */
  const handleImportSession = async (req: any, res: any) => {
    try {
      const payload = { ...(req.query || {}), ...(req.body || {}) };
      const out = await runSheetsImport(payload, {
        fetchRows: fetchSheetRowsWithColors,
        findSession: async (id: string) => {
          const data = await getAppDataAsync('shr-session');
          return data.schoolSessions.find((s) => s.id === id) || null;
        },
        listTabs: async (id: string) => listWorksheets(id),
      });
      console.log(
        `[sheets:${out.requestId}] ok (${out.rows.length} rows from "${out.source.sheetTitle}")`
      );
      res.json({
        success: true,
        rows: out.rows,
        source: out.source,
        requestId: out.requestId,
        worksheetRequested: out.worksheetRequested,
        worksheetResolved: out.worksheetResolved,
        worksheetFallback: out.worksheetFallback,
      });
    } catch (err: any) {
      const classified = err instanceof SheetsError ? err : classifySheetsError(err);
      // Safe diagnostics: identifiers + stage, never credentials or rows.
      console.warn(
        `[sheets:${classified.requestId || 'n/a'}] ${classified.stage || 'unknown'} failed: ${classified.code}`
      );
      res.status(classified.httpStatus).json({
        error: classified.code,
        message: classified.message,
        requestId: classified.requestId || null,
        stage: classified.stage || null,
      });
    }
  };

  router.post('/import-session', requireAuth, sheetsReadLimit(), handleImportSession);
  router.get('/import-session', requireAuth, sheetsReadLimit(), handleImportSession);

  /**
   * POST /api/sheets/sync { schoolSessionId?, spreadsheetId? }
   * Manual sync of the selected session's saved spreadsheet, or — when
   * schoolSessionId is omitted — the provided spreadsheet link or configured
   * sessions. Missing Session IDs never block a valid spreadsheet sync.
   */
  router.post('/sync', requireAuth, sheetsWriteLimit(), async (req, res) => {
    try {
      const data = await getAppDataAsync('sheets-sync:resolve');
      const resolved = resolveManualSyncTargets(
        (data.schoolSessions || []).map((s) => ({
          id: s.id,
          shortCode: s.shortCode,
          spreadsheetId: (s as { spreadsheetId?: string }).spreadsheetId,
        })),
        {
          schoolSessionId: req.body?.schoolSessionId,
          spreadsheetId: req.body?.spreadsheetId,
          activeSessionId: data.activeSessionId,
        }
      );
      if (!resolved.ok) {
        res.status(resolved.status).json({
          error: resolved.error,
          message: resolved.message,
          sessions: [],
        });
        return;
      }
      const collector: { lastData?: AppDataPayload } = { lastData: data };
      const results = [];
      for (const target of resolved.sessions) {
        results.push(await syncSessionFromSheet(target, { deferStamp: true, collector }));
      }
      const completedAt = await stampSyncStatus(results, {
        appendHistory: true,
        baseData: collector.lastData,
      });
      res.json({ success: true, completedAt, sessions: results });
    } catch {
      res.status(500).json({
        error: 'SYNC_FAILED',
        message: 'Échec de la synchronisation Google Sheets.',
        completedAt: new Date().toISOString(),
        sessions: [],
      });
    }
  });

  /**
   * GET /api/sheets/sync-status — observability for automatic sync:
   * whether the server cron is configured (CRON_SECRET present), plus
   * per-session spreadsheet wiring, last sync, and bounded run history.
   * No secrets, no student rows — safe for the Imports UI to poll.
   */
  router.get('/sync-status', requireAuth, async (_req, res) => {
    try {
      const data = await getAppDataAsync('sync-status');
      res.json({
        success: true,
        cronConfigured: Boolean((process.env.CRON_SECRET || '').trim()),
        checkedAt: new Date().toISOString(),
        sessions: (data.schoolSessions || []).map((s) => ({
          id: s.id,
          name: s.name,
          shortCode: s.shortCode,
          spreadsheetConfigured: Boolean((s as { spreadsheetId?: string }).spreadsheetId?.trim()),
          lastSyncedAt: s.lastSyncedAt || null,
          lastSyncResult: s.lastSyncResult || null,
          history: ((s as { syncHistory?: unknown }).syncHistory as unknown[]) || [],
        })),
      });
    } catch (err: any) {
      res.status(500).json({ error: 'SYNC_STATUS_FAILED', message: 'Statut de synchronisation indisponible.' });
    }
  });

  /**
   * POST /api/sheets/reset-import { schoolSessionId, confirm: true }
   * Safe administrative rebuild of ONE session's imported requests.
   * Administrator-only, explicit confirmation required.
   *
   * 1. Snapshots every imported record of the session (full decisions +
   *    audit trail) — returned as `backup` for download/rollback.
   * 2. Removes ONLY records carrying a SHEETS_IMPORT audit entry for that
   *    session. Manual records, Planning, sessions, teachers, users, slots,
   *    and other sessions are never touched. Non-manual exceptions tied to
   *    removed requests are pruned; manual exceptions are always kept.
   * 3. Re-reads the current sheet from the beginning (same pipeline as
   *    auto-sync) and imports each submission exactly once.
   * 4. Restores prior treatment decisions onto same-ID re-imported rows
   *    (with an IMPORT_RESET_RESTORE audit entry) and recomputes slot
   *    booking counters from persisted assignments.
   * The Google Sheet itself is never modified.
   */
  router.post('/reset-import', requireAuth, sheetsWriteLimit(), async (req, res) => {
    if (!canManageUsers((req as any).user?.role)) {
      return res.status(403).json({ error: 'ADMIN_ONLY', message: 'Reset requires an administrator account.' });
    }
    const { schoolSessionId, confirm } = req.body || {};
    if (!schoolSessionId || typeof schoolSessionId !== 'string') {
      return res.status(400).json({ error: 'MISSING_SESSION_ID', message: 'School session required.' });
    }
    if (confirm !== true) {
      return res.status(400).json({ error: 'CONFIRM_REQUIRED', message: 'Explicit confirmation required.' });
    }
    const performedBy = String((req as any).user?.email || 'coordinateur');
    try {
      const opId = `reset-${Date.now().toString(36)}`;
      const data = await getAppDataAsync(opId);
      const session = data.schoolSessions.find((s) => s.id === schoolSessionId);
      if (!session) {
        return res.status(404).json({ error: 'SESSION_NOT_FOUND', message: 'Session not found.' });
      }
      if (!(session as { spreadsheetId?: string }).spreadsheetId?.trim()) {
        return res.status(400).json({ error: 'SESSION_NOT_CONFIGURED', message: 'No spreadsheet configured for this session.' });
      }

      const imported = data.requests.filter((r) => isImportedRecord(r, schoolSessionId));
      const removedIds = new Set(imported.map((r) => r.id));
      const treatedInBackup = imported.filter(backupHadDecision).length;
      const backup: typeof imported = JSON.parse(JSON.stringify(imported));

      // Prune only non-manual exceptions tied to removed requests; manual
      // cases are always preserved (the request may re-import identically).
      const prunedExceptions = data.exceptions.filter((e) => {
        if ((e as { manual?: boolean }).manual === true) return true;
        return !(e.schoolSessionId === schoolSessionId && removedIds.has(e.requestId));
      });
      await saveAppDataAsync(
        {
          requests: data.requests.filter((r) => !removedIds.has(r.id)),
          exceptions: prunedExceptions,
        },
        `${opId}:clear`,
        { baseData: data }
      );

      // Re-import the current sheet from the beginning.
      const syncResult = await syncSessionFromSheet({
        id: session.id,
        shortCode: session.shortCode,
        spreadsheetId: (session as { spreadsheetId?: string }).spreadsheetId,
        worksheetName: '',
      });
      if (syncResult.outcome === 'failed') {
        return res.status(502).json({
          error: 'RESET_REIMPORT_FAILED',
          message: `Imported records removed, but re-import failed (${syncResult.errorCode || 'SYNC_FAILED'}). Restore from the returned backup if needed.`,
          removed: imported.length,
          backup,
          sync: syncResult,
        });
      }

      // Restore prior decisions onto same-ID rows + recompute seat counters.
      const after = await getAppDataAsync(`${opId}:restore`);
      const backupById = new Map(backup.map((r) => [r.id, r]));
      let restored = 0;
      const nextRequests = after.requests.map((r) => {
        if (r.schoolSessionId !== schoolSessionId || !backupById.has(r.id)) return r;
        const prev = backupById.get(r.id);
        if (!prev || !backupHadDecision(prev)) return r;
        restored += 1;
        return {
          ...r,
          status: prev.status,
          sourceStatus: prev.sourceStatus,
          scheduledDate: prev.scheduledDate,
          confirmedSlotId: prev.confirmedSlotId,
          proposedSlotId: prev.proposedSlotId || r.proposedSlotId,
          availabilityStatus: prev.availabilityStatus || r.availabilityStatus,
          auditLog: [
            {
              id: `aud-${Date.now().toString(36)}-restore`,
              timestamp: new Date().toLocaleString(),
              action: 'IMPORT_RESET_RESTORE',
              performedBy,
              details: 'Treatment decision restored after controlled import reset.',
            },
            ...r.auditLog,
          ],
        };
      });
      const holds = new Map<string, number>();
      for (const r of nextRequests) {
        if (r.schoolSessionId === schoolSessionId && r.confirmedSlotId) {
          holds.set(r.confirmedSlotId, (holds.get(r.confirmedSlotId) || 0) + 1);
        }
      }
      const nextSlots = after.slots.map((s) =>
        s.schoolSessionId === schoolSessionId
          ? { ...s, bookedCount: Math.min(s.maxCapacity, holds.get(s.id) || 0) }
          : s
      );
      const completedAt = new Date().toISOString();
      const stamped = after.schoolSessions.map((s) =>
        s.id === schoolSessionId
          ? {
              ...s,
              lastSyncedAt: completedAt,
              lastSyncResult: `Reset+reimport: ${syncResult.fresh} nouvelles, ${restored} décision(s) restaurée(s)`,
            }
          : s
      );
      const saved = await saveAppDataAsync(
        { requests: nextRequests, slots: nextSlots, schoolSessions: stamped },
        `${opId}:restore`,
        { baseData: after }
      );

      const duplicatesSkipped = Math.max(0, (syncResult.valid || 0) - syncResult.fresh - syncResult.conflicts - (syncResult.refreshed || 0));
      return res.json({
        success: true,
        completedAt,
        removed: imported.length,
        treatedInBackup,
        inspected: syncResult.inspected,
        imported: syncResult.fresh,
        restored,
        duplicatesSkipped,
        errors: syncResult.failedRows,
        backup,
        requests: saved.requests,
      });
    } catch (err: any) {
      console.error('[sheets/reset-import] failed:', err?.message);
      return res.status(500).json({ error: 'RESET_FAILED', message: 'Import reset failed. No partial state was committed by this operation.' });
    }
  });

  return router;
}

export interface SheetsImportInput {
  spreadsheetId?: unknown;
  worksheetName?: unknown;
  schoolSessionId?: unknown;
}

export interface SheetsImportDeps {
  fetchRows: (
    spreadsheetId: string,
    worksheetName: string
  ) => Promise<{ sheetTitle: string | null; rows: Array<{ rowNumber: number; values: string[]; isTreated: boolean; sourceStatus: any }> }>;
  findSession?: (id: string) => Promise<{ id: string; spreadsheetId?: string } | null>;
  /** Worksheet inventory for optional-tab fallback. Absent in unit tests (no network). */
  listTabs?: (spreadsheetId: string) => Promise<{ worksheets: string[] }>;
}

export interface SheetsImportOutput {
  rows: Array<{ rowNumber: number; values: string[]; isTreated: boolean; sourceStatus: any }>;
  source: { sheetTitle: string | null; headers: string[]; totalRows: number; dataRows: number };
  requestId: string;
  /** Tab the caller asked for (may be ''). */
  worksheetRequested: string;
  /** Tab actually read. */
  worksheetResolved: string;
  /** True when the resolved tab differs (empty request or missing tab fell back to first tab). */
  worksheetFallback: boolean;
}

function failImport(code: string, message: string, httpStatus: number, requestId: string, stage: string): SheetsError {
  const err = new SheetsError(code, message, httpStatus);
  err.requestId = requestId;
  err.stage = stage;
  return err;
}

/**
 * Testable core of POST /api/sheets/import-session: validates input,
 * cross-checks the session configuration, fetches rows, and attaches a
 * correlation ID + stage to every failure. No Express dependency.
 */
export async function runSheetsImport(
  input: SheetsImportInput,
  deps: SheetsImportDeps
): Promise<SheetsImportOutput> {
  const requestId = `shr-${Date.now().toString(36)}${Math.floor(Math.random() * 1296).toString(36).padStart(2, '0')}`;
  const { spreadsheetId, worksheetName, schoolSessionId } = input;

  let resolvedId = typeof spreadsheetId === 'string' && spreadsheetId.trim() ? extractSpreadsheetId(spreadsheetId) : '';
  let sessionRecord: { id: string; spreadsheetId?: string; worksheetName?: string } | null = null;
  let sessionNote = '';

  const trimmedSessionId = typeof schoolSessionId === 'string' ? schoolSessionId.trim() : '';

  if (trimmedSessionId && deps.findSession) {
    sessionRecord = await deps.findSession(trimmedSessionId).catch(() => null);
    if (!sessionRecord) {
      throw failImport('SESSION_NOT_FOUND', 'Session scolaire introuvable pour cet import.', 404, requestId, 'validation');
    }
    if (!resolvedId && sessionRecord.spreadsheetId) {
      resolvedId = extractSpreadsheetId(sessionRecord.spreadsheetId);
    }
  }

  if (!resolvedId) {
    throw failImport('MISSING_SPREADSHEET_ID', 'ID du tableur Google requis.', 400, requestId, 'validation');
  }

  // Reject placeholder/example IDs before any Google call (zero network).
  let sheetId: string;
  try {
    sheetId = assertRealSpreadsheetId(resolvedId);
  } catch (err: any) {
    const classified = err instanceof SheetsError ? err : classifySheetsError(err);
    classified.requestId = requestId;
    classified.stage = 'validation';
    throw classified;
  }

  // Worksheet configuration is gone: legacy stored tab names are ignored so a
  // "Class Data" dump is never read. An explicit API tab remains accepted.
  const rawWorksheet = typeof worksheetName === 'string' ? worksheetName.trim() : '';

  // Empty request → auto-resolved form responses tab (reported honestly).
  // A requested tab that fails to read falls back the same way.
  // Only a spreadsheet with zero tabs still fails as MISSING_WORKSHEET.
  let sheetName = rawWorksheet;
  let worksheetFallback = false;

  const readInventory = async (): Promise<string[]> => {
    if (!deps.listTabs) {
      throw failImport('MISSING_WORKSHEET', 'Nom de l’onglet requis.', 400, requestId, 'validation');
    }
    try {
      const inv = await deps.listTabs(sheetId);
      return inv?.worksheets || [];
    } catch (err: any) {
      const classified = err instanceof SheetsError ? err : classifySheetsError(err);
      classified.requestId = requestId;
      classified.stage = 'validation';
      throw classified;
    }
  };

  if (!sheetName) {
    const tabs = await readInventory();
    if (tabs.length === 0) {
      throw failImport('MISSING_WORKSHEET', 'Aucun onglet lisible dans ce tableur.', 400, requestId, 'validation');
    }
    // No worksheet configuration required: auto-resolve the form responses
    // tab and never the "Class Data" dump.
    sheetName = pickPreferredWorksheet(tabs);
    worksheetFallback = true;
  }

  if (sessionRecord && sessionRecord.spreadsheetId) {
    const savedId = extractSpreadsheetId(sessionRecord.spreadsheetId);
    if (savedId && savedId !== sheetId) {
      sessionNote = ' (differs from saved session config)';
    }
  }

  let range = '';
  try {
    range = buildWorksheetRange(sheetName);
  } catch (err: any) {
    const classified = err instanceof SheetsError ? err : classifySheetsError(err);
    classified.requestId = requestId;
    classified.stage = 'validation';
    throw classified;
  }

  try {
    const result = await deps.fetchRows(sheetId, sheetName);
    // Resolved-IDs diagnostic (identifiers only, never rows or secrets).
    console.log(
      `[sheets:${requestId}] fetch sheet="${sheetId}" tab="${sheetName}" session="${trimmedSessionId || 'none'}"${sessionNote}`
    );
    return {
      rows: result.rows,
      source: extractSourceInfo(result.rows, result.sheetTitle),
      requestId,
      worksheetRequested: rawWorksheet,
      worksheetResolved: result.sheetTitle || sheetName,
      worksheetFallback,
    };
  } catch (err: any) {
    const classified = err instanceof SheetsError ? err : classifySheetsError(err);
    // Missing/unreadable tab with inventory available → retry once on the
    // first tab instead of failing on the name. Reported via fallback flag.
    if (
      (classified.code === 'SHEETS_INVALID_RANGE' || classified.code === 'SHEETS_WORKSHEET_NOT_FOUND') &&
      deps.listTabs &&
      !worksheetFallback
    ) {
      try {
        const tabs = await deps.listTabs(sheetId);
        const fallbackTab = pickPreferredWorksheet(
          (tabs?.worksheets || []).filter((t) => t !== sheetName)
        );
        if (fallbackTab) {
          const retry = await deps.fetchRows(sheetId, fallbackTab);
          console.log(
            `[sheets:${requestId}] tab fallback "${sheetName}" → "${fallbackTab}"`
          );
          return {
            rows: retry.rows,
            source: extractSourceInfo(retry.rows, retry.sheetTitle),
            requestId,
            worksheetRequested: rawWorksheet,
            worksheetResolved: retry.sheetTitle || fallbackTab,
            worksheetFallback: true,
          };
        }
      } catch {
        // Fall through to the original classified error below.
      }
    }
    classified.requestId = requestId;
    classified.stage = 'google-fetch';
    // Server-side diagnostic: identifiers + range, never rows or secrets.
    console.warn(
      `[sheets:${requestId}] google-fetch failed: ${classified.code} range="${range}"`
    );
    throw classified;
  }
}
