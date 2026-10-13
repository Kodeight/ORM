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
/**
 * Extracts a bare spreadsheet ID from raw admin input. Accepts a pasted
 * full Google Sheets URL (`.../d/<id>/...`), Drive open URLs (`open?id=<id>`),
 * query parameters, fragments, surrounding quotes/brackets, or a bare ID.
 */
export function extractSpreadsheetId(input: unknown): string {
  if (typeof input !== 'string') return '';
  const trimmed = input.trim();
  if (!trimmed) return '';
  // Strip surrounding quotes, backticks, or angle brackets
  const cleaned = trimmed.replace(/^["'`<\[]+|["'`>\]]+$/g, '').trim();
  if (!cleaned) return '';

  // 1. Google Sheets standard URL pattern: /spreadsheets/d/<ID>(/edit|/view|#|\?|$)
  const sheetMatch = cleaned.match(/\/spreadsheets(?:\/u\/\d+)?\/d\/([a-zA-Z0-9-_]{15,})/);
  if (sheetMatch) return sheetMatch[1];

  // 2. Generic /d/<ID> pattern
  const dMatch = cleaned.match(/\/d\/([a-zA-Z0-9-_]{15,})/);
  if (dMatch) return dMatch[1];

  // 3. Google Drive open?id=<ID> pattern
  const driveMatch = cleaned.match(/[?&]id=([a-zA-Z0-9-_]{15,})/);
  if (driveMatch) return driveMatch[1];

  // 4. Bare ID with trailing /edit or query/fragment
  const bareCleaned = cleaned.split(/[\/?#]/)[0].trim();
  return bareCleaned;
}

/**
 * Detects placeholder/template spreadsheet IDs (e.g. from documentation or configs)
 * without incorrectly rejecting real Google Spreadsheet IDs.
 */
export function isPlaceholderSpreadsheetId(id: unknown): boolean {
  if (typeof id !== 'string') return true;
  const trimmed = id.trim();
  if (!trimmed) return true;

  const lower = trimmed.toLowerCase();
  // Literal template strings
  if (
    lower === 'your_google_spreadsheet_id' ||
    lower.includes('your_google_spreadsheet_id') ||
    lower.includes('your_spreadsheet_id') ||
    lower.includes('placeholder_id') ||
    lower === 'placeholder' ||
    lower === 'changeme' ||
    lower.includes('change_me') ||
    lower.includes('replace_me') ||
    lower.includes('paste_here') ||
    lower.includes('todo') ||
    (lower.startsWith('<') && lower.endsWith('>'))
  ) {
    return true;
  }

  // Obvious non-IDs: too short or contains invalid characters like whitespace or slashes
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
