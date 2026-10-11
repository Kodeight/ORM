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

export interface SheetsConnectionStatus {
  configured: boolean;
  connected: boolean;
  scope: string;
  status: 'NOT_CONFIGURED' | 'CONFIGURATION_PRESENT' | 'CONNECTED' | 'CONNECTION_ERROR';
  message: string;
  checkedAt: string;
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

  const hasSpreadsheetId = Boolean(spreadsheetId && spreadsheetId !== 'your_google_spreadsheet_id_here');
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
    throw new Error('Google Sheets server-side environment variables are not fully configured.');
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
export async function fetchSheetRows(spreadsheetId: string, range = 'Form Responses 1!A:G'): Promise<any[][]> {
  const sheets = getSheetsClient();
  const response = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range,
  });
  return response.data.values || [];
}

/**
 * Fetches rows and cell background formatting (colors) from Google Sheets to determine treatment status.
 * Business rule: colored rows indicate already-treated requests.
 */
export async function fetchSheetRowsWithColors(spreadsheetId: string, sheetName = 'Form Responses 1'): Promise<{
  rows: Array<{
    rowNumber: number;
    values: string[];
    isTreated: boolean;
    sourceStatus: 'planned_other_day' | 'planned_today' | 'rejected' | 'untreated' | 'needs_review';
  }>;
}> {
  const sheets = getSheetsClient();

  try {
    const response = await sheets.spreadsheets.get({
      spreadsheetId,
      includeGridData: true,
      ranges: [`${sheetName}!A:Z`],
    });

    const sheetData = response.data.sheets?.[0]?.data?.[0];
    const rowDataList = sheetData?.rowData || [];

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

    return { rows: parsedRows };
  } catch (err) {
    console.error('Failed to fetch grid data with colors, falling back to values.get:', err);
    const valuesRes = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${sheetName}!A:Z`,
    });
    const rawValues = valuesRes.data.values || [];
    const fallbackRows = rawValues.map((cols, idx) => ({
      rowNumber: idx + 1,
      values: cols.map(String),
      isTreated: false,
      sourceStatus: 'untreated' as const,
    }));
    return { rows: fallbackRows };
  }
}

