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

export type SourceStatusValue =
  | 'planned_other_day'
  | 'planned_today'
  | 'rejected'
  | 'untreated'
  | 'needs_review';

export type SourceFillKind = 'none' | 'white' | 'color';

export interface SourceRgb {
  red?: number;
  green?: number;
  blue?: number;
}

export interface SourceCellFormat {
  userEnteredFormat?: {
    backgroundColor?: SourceRgb;
    backgroundColorStyle?: { rgbColor?: SourceRgb };
  };
  effectiveFormat?: {
    backgroundColor?: SourceRgb;
    backgroundColorStyle?: { rgbColor?: SourceRgb };
  };
}

export interface SourceColorClassification {
  sourceStatus: SourceStatusValue;
  fillKind: SourceFillKind;
  isTreated: boolean;
}

function pickDisplayedBg(cell: SourceCellFormat): { rgb: SourceRgb | undefined; explicit: boolean } {
  const eff = cell.effectiveFormat;
  const entered = cell.userEnteredFormat;
  const effBg = eff?.backgroundColor || eff?.backgroundColorStyle?.rgbColor;
  if (effBg) return { rgb: effBg, explicit: Boolean(entered?.backgroundColor || entered?.backgroundColorStyle?.rgbColor) };
  const enteredBg = entered?.backgroundColor || entered?.backgroundColorStyle?.rgbColor;
  if (enteredBg) return { rgb: enteredBg, explicit: true };
  return { rgb: undefined, explicit: false };
}

function isWhite(rgb: SourceRgb): boolean {
  const r = rgb.red ?? 1;
  const g = rgb.green ?? 1;
  const b = rgb.blue ?? 1;
  return r >= 0.98 && g >= 0.98 && b >= 0.98;
}

/**
 * Classifies one source row's treatment status from actual cell formatting.
 * Business rules (exact):
 * - Displayed color wins: effectiveFormat (includes conditional-formatting
 *   results) is preferred, then user-entered fills, including theme colors
 *   exposed as backgroundColorStyle.rgbColor.
 * - No fill → untreated. Explicit white fill → untreated, recorded as white.
 * - Yellow → planned_other_day; green → planned_today; red → rejected.
 * - Anything else colored → needs_review (never guessed).
 */
export function classifySourceRow(cells: SourceCellFormat[]): SourceColorClassification {
  let rSum = 0;
  let gSum = 0;
  let bSum = 0;
  let colorCount = 0;
  let whiteExplicit = false;

  for (const cell of cells) {
    const { rgb, explicit } = pickDisplayedBg(cell || {});
    if (!rgb) continue;
    const r = rgb.red ?? 1;
    const g = rgb.green ?? 1;
    const b = rgb.blue ?? 1;
    if (r < 0.98 || g < 0.98 || b < 0.98) {
      rSum += r;
      gSum += g;
      bSum += b;
      colorCount++;
    } else if (explicit) {
      whiteExplicit = true;
    }
  }

  if (colorCount === 0) {
    return {
      sourceStatus: 'untreated',
      fillKind: whiteExplicit ? 'white' : 'none',
      isTreated: false,
    };
  }

  const avgR = rSum / colorCount;
  const avgG = gSum / colorCount;
  const avgB = bSum / colorCount;

  let sourceStatus: SourceStatusValue;
  if (avgR > 0.8 && avgG > 0.8 && avgB < 0.6) {
    sourceStatus = 'planned_other_day';
  } else if (avgG > avgR && avgG > avgB && avgG > 0.6) {
    sourceStatus = 'planned_today';
  } else if (avgR > 0.7 && avgG < 0.5 && avgB < 0.5) {
    sourceStatus = 'rejected';
  } else {
    sourceStatus = 'needs_review';
  }

  return { sourceStatus, fillKind: 'color', isTreated: sourceStatus === 'planned_other_day' || sourceStatus === 'planned_today' };
}
