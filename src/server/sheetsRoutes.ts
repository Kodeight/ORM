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
  classifySheetsError,
  extractSourceInfo,
  fetchSheetRowsWithColors,
  listWorksheets,
  probeSpreadsheet,
  testSheetsConnection,
} from './googleSheets.ts';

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

  /**
   * POST /api/sheets/worksheets { spreadsheetId }
   * Read-only worksheet inventory for selectors. Never imports data.
   */
  router.post('/worksheets', requireAuth, async (req, res) => {
    try {
      const { spreadsheetId } = req.body || {};
      res.json({ success: true, ...(await listWorksheets(spreadsheetId)) });
    } catch (err: any) {
      const classified = classifySheetsError(err);
      res.status(classified.httpStatus).json({
        error: classified.code,
        message: classified.message,
        worksheets: [],
      });
    }
  });

  /**
   * POST /api/sheets/import-session { spreadsheetId, worksheetName }
   * Read-only row fetch. Classified statuses — never a blanket 502/500.
   * This route never mutates sessions or records.
   */
  router.post('/import-session', requireAuth, async (req, res) => {
    const opId = `sheets-${Date.now().toString(36)}`;
    try {
      const { spreadsheetId, worksheetName } = req.body || {};
      if (!spreadsheetId || typeof spreadsheetId !== 'string' || !spreadsheetId.trim()) {
        return res.status(400).json({ error: 'MISSING_SPREADSHEET_ID', message: 'ID du tableur Google requis.' });
      }
      if (!worksheetName || typeof worksheetName !== 'string' || !worksheetName.trim()) {
        return res.status(400).json({ error: 'MISSING_WORKSHEET', message: 'Nom de l’onglet requis.' });
      }
      const result = await fetchSheetRowsWithColors(spreadsheetId.trim(), worksheetName.trim());
      const source = extractSourceInfo(result.rows, result.sheetTitle);
      console.log(`[api:${opId}] import fetch ok (${result.rows.length} rows from "${result.sheetTitle}")`);
      res.json({ success: true, rows: result.rows, source });
    } catch (err: any) {
      const classified = classifySheetsError(err);
      console.warn(`[api:${opId}] import fetch failed: ${classified.code}`);
      res.status(classified.httpStatus).json({
        error: classified.code,
        message: classified.message,
      });
    }
  });

  return router;
}
