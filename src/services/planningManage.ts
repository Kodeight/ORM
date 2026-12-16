/**
 * @file planningManage.ts
 * Pure planning-management logic shared by client and server: filtering,
 * lesson-patch validation, transactional lesson updates (optimistic
 * concurrency), and import merge/replace reconciliation.
 *
 * No secrets, no network, no database access. Server routes wrap the pure
 * core (`applyLessonUpdateToState`) with load/save; the UI uses the same
 * validation so client and server never disagree.
 */
import {
  AuditEvent,
  ExceptionItem,
  MakeUpRequest,
  TimetableSlot,
} from '../types/index.ts';
import {
  calculateDefaultEndTime,
  getDayInfoFromDate,
  isValidDateString,
  isValidTimeString,
  formatTime24h,
} from './timetableParser.ts';
import { parseHorodateurToDate } from './horodateurUtils.ts';
import {
  cleanIdentityKeyPart,
  buildSourceIdentityKey,
  extractCefrLevel,
  extractExplicitLessonNumber,
} from './sheetsPreview.ts';
export { extractCefrLevel, extractExplicitLessonNumber };

// ---------------------------------------------------------------------------
// Filtering (search across levels/groups within explicit scope)
// ---------------------------------------------------------------------------

/** Canonical course levels of the school model (never group identifiers). */
export const SUPPORTED_LEVELS = ['A1', 'A2', 'B1', 'B2'] as const;
export type SupportedLevel = (typeof SUPPORTED_LEVELS)[number];

export interface PlanningFilter {
  schoolSessionId?: string;
  level?: string; // 'ALL' | 'A1' | 'A2' | 'B1' | 'B2'
  group?: string; // 'ALL' | group name
  teacher?: string; // 'ALL' | teacher name
  dateFrom?: string; // ISO inclusive
  dateTo?: string; // ISO inclusive
  changedOnly?: boolean;
  query?: string; // partial text across title/teacher/group/level/date/time
}

/** True when the lesson counts as changed/rescheduled by stored evidence. */
export function isChangedLesson(slot: TimetableSlot): boolean {
  return Boolean(slot.effectiveTimeChange || slot.manualEdit);
}

export type LessonCanonicalKind = 'lektion' | 'kapitel' | 'modul' | 'unit' | 'cours';

export interface ParsedLessonSpecifier {
  kind: LessonCanonicalKind;
  number: number;
  rangeEnd?: number;
  rawMatch: string;
  displayLabel: string;
}

export interface ParsedLessonQuery {
  raw: string;
  isLessonQuery: boolean;
  isExploratorySimilar: boolean;
  specifiers: ParsedLessonSpecifier[];
  displayLabel: string;
  remainingTokens: string[];
}

export function normalizeSearchFold(s: string): string {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/([a-z])(\d)/g, (full, ch, digit, offset, str) => {
      // Preserve level/group codes like a1, a2, b1, b2 while splitting compound lesson tokens like lektion6 -> lektion 6
      const before = str.slice(Math.max(0, offset - 12), offset + 1);
      if (/(?:^|[^a-z])(lektion|lecon|lesson|kapitel|chapitre|modul|module|unite|unit|cours)$/i.test(before)) {
        return `${ch} ${digit}`;
      }
      return full;
    })
    .replace(/\s+/g, ' ')
    .trim();
}

function canonicalKindFor(word: string): LessonCanonicalKind {
  const w = word.toLowerCase();
  if (w === 'kapitel' || w === 'chapitre') return 'kapitel';
  if (w === 'modul' || w === 'module') return 'modul';
  if (w === 'unit' || w === 'unite') return 'unit';
  if (w === 'cours') return 'cours';
  return 'lektion';
}

function displayPrefixFor(kind: LessonCanonicalKind): string {
  switch (kind) {
    case 'kapitel': return 'Kapitel';
    case 'modul': return 'Modul';
    case 'unit': return 'Unit';
    case 'cours': return 'Cours';
    default: return 'Lektion';
  }
}

const LESSON_KIND_ALIASES: Record<LessonCanonicalKind, string[]> = {
  lektion: ['lektion', 'lecon', 'lesson'],
  kapitel: ['kapitel', 'chapitre'],
  modul: ['modul', 'module'],
  unit: ['unit', 'unite'],
  cours: ['cours'],
};

const LESSON_SPECIFIER_RE =
  /\b(lektions?|lecons?|lessons?|kapitels?|chapitres?|moduls?|modules?|unites?|units?|cours)\s*(?:(?:number|num(?:ero)?|n°|no|#)\s*)?[:.\-#]?\s*0*(\d{1,3})(?:\s*[-–]\s*0*(\d{1,3}))?\b/gi;

const EXPLORATORY_SIMILAR_RE =
  /\b(?:similar|proche|proches|similaire|similaires|related|voisin|voisins|voisine|voisines|close\s+to|nearby|around|equivalent|equivalents)\b/i;

export function parseLessonQuery(query: string): ParsedLessonQuery {
  const raw = String(query || '').trim();
  const isExploratorySimilar = EXPLORATORY_SIMILAR_RE.test(
    raw.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  );
  const normalized = normalizeSearchFold(raw);
  const specifiers: ParsedLessonSpecifier[] = [];
  const consumedSpans: Array<[number, number]> = [];

  for (const m of normalized.matchAll(LESSON_SPECIFIER_RE)) {
    const rawWord = (m[1] || '').replace(/s$/i, '');
    const kind = canonicalKindFor(rawWord);
    const num = parseInt(m[2], 10);
    if (!Number.isFinite(num)) continue;
    const rangeEnd = m[3] ? parseInt(m[3], 10) : undefined;
    const displayLabel = rangeEnd !== undefined
      ? `${displayPrefixFor(kind)} ${num}-${rangeEnd}`
      : `${displayPrefixFor(kind)} ${num}`;
    specifiers.push({
      kind,
      number: num,
      rangeEnd,
      rawMatch: m[0],
      displayLabel,
    });
    const idx = m.index ?? 0;
    consumedSpans.push([idx, idx + m[0].length]);
  }

  let remainder = normalized;
  if (consumedSpans.length > 0) {
    let cursor = 0;
    const chunks: string[] = [];
    for (const [s, e] of consumedSpans) {
      if (s > cursor) chunks.push(normalized.slice(cursor, s));
      cursor = e;
    }
    if (cursor < normalized.length) chunks.push(normalized.slice(cursor));
    remainder = chunks.join(' ');
  }

  const remainingTokens = remainder
    .split(/\s+/)
    .map((t) => t.replace(/^[:.,;!?()\[\]"']+|[:.,;!?()\[\]"']+$/g, ''))
    .filter(Boolean);

  return {
    raw,
    isLessonQuery: specifiers.length > 0,
    isExploratorySimilar,
    specifiers,
    displayLabel: specifiers.map((s) => s.displayLabel).join(' '),
    remainingTokens,
  };
}

export function textMatchesLessonSpecifier(text: string, spec: ParsedLessonSpecifier): boolean {
  const norm = normalizeSearchFold(text);
  if (!norm) return false;
  const aliases = LESSON_KIND_ALIASES[spec.kind].join('|');
  if (spec.rangeEnd !== undefined) {
    const reRange = new RegExp(
      `\\b(?:${aliases})s?\\s*(?:(?:number|num(?:ero)?|n°|no|#)\\s*)?[:.\\-#]?\\s*0*${spec.number}\\s*[-–]\\s*0*${spec.rangeEnd}(?!\\d)`,
      'i'
    );
    return reRange.test(norm);
  }
  const reExact = new RegExp(
    `\\b(?:${aliases})s?\\s*(?:(?:number|num(?:ero)?|n°|no|#)\\s*)?[:.\\-#]?\\s*0*${spec.number}(?![\\d]|\\s*[-–]\\s*\\d)`,
    'i'
  );
  return reExact.test(norm);
}

function haystackMatchesToken(haystack: string, token: string): boolean {
  if (!token) return true;
  if (/^\d+$/.test(token)) {
    const num = parseInt(token, 10);
    const numRe = new RegExp(`(?<!\\d)0*${num}(?!\\d)`);
    return numRe.test(haystack);
  }
  return haystack.includes(token);
}

export function lessonMatchesQuery(slot: TimetableSlot, query: string): boolean {
  const q = (query || '').trim();
  if (!q) return true;
  const parsed = parseLessonQuery(q);
  const formattedGroup = formatGroupWithLevel(slot.groupName, slot.level);
  const haystack = normalizeSearchFold(
    [
      slot.lessonTitle || '',
      slot.teacherName || '',
      slot.groupName || '',
      formattedGroup,
      slot.groupId || '',
      slot.level || '',
      slot.date || '',
      slot.dayName || '',
      slot.startTime || '',
      slot.endTime || '',
      slot.category || '',
    ].join(' ')
  );

  if (parsed.isLessonQuery) {
    const titleStr = slot.lessonTitle || '';
    if (!parsed.specifiers.every((spec) => textMatchesLessonSpecifier(titleStr, spec))) {
      return false;
    }
    return parsed.remainingTokens.every((tok) => haystackMatchesToken(haystack, tok));
  }

  return normalizeSearchFold(q)
    .split(/\s+/)
    .filter(Boolean)
    .every((token) => haystackMatchesToken(haystack, token));
}

export function requestMatchesSearchQuery(req: MakeUpRequest, query: string): boolean {
  const q = (query || '').trim();
  if (!q) return true;
  const parsed = parseLessonQuery(q);
  const haystack = normalizeSearchFold(
    [
      req.id || '',
      req.studentName || '',
      req.studentPhone || '',
      req.studentEmail || '',
      req.missedLessonTitle || '',
      req.missedDateRaw || '',
      req.missedDate || '',
      req.regularTeacherName || '',
      req.level || '',
      req.regularGroupId || '',
      req.submittedGroup || '',
    ].join(' ')
  );

  if (parsed.isLessonQuery) {
    const lessonHay = [req.missedLessonTitle || '', req.missedLessonRaw || ''].join(' ');
    if (!parsed.specifiers.every((spec) => textMatchesLessonSpecifier(lessonHay, spec))) {
      return false;
    }
    return parsed.remainingTokens.every((tok) => haystackMatchesToken(haystack, tok));
  }

  return normalizeSearchFold(q)
    .split(/\s+/)
    .filter(Boolean)
    .every((token) => haystackMatchesToken(haystack, token));
}

export function filterPlanningLessons(slots: TimetableSlot[], f: PlanningFilter): TimetableSlot[] {
  return slots.filter((slot) => {
    if (f.schoolSessionId && slot.schoolSessionId !== f.schoolSessionId) return false;
    if (f.level && f.level !== 'ALL' && !slotBelongsToSelectedLevel(slot, f.level)) {
      return false;
    }
    if (f.group && f.group !== 'ALL' && slot.groupName !== f.group) return false;
    if (f.teacher && f.teacher !== 'ALL' && slot.teacherName !== f.teacher) return false;
    if (f.dateFrom && (!slot.date || slot.date < f.dateFrom)) return false;
    if (f.dateTo && (!slot.date || slot.date > f.dateTo)) return false;
    if (f.changedOnly && !isChangedLesson(slot)) return false;
    if (!lessonMatchesQuery(slot, f.query || '')) return false;
    return true;
  });
}

/** Distinct teacher names in scope, sorted — never hardcoded. */
export function distinctTeachers(slots: TimetableSlot[]): string[] {
  const set = new Set<string>();
  for (const s of slots) {
    if (s.teacherName && s.teacherName !== 'Non assigné') set.add(s.teacherName);
  }
  return [...set].sort((a, b) => a.localeCompare(b, 'fr'));
}

/** A teacher record plus its provenance. `fromPlanning` entries are real
 * names parsed from imported Planning lessons — never invented. */
export interface ResolvedTeacher {
  id: string;
  fullName: string;
  email: string;
  levels: string[];
  activeSessions: string[];
  fromPlanning: boolean;
}

function teacherSlug(name: string): string {
  return name
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

/**
 * Single source of truth for teacher lists. Authoritative `teachers`
 * records win; names found only in Planning lessons are appended as
 * planning-derived entries (stable `t-planning-<slug>` ids) with levels
 * and sessions derived from those lessons. Nothing is invented: an
 * absent name stays absent.
 */
export function resolveTeachers(
  teachers: Array<{ id: string; fullName: string; email?: string; levels?: string[]; activeSessions?: string[] }>,
  timetable: TimetableSlot[],
  sessionId?: string
): ResolvedTeacher[] {
  const byName = new Map<string, ResolvedTeacher>();
  for (const t of teachers || []) {
    const key = (t.fullName || '').trim().toLowerCase();
    if (!key) continue;
    byName.set(key, {
      id: t.id,
      fullName: t.fullName,
      email: t.email || '',
      levels: [...(t.levels || [])],
      activeSessions: [...(t.activeSessions || [])],
      fromPlanning: false,
    });
  }
  const scoped = sessionId ? timetable.filter((s) => s.schoolSessionId === sessionId) : timetable || [];
  for (const s of scoped) {
    const name = (s.teacherName || '').trim();
    if (!name || name === 'Non assigné') continue;
    const key = name.toLowerCase();
    const levelPrefix = (s.level || '').toUpperCase().slice(0, 2);
    const existing = byName.get(key);
    if (existing) {
      if (levelPrefix && !existing.levels.includes(levelPrefix)) existing.levels.push(levelPrefix);
      if (s.schoolSessionId && !existing.activeSessions.includes(s.schoolSessionId)) {
        existing.activeSessions.push(s.schoolSessionId);
      }
    } else {
      byName.set(key, {
        id: `t-planning-${teacherSlug(name) || 'sans-nom'}`,
        fullName: name,
        email: '',
        levels: levelPrefix ? [levelPrefix] : [],
        activeSessions: s.schoolSessionId ? [s.schoolSessionId] : [],
        fromPlanning: true,
      });
    }
  }
  return [...byName.values()].sort((a, b) => a.fullName.localeCompare(b.fullName, 'fr'));
}

/**
 * Distinct group names in scope, ordered by each group's start date
 * (earliest lesson date). Groups without a dated lesson sort last,
 * alphabetically. No naming-pattern assumptions.
 */
export function distinctGroups(slots: TimetableSlot[]): string[] {
  const firstDate = new Map<string, string>();
  for (const s of slots) {
    if (!s.groupName) continue;
    const d = (s.date || '').slice(0, 10);
    const prev = firstDate.get(s.groupName);
    if (d && (!prev || d < prev)) firstDate.set(s.groupName, d);
    else if (!firstDate.has(s.groupName)) firstDate.set(s.groupName, '');
  }
  return [...firstDate.keys()].sort((a, b) => {
    const da = firstDate.get(a) || '';
    const db = firstDate.get(b) || '';
    if (da && db && da !== db) return da < db ? -1 : 1;
    if (da && !db) return -1;
    if (!da && db) return 1;
    return a.localeCompare(b, 'fr', { numeric: true });
  });
}

/**
 * Strict level membership check for Planning slots & group selectors:
 * - 'ALL' passes everything.
 * - Specific level ('A1', 'A2', 'B1', 'B2' or sublevel like 'A1.1') passes ONLY
 *   slots/groups belonging strictly to that exact level (never mixing e.g. A2/B2 into B1).
 */
export function slotBelongsToSelectedLevel(
  slot: Pick<TimetableSlot, 'level' | 'groupName'>,
  levelFilter?: string | null
): boolean {
  const target = (levelFilter || '').trim().toUpperCase();
  if (!target || target === 'ALL') return true;
  const targetMatch = /^([AB][12])(?:\.(\d+))?/.exec(target);
  const targetBase = targetMatch ? targetMatch[1] : target;
  const targetSub = targetMatch?.[2] || '';

  const parsedGrp = slot.groupName ? parseGroupCode(slot.groupName) : null;
  if (parsedGrp?.explicitLevel) {
    const grpLvl = parsedGrp.level.toUpperCase();
    const grpMatch = /^([AB][12])(?:\.(\d+))?/.exec(grpLvl);
    const grpBase = grpMatch ? grpMatch[1] : grpLvl;
    if (grpBase !== targetBase) return false;
    if (targetSub && grpMatch?.[2] && grpMatch[2] !== targetSub) return false;
  }

  const slotLvlRaw = (slot.level || '').trim().toUpperCase();
  if (!slotLvlRaw) {
    return Boolean(parsedGrp?.explicitLevel);
  }
  const slotMatch = /^([AB][12])(?:\.(\d+))?(?:[^0-9.]|$)/.exec(slotLvlRaw);
  if (slotMatch) {
    const slotBase = slotMatch[1];
    if (slotBase !== targetBase) return false;
    if (targetSub) {
      return (slotMatch[2] || '') === targetSub;
    }
    return true;
  }
  return slotLvlRaw === target || slotLvlRaw.startsWith(`${target}.`);
}

/**
 * Distinct group names strictly filtered to the active level ('ALL' shows all groups).
 */
export function distinctGroupsForLevel(slots: TimetableSlot[], levelFilter?: string | null): string[] {
  return distinctGroups(slots.filter((s) => slotBelongsToSelectedLevel(s, levelFilter)));
}

/**
 * Distinct teacher names strictly filtered to the active level ('ALL' shows all teachers).
 */
export function distinctTeachersForLevel(slots: TimetableSlot[], levelFilter?: string | null): string[] {
  return distinctTeachers(slots.filter((s) => slotBelongsToSelectedLevel(s, levelFilter)));
}

/**
 * Formats a group label with its level prefix (e.g. group="G", level="B2" -> "B2G";
 * group="A", level="A1.1" -> "A1A") while preserving already-prefixed group codes
 * such as "B2G", "A1A", "B1D-DEC26", or "A2-B" without double-prefixing.
 */
export function formatGroupWithLevel(groupName?: string | null, level?: string | null): string {
  const raw = (groupName || '').trim();
  if (!raw) return '';
  const cleaned = raw.replace(/^groupe\s+/i, '').trim();
  if (!cleaned) return '';
  if (/^[AB][12](?:\.\d+)?(?:\b|[\s\-_/A-Z0-9])/i.test(cleaned)) {
    return cleaned.replace(/^([ab][12])/i, (m) => m.toUpperCase());
  }
  const lvlMatch = /([AB][12])/i.exec((level || '').trim());
  if (!lvlMatch) return cleaned;
  return `${lvlMatch[1].toUpperCase()}${cleaned}`;
}

// ---------------------------------------------------------------------------
// Patch validation
// ---------------------------------------------------------------------------

export type EditableLessonField =
  | 'date'
  | 'startTime'
  | 'endTime'
  | 'teacherName'
  | 'lessonTitle'
  | 'category';

export type LessonPatch = Partial<Record<EditableLessonField, string>>;

const PROTECTED_FIELDS = ['id', 'schoolSessionId', 'level', 'groupId', 'groupName'] as const;

export function validateLessonPatch(patch: Record<string, unknown>): { errors: string[]; patch: LessonPatch } {
  const errors: string[] = [];

  for (const field of PROTECTED_FIELDS) {
    if (patch[field] !== undefined) {
      errors.push(`Le champ "${field}" ne peut pas être modifié (intégrité session/niveau/groupe).`);
    }
  }

  const clean: LessonPatch = {};
  const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

  if (patch.date !== undefined) {
    const d = str(patch.date);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) {
      errors.push('Date invalide. Format attendu : AAAA-MM-JJ.');
    } else {
      clean.date = d;
    }
  }
  if (patch.startTime !== undefined) {
    const t = str(patch.startTime);
    if (!isValidTimeString(t)) errors.push('Heure de début invalide. Format attendu : HH:MM (24h).');
    else clean.startTime = formatTime24h(t);
  }
  if (patch.endTime !== undefined) {
    const t = str(patch.endTime);
    if (!isValidTimeString(t)) errors.push('Heure de fin invalide. Format attendu : HH:MM (24h).');
    else clean.endTime = formatTime24h(t);
  }
  if (patch.teacherName !== undefined) {
    const name = str(patch.teacherName);
    if (!name) errors.push('Le nom de l’enseignant ne peut pas être vide.');
    else if (name.length > 120) errors.push('Nom d’enseignant trop long (120 caractères max).');
    else clean.teacherName = name;
  }
  if (patch.lessonTitle !== undefined) {
    const title = str(patch.lessonTitle);
    if (!title) errors.push('L’intitulé de la leçon ne peut pas être vide.');
    else if (title.length > 200) errors.push('Intitulé trop long (200 caractères max).');
    else clean.lessonTitle = title;
  }
  if (patch.category !== undefined) {
    const cat = str(patch.category);
    if (!cat) errors.push('La catégorie ne peut pas être vide.');
    else if (cat.length > 60) errors.push('Catégorie trop longue (60 caractères max).');
    else clean.category = cat;
  }

  if (Object.keys(clean).length === 0 && errors.length === 0) {
    errors.push('Aucune modification fournie.');
  }

  // End time must be strictly after start time when both are known.
  const start = clean.startTime;
  const end = clean.endTime;
  if (start && end && end <= start) {
    errors.push('L’heure de fin doit être postérieure à l’heure de début.');
  }

  return { errors, patch: clean };
}

// ---------------------------------------------------------------------------
// Transactional update core (optimistic concurrency, history, no IO)
// ---------------------------------------------------------------------------

export class LessonUpdateError extends Error {
  code:
    | 'LESSON_NOT_FOUND'
    | 'SESSION_MISMATCH'
    | 'INVALID_PATCH'
    | 'INVALID_TIME_RANGE'
    | 'STALE_CONFLICT';
  current?: TimetableSlot;
  constructor(
    code: LessonUpdateError['code'],
    message: string,
    current?: TimetableSlot
  ) {
    super(message);
    this.code = code;
    this.current = current;
  }
}

export interface LessonUpdateInput {
  lessonId: string;
  schoolSessionId: string;
  baseUpdatedAt?: string;
  patch: Record<string, unknown>;
  performedBy: string;
  nowIso?: string;
}

function teacherIdFor(name: string): string {
  if (!name) return 't-unassigned';
  return `t-${name.toLowerCase().replace(/[^a-z0-9]/g, '-')}`;
}

function summarizeChanges(before: TimetableSlot, after: TimetableSlot): string {
  const parts: string[] = [];
  const fields: Array<[string, string | undefined, string | undefined]> = [
    ['date', before.date, after.date],
    ['début', before.startTime, after.startTime],
    ['fin', before.endTime, after.endTime],
    ['enseignant', before.teacherName, after.teacherName],
    ['intitulé', before.lessonTitle, after.lessonTitle],
    ['catégorie', before.category, after.category],
  ];
  for (const [label, b, a] of fields) {
    if ((b || '') !== (a || '')) parts.push(`${label} : ${b || '—'} → ${a || '—'}`);
  }
  return parts.join(' ; ') || 'sans changement détecté';
}

/**
 * Applies a validated patch to one lesson inside a timetable array.
 * Pure: returns a new array + the updated lesson, or throws LessonUpdateError.
 * - Identity/session/level/group fields are immutable.
 * - Stale baseUpdatedAt triggers STALE_CONFLICT with the current record.
 * - Shared-schedule expansions are independent records: only the addressed
 *   lesson changes; siblings sharing a label are untouched.
 */
export function applyLessonUpdateToState(
  timetable: TimetableSlot[],
  input: LessonUpdateInput
): { timetable: TimetableSlot[]; lesson: TimetableSlot } {
  const current = timetable.find((s) => s.id === input.lessonId);
  if (!current) {
    throw new LessonUpdateError('LESSON_NOT_FOUND', 'Leçon introuvable.');
  }
  if (current.schoolSessionId !== input.schoolSessionId) {
    throw new LessonUpdateError(
      'SESSION_MISMATCH',
      'Cette leçon n’appartient pas à la session sélectionnée.'
    );
  }

  const { errors, patch } = validateLessonPatch(input.patch);
  if (errors.length > 0) {
    throw new LessonUpdateError('INVALID_PATCH', errors[0]);
  }

  if (
    input.baseUpdatedAt !== undefined &&
    current.updatedAt &&
    input.baseUpdatedAt !== current.updatedAt
  ) {
    throw new LessonUpdateError(
      'STALE_CONFLICT',
      'Cette leçon a été modifiée entre-temps. Rechargez ses valeurs actuelles avant de réessayer.',
      current
    );
  }

  const nextStart = patch.startTime ?? current.startTime;
  // Changing the start without an explicit end re-derives the default duration.
  const nextEnd =
    patch.endTime ?? (patch.startTime ? calculateDefaultEndTime(nextStart) : current.endTime);
  if (nextStart && nextEnd && nextEnd <= nextStart) {
    throw new LessonUpdateError(
      'INVALID_TIME_RANGE',
      'L’heure de fin doit être postérieure à l’heure de début.'
    );
  }

  const nextDate = patch.date ?? current.date ?? '';
  const { dayOfWeek, dayName } = nextDate
    ? getDayInfoFromDate(nextDate)
    : { dayOfWeek: current.dayOfWeek, dayName: current.dayName };

  const nextTeacher = patch.teacherName ?? current.teacherName;
  const nextTitle = patch.lessonTitle ?? current.lessonTitle ?? '';
  const numMatch = nextTitle.match(/(\d+)/);

  let status = current.status || 'VALID';
  let reviewWarning = current.reviewWarning;
  if (!nextStart) {
    status = 'NEEDS_REVIEW';
    reviewWarning = 'Horaire de début non renseigné.';
  } else if (!nextTeacher || nextTeacher === 'Non assigné') {
    status = 'NEEDS_REVIEW';
    reviewWarning = 'Enseignant non désigné.';
  } else if (status !== 'NEEDS_REVIEW') {
    status = 'VALID';
    reviewWarning = undefined;
  }
  // A sticky NEEDS_REVIEW (e.g. impossible source date) survives edits that
  // do not resolve it; only a clean record validates.

  const nowIso = input.nowIso || new Date().toISOString();
  const updated: TimetableSlot = {
    ...current,
    date: nextDate,
    dayOfWeek,
    dayName,
    startTime: nextStart,
    endTime: nextEnd,
    teacherName: nextTeacher || 'Non assigné',
    teacherId: teacherIdFor(nextTeacher),
    lessonTitle: nextTitle,
    lessonNumber: numMatch ? parseInt(numMatch[1], 10) : current.lessonNumber,
    category: patch.category ?? current.category,
    status,
    reviewWarning,
    manualEdit: true,
    updatedAt: nowIso,
    updatedBy: input.performedBy,
  };

  const event: AuditEvent = {
    id: `aud-${Date.now().toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`,
    timestamp: nowIso,
    action: 'LESSON_EDITED',
    performedBy: input.performedBy,
    details: summarizeChanges(current, updated),
  };
  updated.history = [event, ...(current.history || [])].slice(0, 20);

  return {
    timetable: timetable.map((s) => (s.id === current.id ? updated : s)),
    lesson: updated,
  };
}

// ---------------------------------------------------------------------------
// Import reconciliation (merge updates in place, replace stays scoped)
// ---------------------------------------------------------------------------

/** Exact identity key used to deduplicate repeated imports. */
export function lessonIdentityKey(s: {
  schoolSessionId: string;
  groupName: string;
  date?: string;
  dayOfWeek: number | string;
  startTime: string;
}): string {
  return `${s.schoolSessionId}|${(s.groupName || '').toUpperCase()}|${s.date || s.dayOfWeek}|${s.startTime}`;
}

/** Reschedule-match key: same lesson moved to another time/teacher. */
function rescheduleMatchKey(s: {
  schoolSessionId: string;
  groupName: string;
  date?: string;
  lessonTitle?: string;
}): string {
  return `${s.schoolSessionId}|${(s.groupName || '').toUpperCase()}|${s.date || ''}|${(s.lessonTitle || '').trim().toLowerCase()}`;
}

export interface MergeResult {
  merged: TimetableSlot[];
  added: number;
  updated: number;
  skippedDuplicates: number;
  skippedManual: number;
}

/**
 * Merges imported lessons into existing planning without duplicates:
 * - Exact identity match + identical content → skipped duplicate.
 * - Exact identity match + changed content → updated in place (id, history
 *   preserved; manual edits append a merge event, never overwritten blindly).
 * - Same lesson (group+date+title) at a new time/teacher → reschedule update.
 * - Manually edited lessons are NEVER overwritten by an import (counted).
 * - Otherwise → appended as new.
 */
export function mergePlanningLessons(
  existing: TimetableSlot[],
  incoming: TimetableSlot[],
  nowIso?: string
): MergeResult {
  const now = nowIso || new Date().toISOString();
  const byIdentity = new Map<string, TimetableSlot>();
  for (const s of existing) byIdentity.set(lessonIdentityKey(s), s);
  const byReschedule = new Map<string, TimetableSlot[]>();
  for (const s of existing) {
    const k = rescheduleMatchKey(s);
    const arr = byReschedule.get(k) || [];
    arr.push(s);
    byReschedule.set(k, arr);
  }

  let added = 0;
  let updated = 0;
  let skippedDuplicates = 0;
  let skippedManual = 0;
  const merged = [...existing];
  const indexById = new Map(merged.map((s, i) => [s.id, i] as const));

  const sameContent = (a: TimetableSlot, b: TimetableSlot): boolean =>
    (a.date || '') === (b.date || '') &&
    a.startTime === b.startTime &&
    a.endTime === b.endTime &&
    (a.teacherName || '') === (b.teacherName || '') &&
    (a.lessonTitle || '') === (b.lessonTitle || '') &&
    (a.category || '') === (b.category || '');

  const applyImportUpdate = (prev: TimetableSlot, next: TimetableSlot): TimetableSlot => {
    if (prev.manualEdit) {
      skippedManual += 1;
      return prev;
    }
    updated += 1;
    const refreshed: TimetableSlot = {
      ...prev,
      date: next.date,
      dayOfWeek: next.dayOfWeek,
      dayName: next.dayName,
      startTime: next.startTime,
      endTime: next.endTime,
      teacherId: next.teacherId,
      teacherName: next.teacherName,
      lessonTitle: next.lessonTitle,
      lessonNumber: next.lessonNumber,
      category: next.category,
      groupId: next.groupId,
      status: next.status,
      reviewWarning: next.reviewWarning,
      effectiveTimeChange: next.effectiveTimeChange,
      sharedGroupLabel: next.sharedGroupLabel,
      updatedAt: now,
      updatedBy: 'import',
    };
    const event: AuditEvent = {
      id: `aud-${Date.now().toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`,
      timestamp: now,
      action: 'IMPORT_MERGED',
      performedBy: 'import',
      details: summarizeChanges(prev, refreshed),
    };
    refreshed.history = [event, ...(prev.history || [])].slice(0, 20);
    return refreshed;
  };

  for (const lesson of incoming) {
    const exact = byIdentity.get(lessonIdentityKey(lesson));
    if (exact) {
      if (sameContent(exact, lesson)) {
        skippedDuplicates += 1;
      } else {
        const next = applyImportUpdate(exact, lesson);
        merged[indexById.get(exact.id)!] = next;
        byIdentity.set(lessonIdentityKey(lesson), next);
      }
      continue;
    }
    const live = (byReschedule.get(rescheduleMatchKey(lesson)) || []).filter((s) => {
      const cur = merged[indexById.get(s.id)!];
      return cur && lessonIdentityKey(cur) !== lessonIdentityKey(lesson);
    });
    if (live.length === 1) {
      const next = applyImportUpdate(live[0], lesson);
      merged[indexById.get(live[0].id)!] = next;
      byIdentity.set(lessonIdentityKey(lesson), next);
      continue;
    }
    merged.push(lesson);
    indexById.set(lesson.id, merged.length - 1);
    byIdentity.set(lessonIdentityKey(lesson), lesson);
    added += 1;
  }

  return { merged, added, updated, skippedDuplicates, skippedManual };
}

export interface ReplaceResult {
  merged: TimetableSlot[];
  replaced: number;
  manualEditsLost: number;
}

/** Scoped replacement: only the selected level in the selected session. */
export function replacePlanningLessons(
  existing: TimetableSlot[],
  incoming: TimetableSlot[],
  sessionId: string,
  level: string
): ReplaceResult {
  const prefix = (level || '').toUpperCase();
  const inScope = (s: TimetableSlot) =>
    s.schoolSessionId === sessionId && (s.level || '').toUpperCase().startsWith(prefix);
  const replaced = existing.filter(inScope);
  return {
    merged: [...existing.filter((s) => !inScope(s)), ...incoming],
    replaced: replaced.length,
    manualEditsLost: replaced.filter((s) => s.manualEdit).length,
  };
}

/** Manual edits inside one level+session (warn before REPLACE). */
export function countManualEdits(
  timetable: TimetableSlot[],
  sessionId: string,
  level: string
): number {
  const prefix = (level || '').toUpperCase();
  return timetable.filter(
    (s) =>
      s.schoolSessionId === sessionId &&
      (s.level || '').toUpperCase().startsWith(prefix) &&
      s.manualEdit
  ).length;
}

// ---------------------------------------------------------------------------
// Manual-only Exception Queue (Task.md §5): only deliberately sent cases
// (manual === true) appear in the queue UI and badge. System diagnostics
// and legacy records without the flag stay in the backend, never displayed
// as manual cases.
// ---------------------------------------------------------------------------

export function isManualQueueCase(e: { manual?: boolean }): boolean {
  return e.manual === true;
}

/**
 * De-duplicates a missed-lesson display line: the date already has its own
 * line, so a title that merely repeats it ("2026-10-06 L4" → "L4", or a bare
 * date → hidden) shows each detail once. Distinct lesson information is
 * always preserved — only the already-displayed date token is stripped.
 */
export function displayLessonTitle(title: string, missedDate: string, missedDateRaw?: string): string {
  const t = (title || '').trim();
  const d = (missedDate || '').trim();
  const raw = (missedDateRaw || '').trim();
  if (!t) return '';
  if (d && t.toLowerCase() === d.toLowerCase()) return '';
  if (raw && t.toLowerCase() === raw.toLowerCase()) return '';
  if (!d) return t;
  const variants = new Set<string>([d.toLowerCase()]);
  if (raw) variants.add(raw.toLowerCase());
  const m = d.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) {
    variants.add(`${m[3]}/${m[2]}/${m[1]}`);
    variants.add(`${m[3]}-${m[2]}-${m[1]}`);
  }
  let out = t;
  for (const v of variants) {
    const esc = v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const next = out
      .replace(new RegExp(`^${esc}\\s*[-–:·|/]*\\s*`, 'i'), '')
      .replace(new RegExp(`\\s*[-–:·|/]*\\s*${esc}$`, 'i'), '');
    if (next !== out) {
      out = next.trim();
      break;
    }
  }
  return out;
}

/** Exact group string as submitted by the student (never rewritten with level prefixes). */
export function rawSubmittedGroup(
  req: Pick<MakeUpRequest, 'submittedGroup' | 'regularGroupId'>
): string {
  return (req.submittedGroup || req.regularGroupId || '').trim();
}

/**
 * Exact missed-lesson string as submitted by the student, excluding date-derived
 * placeholders (`missedLessonFromDate`) and synthetic import fallbacks.
 */
export function rawSubmittedLesson(
  req: Pick<MakeUpRequest, 'missedLessonRaw' | 'missedLessonTitle' | 'missedLessonFromDate' | 'missedDateRaw'>
): string {
  if (req.missedLessonFromDate) return '';
  if (typeof req.missedLessonRaw === 'string') {
    return req.missedLessonRaw.trim();
  }
  const title = (req.missedLessonTitle || '').trim();
  if (!title || title === 'Cours raté' || title === 'Séance ratée') return '';
  const rawDate = (req.missedDateRaw || '').trim();
  if (rawDate && title === rawDate) return '';
  return title;
}

/** Exact missed-date string as submitted by the student (falls back to missedDate only if missedDateRaw is absent). */
export function rawSubmittedDate(
  req: Pick<MakeUpRequest, 'missedDateRaw' | 'missedDate'>
): string {
  return (req.missedDateRaw ?? req.missedDate ?? '').trim();
}

/**
 * Level compatibility across form/planning/slot spellings: case, surrounding
 * and internal whitespace (`A 1`), and sublevel suffixes are ignored, so
 * `A 1`, `a1`, `A1` and `A1.1` all interoperate. Shared by the scheduling
 * engine, treatment ranking, and missed-lesson resolution so every level
 * behaves identically. Empty levels never match. Pure.
 */
export function levelsCompatible(a: string, b: string): boolean {
  const norm = (v: string) => (v || '').trim().toLowerCase().replace(/\s+/g, '');
  const x = norm(a);
  const y = norm(b);
  if (!x || !y) return false;
  const parseCefr = (v: string) => {
    const prepped = (v || '').trim().toLowerCase().replace(/([ab])\s+([12])/gi, '$1$2');
    const m = /(?:^|[^a-z])([ab][12])(?:\.(\d+))?(?:[^0-9.]|$)/.exec(prepped);
    return m ? { base: m[1], sub: m[2] || '' } : null;
  };
  const cx = parseCefr(a);
  const cy = parseCefr(b);
  if (cx && cy) {
    if (cx.base !== cy.base) return false;
    if (cx.sub && cy.sub) return cx.sub === cy.sub;
    return true;
  }
  return x === y || x.startsWith(`${y}.`) || y.startsWith(`${x}.`);
}

/**
 * Canonical level filter: 'ALL' passes everything; a base level matches
 * itself and its sublevels (`A1` matches `A1`, `A1.1`, `A1.2`) so the four
 * canonical options cover the whole school model. Pure.
 */
export function matchesLevelFilter(reqLevel: string, levelFilter: string): boolean {
  if (!levelFilter || levelFilter === 'ALL') return true;
  const req = (reqLevel || '').trim();
  if (!req) return false;
  return req === levelFilter || req.startsWith(`${levelFilter}.`);
}

/**
 * Original Google Sheets source-row number for display. Prefers the stored
 * field; falls back to the trailing digits of row-based stable IDs
 * (`REQ-CODE-0247` → 247) for previously imported records; null when
 * neither exists (never the visual position, array index, or database ID).
 */
export function sourceRowNumberOf(req: Pick<MakeUpRequest, 'id' | 'sourceRowNumber'>): number | null {
  if (typeof req.sourceRowNumber === 'number' && Number.isFinite(req.sourceRowNumber) && req.sourceRowNumber > 0) {
    return Math.floor(req.sourceRowNumber);
  }
  const m = /-(\d+)$/.exec((req.id || '').trim());
  if (m) {
    const n = parseInt(m[1], 10);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

/** Display string for the N° column: the source number, or '—' when unknown. */
export function displaySourceNumber(req: Pick<MakeUpRequest, 'id' | 'sourceRowNumber'>): string {
  const n = sourceRowNumberOf(req);
  return n === null ? '—' : String(n);
}

/**
 * Row tint class from the canonical persisted treatment status (Task.md §7).
 * Single source — no second color field, never AI proposals. Untreated and
 * needs-review rows stay uncolored ('').
 */
export function treatmentRowClass(cat: TreatmentCategory): string {
  switch (cat) {
    case 'PLANNED_TODAY':
      return 'orm-row-today';
    case 'PLANNED_OTHER':
      return 'orm-row-other';
    case 'REJECTED':
      return 'orm-row-rejected';
    case 'NEEDS_REVIEW':
      // Genuinely stuck cases (e.g. no session available) surface in red;
      // the color always follows the persisted status, so changing the
      // status recolors the row.
      return 'orm-row-review';
    default:
      return '';
  }
}

/**
 * Splits per-item bulk-status results into confirmed vs failed request ids.
 * Used to keep only failed rows selected after a partial bulk-status change;
 * successful rows are the ones the backend actually persisted.
 */
export function partitionBulkStatusResults(
  results: Array<{ requestId: string; ok: boolean }>
): { okIds: string[]; failedIds: string[] } {
  const okIds: string[] = [];
  const failedIds: string[] = [];
  for (const r of results) {
    if (r.ok) okIds.push(r.requestId);
    else failedIds.push(r.requestId);
  }
  return { okIds, failedIds };
}

// ---------------------------------------------------------------------------
// Treatment categories (single shared interpretation for list, badges,
// filters, and dashboard — derived from source formatting first)
// ---------------------------------------------------------------------------

export type TreatmentCategory =
  | 'UNTREATED'
  | 'REJECTED'
  | 'PLANNED_TODAY'
  | 'PLANNED_OTHER'
  | 'NEEDS_REVIEW';

/**
 * Derives one display category per request. Truthful precedence:
 * 1. Cancelled workflow status or rejected source color → REJECTED.
 * 2. Planned source colors → their day scope.
 * 3. Terminal COMPLETED → PLANNED_OTHER (resolved history, never untreated).
 * 4. A resolved assignment (confirmed slot date or scheduled date):
 *    today → PLANNED_TODAY, future → PLANNED_OTHER, past → NEEDS_REVIEW.
 * 5. Ambiguous source/review status → NEEDS_REVIEW.
 * 6. Everything else → UNTREATED (never invents scheduled/rejected).
 */
export function categorizeRequest(
  req: MakeUpRequest,
  slots: Array<{ id: string; date?: string }> = [],
  todayISO = ''
): TreatmentCategory {
  if (req.status === 'CANCELLED' || req.sourceStatus === 'rejected') return 'REJECTED';
  // Partial or failed AI treatment must NEVER be misclassified as fully planned/treated.
  if (req.aiTreatmentState?.status === 'PARTIALLY_TREATED') return 'NEEDS_REVIEW';
  if (req.aiTreatmentState?.status === 'FAILED') return 'NEEDS_REVIEW';
  if (req.sourceStatus === 'planned_today') return 'PLANNED_TODAY';
  if (req.sourceStatus === 'planned_other_day') return 'PLANNED_OTHER';
  if (req.status === 'COMPLETED') return 'PLANNED_OTHER';

  let assignedDate = '';
  if (req.scheduledDate && /^\d{4}-\d{2}-\d{2}$/.test(req.scheduledDate)) {
    assignedDate = req.scheduledDate;
  } else if (req.confirmedSlotId) {
    const slot = slots.find((s) => s.id === req.confirmedSlotId);
    if (slot?.date && /^\d{4}-\d{2}-\d{2}$/.test(slot.date)) assignedDate = slot.date;
  }
  if (assignedDate && todayISO) {
    if (assignedDate === todayISO) return 'PLANNED_TODAY';
    if (assignedDate > todayISO) return 'PLANNED_OTHER';
    return 'NEEDS_REVIEW';
  }

  const knownSourceStatuses = new Set([
    'planned_other_day',
    'planned_today',
    'rejected',
    'untreated',
    'needs_review',
  ]);
  const knownRequestStatuses = new Set([
    'NEW',
    'READY_FOR_REVIEW',
    'NEEDS_REVIEW',
    'AWAITING_STUDENT',
    'APPROVED',
    'CONFIRMED',
    'COMPLETED',
    'CANCELLED',
    'UNRESOLVED',
    'TREATED',
  ]);
  // An unrecognized persisted source/status is ambiguous, never silently
  // treated as non traitée or rejected.
  if (req.sourceStatus && !knownSourceStatuses.has(req.sourceStatus)) return 'NEEDS_REVIEW';
  if (req.status && !knownRequestStatuses.has(req.status)) return 'NEEDS_REVIEW';
  if (req.sourceStatus === 'needs_review' || req.status === 'NEEDS_REVIEW') return 'NEEDS_REVIEW';
  return 'UNTREATED';
}

/**
 * Convert an audit timestamp to a calendar date (YYYY-MM-DD). Prefers the
 * machine-readable `atISO` field; falls back to the locale-formatted display
 * string for legacy entries. Returns null when nothing parseable exists.
 */
export function auditTimestampToISODate(raw: string): string | null {
  const text = (raw || '').trim();
  if (!text) return null;
  const iso = text.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const parsed = new Date(text);
  if (!Number.isNaN(parsed.getTime())) {
    const year = parsed.getFullYear();
    if (year >= 2000 && year <= 2100) {
      const month = String(parsed.getMonth() + 1).padStart(2, '0');
      const day = String(parsed.getDate()).padStart(2, '0');
      return `${year}-${month}-${day}`;
    }
  }
  const m = text.match(/(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})/);
  if (!m) return null;
  let day = Number(m[1]);
  let month = Number(m[2]);
  // Locale-formatted legacy values: swap only when the first field cannot be
  // a day (unambiguously month-first output).
  if (month > 12 && day <= 12) {
    const swap = day;
    day = month;
    month = swap;
  }
  let year = Number(m[3]);
  if (year < 100) year += 2000;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** Audit actions that record an actual administrator treatment decision. */
const TREATMENT_AUDIT_ACTIONS = new Set([
  'TREATMENT_DECISION',
  'TREATMENT_STATUS',
  'BOOKING_APPROVED',
]);

/**
 * The date (YYYY-MM-DD) on which a request was actually treated, derived from
 * the audit trail written at decision time. Never substitutes the missed
 * lesson date, the proposed/assigned session date, or the submission
 * timestamp. Returns null when no treatment decision was ever recorded.
 */
export function requestTreatmentDate(
  req: Pick<MakeUpRequest, 'auditLog'>
): string | null {
  const entry = (req.auditLog || []).find((a) => TREATMENT_AUDIT_ACTIONS.has(a.action));
  if (!entry) return null;
  return auditTimestampToISODate(entry.atISO || entry.timestamp);
}

/**
 * Why a NEEDS_REVIEW request needs review — honest cause split so a large
 * review queue can be investigated instead of hidden:
 * - 'ambiguous-source': the sheet color itself is unrecognized.
 * - 'overdue-assignment': an assigned/confirmed date is in the past.
 * - 'review-status': flagged by workflow status without other evidence.
 * Returns null when the request is not NEEDS_REVIEW.
 */
export function explainNeedsReview(
  req: MakeUpRequest,
  slots: Array<{ id: string; date?: string }> = [],
  todayISO = ''
): 'ambiguous-source' | 'overdue-assignment' | 'review-status' | null {
  if (categorizeRequest(req, slots, todayISO) !== 'NEEDS_REVIEW') return null;
  if (req.sourceStatus === 'needs_review') return 'ambiguous-source';
  let assignedDate = '';
  if (req.scheduledDate && /^\d{4}-\d{2}-\d{2}$/.test(req.scheduledDate)) {
    assignedDate = req.scheduledDate;
  } else if (req.confirmedSlotId) {
    const slot = slots.find((s) => s.id === req.confirmedSlotId);
    if (slot?.date && /^\d{4}-\d{2}-\d{2}$/.test(slot.date)) assignedDate = slot.date;
  }
  if (assignedDate && todayISO && assignedDate < todayISO) return 'overdue-assignment';
  return 'review-status';
}

/**
 * "À traiter" rule: only rows with NO source color qualify as new work.
 * Yellow/green/red/ambiguous fills are already decided in the sheet and
 * must never appear in new-request queues or counts, even when the ORM
 * workflow status is still NEW/READY_FOR_REVIEW/AWAITING_STUDENT.
 * Missing sourceStatus (legacy imports predating color tracking) counts
 * as untreated so old work never silently disappears.
 */
export function isAwaitingTreatment(req: MakeUpRequest): boolean {
  const s = req.sourceStatus as string | undefined;
  return s === undefined || s === null || s === '' || s === 'untreated';
}

/**
 * Stable per-submission merge key (session + form Horodateur). Unlike
 * row-number IDs, it survives row insertions, tab moves, session-code
 * edits, and name corrections — the classic mass-duplication causes. The
 * name is deliberately excluded: a corrected name must still merge, and a
 * same-second collision degrades to a reviewable conflict (identity guard
 * below), never to a duplicate or an overwrite. Null without Horodateur.
 */
export function requestMergeKey(
  r: Pick<MakeUpRequest, 'schoolSessionId' | 'submittedAtRaw'>
): string | null {
  const stamp = (r.submittedAtRaw || '').trim();
  if (!stamp) return null;
  return `${r.schoolSessionId}§${stamp}`;
}

// ---------------------------------------------------------------------------
// Import reconciliation (pure): re-imports never overwrite ORM decisions
// ---------------------------------------------------------------------------

export interface ImportReconciliation {
  /** Full next request list (fresh prepended, conflicts updated in place). */
  nextRequests: MakeUpRequest[];
  /** Full next exception list (new conflicts prepended). */
  nextExceptions: ExceptionItem[];
  freshCount: number;
  conflictCount: number;
  /** Matched rows whose source fields were backfilled/refreshed from the sheet. */
  refreshedCount: number;
  /** Matched rows with no source field/color change (nothing written). */
  unchangedCount: number;
}

/**
 * Source-owned fields refreshed from the sheet on re-import (old requests
 * are imported exactly like new ones). Incoming non-empty values win; an
 * empty incoming cell never blanks a stored value (protects against column
 * mapping changes). ORM decision fields are never in this list.
 */
const SOURCE_REFRESH_FIELDS: Array<{ key: keyof MakeUpRequest; label: string }> = [
  { key: 'studentName', label: 'Nom' },
  { key: 'studentPhone', label: 'Téléphone' },
  { key: 'studentEmail', label: 'E-mail' },
  { key: 'studentTelegram', label: 'Telegram' },
  { key: 'level', label: 'Niveau' },
  { key: 'regularGroupId', label: 'Groupe' },
  { key: 'submittedGroup', label: 'Groupe (brut)' },
  { key: 'missedLessonTitle', label: 'Cours manqué' },
  { key: 'missedLessonRaw', label: 'Cours manqué (brut)' },
  { key: 'missedDate', label: 'Date manquée' },
  { key: 'missedDateRaw', label: 'Date manquée (brute)' },
  { key: 'reason', label: 'Motif' },
  { key: 'submissionDate', label: 'Soumission' },
  { key: 'submittedAtRaw', label: 'Horodateur' },
];

/**
 * Reconciles an import batch against existing records. Rules:
 * - Unknown stable IDs → created as-is.
 * - Known IDs with unchanged source color AND unchanged identity fields
 *   (horodateur, student, level) → skipped (idempotent retry).
 * - Known IDs with a changed source color → ORM status, session assignment,
 *   and workflow fields are preserved; only the stored source color moves
 *   forward, and one unresolved SOURCE_CONFLICT exception is recorded
 *   (existing open conflicts are refreshed, never duplicated).
 * - Known IDs whose identity fields changed (row shift/deletion in the
 *   sheet) → stored source values are NOT overwritten; a SOURCE_CONFLICT
 *   exception flags the suspected row shift for human review.
 * - A failed save is the caller's concern: this function never deletes.
 */
export function reconcileImport(
  existingRequests: MakeUpRequest[],
  incomingScoped: MakeUpRequest[],
  existingExceptions: ExceptionItem[]
): ImportReconciliation {
  const byId = new Map(existingRequests.map((r) => [r.id, r]));
  const fresh: MakeUpRequest[] = [];
  const updatedById = new Map<string, MakeUpRequest>();
  const newExceptions: ExceptionItem[] = [];
  const usedFreshIds = new Set<string>();

  const identityOf = (r: MakeUpRequest) =>
    [r.submittedAtRaw || '', r.studentName || '', r.level || ''].join('§');

  // Composite identity helper for deduplication across different ID schemes
  const compositeKey = (r: MakeUpRequest) =>
    `${r.schoolSessionId}§${cleanIdentityKeyPart(r.studentName)}§${(r.missedDate || '').slice(0, 10)}§${cleanIdentityKeyPart(r.missedLessonTitle)}`;

  const existingByComposite = new Map<string, MakeUpRequest>();
  for (const r of existingRequests) {
    const k = compositeKey(r);
    if (!existingByComposite.has(k)) existingByComposite.set(k, r);
  }

  // Stable submission key: the form Horodateur + student is immutable source
  // identity, independent of row numbers, tab moves, and session-code edits.
  const existingByStamp = new Map<string, MakeUpRequest>();
  for (const r of existingRequests) {
    const k = requestMergeKey(r);
    if (k && !existingByStamp.has(k)) existingByStamp.set(k, r);
  }

  // Authoritative sourceIdentityKey map (preserves exact source identity across syncs)
  const existingBySourceKey = new Map<string, MakeUpRequest>();
  for (const r of existingRequests) {
    const k = r.sourceIdentityKey || buildSourceIdentityKey({
      schoolSessionId: r.schoolSessionId,
      sourceResponseId: r.sourceResponseId,
      submittedAtRaw: r.submittedAtRaw,
      studentName: r.studentName,
      level: r.level,
      missedDate: r.missedDate,
      missedLessonTitle: r.missedLessonTitle,
      studentPhone: r.studentPhone,
      studentEmail: r.studentEmail,
    });
    if (k && !existingBySourceKey.has(k)) {
      existingBySourceKey.set(k, r);
    }
  }

  const hasManualDecision = (r: MakeUpRequest): boolean => {
    if (r.status === 'APPROVED' || r.status === 'CANCELLED' || r.status === 'CONFIRMED' || r.status === 'COMPLETED') {
      return Boolean(
        r.confirmedSlotId ||
        r.scheduledDate ||
        r.auditLog?.some((a) => a.action === 'TREATMENT_DECISION' || a.action === 'BOOKING_APPROVED')
      );
    }
    return false;
  };

  const flagConflict = (
    existing: MakeUpRequest,
    explanation: string,
    suggestedAction: string
  ) => {
    const alreadyOpen = existingExceptions.some(
      (e) => e.requestId === existing.id && e.type === 'SOURCE_CONFLICT' && !e.resolved
    );
    if (!alreadyOpen) {
      newExceptions.push({
        id: `exc-${Date.now()}-${existing.id}`,
        title: `Conflit de synchronisation — ${existing.studentName}`,
        requestId: existing.id,
        schoolSessionId: existing.schoolSessionId,
        studentName: existing.studentName,
        type: 'SOURCE_CONFLICT',
        // System diagnostic: preserved internally, never shown as a manual
        // queue case (manual-only Exception Queue).
        manual: false,
        severity: 'WARNING',
        explanation,
        submittedInfo: {
          rawStudentName: existing.studentName,
          rawLesson: existing.missedLessonTitle,
          rawDate: existing.missedDate,
          rawPhone: existing.studentPhone,
        },
        suggestedAction,
        resolved: false,
      });
    }
  };

  let conflictCount = 0;
  let refreshedCount = 0;
  let unchangedCount = 0;

  for (const incoming of incomingScoped) {
    let existing: MakeUpRequest | undefined = undefined;
    let stampMatched = false;

    // 1. Exact identity match under same ID (fast, preserves distinct records)
    if (byId.has(incoming.id)) {
      const candidate = byId.get(incoming.id)!;
      if (identityOf(candidate) === identityOf(incoming)) {
        existing = candidate;
      }
    }

    // 2. Authoritative sourceResponseId match (Google Forms unique response ID)
    if (!existing && incoming.sourceResponseId) {
      existing = existingRequests.find((r) => r.sourceResponseId && r.sourceResponseId === incoming.sourceResponseId);
    }

    // 3. Stable-key match (form Horodateur + student identity)
    if (!existing) {
      const key = requestMergeKey(incoming);
      const hit = key ? existingByStamp.get(key) : undefined;
      if (hit) {
        existing = hit;
        stampMatched = true;
      }
    }

    // 4. Authoritative sourceIdentityKey match
    const incomingSourceKey = incoming.sourceIdentityKey || buildSourceIdentityKey({
      schoolSessionId: incoming.schoolSessionId,
      sourceResponseId: incoming.sourceResponseId,
      submittedAtRaw: incoming.submittedAtRaw,
      studentName: incoming.studentName,
      level: incoming.level,
      missedDate: incoming.missedDate,
      missedLessonTitle: incoming.missedLessonTitle,
      studentPhone: incoming.studentPhone,
      studentEmail: incoming.studentEmail,
    });

    if (!existing && incomingSourceKey && existingBySourceKey.has(incomingSourceKey)) {
      existing = existingBySourceKey.get(incomingSourceKey);
    }

    // 5. Composite match (session + studentName + date + lesson)
    if (!existing) {
      const incomingStamp = (incoming.submittedAtRaw || '').trim();
      if (incomingStamp) {
        const dup = existingByComposite.get(compositeKey(incoming));
        if (dup && (dup.submittedAtRaw || '').trim() === incomingStamp) {
          existing = dup;
        }
      }
    }

    // 5. Conflict guard: if an incoming row arrives with an existing request's exact ID
    // but a completely conflicting identity, protect the existing record from overwrite
    if (!existing && byId.has(incoming.id)) {
      const candidate = byId.get(incoming.id)!;
      flagConflict(
        candidate,
        `La ligne source de « ${candidate.id} » semble avoir changé (Horodateur, élève ou niveau différent). Valeurs ORM conservées en attendant vérification.`,
        'Vérifier la ligne dans le tableur source : une ligne a peut-être été insérée ou supprimée au-dessus.'
      );
      updatedById.set(candidate.id, candidate);
      conflictCount += 1;
      continue;
    }

    if (!existing) {
      // Allocate non-colliding ID so fresh requests never overwrite existing records
      let finalId = incoming.id;
      if (byId.has(finalId) || usedFreshIds.has(finalId)) {
        let seq = 1;
        const prefix = `REQ-${(incoming.schoolSessionId ? incoming.schoolSessionId.replace(/^sess-/, '').toUpperCase() : 'SESS')}-`;
        while (byId.has(`${prefix}${seq.toString().padStart(4, '0')}`) || usedFreshIds.has(`${prefix}${seq.toString().padStart(4, '0')}`)) {
          seq += 1;
        }
        finalId = `${prefix}${seq.toString().padStart(4, '0')}`;
      }
      usedFreshIds.add(finalId);
      fresh.push({ ...incoming, id: finalId, sourceIdentityKey: incomingSourceKey });
      continue;
    }

    // A stamp-matched row whose identity fields differ is suspicious: flag for review
    if (stampMatched && identityOf(existing) !== identityOf(incoming)) {
      flagConflict(
        existing,
        `La ligne source de « ${existing.id} » correspond à une soumission existante (même horodateur) mais son contenu diffère. Valeurs ORM conservées en attendant vérification.`,
        'Vérifier s’il s’agit d’une resoumission ou d’une ligne déplacée dans le tableur source.'
      );
      updatedById.set(existing.id, existing);
      conflictCount += 1;
      continue;
    }
    // Source-field refresh: old requests are imported exactly like new
    // ones. Incoming non-empty values win (backfills missing groups, phone
    // numbers, lessons…); empty cells never blank stored values. ORM
    // decision fields (status, slots, dates, availability, zoom, AI) are
    // never touched here.
    const merged: MakeUpRequest = { ...existing };
    const changedLabels: string[] = [];
    for (const { key, label } of SOURCE_REFRESH_FIELDS) {
      const next = (incoming as unknown as Record<string, unknown>)[key];
      if (typeof next === 'string' && next.trim() !== '' && next !== (existing as unknown as Record<string, unknown>)[key]) {
        (merged as unknown as Record<string, unknown>)[key] = next;
        changedLabels.push(label);
      }
    }
    if (
      typeof incoming.missedLessonNumber === 'number' &&
      incoming.missedLessonNumber > 0 &&
      incoming.missedLessonNumber !== existing.missedLessonNumber
    ) {
      merged.missedLessonNumber = incoming.missedLessonNumber;
      changedLabels.push('N° leçon');
    }
    if (
      Array.isArray(incoming.missedDates) &&
      incoming.missedDates.length > 0 &&
      JSON.stringify(incoming.missedDates) !== JSON.stringify(existing.missedDates || [])
    ) {
      merged.missedDates = [...incoming.missedDates];
      changedLabels.push('Dates manquées');
    }
    if (Boolean(incoming.missedLessonFromDate) !== Boolean(existing.missedLessonFromDate)) {
      merged.missedLessonFromDate = incoming.missedLessonFromDate;
      if (!changedLabels.includes('Cours manqué')) changedLabels.push('Cours manqué');
    }
    if (changedLabels.length > 0) {
      // A stale group suggestion follows the old group — drop it so a fresh
      // interpretation can be made; the submitted text itself is preserved.
      if (changedLabels.includes('Groupe')) merged.groupMatchSuggestion = undefined;
      merged.auditLog = [
        {
          id: `aud-${Date.now().toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`,
          timestamp: new Date().toLocaleString(),
          action: 'SOURCE_REFRESH',
          performedBy: 'Import',
          details: `Champs source actualisés depuis le tableur : ${changedLabels.join(', ')}.`.slice(0, 500),
        },
        ...merged.auditLog,
      ];
      refreshedCount += 1;
    }
    if (changedLabels.length === 0) {
      unchangedCount += 1;
      continue;
    }
    // Google Sheet colors are ignored on re-import/sync: existing.sourceStatus
    // and all ORM treatment decisions stay intact in `merged`.
    updatedById.set(existing.id, merged);
  }

  return {
    nextRequests: [...fresh, ...existingRequests.map((r) => updatedById.get(r.id) || r)],
    nextExceptions: [...newExceptions, ...existingExceptions],
    freshCount: fresh.length,
    conflictCount,
    refreshedCount,
    unchangedCount,
  };
}

// ---------------------------------------------------------------------------
// One-time repair of historically fabricated import defaults (audited)
// ---------------------------------------------------------------------------

const FABRICATED_TEACHER_ID = 't-weber';
const FABRICATED_TEACHER_NAME = 'Herr Lukas Weber';
const FABRICATED_SCHEDULE = 'Mardi & Jeudi 18:00 - 20:00';
const FABRICATED_GROUP_PATTERN = /^GRP-[A-Z0-9]+-SOIR$/;

/**
 * Detects records stamped with the old hardcoded import defaults
 * (t-weber + default schedule + GRP-<LEVEL>-SOIR group). The full
 * four-field signature is required — a merely similar group name alone
 * is never touched, since a student may legitimately submit it.
 */
export function isFabricatedImportRecord(r: MakeUpRequest): boolean {
  return (
    r.regularTeacherId === FABRICATED_TEACHER_ID &&
    r.regularTeacherName === FABRICATED_TEACHER_NAME &&
    r.regularSchedule === FABRICATED_SCHEDULE &&
    FABRICATED_GROUP_PATTERN.test((r.regularGroupId || '').trim())
  );
}

/**
 * Clears fabricated teacher/schedule/group fields, preserving everything
 * else (status, decisions, assignments, timestamps). Each repaired record
 * gains an audit entry. Pure — callers persist the result.
 */
export function repairFabricatedImportFields(
  requests: MakeUpRequest[]
): { requests: MakeUpRequest[]; repairedCount: number; repairedIds: string[] } {
  const repairedIds: string[] = [];
  const next = requests.map((r) => {
    if (!isFabricatedImportRecord(r)) return r;
    repairedIds.push(r.id);
    return {
      ...r,
      regularTeacherId: '',
      regularTeacherName: '',
      regularSchedule: '',
      regularGroupId: '',
      auditLog: [
        {
          id: `aud-repair-${Date.now().toString(36)}-${r.id}`,
          timestamp: new Date().toLocaleString(),
          action: 'REPAIR_FABRICATED_DEFAULTS',
          performedBy: 'Pipeline ODAK',
          details:
            'Champs enseignant/horaire/groupe issus des valeurs codées en dur historiques effacés ; décisions et assignations conservées.',
        },
        ...r.auditLog,
      ],
    };
  });
  return { requests: next, repairedCount: repairedIds.length, repairedIds };
}

/**
 * Reverses the short-lived historical auto-release of red source rows.
 * Only records whose latest audit entry is exactly RELEASE_AUTO_REJECT and
 * that still carry the untouched post-release state are restored; any later
 * treatment decision or assignment is left untouched. Pure and auditable.
 */
export function restoreAutoReleasedRejections(requests: MakeUpRequest[]): {
  requests: MakeUpRequest[];
  restoredCount: number;
  restoredIds: string[];
} {
  const restoredIds: string[] = [];
  const next = requests.map((r) => {
    const latestAudit = (r.auditLog || [])[0];
    const untouchedAfterRelease =
      r.status === 'READY_FOR_REVIEW' &&
      r.sourceStatus === 'untreated' &&
      r.availabilityStatus === 'NOT_CHECKED' &&
      r.zoomStatus === 'MISSING' &&
      !r.confirmedSlotId &&
      !r.scheduledDate &&
      !r.confirmedLesson;
    if (latestAudit?.action !== 'RELEASE_AUTO_REJECT' || !untouchedAfterRelease) return r;
    restoredIds.push(r.id);
    return {
      ...r,
      status: 'CANCELLED' as const,
      sourceStatus: 'rejected' as const,
      auditLog: [
        {
          id: `aud-restore-reject-${Date.now().toString(36)}-${r.id}`,
          timestamp: new Date().toLocaleString(),
          action: 'RESTORE_AUTO_REJECT',
          performedBy: 'Pipeline ODAK',
          details:
            'Rejet rouge du tableur restauré : la libération automatique historique est annulée sans toucher aux décisions ultérieures.',
        },
        ...r.auditLog,
      ],
    };
  });
  return { requests: next, restoredCount: restoredIds.length, restoredIds };
}

// ---------------------------------------------------------------------------
// Exact same-ID duplicate collapse (repair for the legacy sync merge)
// ---------------------------------------------------------------------------

/**
 * Two records sharing a stable ID are the *same* source row only when their
 * identity and decision fields all match. Divergent same-ID records are left
 * untouched for manual review — this helper never deletes real work.
 */
export function isExactSameRequest(a: MakeUpRequest, b: MakeUpRequest): boolean {
  return (
    a.id === b.id &&
    a.schoolSessionId === b.schoolSessionId &&
    a.sourceRowNumber === b.sourceRowNumber &&
    (a.submittedAtRaw || '') === (b.submittedAtRaw || '') &&
    a.studentName === b.studentName &&
    a.level === b.level &&
    a.missedDate === b.missedDate &&
    a.missedLessonTitle === b.missedLessonTitle &&
    a.status === b.status &&
    (a.scheduledDate || '') === (b.scheduledDate || '') &&
    (a.confirmedSlotId || '') === (b.confirmedSlotId || '') &&
    (a.proposedSlotId || '') === (b.proposedSlotId || '') &&
    JSON.stringify(a.confirmedLesson || null) === JSON.stringify(b.confirmedLesson || null) &&
    a.availabilityStatus === b.availabilityStatus &&
    a.zoomStatus === b.zoomStatus &&
    (a.sourceStatus || '') === (b.sourceStatus || '')
  );
}

/**
 * Collapses exact same-ID duplicates (the legacy server-sync merge appended
 * a session's records twice whenever a source row was absent from the latest
 * fetch). The first occurrence wins; only provably identical copies are
 * removed. Divergent same-ID records are preserved for review. Pure.
 */
export function collapseExactDuplicateIds(
  requests: MakeUpRequest[]
): { requests: MakeUpRequest[]; collapsedCount: number } {
  const firstById = new Map<string, MakeUpRequest>();
  const out: MakeUpRequest[] = [];
  let collapsedCount = 0;
  for (const r of requests) {
    const first = firstById.get(r.id);
    if (!first) {
      firstById.set(r.id, r);
      out.push(r);
      continue;
    }
    if (isExactSameRequest(first, r)) {
      collapsedCount += 1;
      continue;
    }
    // Same ID but different content: keep both, never guess which is right.
    out.push(r);
  }
  return { requests: out, collapsedCount };
}

// ---------------------------------------------------------------------------
// Request sorting (pure; operates on ISO submission dates, never rewrites)
// ---------------------------------------------------------------------------

export type RequestSortKey =
  | 'newest'
  | 'oldest'
  | 'name-asc'
  | 'name-desc'
  | 'level'
  | 'status'
  | 'requested-date';

/** Sort key only; empty/missing dates sort last regardless of direction. */
export function sortRequests(
  requests: MakeUpRequest[],
  sortKey: RequestSortKey
): MakeUpRequest[] {
  const arr = [...requests];
  const cmpText = (a: string, b: string) => a.localeCompare(b, 'fr');

  /** Returns ms timestamp for submission; NaN when missing. */
  const submittedMs = (r: MakeUpRequest): number => {
    // Try raw horodateur first (dd/mm/yyyy hh:mm:ss format from Google Forms)
    const parsed = parseHorodateurToDate(r.submittedAtRaw || r.submissionDate || '');
    if (parsed) return parsed.getTime();
    // Fallback: treat ISO date string as midnight UTC
    const iso = (r.submissionDate || '').slice(0, 10);
    if (iso) return new Date(iso + 'T00:00:00Z').getTime();
    return NaN;
  };

  switch (sortKey) {
    case 'newest':
      return arr.sort((a, b) => {
        const ta = submittedMs(a);
        const tb = submittedMs(b);
        if (isNaN(ta) && isNaN(tb)) return 0;
        if (isNaN(ta)) return 1;
        if (isNaN(tb)) return -1;
        return tb - ta;
      });
    case 'oldest':
      return arr.sort((a, b) => {
        const ta = submittedMs(a);
        const tb = submittedMs(b);
        if (isNaN(ta) && isNaN(tb)) return 0;
        if (isNaN(ta)) return 1;
        if (isNaN(tb)) return -1;
        return ta - tb;
      });
    case 'name-asc':
      return arr.sort((a, b) => cmpText(a.studentName || '', b.studentName || ''));
    case 'name-desc':
      return arr.sort((a, b) => cmpText(b.studentName || '', a.studentName || ''));
    case 'level':
      return arr.sort((a, b) => cmpText(a.level || '', b.level || ''));
    case 'status':
      return arr.sort((a, b) => cmpText(a.status || '', b.status || ''));
    case 'requested-date':
      return arr.sort((a, b) => {
        const da = (a.scheduledDate || '').slice(0, 10);
        const db = (b.scheduledDate || '').slice(0, 10);
        if (!da && !db) return 0;
        if (!da) return 1;
        if (!db) return -1;
        return cmpText(da, db);
      });
    default:
      return arr;
  }
}

// ---------------------------------------------------------------------------
// Deterministic group-name matching (submitted value always preserved)
// ---------------------------------------------------------------------------

/**
 * Normalizes harmless formatting differences for COMPARISON ONLY:
 * trim, uppercase, accent-strip, drop a leading `GROUPE`/`GROUP` naming
 * prefix, collapse whitespace and unify separators (space/dash/underscore/
 * dot/slash → single space). Numeric group identifiers are significant and
 * are never dropped here (`A2_4` must stay distinct from `A2`). The original
 * string is never rewritten — callers keep displaying the exact submitted
 * value.
 */
export function normalizeGroupName(value: string): string {
  return (value || '')
    .trim()
    .toUpperCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/^(?:GROUPE?|GROUP)(?:[._\-\s]+|$)/, '')
    .replace(/[._\-/()[\]]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Strips session labels for COMPARISON ONLY (never rewrites the original):
 * trailing session tokens (month names, `20xx` years, and a two-digit year
 * only when it follows a month token, as in `SEP 26`) and glued suffixes
 * (`SEPT26`, `2026`) are dropped. A standalone two-digit token after a group
 * code is treated as a group identifier (`A2 26`), never as a year, so numeric
 * identifiers are not accidentally erased. Returns '' when nothing remains.
 */
export function stripSessionLabel(normalized: string): string {
  const month =
    '(?:SEPTEMBRE|SEPT?|SEPTEMBER|JANVIER|JANV?|JANUARY|FEVRIER|FEBRUARY|FEV|FEB|MARS|MARCH|AVRIL|AVR|APRIL|APR|MAI|MAY|JUILLET|JUIL|JULY|JUL|JUIN|JUNE|JUN|AOUT|AUGUST|AUG|OCTOBRE|OCTOBER|OCT|NOVEMBRE|NOVEMBER|NOV|DECEMBRE|DECEMBER|DEC)';
  const monthToken = new RegExp(`^${month}$`);
  const tokens = (normalized || '').split(' ').filter(Boolean);
  while (tokens.length > 0) {
    const last = tokens[tokens.length - 1];
    if (monthToken.test(last) || /^20\d{2}$/.test(last)) {
      tokens.pop();
      continue;
    }
    if (
      /^\d{2}$/.test(last) &&
      tokens.length > 1 &&
      monthToken.test(tokens[tokens.length - 2])
    ) {
      tokens.pop();
      continue;
    }
    break;
  }
  if (tokens.length === 0) return '';
  tokens[tokens.length - 1] = tokens[tokens.length - 1].replace(
    new RegExp(`(${month}\\d*|20\\d{2})$`),
    ''
  );
  return tokens.join(' ').trim();
}

export type GroupMatchState = 'exact' | 'normalized' | 'ambiguous' | 'missing' | 'unmatched';

export interface GroupMatch {
  state: GroupMatchState;
  /** Planning group names that actually exist (never invented). */
  candidates: string[];
}

export interface ParsedGroupCode {
  raw: string;
  normalized: string;
  /** Extracted level code (e.g. 'A1', 'A1.1', 'B2') or fallback, or ''. */
  level: string;
  /** True when the level came explicitly from the group text itself. */
  explicitLevel: boolean;
  /** Extracted group identifier (e.g. 'A', '3', 'G', '1'), or ''. */
  groupIdentifier: string;
  /** Extracted session suffix if present (e.g. 'DEC26', 'SEPT26'), or ''. */
  sessionCode: string;
  /** Core normalized string with trailing session suffix removed. */
  core: string;
}

const SESSION_MONTH_MAP: Array<[RegExp, string]> = [
  [/^(?:JANVIER|JANV|JAN|JANUARY)$/, '01'],
  [/^(?:FEVRIER|FEBRUARY|FEV|FEB)$/, '02'],
  [/^(?:MARS|MARCH|MAR)$/, '03'],
  [/^(?:AVRIL|AVR|APRIL|APR)$/, '04'],
  [/^(?:MAI|MAY)$/, '05'],
  [/^(?:JUIN|JUNE|JUN)$/, '06'],
  [/^(?:JUILLET|JUIL|JULY|JUL)$/, '07'],
  [/^(?:AOUT|AUGUST|AUG)$/, '08'],
  [/^(?:SEPTEMBRE|SEPTEMBER|SEPT|SEP)$/, '09'],
  [/^(?:OCTOBRE|OCTOBER|OCT)$/, '10'],
  [/^(?:NOVEMBRE|NOVEMBER|NOV)$/, '11'],
  [/^(?:DECEMBRE|DECEMBER|DEC)$/, '12'],
];

const SESSION_MONTH_ALT =
  'SEPTEMBRE|SEPTEMBER|SEPT?|JANVIER|JANUARY|JANV?|FEVRIER|FEBRUARY|FEV|FEB|MARS|MARCH|AVRIL|APRIL|AVR|APR|MAI|MAY|JUILLET|JULY|JUIL|JUL|JUIN|JUNE|JUN|AOUT|AUGUST|AUG|OCTOBRE|OCTOBER|OCT|NOVEMBRE|NOVEMBER|NOV|DECEMBRE|DECEMBER|DEC';

function normalizeSessionYear(rawYear: string): string {
  if (!rawYear) return '';
  if (rawYear.length === 4) return rawYear;
  if (rawYear.length === 2) return `20${rawYear}`;
  return '';
}

function parseSessionTag(raw: string): { month?: string; year?: string } | null {
  const norm = (raw || '')
    .trim()
    .toUpperCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[._\-/]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!norm) return null;
  let month: string | undefined;
  let year: string | undefined;
  const monthRe = new RegExp(`(?:^|\\b)(${SESSION_MONTH_ALT})(\\d{2,4})?(?:$|\\b)`, 'g');
  let m: RegExpExecArray | null;
  while ((m = monthRe.exec(norm)) !== null) {
    const mWord = m[1];
    for (const [re, num] of SESSION_MONTH_MAP) {
      if (re.test(mWord)) {
        month = num;
        break;
      }
    }
    if (m[2]) year = normalizeSessionYear(m[2]) || year;
  }
  const yearOnly = /\b(20\d{2})\b/.exec(norm);
  if (yearOnly) year = yearOnly[1];
  if (month && !year) {
    const afterMonth = new RegExp(`(?:${SESSION_MONTH_ALT})\\s+(\\d{2}|20\\d{2})\\b`).exec(norm);
    if (afterMonth) year = normalizeSessionYear(afterMonth[1]) || year;
  }
  if (!month && !year) return null;
  return { month, year };
}

/**
 * Checks whether an explicit session suffix (e.g. 'DEC26') is compatible with
 * a target session or Planning group's session suffix. Never rejects when the
 * target carries no parseable month/year tag.
 */
export function sessionCodeMatches(
  submittedSessionCode: string,
  target: { sessionCode?: string; shortCode?: string; name?: string }
): boolean {
  const subTag = parseSessionTag(submittedSessionCode);
  if (!subTag) return true;
  const refTags = [target.sessionCode, target.shortCode, target.name]
    .map((s) => parseSessionTag(s || ''))
    .filter((t): t is { month?: string; year?: string } => Boolean(t));
  if (refTags.length === 0) return true;
  return refTags.some((ref) => {
    if (subTag.month && ref.month && subTag.month !== ref.month) return false;
    if (subTag.year && ref.year && subTag.year !== ref.year) return false;
    return true;
  });
}

function extractTrailingSessionCode(normalized: string): { core: string; sessionCode: string } {
  const core = stripSessionLabel(normalized);
  const tokens = (normalized || '').split(' ').filter(Boolean);
  if (tokens.length === 0) return { core: '', sessionCode: '' };
  const coreTokens = core ? core.split(' ').filter(Boolean) : [];
  if (core !== normalized) {
    // Extract removed trailing tokens or glued suffix.
    const gluedRe = new RegExp(`(${SESSION_MONTH_ALT})(\\d{2,4})?$`);
    if (coreTokens.length === tokens.length) {
      const lastTok = tokens[tokens.length - 1];
      const gm = gluedRe.exec(lastTok) || /(20\d{2})$/.exec(lastTok);
      return { core, sessionCode: gm ? gm[0] : '' };
    }
    const suffixTokens = tokens.slice(coreTokens.length);
    return { core, sessionCode: suffixTokens.join('') };
  }
  return { core, sessionCode: '' };
}

/**
 * Dynamically extracts `(level, groupIdentifier, sessionCode)` from a group string
 * without hardcoding any fixed set of group letters (A-K, etc.).
 */
export function parseGroupCode(
  rawInput: string,
  fallbackLevel?: string,
  knownLevels: string[] = []
): ParsedGroupCode {
  const raw = (rawInput || '').trim();
  const normalized = normalizeGroupName(raw);
  if (!normalized) {
    return {
      raw,
      normalized: '',
      level: (fallbackLevel || '').trim().toUpperCase(),
      explicitLevel: false,
      groupIdentifier: '',
      sessionCode: '',
      core: '',
    };
  }

  const { core, sessionCode } = extractTrailingSessionCode(normalized);
  const rawWithoutSession = stripSessionLabel(
    raw
      .toUpperCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/^(?:GROUPE?|GROUP)(?:[._\-\s]+|$)/, '')
      .replace(/\s+/g, ' ')
      .trim()
  );

  // Check dotted sublevel first (e.g. A1.1, A1.1-A, A1.2 G).
  const sublevelRaw = /^(?:([AB][12]\.[12]))(?:[._\-\s/]+(.*))?$/.exec(
    raw
      .toUpperCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/^(?:GROUPE?|GROUP)(?:[._\-\s]+|$)/, '')
      .trim()
  );
  if (sublevelRaw && core) {
    const levelPrefix = sublevelRaw[1];
    const subParts = levelPrefix.split('.').join(' ');
    const restNorm = core.startsWith(subParts) ? core.slice(subParts.length).trim() : '';
    if (subParts === core || rawWithoutSession === levelPrefix) {
      return {
        raw,
        normalized,
        level: levelPrefix,
        explicitLevel: true,
        groupIdentifier: '',
        sessionCode,
        core,
      };
    }
    return {
      raw,
      normalized,
      level: levelPrefix,
      explicitLevel: true,
      groupIdentifier: restNorm,
      sessionCode,
      core,
    };
  }

  // Dynamic known level prefixes (sorted longest first), plus standard CEFR codes.
  const dynamicLevels = [...new Set([...knownLevels.map((l) => normalizeGroupName(l)).filter(Boolean)])]
    .sort((a, b) => b.length - a.length);
  for (const lvl of dynamicLevels) {
    if (core === lvl) {
      return {
        raw,
        normalized,
        level: lvl,
        explicitLevel: true,
        groupIdentifier: '',
        sessionCode,
        core,
      };
    }
    if (
      core.startsWith(`${lvl} `) ||
      (core.startsWith(lvl) && lvl.length >= 2 && !/^\d/.test(core.slice(lvl.length)))
    ) {
      const rest = core.slice(lvl.length).trim();
      if (rest) {
        return {
          raw,
          normalized,
          level: lvl,
          explicitLevel: true,
          groupIdentifier: rest,
          sessionCode,
          core,
        };
      }
    }
  }

  // Standard pattern `<CEFR level><optional separator><group identifier>` (e.g. A1A, A1 A, B2G, A2 3, B1|).
  const cefrMatch = /^([AB][12])(?:\s+(.*)|([A-Z|].*))$/.exec(core);
  if (cefrMatch) {
    const lvl = cefrMatch[1];
    const rest = (cefrMatch[2] ?? cefrMatch[3] ?? '').trim();
    return {
      raw,
      normalized,
      level: lvl,
      explicitLevel: true,
      groupIdentifier: rest,
      sessionCode,
      core,
    };
  }

  // Exact bare CEFR level without any group identifier (`A1`, `B2`).
  if (/^[AB][12]$/.test(core)) {
    return {
      raw,
      normalized,
      level: core,
      explicitLevel: true,
      groupIdentifier: '',
      sessionCode,
      core,
    };
  }

  // Fallback: unprefixed group identifier (e.g. 'F', '3', 'G1').
  return {
    raw,
    normalized,
    level: (fallbackLevel || '').trim().toUpperCase(),
    explicitLevel: false,
    groupIdentifier: core,
    sessionCode,
    core,
  };
}

/**
 * Folds visually-confusable characters for COMPARISON ONLY. Students often
 * type `I` for the digit `1` in level codes (`BIY` for `B1Y`, `AIE` for
 * `A1E`). Applied as a last, unique-hit-only pass so unrelated groups never
 * become valid; duplicate folded hits stay ambiguous.
 */
function foldConfusables(value: string): string {
  return (value || '').replace(/I/g, '1').replace(/O/g, '0');
}

/**
 * Matches a student-submitted group name against real Planning groups.
 * Deterministic only — no AI, no invention. Returns the planning group(s)
 * that exist; human confirmation happens through the treatment workflow.
 *
 * Passes, in order of confidence:
 *   1. Exact string match
 *   2. Normalized match (case/accent/GROUPE-prefix/separator normalization)
 *   2.5 Session-label stripped match (`A1G`, `A1 G`, `A1G - SEP 26`, `A1A/DEC26`
 *      resolve against planning groups; unique hit only)
 *   3. Subject-prefix-stripped match — a planning group like "Allemand
 *      2BCPGE" is checked by dropping the first word so "2BCPGE" can match.
 *      Only a real word prefix (≥3 letters) is stripped, never a level code.
 *   4. Confusable-folded match (`BIY`/`B1Y`, `AIE`/`A1E`); unique hit only.
 */
export function matchSubmittedGroup(
  submitted: string,
  planningGroups: string[]
): GroupMatch {
  const raw = (submitted || '').trim();
  if (!raw) return { state: 'missing', candidates: [] };
  const pool = [...new Set((planningGroups || []).filter(Boolean))];

  // Pass 1 – exact
  if (pool.some((g) => g === raw)) {
    return { state: 'exact', candidates: [raw] };
  }

  const normSubmitted = normalizeGroupName(raw);
  if (!normSubmitted) return { state: 'missing', candidates: [] };

  // Pass 2 – normalized
  const hits = pool.filter((g) => normalizeGroupName(g) === normSubmitted);
  if (hits.length === 1) return { state: 'normalized', candidates: hits };
  if (hits.length > 1) return { state: 'ambiguous', candidates: hits };

  // Pass 2.5 – session-label stripped: students write `A1G`, `A1 G`,
  // `A1G - SEP 26`, `A1A/DEC26` for planning groups. Compare cores with
  // session labels removed, then space-insensitively. Unique hit resolves;
  // several plausible cores stay ambiguous (never guessed).
  const coreSubmitted = stripSessionLabel(normSubmitted);
  if (coreSubmitted) {
    const coreHits = pool.filter((g) => stripSessionLabel(normalizeGroupName(g)) === coreSubmitted);
    if (coreHits.length === 1) return { state: 'normalized', candidates: coreHits };
    if (coreHits.length > 1) return { state: 'ambiguous', candidates: coreHits };
    const flatSubmitted = coreSubmitted.replace(/\s+/g, '');
    if (flatSubmitted) {
      const flatHits = pool.filter(
        (g) => stripSessionLabel(normalizeGroupName(g)).replace(/\s+/g, '') === flatSubmitted
      );
      if (flatHits.length === 1) return { state: 'normalized', candidates: flatHits };
      if (flatHits.length > 1) return { state: 'ambiguous', candidates: flatHits };
    }
  }

  // Pass 3 – subject-prefix-stripped: strip the first word from each pool
  // group name and re-compare against the submitted (normalized). Only a
  // word-shaped prefix is stripped; `A2 F` must never become `F`, because
  // that would let a bare letter match a level-prefixed group without level
  // context.
  const prefixHits = pool.filter((g) => {
    const norm = normalizeGroupName(g);
    const match = /^([A-Z]{3,})\s+(.+)$/.exec(norm);
    return !!match && match[2] === normSubmitted;
  });
  if (prefixHits.length === 1) return { state: 'normalized', candidates: prefixHits };
  if (prefixHits.length > 1) return { state: 'ambiguous', candidates: prefixHits };

  // Pass 4 – confusable characters (`I`↔`1`, `O`↔`0`). Only attempted when
  // folding actually changes the input, and only a unique hit resolves.
  const foldBase = coreSubmitted || normSubmitted;
  const foldSubmitted = foldConfusables(foldBase);
  if (foldSubmitted && foldSubmitted !== foldBase) {
    const foldHits = pool.filter((g) => {
      const norm = normalizeGroupName(g);
      const core = stripSessionLabel(norm) || norm;
      return foldConfusables(core) === foldSubmitted;
    });
    if (foldHits.length === 1) return { state: 'normalized', candidates: foldHits };
    if (foldHits.length > 1) return { state: 'ambiguous', candidates: foldHits };

    const flatFoldSubmitted = foldSubmitted.replace(/\s+/g, '');
    const flatFoldHits = pool.filter((g) => {
      const norm = normalizeGroupName(g);
      const core = stripSessionLabel(norm) || norm;
      return foldConfusables(core).replace(/\s+/g, '') === flatFoldSubmitted;
    });
    if (flatFoldHits.length === 1) return { state: 'normalized', candidates: flatFoldHits };
    if (flatFoldHits.length > 1) return { state: 'ambiguous', candidates: flatFoldHits };
  }

  return { state: 'unmatched', candidates: [] };
}

/**
 * Level-aware group matching. First tries direct matching of the submitted
 * text against planning groups. When that yields no match and the input is
 * a bare letter or short identifier (e.g. `F`, `f`, `I`, `B1I`, `B1|`), or
 * carries an explicit level prefix (`A1A/DEC26`) against unprefixed groups
 * (`A`), uses the student's known level as matching context.
 *
 * Returns ambiguous when multiple real groups remain plausible — never
 * guesses. Never invents groups. Level may be undefined/missing: then only
 * direct matching is attempted.
 */
export function matchSubmittedGroupWithLevel(
  submitted: string,
  level: string | undefined,
  planningGroups: string[]
): GroupMatch {
  const raw = (submitted || '').trim();
  if (!raw) return { state: 'missing', candidates: [] };

  // Pass 1 – direct match (no level context).
  const direct = matchSubmittedGroup(raw, planningGroups);
  if (direct.state !== 'missing' && direct.state !== 'unmatched') return direct;

  // Need level context for letter-only or short-identifier input.
  if (!level || !level.trim()) return direct;

  const levelNorm = normalizeGroupName(level);
  const inputNorm = normalizeGroupName(raw);
  if (!levelNorm || !inputNorm) return direct;

  // Level-only input (`A1`, `A1.1`) must never auto-select a group.
  const parsed = parseGroupCode(raw, level);
  if (parsed.explicitLevel && !parsed.groupIdentifier) return direct;

  // Determine if input is a bare letter or short identifier (1-2 chars)
  // that likely omits the level prefix.
  const isBareLetter = /^[A-ZÀ-ÖØ-Ýà-öø-ÿ]$/.test(inputNorm);
  const isShortId = /^[A-Z0-9À-ÖØ-Ýà-öø-ÿ]{1,2}$/.test(inputNorm);
  const hasPipe = raw.includes('|');

  const levelVariants: string[] = [];

  // Build candidate level-prefixed forms. An input that is already the level
  // code (e.g. `A2` with level `A2`) must not be prefixed onto itself.
  if ((isBareLetter || isShortId) && inputNorm !== levelNorm) {
    levelVariants.push(`${levelNorm}${inputNorm}`);
    levelVariants.push(`${levelNorm}-${inputNorm}`);
    levelVariants.push(`${levelNorm} ${inputNorm}`);
  }

  // Also try base level prefix when sublevel is given (e.g. A1.1 + A → A1A).
  const baseLevelToken = levelNorm.split(' ')[0];
  if (baseLevelToken && baseLevelToken !== levelNorm && (isBareLetter || isShortId) && inputNorm !== baseLevelToken) {
    levelVariants.push(`${baseLevelToken}${inputNorm}`);
    levelVariants.push(`${baseLevelToken}-${inputNorm}`);
    levelVariants.push(`${baseLevelToken} ${inputNorm}`);
  }

  // Handle prefixed input like `A1A/DEC26` or `A1 - A` when Planning stores
  // bare group identifiers (`A`, `3`) at that level.
  if (
    parsed.explicitLevel &&
    parsed.groupIdentifier &&
    levelsCompatible(parsed.level, level)
  ) {
    levelVariants.push(parsed.groupIdentifier);
  }

  // Pipe interpretation: `B1|` → `B1I`/`B1L`; `|` with level → `B1I`/`B1L`.
  if (hasPipe) {
    for (const replacement of ['I', 'L']) {
      const pipeNorm = normalizeGroupName(raw.replace(/\|/g, replacement));
      if (!pipeNorm) continue;
      levelVariants.push(pipeNorm);
      levelVariants.push(`${levelNorm}${pipeNorm}`);
      levelVariants.push(`${levelNorm}-${pipeNorm}`);
      levelVariants.push(`${levelNorm} ${pipeNorm}`);
    }
  }

  // Try each level-prefixed variant against planning groups.
  const allHits: string[] = [];
  for (const variant of levelVariants) {
    const m = matchSubmittedGroup(variant, planningGroups);
    if (m.state === 'exact' || m.state === 'normalized') {
      return m; // unambiguous hit — return immediately
    }
    if (m.state === 'ambiguous') {
      allHits.push(...m.candidates);
    }
  }

  const uniqueHits = [...new Set(allHits)];
  if (uniqueHits.length === 1) {
    return { state: 'normalized', candidates: uniqueHits };
  }
  if (uniqueHits.length > 1) {
    return { state: 'ambiguous', candidates: uniqueHits };
  }

  return direct;
}

export interface PlanningGroupMatchResult extends GroupMatch {
  parsed: ParsedGroupCode;
  source: 'correction' | 'direct' | 'structured' | 'none';
}

/**
 * Authoritative Planning-aware group resolver used identically across request
 * import/display, single treatment, bulk treatment, and AI group-match pre-check.
 *
 * Steps:
 *   1. Honors explicit admin `groupCorrection` if it maps to a real Planning group.
 *   2. Parses `(level, groupIdentifier, sessionCode)` dynamically without hardcoding.
 *   3. Validates explicit `sessionCode` against the request's session (when known).
 *   4. Validates explicit `level` against the request's level & narrows Planning
 *      groups to compatible slots in that session.
 *   5. Matches canonical Planning groups (combined like `A1A`, `A1-A`, `A1A-DEC26`,
 *      or short identifier like `A` under a matching-level slot).
 *   6. Keeps missing/unknown/cross-level/cross-session/ambiguous inputs unresolved
 *      so they go to manual review instead of being misassigned.
 */
export function resolveGroupAgainstPlanning(
  params: {
    submittedGroup?: string;
    regularGroupId?: string;
    level?: string;
    groupCorrection?: { correctedGroup?: string; resolvedGroup?: string };
  },
  scopedTimetable: Array<{ groupName: string; level?: string; date?: string }>,
  session?: { id?: string; shortCode?: string; name?: string }
): PlanningGroupMatchResult {
  const slots = (scopedTimetable || []).filter((s) => Boolean(s.groupName));
  const allGroups = distinctGroups(slots as TimetableSlot[]);
  const knownLevels = [...new Set(slots.map((s) => (s.level || '').trim()).filter(Boolean))];
  const raw = (params.submittedGroup || params.regularGroupId || '').trim();
  const parsed = parseGroupCode(raw, params.level, knownLevels);

  // 1. Persisted admin correction takes precedence if it names a real Planning group.
  const correctedResolved = (params.groupCorrection?.resolvedGroup || '').trim();
  if (correctedResolved) {
    const exactCorr = allGroups.find((g) => g.toLowerCase() === correctedResolved.toLowerCase());
    if (exactCorr) {
      return {
        state: 'exact',
        candidates: [exactCorr],
        parsed: parseGroupCode(exactCorr, params.level, knownLevels),
        source: 'correction',
      };
    }
  }

  if (!raw) {
    return { state: 'missing', candidates: [], parsed, source: 'none' };
  }

  // Reject level-only strings (`A1`, `A1.1`, `B2`) before matching.
  if (parsed.explicitLevel && !parsed.groupIdentifier) {
    return { state: 'unmatched', candidates: [], parsed, source: 'none' };
  }

  // Check session compatibility if student wrote an explicit session code (e.g. DEC26).
  if (parsed.sessionCode && session && !sessionCodeMatches(parsed.sessionCode, session)) {
    return { state: 'unmatched', candidates: [], parsed, source: 'none' };
  }

  // Check level compatibility: if the group text itself states a different base/sub level
  // than the student's request level, flag as unmatched for manual review.
  if (parsed.explicitLevel && params.level && !levelsCompatible(parsed.level, params.level)) {
    return { state: 'unmatched', candidates: [], parsed, source: 'none' };
  }

  const effectiveLevel = (params.level || parsed.level || '').trim();
  const levelSlots = effectiveLevel
    ? slots.filter((s) => !s.level || levelsCompatible(s.level, effectiveLevel))
    : slots;
  const eligibleGroups = distinctGroups(levelSlots as TimetableSlot[]);

  const filterSessionCompatible = (candidates: string[]) =>
    candidates.filter((cand) => {
      if (!parsed.sessionCode) return true;
      const candParsed = parseGroupCode(cand, effectiveLevel, knownLevels);
      if (!candParsed.sessionCode) return true;
      return sessionCodeMatches(parsed.sessionCode, { sessionCode: candParsed.sessionCode });
    });

  // Match within level-filtered Planning groups first, then fallback to full pool
  // only when the slot timetable didn't specify a conflicting level.
  const candidatePool = eligibleGroups.length > 0 ? eligibleGroups : allGroups;
  const matched = matchSubmittedGroupWithLevel(raw, effectiveLevel || undefined, candidatePool);

  if (matched.state === 'exact' || matched.state === 'normalized') {
    const valid = filterSessionCompatible(matched.candidates);
    if (valid.length === 1) {
      return {
        state: matched.state,
        candidates: valid,
        parsed,
        source: parsed.sessionCode || parsed.explicitLevel ? 'structured' : 'direct',
      };
    }
    if (valid.length === 0) {
      return { state: 'unmatched', candidates: [], parsed, source: 'none' };
    }
  }

  if (matched.state === 'ambiguous') {
    const valid = filterSessionCompatible(matched.candidates);
    if (valid.length === 1) {
      return { state: 'normalized', candidates: valid, parsed, source: 'structured' };
    }
    if (valid.length > 1) {
      return { state: 'ambiguous', candidates: valid, parsed, source: 'structured' };
    }
    return { state: 'unmatched', candidates: [], parsed, source: 'none' };
  }

  // Structured fallback: compare extracted (level + groupIdentifier) against parsed
  // Planning groups in the level-compatible pool.
  if (parsed.groupIdentifier) {
    const targetIdNorm = normalizeGroupName(parsed.groupIdentifier).replace(/\s+/g, '');
    const structHits = candidatePool.filter((cand) => {
      const cp = parseGroupCode(cand, effectiveLevel, knownLevels);
      if (parsed.sessionCode && cp.sessionCode && !sessionCodeMatches(parsed.sessionCode, { sessionCode: cp.sessionCode })) {
        return false;
      }
      if (cp.explicitLevel && effectiveLevel && !levelsCompatible(cp.level, effectiveLevel)) {
        return false;
      }
      const candIdNorm = normalizeGroupName(cp.groupIdentifier || cp.core).replace(/\s+/g, '');
      if (candIdNorm && candIdNorm === targetIdNorm) return true;
      if (parsed.raw.includes('|')) {
        for (const rep of ['I', 'L']) {
          const repId = normalizeGroupName(parsed.groupIdentifier.replace(/\|/g, rep)).replace(/\s+/g, '');
          if (candIdNorm && candIdNorm === repId) return true;
        }
      }
      return false;
    });
    if (structHits.length === 1) {
      return { state: 'normalized', candidates: structHits, parsed, source: 'structured' };
    }
    if (structHits.length > 1) {
      return { state: 'ambiguous', candidates: structHits, parsed, source: 'structured' };
    }
  }

  return { state: 'unmatched', candidates: [], parsed, source: 'none' };
}

/**
 * Identifies whether two MakeUpRequest records belong to the same student
 * across both canonical student IDs and Google Sheets imported rows
 * (`stu-imp-<row>`), matching by studentId, email, phone suffix, or full name.
 */
export function isSameStudent(
  a: Pick<MakeUpRequest, 'studentId' | 'studentName' | 'studentPhone' | 'studentEmail'>,
  b: Pick<MakeUpRequest, 'studentId' | 'studentName' | 'studentPhone' | 'studentEmail'>
): boolean {
  const idA = (a.studentId || '').trim();
  const idB = (b.studentId || '').trim();
  if (idA && idB && !idA.startsWith('stu-imp-') && !idB.startsWith('stu-imp-') && idA === idB) {
    return true;
  }
  const emailA = (a.studentEmail || '').trim().toLowerCase();
  const emailB = (b.studentEmail || '').trim().toLowerCase();
  if (emailA && emailB && emailA === emailB) return true;

  const normPhone = (p?: string) => (p || '').replace(/\D+/g, '').slice(-9);
  const pA = normPhone(a.studentPhone);
  const pB = normPhone(b.studentPhone);
  if (pA.length >= 8 && pB.length >= 8 && pA === pB) return true;

  const normName = (n?: string) =>
    (n || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  const nA = normName(a.studentName);
  const nB = normName(b.studentName);
  if (!nA || !nB || nA !== nB) return false;
  if (emailA && emailB && emailA !== emailB) return false;
  if (pA.length >= 8 && pB.length >= 8 && pA !== pB) return false;
  return true;
}
