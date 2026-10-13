/**
 * @file sheetsFormat.ts
 * Client-safe spreadsheet identifier helpers (no secrets, no network).
 * Single source of truth for extracting and normalizing the spreadsheet ID
 * and worksheet name an administrator types or pastes. The server module
 * re-exports these so both sides share identical behavior.
 */

/** Google's public sample spreadsheet — never a real school source. */
export const GOOGLE_SAMPLE_SPREADSHEET_ID =
  '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms';

/**
 * Extracts a bare spreadsheet ID from raw admin input. Accepts a pasted
 * full Google Sheets URL (`.../d/<id>/...`) as well as a bare ID, so a URL
 * pasted into an ID field is resolved instead of misclassified.
 */
export function extractSpreadsheetId(input: unknown): string {
  if (typeof input !== 'string') return '';
  const trimmed = input.trim();
  if (!trimmed) return '';
  const fromUrl = trimmed.match(/\/d\/([a-zA-Z0-9-_]{10,})/);
  if (fromUrl) return fromUrl[1];
  return trimmed;
}

/**
 * Detects placeholder/example spreadsheet IDs that can never hold school
 * data (Google sample doc, template values, obvious non-IDs).
 */
export function isPlaceholderSpreadsheetId(id: unknown): boolean {
  if (typeof id !== 'string') return true;
  const trimmed = id.trim();
  if (!trimmed) return true;
  if (trimmed === GOOGLE_SAMPLE_SPREADSHEET_ID) return true;
  const lower = trimmed.toLowerCase();
  if (
    lower.includes('your_google_spreadsheet_id') ||
    lower.includes('example') ||
    lower.includes('placeholder') ||
    lower.includes('changeme') ||
    lower.includes('xxx')
  ) {
    return true;
  }
  if (trimmed.length < 15 || /[\s/]/.test(trimmed)) return true;
  return false;
}

export interface NormalizedSheetsConfig {
  spreadsheetId: string;
  worksheetName: string;
}

/**
 * Normalizes raw session-modal input before test/save: resolves pasted URLs
 * to bare IDs and trims the worksheet name. Pure and unit-tested — the
 * server re-validates everything before any Google call.
 */
export function normalizeSheetsConfigInput(
  spreadsheetInput: unknown,
  worksheetInput: unknown,
  fallbackWorksheet = 'Form Responses 1'
): NormalizedSheetsConfig {
  return {
    spreadsheetId: extractSpreadsheetId(spreadsheetInput),
    worksheetName:
      (typeof worksheetInput === 'string' ? worksheetInput.trim() : '') || fallbackWorksheet,
  };
}
