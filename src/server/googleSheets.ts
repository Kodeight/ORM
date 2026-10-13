/**
 * @file googleSheets.ts
 * Server-only Google Sheets integration service for ODAK Rattrapage.
 * Strictly read-only access (https://www.googleapis.com/auth/spreadsheets.readonly).
 * Never exposes credentials, private keys, or environment secrets to client code.
 */

import { google } from 'googleapis';

// Defensive check: prevent client-side execution
if (typeof window !== 'undefined') {
  throw new Error('FATAL: src/server/googleSheets.ts is a server-only module and must never be imported in client-side bundles.');
}

export const READONLY_SHEETS_SCOPE = 'https://www.googleapis.com/auth/spreadsheets.readonly';

/**
 * Builds a valid A1-notation sheet title for ranges.
 * Per Google Sheets API conventions, titles containing spaces or special
 * characters (e.g. "Demandes Sept26") MUST be single-quoted, and embedded
 * single quotes are escaped by doubling them. Unquoted "Demandes Sept26!A:Z"
 * is rejected by the API with "Unable to parse range" — previously
 * surfacing to the browser as an opaque HTTP 502.
 */
export function toA1SheetTitle(name: unknown): string {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  if (!trimmed) {
    throw new SheetsError('SHEETS_MISSING_WORKSHEET', 'Nom de feuille/onglet requis.', 400);
  }
  if (/^[A-Za-z0-9_]+$/.test(trimmed)) return trimmed;
  return `'${trimmed.replace(/'/g, "''")}'`;
}

/** Builds a validated `Title!A:Z` range for a whole-worksheet read. */
export function buildWorksheetRange(worksheetName: unknown): string {
  return `${toA1SheetTitle(worksheetName)}!A:Z`;
}

// ---------------------------------------------------------------------------
// Structured upstream error classification (safe messages for the browser)
// ---------------------------------------------------------------------------

export class SheetsError extends Error {
  code: string;
  httpStatus: number;
  /** Correlation ID matching server logs (attached by the route/core). */
  requestId?: string;
  /** Pipeline stage that failed: 'validation' | 'google-fetch'. */
  stage?: string;
  constructor(code: string, message: string, httpStatus: number) {
    super(message);
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

/**
 * Maps Google API / network failures to an HTTP status + safe error code.
 * Raw provider text is never forwarded (it can echo request details).
 */
export function classifySheetsError(err: unknown): SheetsError {
  const e = err as { code?: number; status?: number; response?: { status?: number }; message?: string };
  if (e instanceof SheetsError) return e;
  const status = e?.code ?? e?.response?.status;
  const msg = String(e?.message || '');

  if (status === 400 || /unable to parse range|invalid[^a-z]*range|invalid value/i.test(msg)) {
    return new SheetsError(
      'SHEETS_INVALID_RANGE',
      'Nom d’onglet ou plage invalide. Vérifiez le nom exact de l’onglet (espaces et caractères spéciaux inclus).',
      400
    );
  }
  if (status === 404 || /requested entity was not found|not found/i.test(msg)) {
    return new SheetsError(
      'SHEETS_NOT_FOUND',
      'Tableur ou onglet introuvable. Vérifiez l’ID du tableur et le nom de l’onglet.',
      404
    );
  }
  if (status === 403 || /permission|access denied|access_denied|caller does not have access|insufficient/i.test(msg)) {
    return new SheetsError(
      'SHEETS_ACCESS_DENIED',
      'Accès refusé : partagez le tableur (lecture) avec le compte de service configuré côté serveur.',
      403
    );
  }
  if (status === 429 || /rate limit|quota exceeded|too many requests/i.test(msg)) {
    return new SheetsError(
      'SHEETS_RATE_LIMITED',
      'Quota Google Sheets dépassé. Réessayez dans quelques instants.',
      429
    );
  }
  if (status === 401 || /invalid authentication|invalid credentials|unauthorized/i.test(msg)) {
    return new SheetsError(
      'SHEETS_MISCONFIGURED',
      'Configuration Google Sheets invalide côté serveur. Contactez l’administrateur technique.',
      500
    );
  }
  if (
    typeof status === 'number' && status >= 500 ||
    /timeout|timed out|econnreset|econnrefused|enotfound|socket hang up|network/i.test(msg)
  ) {
    return new SheetsError(
      'SHEETS_FETCH_FAILED',
      'Service Google Sheets temporairement indisponible. Réessayez.',
      502
    );
  }
  return new SheetsError(
    'SHEETS_FETCH_FAILED',
    'Impossible de récupérer les données du tableur Google.',
    502
  );
}

export interface SheetsConnectionStatus {
  configured: boolean;
  connected: boolean;
  scope: string;
  status: 'NOT_CONFIGURED' | 'CONFIGURATION_PRESENT' | 'CONNECTED' | 'CONNECTION_ERROR';
  message: string;
  checkedAt: string;
}

/** Full spreadsheet probe: access check + real worksheet inventory. */
export interface SpreadsheetProbe extends SheetsConnectionStatus {
  spreadsheetId: string | null;
  spreadsheetTitle: string | null;
  worksheets: string[];
  worksheetChecked: string | null;
  worksheetFound: boolean | null;
  suggestions: string[];
  errorCode: string | null;
}

/**
 * Extracts worksheet titles from a spreadsheets.get metadata response.
 * Pure — safe to unit test without credentials.
 */
export function extractWorksheetTitles(data: unknown): { title: string | null; worksheets: string[] } {
  const d = data as { properties?: { title?: string }; sheets?: Array<{ properties?: { title?: string } }> } | null;
  if (!d || typeof d !== 'object') return { title: null, worksheets: [] };
  const title = typeof d.properties?.title === 'string' ? d.properties.title : null;
  const worksheets = Array.isArray(d.sheets)
    ? d.sheets
        .map((s) => s?.properties?.title)
        .filter((t): t is string => typeof t === 'string' && t.length > 0)
    : [];
  return { title, worksheets };
}

/**
 * Checks a configured worksheet name against discovered tabs.
 * Exact match wins (Google tab names are case-sensitive); otherwise returns
 * up to 3 close suggestions so a renamed tab is explainable, not silent.
 */
export function matchWorksheet(
  worksheets: string[],
  configuredName: unknown
): { found: boolean; suggestions: string[] } {
  const wanted = typeof configuredName === 'string' ? configuredName.trim() : '';
  if (!wanted) return { found: false, suggestions: [] };
  if (worksheets.includes(wanted)) return { found: true, suggestions: [] };
  const lower = wanted.toLowerCase();
  const suggestions = worksheets
    .filter((t) => t.toLowerCase().includes(lower) || lower.includes(t.toLowerCase()))
    .slice(0, 3);
  if (suggestions.length === 0) {
    // Token fallback for renames with spacing/punctuation drift
    // ("Demandes Sept 26" vs "Demandes Sept26").
    const tokens = lower.split(/[^a-z0-9à-ÿ]+/i).filter((tok) => tok.length > 1);
    if (tokens.length > 0) {
      const tokenHits = worksheets.filter((t) => {
        const tl = t.toLowerCase();
        return tokens.every((tok) => tl.includes(tok));
      });
      return { found: false, suggestions: tokenHits.slice(0, 3) };
    }
    const ci = worksheets.find((t) => t.toLowerCase() === lower);
    if (ci) return { found: false, suggestions: [ci] };
  }
  return { found: false, suggestions };
}

/**
 * Probes one spreadsheet: access check + worksheet inventory + optional
 * configured-worksheet verification. Metadata only — never modifies data.
 */
export async function probeSpreadsheet(
  targetSpreadsheetId?: string,
  worksheetName?: string
): Promise<SpreadsheetProbe> {
  const { isFullyConfigured } = getSheetsConfigurationState();
  const checkedAt = new Date().toISOString();
  const base = {
    scope: READONLY_SHEETS_SCOPE,
    checkedAt,
    spreadsheetId: null as string | null,
    spreadsheetTitle: null as string | null,
    worksheets: [] as string[],
    worksheetChecked: null as string | null,
    worksheetFound: null as boolean | null,
    suggestions: [] as string[],
    errorCode: null as string | null,
  };

  if (!isFullyConfigured) {
    return {
      ...base,
      configured: false,
      connected: false,
      status: 'NOT_CONFIGURED',
      message: 'Google Sheets integration is prepared in server-side code. To enable live sync, configure GOOGLE_SERVICE_ACCOUNT_EMAIL and GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY in your server-side environment.',
    };
  }

  const rawId = (targetSpreadsheetId || process.env.GOOGLE_SHEETS_SPREADSHEET_ID)?.trim();
  if (!rawId) {
    return {
      ...base,
      configured: true,
      connected: false,
      status: 'NOT_CONFIGURED',
      message: 'Aucun ID de tableur Google renseigné ou configuré.',
    };
  }
  const spreadsheetId = extractSpreadsheetId(rawId);
  if (!spreadsheetId) {
    return {
      ...base,
      configured: true,
      connected: false,
      status: 'NOT_CONFIGURED',
      message: 'ID du tableur Google invalide ou vide.',
      errorCode: 'MISSING_SPREADSHEET_ID',
    };
  }
  if (isPlaceholderSpreadsheetId(spreadsheetId)) {
    return {
      ...base,
      configured: true,
      connected: false,
      status: 'NOT_CONFIGURED',
      message: 'L’ID configuré est un espace réservé ou exemple non valide. Configurez le véritable ID dans la session scolaire.',
      errorCode: 'SHEETS_PLACEHOLDER_ID',
    };
  }

  try {
    const sheets = getSheetsClient();
    const response = await sheets.spreadsheets.get({
      spreadsheetId,
      fields: 'properties.title,sheets.properties.title',
    });
    const { title, worksheets } = extractWorksheetTitles(response.data);
    const probe: SpreadsheetProbe = {
      ...base,
      configured: true,
      connected: true,
      status: 'CONNECTED',
      message: `Connected successfully. Spreadsheet: "${title || 'Untitled'}". Tabs: ${worksheets.join(', ') || 'none'}.`,
      spreadsheetId,
      spreadsheetTitle: title,
      worksheets,
    };

    const wanted = typeof worksheetName === 'string' ? worksheetName.trim() : '';
    if (wanted) {
      const match = matchWorksheet(worksheets, wanted);
      probe.worksheetChecked = wanted;
      probe.worksheetFound = match.found;
      probe.suggestions = match.suggestions;
      if (match.found) {
        probe.message += ` Configured worksheet "${wanted}" found.`;
      } else {
        probe.status = 'CONNECTION_ERROR';
        probe.errorCode = 'SHEETS_WORKSHEET_NOT_FOUND';
        probe.message = `Spreadsheet accessible, but worksheet "${wanted}" was not found.${match.suggestions.length ? ` Did you mean: ${match.suggestions.map((s) => `"${s}"`).join(', ')}?` : ' Available tabs: ' + (worksheets.join(', ') || 'none') + '.'}`;
      }
    }
    return probe;
  } catch (err) {
    const classified = classifySheetsError(err);
    return {
      ...base,
      configured: true,
      connected: false,
      status: 'CONNECTION_ERROR',
      message: classified.message,
      spreadsheetId,
      errorCode: classified.code,
    };
  }
}

/**
 * Lists worksheet inventory for a spreadsheet (metadata only).
 * Used to populate worksheet selectors from verified source data.
 */
export async function listWorksheets(
  spreadsheetId: string
): Promise<{ spreadsheetId: string; title: string | null; worksheets: string[] }> {
  // Placeholder IDs fail fast with an actionable error — never probed.
  const id = assertRealSpreadsheetId(spreadsheetId);
  try {
    const sheets = getSheetsClient();
    const response = await sheets.spreadsheets.get({
      spreadsheetId: id,
      fields: 'properties.title,sheets.properties.title',
    });
    const { title, worksheets } = extractWorksheetTitles(response.data);
    return { spreadsheetId: id, title, worksheets };
  } catch (err) {
    throw classifySheetsError(err);
  }
}

// Pure identifier helpers live in the client-safe services module so the
// session modal shares identical behavior; re-exported for compatibility.
import {
  extractSpreadsheetId,
  isPlaceholderSpreadsheetId,
  GOOGLE_SAMPLE_SPREADSHEET_ID,
} from '../services/sheetsFormat.ts';
export { extractSpreadsheetId, isPlaceholderSpreadsheetId, GOOGLE_SAMPLE_SPREADSHEET_ID };

export function assertRealSpreadsheetId(id: unknown): string {
  // Resolve pasted URLs first: a full link is valid input, not a placeholder.
  const trimmed = extractSpreadsheetId(id);
  if (!trimmed) {
    throw new SheetsError(
      'MISSING_SPREADSHEET_ID',
      'ID du tableur Google requis.',
      400
    );
  }
  if (isPlaceholderSpreadsheetId(trimmed)) {
    throw new SheetsError(
      'SHEETS_PLACEHOLDER_ID',
      'L’ID configuré est un espace réservé ou exemple non valide. Configurez le véritable ID du tableur Google de la session.',
      400
    );
  }
  return trimmed;
}

/**
 * Validates whether server-side environment variables are present without revealing values.
 */
export function getSheetsConfigurationState(): {
  hasSpreadsheetId: boolean;
  hasServiceAccountEmail: boolean;
  hasPrivateKey: boolean;
  isFullyConfigured: boolean;
} {
  const spreadsheetId = process.env.GOOGLE_SHEETS_SPREADSHEET_ID?.trim();
  const email = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL?.trim();
  const key = process.env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY?.trim();

  const hasSpreadsheetId = Boolean(spreadsheetId && !isPlaceholderSpreadsheetId(spreadsheetId));
  const hasServiceAccountEmail = Boolean(email && email !== 'your-service-account@your-project.iam.gserviceaccount.com');
  const hasPrivateKey = Boolean(key && key.includes('PRIVATE KEY'));

  return {
    hasSpreadsheetId,
    hasServiceAccountEmail,
    hasPrivateKey,
    isFullyConfigured: hasSpreadsheetId && hasServiceAccountEmail && hasPrivateKey,
  };
}

/**
 * Initializes authenticated Google Sheets client with strict readonly scope.
 * Throws non-sensitive errors if configuration is incomplete.
 */
function getSheetsClient() {
  const { isFullyConfigured } = getSheetsConfigurationState();
  if (!isFullyConfigured) {
    throw new SheetsError(
      'SHEETS_MISCONFIGURED',
      'Intégration Google Sheets non configurée côté serveur.',
      500
    );
  }

  const clientEmail = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL!.trim();
  // Handle literal "\n" escape sequences from environment files
  const rawKey = process.env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY!.trim();
  const privateKey = rawKey.replace(/\\n/g, '\n');

  const auth = new google.auth.JWT({
    email: clientEmail,
    key: privateKey,
    scopes: [READONLY_SHEETS_SCOPE],
  });

  return google.sheets({ version: 'v4', auth });
}

/**
 * Verifies live connection to Google Sheets API using a read-only metadata probe.
 * Does NOT modify any spreadsheet data or write back.
 * Returns a sanitized status response without exposing keys or credentials.
 */
export async function testSheetsConnection(targetSpreadsheetId?: string): Promise<SheetsConnectionStatus> {
  const { isFullyConfigured } = getSheetsConfigurationState();
  const checkedAt = new Date().toISOString();

  if (!isFullyConfigured) {
    return {
      configured: false,
      connected: false,
      scope: READONLY_SHEETS_SCOPE,
      status: 'NOT_CONFIGURED',
      message: 'Google Sheets integration is prepared in server-side code. To enable live sync, configure GOOGLE_SERVICE_ACCOUNT_EMAIL and GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY in your server-side environment.',
      checkedAt,
    };
  }

  try {
    const sheets = getSheetsClient();
    const spreadsheetId = (targetSpreadsheetId || process.env.GOOGLE_SHEETS_SPREADSHEET_ID)?.trim();

    if (!spreadsheetId) {
      return {
        configured: true,
        connected: false,
        scope: READONLY_SHEETS_SCOPE,
        status: 'NOT_CONFIGURED',
        message: 'No Google Spreadsheet ID provided or configured.',
        checkedAt,
      };
    }

    // Read metadata only (title & tab list), zero modification
    const response = await sheets.spreadsheets.get({
      spreadsheetId,
      fields: 'properties.title,sheets.properties.title',
    });

    if (response.status === 200) {
      const titles = response.data.sheets?.map(s => s.properties?.title).filter(Boolean) || [];
      return {
        configured: true,
        connected: true,
        scope: READONLY_SHEETS_SCOPE,
        status: 'CONNECTED',
        message: `Connected successfully. Spreadsheet: "${response.data.properties?.title || 'Untitled'}". Tabs: ${titles.join(', ')}`,
        checkedAt,
      };
    }

    return {
      configured: true,
      connected: false,
      scope: READONLY_SHEETS_SCOPE,
      status: 'CONNECTION_ERROR',
      message: 'Server responded with unexpected status during read-only probe.',
      checkedAt,
    };
  } catch (err: unknown) {
    const error = err as { code?: number; message?: string };
    const safeErrorNotice = error?.code === 403
      ? 'Access denied (403): Please ensure the spreadsheet is shared with the service account in view/read-only mode.'
      : error?.code === 404
      ? 'Spreadsheet not found (404): Check that the configured spreadsheet ID exists.'
      : `Unable to complete connection test: ${error?.message || 'Unknown error'}`;

    return {
      configured: true,
      connected: false,
      scope: READONLY_SHEETS_SCOPE,
      status: 'CONNECTION_ERROR',
      message: safeErrorNotice,
      checkedAt,
    };
  }
}

/**
 * Fetches rows from a Google Sheet tab (read-only).
 */
export async function fetchSheetRows(spreadsheetId: string, range?: string): Promise<any[][]> {
  const sheets = getSheetsClient();
  try {
    const response = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range: range || buildWorksheetRange('Form Responses 1'),
    });
    return response.data.values || [];
  } catch (err) {
    throw classifySheetsError(err);
  }
}

/**
 * Summarizes a fetched row set for preview headers: the actually-read tab
 * title, the header row (row 1) values, and row counts. Pure and testable.
 */
export function extractSourceInfo(
  rows: Array<{ rowNumber: number; values: string[] }>,
  sheetTitle: string | null
): { sheetTitle: string | null; headers: string[]; totalRows: number; dataRows: number } {
  const headerRow = rows.find((r) => r.rowNumber === 1);
  return {
    sheetTitle,
    headers: headerRow ? [...headerRow.values] : [],
    totalRows: rows.length,
    dataRows: Math.max(0, rows.length - 1),
  };
}

/**
 * Fetches rows and cell background formatting (colors) from Google Sheets to determine treatment status.
 * Business rule: colored rows indicate already-treated requests.
 */
export async function fetchSheetRowsWithColors(spreadsheetId: string, sheetName = 'Form Responses 1'): Promise<{
  sheetTitle: string | null;
  rows: Array<{
    rowNumber: number;
    values: string[];
    isTreated: boolean;
    sourceStatus: 'planned_other_day' | 'planned_today' | 'rejected' | 'untreated' | 'needs_review';
  }>;
}> {
  const sheets = getSheetsClient();
  const id = assertRealSpreadsheetId(spreadsheetId);

  // Discover actual tabs from spreadsheet metadata to resolve real worksheet title
  let targetTab = sheetName.trim();
  try {
    const metaRes = await sheets.spreadsheets.get({
      spreadsheetId: id,
      fields: 'properties.title,sheets.properties.title',
    });
    const { worksheets } = extractWorksheetTitles(metaRes.data);
    if (worksheets.length > 0) {
      if (worksheets.includes(targetTab)) {
        // Exact match
      } else {
        const ciMatch = worksheets.find((w) => w.toLowerCase() === targetTab.toLowerCase());
        if (ciMatch) {
          targetTab = ciMatch;
        } else if (worksheets.length === 1) {
          targetTab = worksheets[0];
        } else {
          // Check for Form Responses tab or suggestions
          const formTab = worksheets.find((w) => /r[ée]ponses|responses|form/i.test(w));
          if (formTab && (/sept|demande|session/i.test(targetTab) || targetTab === 'Form Responses 1')) {
            targetTab = formTab;
          } else {
            const match = matchWorksheet(worksheets, targetTab);
            if (match.found) {
              // matched
            } else if (match.suggestions.length > 0) {
              targetTab = match.suggestions[0];
            } else if (formTab) {
              targetTab = formTab;
            } else {
              throw new SheetsError(
                'SHEETS_WORKSHEET_NOT_FOUND',
                `L’onglet "${targetTab}" est introuvable. Onglets disponibles : ${worksheets.map((w) => `"${w}"`).join(', ')}.`,
                404
              );
            }
          }
        }
      }
    }
  } catch (metaErr: any) {
    if (metaErr instanceof SheetsError) throw metaErr;
    const classified = classifySheetsError(metaErr);
    if (classified.code === 'SHEETS_ACCESS_DENIED' || classified.code === 'SHEETS_NOT_FOUND') {
      throw classified;
    }
  }

  const range = buildWorksheetRange(targetTab);

  try {
    const response = await sheets.spreadsheets.get({
      spreadsheetId: id,
      includeGridData: true,
      ranges: [range],
    });

    const sheetData = response.data.sheets?.[0]?.data?.[0];
    const rowDataList = sheetData?.rowData || [];
    // Echo the actually-read tab title so the UI can prove which worksheet
    // was retrieved (vs. which was merely configured).
    const sheetTitle =
      response.data.sheets?.[0]?.properties?.title ?? targetTab;

    const parsedRows: Array<{
      rowNumber: number;
      values: string[];
      isTreated: boolean;
      sourceStatus: 'planned_other_day' | 'planned_today' | 'rejected' | 'untreated' | 'needs_review';
    }> = [];

    for (let i = 0; i < rowDataList.length; i++) {
      const rowNumber = i + 1;
      const rowEntry = rowDataList[i];
      const cellDataList = rowEntry.values || [];

      const values: string[] = cellDataList.map(cell => cell.formattedValue || cell.userEnteredValue?.stringValue || '');
      
      // Skip completely empty rows
      if (values.every(v => !v || v.trim() === '')) {
        continue;
      }

      // Check background color and classify sourceStatus
      let sourceStatus: 'planned_other_day' | 'planned_today' | 'rejected' | 'untreated' | 'needs_review' = 'untreated';
      let hasColor = false;
      let rSum = 0, gSum = 0, bSum = 0, colorCount = 0;

      for (const cell of cellDataList) {
        const bg = cell.userEnteredFormat?.backgroundColor || cell.effectiveFormat?.backgroundColor;
        if (bg) {
          const r = bg.red ?? 1;
          const g = bg.green ?? 1;
          const b = bg.blue ?? 1;
          if (r < 0.98 || g < 0.98 || b < 0.98) {
            hasColor = true;
            rSum += r;
            gSum += g;
            bSum += b;
            colorCount++;
          }
        }
      }

      if (!hasColor) {
        sourceStatus = 'untreated';
      } else if (colorCount > 0) {
        const avgR = rSum / colorCount;
        const avgG = gSum / colorCount;
        const avgB = bSum / colorCount;

        if (avgR > 0.8 && avgG > 0.8 && avgB < 0.6) {
          sourceStatus = 'planned_other_day'; // Yellow -> Planifié pour un autre jour
        } else if (avgG > avgR && avgG > avgB && avgG > 0.6) {
          sourceStatus = 'planned_today'; // Green -> Planifié pour aujourd'hui
        } else if (avgR > 0.7 && avgG < 0.5 && avgB < 0.5) {
          sourceStatus = 'rejected'; // Red -> Refusé
        } else {
          sourceStatus = 'needs_review'; // Ambiguous -> À vérifier
        }
      }

      const isTreated = sourceStatus === 'planned_other_day' || sourceStatus === 'planned_today';

      parsedRows.push({
        rowNumber,
        values,
        isTreated,
        sourceStatus,
      });
    }

    return { sheetTitle, rows: parsedRows };
  } catch (err) {
    // A genuinely invalid range/worksheet must surface as such — never mask
    // it as an empty fallback dataset.
    const classified = classifySheetsError(err);
    if (
      classified.code === 'SHEETS_INVALID_RANGE' ||
      classified.code === 'SHEETS_NOT_FOUND' ||
      classified.code === 'SHEETS_MISSING_WORKSHEET'
    ) {
      throw classified;
    }
    console.error('Failed to fetch grid data with colors, falling back to values.get:', classified.code);
    try {
      const valuesRes = await sheets.spreadsheets.values.get({
        spreadsheetId: id,
        range,
      });
      const rawValues = valuesRes.data.values || [];
      const fallbackRows = rawValues.map((cols, idx) => ({
        rowNumber: idx + 1,
        values: cols.map(String),
        isTreated: false,
        sourceStatus: 'untreated' as const,
      }));
      return { sheetTitle: sheetName, rows: fallbackRows };
    } catch (fallbackErr) {
      throw classifySheetsError(fallbackErr);
    }
  }
}

