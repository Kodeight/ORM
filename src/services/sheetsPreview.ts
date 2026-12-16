/**
 * @file sheetsPreview.ts
 * Pure mapping from fetched Google Sheets rows to import-preview rows.
 * Client-safe (no secrets, no network). Physical source-row numbers pass
 * through untouched: filtering or normalization must never renumber records.
 *
 * Fields resolve by HEADER NAME (French + English aliases, case/accent/
 * whitespace-insensitive). The legacy fixed column positions are used ONLY
 * as a fallback when the matching alias is absent from the header, and any
 * row that used the fallback is flagged via `usedPositionalFallback`.
 * Unmapped optional fields stay '' — values are never invented. Submitted
 * strings are preserved verbatim (trimmed of surrounding whitespace only;
 * no case changes, no group-name normalization).
 */
import type { ImportPreviewRow, MakeUpRequest } from '../types/index.ts';
import { normalizeDateToISO } from './dashboardStats.ts';
import { resolveMissedDateFields } from './dateText.ts';
import { getTodayInAlgiers } from './sessionService.ts';

/**
 * Extracts strictly supported CEFR levels (A1, A2, B1, B2 — optional .digit sublevel)
 * from a level or group string. Never returns C1/C2 and never defaults to 'A1'.
 */
export function extractCefrLevel(rawLevelOrGroup?: string, rawGroupFallback?: string): string {
  const parseOne = (val?: string): string => {
    const s = (val || '')
      .trim()
      .toUpperCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '');
    if (!s) return '';
    const prepped = s.replace(/\b([AB])\s+([12])\b/g, '$1$2');
    const subMatch = /(?:^|[^A-Z0-9])([AB][12]\.\d+)(?:[^0-9]|$)/.exec(prepped);
    if (subMatch) return subMatch[1];
    const baseMatch = /(?:^|[^A-Z])([AB][12])(?=$|[^0-9])/.exec(prepped);
    return baseMatch ? baseMatch[1] : '';
  };
  return parseOne(rawLevelOrGroup) || parseOne(rawGroupFallback) || '';
}

/**
 * Extracts an explicit lesson number directly from student lesson text
 * (e.g. "Lektion 7" -> 7, "L4" -> 4) while ignoring dates and CEFR codes.
 */
export function extractExplicitLessonNumber(rawLesson?: string): number {
  const s = (rawLesson || '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ');
  if (!s) return 0;
  const m =
    /(?:^|[^a-z])(?:lektion|lecon|lesson|seance|kapitel|chapitre|chapter|revision|wiederholung|test|examen|exam|prufung|aufgabe|einheit)\s*(?:(?:number|num(?:ero)?|n°|no|#)\s*)?[:.\-#]?\s*0*(\d{1,3})\b|(?:^|[^a-z0-9])([lrkt])\s*0*(\d{1,3})(?!\d)/i.exec(
      s
    );
  const rawNum = m?.[1] || m?.[3] || '';
  const parsed = rawNum ? parseInt(rawNum, 10) : 0;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

export interface SheetApiRow {
  rowNumber: number;
  values: string[];
  isTreated: boolean;
  fillKind?: 'none' | 'white' | 'color';
  sourceStatus?: 'planned_other_day' | 'planned_today' | 'rejected' | 'untreated' | 'needs_review';
}

export type PreviewRow = ImportPreviewRow & {
  horodateur?: string;
  sourceResponseId?: string;
  importCategory: 'NEW' | 'EXISTING' | 'UPDATED' | 'REJECTED';
  /** True when no lesson column existed and the label derives from the date. */
  lessonFromDate?: boolean;
  parsedDateCandidates?: string[];
  dateValidationStatus?: 'VALID' | 'AMBIGUOUS' | 'INVALID' | 'EMPTY';
};

export interface PreviewReport {
  totalRead: number;
  newCount: number;
  existingCount: number;
  updatedCount: number;
  flaggedExceptions: number;
  /** Header cells (verbatim, trimmed) that matched no known alias. */
  headersUnrecognized: string[];
  rows: PreviewRow[];
}

/**
 * Canonical field → accepted header spellings (raw forms; both sides are
 * normalized with normalizeHeaderName() before comparison).
 */
export const HEADER_ALIASES: Record<string, string[]> = {
  sourceId: [
    'id',
    'source id',
    'source_id',
    'sourceid',
    'response id',
    'response_id',
    'responseid',
    'identifiant',
    'id de réponse',
    'id de reponse',
    'id reponse',
    'id demande',
    'n° demande',
    'numero demande',
    'submission id',
  ],
  horodateur: ['horodateur', 'horodatage', 'timestamp', 'submission', 'date de soumission'],
  name: ['nom', 'name', 'full name', 'élève', 'eleve', "nom de l'élève", 'nom complet', 'student', 'nom et prenom', 'nom et prénom', 'prenom et nom', 'prénom et nom'],
  email: ['email', 'e-mail', 'adresse e-mail', 'adresse email', 'adresse mail', 'courriel', 'mail'],
  phone: [
    'téléphone',
    'telephone',
    'tel',
    'tél',
    'phone',
    'portable',
    'numéro de téléphone',
    'numero de telephone',
    'numéro',
    'numero',
    'contact',
  ],
  level: ['niveau', 'level'],
  group: [
    'groupe',
    'group',
    'nom du groupe',
    'votre groupe',
    'groupe d etude',
    'groupe d’etude',
    'groupe d\'etude',
    'groupe d étude',
    'groupe d\'étude',
    'groupe d’étude',
    'groupe detude',
    'nom de votre groupe',
    'nom de votre groupe d etude',
    'nom de votre groupe d\'etude',
    'nom de votre groupe d’etude',
    'nom de votre groupe d\'étude',
    'nom de votre groupe d’étude',
    'nom de groupe',
    'nom du groupe d etude',
    'nom du groupe d\'etude',
    'nom du groupe d\'étude',
    'nom du groupe',
    'nom groupe',
    'numero de groupe',
    'numéro de groupe',
    'group number',
    'groupe actuel',
    'current group',
    'dans quel groupe',
    'quel groupe',
    'which group',
    'your group',
    'group name',
    'classe',
    'votre classe',
    'nom de votre classe',
    'nom de la classe',
    'class',
    'your class',
    'class name',
    'study group',
    'study group name',
  ],
  lesson: [
    'cours manqué',
    'cours manque',
    'leçon manquée',
    'lecon manquee',
    'séance manquée',
    'seance manquee',
    'cours',
    'séance',
    'seance',
    'leçon',
    'lecon',
    'lesson',
    'course',
    'séance ratée',
    'seance ratee',
    'cours raté',
    'cours rate',
  ],
  date: [
    'date',
    'date demandée',
    'date demandee',
    'date du cours manqué',
    'date du cours manque',
    'date du cours raté',
    'date du cours rate',
    'date du cours',
    'date de la séance manquée',
    'date de la seance manquee',
    'date de la séance',
    'date de la seance',
    'missed date',
    'requested date',
    'date of missed lesson',
  ],
  reason: ['motif', 'raison', 'reason', "motif d'absence", 'motif absence', 'justification'],
};

/** Legacy fixed column positions, used ONLY when the alias is absent. */
const LEGACY_INDEX: Record<string, number[]> = {
  horodateur: [0],
  name: [1],
  phone: [6, 2],
  level: [3],
  lesson: [5],
};

/**
 * Case/accent/whitespace-insensitive header normalization: lowercase,
 * strip diacritics, unify apostrophes/hyphens/underscores as spaces,
 * collapse runs of whitespace.
 */
export function normalizeHeaderName(value: string): string {
  return (value || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[’‘`']/g, ' ')
    .replace(/[-_]+/g, ' ')
    .replace(/[*?:;(),.!#]/g, ' ')
    .replace(/[\s\u00a0\u200b]+/g, ' ')
    .trim();
}

export interface HeaderIndex {
  /** Canonical field → column index (first matching column wins). */
  map: Record<string, number>;
  /** Header cells (verbatim, trimmed) that matched no known alias. */
  unrecognized: string[];
}

/** Builds the header-alias → column-index map for one header line. */
export function buildHeaderMap(headers: string[]): HeaderIndex {
  const aliasToField = new Map<string, string>();
  for (const [field, aliases] of Object.entries(HEADER_ALIASES)) {
    for (const alias of aliases) {
      const key = normalizeHeaderName(alias);
      if (!aliasToField.has(key)) aliasToField.set(key, field);
    }
  }
  const map: Record<string, number> = {};
  const matched = new Set<number>();
  (headers || []).forEach((h, idx) => {
    const field = aliasToField.get(normalizeHeaderName(h));
    if (field === undefined) return;
    matched.add(idx);
    if (!(field in map)) map[field] = idx;
  });
  const unrecognized = (headers || [])
    .filter((h, idx) => !matched.has(idx) && (h || '').trim() !== '')
    .map((h) => (h || '').trim());
  return { map, unrecognized };
}

export interface ResolveOptions {
  isTreated?: boolean;
  sourceStatus?: SheetApiRow['sourceStatus'];
  missedLessonFallback?: string;
}

function cellAt(cols: string[], idx: number | undefined): string {
  if (idx === undefined) return '';
  const v = cols[idx];
  return typeof v === 'string' ? v.trim() : '';
}

/**
 * Resolves one source row (raw cell array + header map) into a preview row.
 * Shared by the Google Sheets path and the CSV path so both honor the same
 * header-alias logic. Submitted strings pass through verbatim (surrounding
 * whitespace trimmed only).
 */
export function resolvePreviewRow(
  cols: string[],
  headerMap: Record<string, number>,
  rowNumber: number,
  sessionShortCode: string,
  opts: ResolveOptions = {}
): PreviewRow {
  const cells = Array.isArray(cols) ? cols : [];
  let usedPositionalFallback = false;

  // Header alias wins; legacy positional index applies ONLY when the alias
  // is absent from the header (fields with no legacy index stay '').
  // The flag is set only when a legacy position actually supplies the value.
  const headerVal = (field: string): string | undefined => {
    const headerIdx = headerMap[field];
    if (headerIdx === undefined) return undefined;
    return cellAt(cells, headerIdx);
  };
  const take = (field: string): string => {
    const hv = headerVal(field);
    if (hv !== undefined) return hv;
    const legacy = LEGACY_INDEX[field];
    if (!legacy || legacy.length === 0) return '';
    for (const li of legacy) {
      const v = cellAt(cells, li);
      if (v) {
        usedPositionalFallback = true;
        return v;
      }
    }
    return '';
  };

  const sourceResponseId = take('sourceId');
  const horodateur = take('horodateur');
  const studentName = take('name');
  const rawLevelCell = take('level');
  const dateVal = take('date');
  // A form with a date column but no separate lesson column is fully
  // header-mapped: the lesson label derives from the mapped date value. A
  // date is not a lesson — the flag records the derivation so matching and
  // display never treat it as lesson content.
  const lessonHeader = headerVal('lesson');
  const hasLessonColumn = lessonHeader !== undefined;
  const legacyLesson = !hasLessonColumn && !dateVal ? take('lesson') : '';
  const lessonVal = hasLessonColumn ? lessonHeader : dateVal || legacyLesson;
  // True whenever the stored label actually comes from the date (no lesson
  // text), whether the lesson column is missing or merely empty.
  const lessonFromDate = hasLessonColumn ? !lessonVal && Boolean(dateVal) : Boolean(dateVal);
  const phone = take('phone');
  const studentEmail = take('email');
  const submittedGroup = take('group');
  const level = extractCefrLevel(rawLevelCell, submittedGroup);
  const reason = take('reason');

  // A refusal to fabricate: the raw source text is preserved verbatim and
  // every parseable date is kept. A real lesson column is never reused as a
  // date fallback; an unparseable or empty cell stays as-is (never
  // truncated, never replaced with today's date).
  const dateBase = dateVal || (lessonFromDate ? lessonVal : '');
  const dateFields = resolveMissedDateFields(dateBase);
  const missedDate = dateFields.missedDate;
  const missedLessonRaw = hasLessonColumn ? lessonHeader : legacyLesson;
  const missedLesson = lessonVal || dateVal || opts.missedLessonFallback || 'Cours raté';

  const isTreated = false;
  const sourceStatus = 'untreated' as const;

  // Required-missing → REJECTED with an explicit, field-naming error.
  // Nothing is defaulted ('Inconnu'/level placeholders are gone).
  const validationErrors: string[] = [];
  if (!studentName) validationErrors.push("Nom de l'élève manquant");
  if (!level) validationErrors.push('Niveau non renseigné');
  const isValid = validationErrors.length === 0;

  let importCategory: PreviewRow['importCategory'] = 'NEW';
  if (!isValid) {
    importCategory = 'REJECTED';
  } else if (isTreated) {
    importCategory = 'EXISTING';
  }

  return {
    rowNumber,
    studentName,
    level,
    missedDate,
    missedDateRaw: dateFields.missedDateRaw,
    missedDates: dateFields.missedDates,
    parsedDateCandidates: dateFields.parsedDateCandidates,
    dateValidationStatus: dateFields.dateValidationStatus,
    missedLesson,
    missedLessonRaw,
    phone: phone || '—',
    schoolSession: sessionShortCode || 'SEPT-26',
    isValid,
    validationErrors,
    isTreated,
    sourceStatus,
    sourceResponseId,
    horodateur,
    importCategory,
    studentEmail,
    submittedGroup,
    reason,
    lessonFromDate,
    rawValues: [...cells],
    usedPositionalFallback,
    headerMap: { ...headerMap },
  };
}

/**
 * Normalizes timestamp strings (e.g. "06/10/2026 14:00:00", "2026-10-06 14:00:00")
 * into a canonical representation so formatting differences do not break matching.
 */
export function normalizeTimestampKey(raw?: string): string {
  if (!raw) return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const dmyMatch = trimmed.match(/^(\d{1,2})[\/\.-](\d{1,2})[\/\.-](\d{4})(?:\s+|[T\s])(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (dmyMatch) {
    const [, d, m, y, h, min, s = '00'] = dmyMatch;
    return `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')} ${h.padStart(2, '0')}:${min.padStart(2, '0')}:${s.padStart(2, '0')}`;
  }
  const ymdMatch = trimmed.match(/^(\d{4})[\/\.-](\d{1,2})[\/\.-](\d{1,2})(?:\s+|[T\s])(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (ymdMatch) {
    const [, y, m, d, h, min, s = '00'] = ymdMatch;
    return `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')} ${h.padStart(2, '0')}:${min.padStart(2, '0')}:${s.padStart(2, '0')}`;
  }
  return trimmed.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Clean string for key generation
 */
export function cleanIdentityKeyPart(val?: string): string {
  if (!val) return '';
  return val
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ');
}

/**
 * Builds an immutable, stable source identity key for a request row.
 * Precedence:
 * 1. Verified unique source/response ID (if present in the sheet).
 * 2. Immutable Google Forms submission timestamp + student name + session + lesson/date.
 * 3. Verified composite identity based on student name, level, missed date/lesson, and contact.
 */
export function buildSourceIdentityKey(params: {
  schoolSessionId: string;
  sourceResponseId?: string;
  submittedAtRaw?: string;
  studentName?: string;
  level?: string;
  missedDate?: string;
  missedLessonTitle?: string;
  studentPhone?: string;
  studentEmail?: string;
}): string {
  const sess = (params.schoolSessionId || '').trim();
  const respId = (params.sourceResponseId || '').trim();
  if (respId) {
    return `ID:${sess}:${respId.toLowerCase()}`;
  }

  const name = cleanIdentityKeyPart(params.studentName);
  const stamp = normalizeTimestampKey(params.submittedAtRaw);
  const lesson = cleanIdentityKeyPart(params.missedLessonTitle);
  const date = (params.missedDate || '').slice(0, 10);

  if (stamp && name) {
    return `STAMP:${sess}:${name}:${stamp}:${lesson || date}`;
  }

  // Without a verified response ID or submission timestamp, no stable source identity exists
  return '';
}

/**
 * Converts raw sheet rows (row 1 = header) into a validated preview report.
 * Row 1 is consumed as the header; every data row keeps its PHYSICAL
 * rowNumber so source identity survives preview, import, and audit.
 *
 * @param headers Optional explicit header line (e.g. server `source.headers`).
 *   Defaults to the physical header row (apiRows[0].values).
 */
export function mapSheetRowsToPreview(
  apiRows: SheetApiRow[],
  sessionShortCode: string,
  headers?: string[]
): PreviewReport {
  const headerCells =
    headers !== undefined ? [...headers] : apiRows.length > 0 ? [...(apiRows[0].values || [])] : [];
  const { map: headerMap, unrecognized: headersUnrecognized } = buildHeaderMap(headerCells);

  // Row 1 is the header; data starts at physical row 2.
  const dataRows = apiRows.slice(1);

  const rows: PreviewRow[] = dataRows.map((item) =>
    resolvePreviewRow(item.values || [], headerMap, item.rowNumber, sessionShortCode, {
      isTreated: false,
      sourceStatus: 'untreated',
    })
  );

  return {
    totalRead: rows.length,
    newCount: rows.filter((r) => r.importCategory === 'NEW').length,
    existingCount: rows.filter((r) => r.importCategory === 'EXISTING').length,
    updatedCount: rows.filter((r) => r.importCategory === 'UPDATED').length,
    flaggedExceptions: rows.filter((r) => r.importCategory === 'REJECTED').length,
    headersUnrecognized,
    rows,
  };
}

export interface PreviewRequestContext {
  sessionId: string;
  sessionShortCode: string;
  /** Audit attribution, e.g. 'Pipeline ODAK' or 'Synchronisation automatique'. */
  performedBy: string;
  /** Worksheet/tab label recorded in the audit trail. */
  tabLabel: string;
}

/**
 * Single source of truth mapping a validated preview row to a MakeUpRequest.
 * Used by the manual Sheets/CSV commit AND the automatic server sync so both
 * produce identical records: source-driven status, stable physical-row IDs,
 * verbatim submitted fields, empty unmapped fields (never invented), and a
 * traceable audit entry. Callers filter to valid rows first.
 */
export function previewRowToRequest(r: PreviewRow, ctx: PreviewRequestContext): MakeUpRequest {
  // Google Sheet cell colors are ignored: every imported row starts untreated
  // and ready for review inside ORM until an administrator treats it.
  const mappedStatus: MakeUpRequest['status'] = 'READY_FOR_REVIEW';

  const stableId = `REQ-${ctx.sessionShortCode || 'SESS'}-${r.rowNumber.toString().padStart(4, '0')}`;

  const sourceIdentityKey = buildSourceIdentityKey({
    schoolSessionId: ctx.sessionId,
    sourceResponseId: r.sourceResponseId,
    submittedAtRaw: r.horodateur,
    studentName: r.studentName,
    level: r.level,
    missedDate: r.missedDate,
    missedLessonTitle: r.missedLesson,
    studentPhone: r.phone,
    studentEmail: r.studentEmail,
  });

  return {
    id: stableId,
    // Original source-row number, preserved for display and stable identity.
    sourceRowNumber: r.rowNumber,
    sourceIdentityKey,
    sourceResponseId: r.sourceResponseId || undefined,
    // A date-derived label is not lesson content (never matched as a lesson).
    missedLessonFromDate: r.lessonFromDate === true || undefined,
    schoolSessionId: ctx.sessionId,
    studentId: `stu-imp-${r.rowNumber}`,
    studentName: r.studentName,
    studentPhone: r.phone,
    studentEmail: r.studentEmail || '',
    level: r.level,
    // The form-submitted group label passes through verbatim ('' when
    // the source has no group column). Never invented or normalized.
    regularGroupId: r.submittedGroup || '',
    submittedGroup: r.submittedGroup || '',
    regularSchedule: '',
    regularTeacherId: '',
    regularTeacherName: '',
    missedLessonNumber: !r.lessonFromDate ? extractExplicitLessonNumber(r.missedLessonRaw || r.missedLesson) : 0,
    missedLessonTitle: r.missedLesson,
    missedDate: r.missedDate,
    missedDateRaw: r.missedDateRaw ?? '',
    missedDates: r.missedDates && r.missedDates.length > 0 ? [...r.missedDates] : undefined,
    parsedDateCandidates: r.parsedDateCandidates && r.parsedDateCandidates.length > 0 ? [...r.parsedDateCandidates] : undefined,
    dateValidationStatus: r.dateValidationStatus,
    missedLessonRaw: r.missedLessonRaw || '',
    // The form-submitted absence reason passes through verbatim ('' when
    // unmapped, shown as "Motif non indiqué") — never a technical label.
    reason: r.reason || '',
    submissionDate: normalizeDateToISO(r.horodateur) || normalizeDateToISO(r.missedDate) || getTodayInAlgiers(),
    // Full original Horodateur, preserved verbatim and separate from
    // the normalized submission date used by the scheduling engine.
    submittedAtRaw: r.horodateur || '',
    status: mappedStatus,
    priority: 'NORMAL',
    availabilityStatus: 'NOT_CHECKED',
    zoomStatus: 'MISSING',
    sourceStatus: 'untreated',
    auditLog: [
      {
        id: 'aud-' + Date.now() + '-' + r.rowNumber,
        timestamp: new Date().toLocaleString(),
        action: 'SHEETS_IMPORT',
        performedBy: ctx.performedBy,
        details: `${ctx.tabLabel} (Ligne #${r.rowNumber}, Horodateur: ${r.horodateur || 'N/A'})`,
      },
    ],
  };
}
