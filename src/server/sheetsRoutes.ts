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
  probeSpreadsheet,
  testSheetsConnection,
} from './googleSheets.ts';
import { getAppDataAsync } from './dataStore.ts';
import { syncAllSessionsFromSheets } from './sheetsSync.ts';

if (typeof window !== 'undefined') {
  throw new Error('FATAL: src/server/sheetsRoutes.ts is server-only and must never be loaded in browser bundles.');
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
  router.post('/test-spreadsheet', requireAuth, async (req, res) => {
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

  router.post('/worksheets', requireAuth, handleWorksheets);
  router.get('/worksheets', requireAuth, handleWorksheets);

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
      });
      console.log(
        `[sheets:${out.requestId}] ok (${out.rows.length} rows from "${out.source.sheetTitle}")`
      );
      res.json({ success: true, rows: out.rows, source: out.source, requestId: out.requestId });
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

  router.post('/import-session', requireAuth, handleImportSession);
  router.get('/import-session', requireAuth, handleImportSession);

  /**
   * POST /api/sheets/sync — manual trigger of the automatic sync pipeline
   * (same code path as Vercel Cron). Syncs every configured session,
   * idempotent, decisions preserved. Per-session outcomes reported honestly:
   * synced | skipped (not configured) | failed (error code, no secrets).
   */
  router.post('/sync', requireAuth, async (_req, res) => {
    try {
      const summary = await syncAllSessionsFromSheets();
      res.json({ success: true, ...summary });
    } catch (err: any) {
      res.status(500).json({
        error: 'SYNC_FAILED',
        message: 'Échec de la synchronisation automatique.',
        completedAt: new Date().toISOString(),
        sessions: [],
      });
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
}

export interface SheetsImportOutput {
  rows: Array<{ rowNumber: number; values: string[]; isTreated: boolean; sourceStatus: any }>;
  source: { sheetTitle: string | null; headers: string[]; totalRows: number; dataRows: number };
  requestId: string;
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

  if (typeof schoolSessionId === 'string' && schoolSessionId && deps.findSession) {
    sessionRecord = await deps.findSession(schoolSessionId).catch(() => null);
    if (!sessionRecord) {
      throw failImport('SESSION_NOT_FOUND', 'Session scolaire introuvable pour cet import.', 404, requestId, 'validation');
    }
    if (!resolvedId && sessionRecord.spreadsheetId) {
      resolvedId = extractSpreadsheetId(sessionRecord.spreadsheetId);
    }
  }

  if (!resolvedId && process.env.GOOGLE_SHEETS_SPREADSHEET_ID) {
    resolvedId = extractSpreadsheetId(process.env.GOOGLE_SHEETS_SPREADSHEET_ID);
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

  const rawWorksheet = typeof worksheetName === 'string' && worksheetName.trim()
    ? worksheetName.trim()
    : (sessionRecord?.worksheetName ? sessionRecord.worksheetName.trim() : '');

  if (!rawWorksheet) {
    throw failImport('MISSING_WORKSHEET', 'Nom de l’onglet requis.', 400, requestId, 'validation');
  }
  const sheetName = rawWorksheet;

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
      `[sheets:${requestId}] fetch sheet="${sheetId}" tab="${sheetName}" session="${typeof schoolSessionId === 'string' ? schoolSessionId : 'none'}"${sessionNote}`
    );
    return {
      rows: result.rows,
      source: extractSourceInfo(result.rows, result.sheetTitle),
      requestId,
    };
  } catch (err: any) {
    const classified = err instanceof SheetsError ? err : classifySheetsError(err);
    classified.requestId = requestId;
    classified.stage = 'google-fetch';
    // Server-side diagnostic: identifiers + range, never rows or secrets.
    console.warn(
      `[sheets:${requestId}] google-fetch failed: ${classified.code} range="${range}"`
    );
    throw classified;
  }
}
