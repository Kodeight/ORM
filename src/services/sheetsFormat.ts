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
  fallbackWorksheet = ''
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
 *   Each business color matches the saturated Sheets fill AND its light
 *   variant (light yellow / light green / light red), so real coordinator
 *   fills are never missed by an over-strict threshold.
 * - Voting, not averaging: every colored cell casts one vote for the
 *   business color it matches. Decorative fills (zebra striping, grays)
 *   abstain instead of diluting an average. Strict plurality wins; a tie
 *   or an unrecognized dominant fill → needs_review (never guessed).
 */
function isNeutralGray(rgb: SourceRgb): boolean {
  const r = rgb.red ?? 1;
  const g = rgb.green ?? 1;
  const b = rgb.blue ?? 1;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  return max - min < 0.06 && min >= 0.75;
}

function classifyCell(rgb: SourceRgb): SourceStatusValue | 'abstain' | 'ambiguous' {
  if (isNeutralGray(rgb)) return 'abstain';
  const r = rgb.red ?? 1;
  const g = rgb.green ?? 1;
  const b = rgb.blue ?? 1;
  // Yellow: saturated, light, AND dark/ochre Sheets palette variants.
  // The g>=0.7r guard keeps orange (high red-green gap) out of yellow.
  const isYellow =
    (r > 0.8 && g > 0.8 && b < 0.6) ||
    (r > 0.9 && g > 0.85 && b >= 0.6 && b < 0.9) ||
    (r > 0.7 && g > 0.55 && g >= 0.7 * r && r >= g && b < 0.65 && r - b > 0.25);
  if (isYellow) return 'planned_other_day';
  // Green: saturated, light, and dark Sheets palette greens.
  const isGreen =
    (g > r && g > b && g > 0.6) ||
    (g > 0.35 && g > r && g > b && g - r > 0.1 && g - b > 0.1);
  if (isGreen) return 'planned_today';
  // Red: saturated, light (salmon), and dark Sheets palette reds.
  const isRed =
    (r > 0.7 && g < 0.5 && b < 0.5) ||
    (r > 0.85 && g >= 0.5 && g < 0.75 && b >= 0.5 && b < 0.75) ||
    (r > 0.5 && g < 0.25 && b < 0.25);
  if (isRed) return 'rejected';
  return 'ambiguous';
}

export function classifySourceRow(cells: SourceCellFormat[]): SourceColorClassification {
  let coloredCells = 0;
  let whiteExplicit = false;
  let ambiguousCells = 0;
  const votes: Record<string, number> = {
    planned_other_day: 0,
    planned_today: 0,
    rejected: 0,
  };

  for (const cell of cells) {
    const { rgb, explicit } = pickDisplayedBg(cell || {});
    if (!rgb) continue;
    const r = rgb.red ?? 1;
    const g = rgb.green ?? 1;
    const b = rgb.blue ?? 1;
    if (r >= 0.98 && g >= 0.98 && b >= 0.98) {
      if (explicit) whiteExplicit = true;
      continue;
    }
    coloredCells++;
    const verdict = classifyCell({ red: r, green: g, blue: b });
    if (verdict === 'ambiguous') {
      ambiguousCells++;
    } else if (verdict !== 'abstain') {
      votes[verdict]++;
    }
  }

  const businessVotesTotal = votes.planned_other_day + votes.planned_today + votes.rejected;

  if (coloredCells === 0 || (businessVotesTotal === 0 && ambiguousCells === 0)) {
    return {
      sourceStatus: 'untreated',
      fillKind: whiteExplicit ? 'white' : 'none',
      isTreated: false,
    };
  }

  if (ambiguousCells > 0 && businessVotesTotal === 0) {
    return { sourceStatus: 'needs_review', fillKind: 'color', isTreated: false };
  }

  const ranked = (Object.keys(votes) as SourceStatusValue[]).sort(
    (a, b) => votes[b] - votes[a]
  );
  const top = ranked[0];
  const sourceStatus: SourceStatusValue =
    votes[top] > 0 && votes[top] > votes[ranked[1]] && ambiguousCells === 0
      ? top
      : 'needs_review';

  return { sourceStatus, fillKind: 'color', isTreated: sourceStatus === 'planned_other_day' || sourceStatus === 'planned_today' };
}
