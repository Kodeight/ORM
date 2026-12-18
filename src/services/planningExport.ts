/**
 * @file planningExport.ts
 * Pure, live-data-only export builder for ODAK Rattrapage Plannings (JSON, CSV, Excel .xlsx).
 *
 * Strictly derives every column, row, group, and cell from persisted database records
 * (AppDataPayload.timetable / teachers / schoolSessions). Zero demo, mock, or template data.
 */
import * as XLSX from 'xlsx';
import type { SchoolSession, Teacher, TimetableSlot } from '../types/index.ts';
import {
  SUPPORTED_LEVELS,
  formatGroupWithLevel,
  slotBelongsToSelectedLevel,
} from './planningManage.ts';

export type PlanningExportFormat = 'json' | 'csv' | 'xlsx';

export interface PlanningExportSessionData {
  id: string;
  schoolSessionId: string;
  groupName: string;
  level: string;
  date: string;
  dayName: string;
  startTime: string;
  endTime: string;
  teacherName: string;
  lessonTitle: string;
  lessonNumber?: number;
  category: string;
  status: string;
  sharedGroupLabel?: string;
  reviewWarning?: string;
  zoomLink?: string;
  manualEdit?: boolean;
  updatedAt?: string;
  updatedBy?: string;
}

export type PlanningScheduleCellValue =
  | PlanningExportSessionData
  | PlanningExportSessionData[]
  | null;

export interface PlanningExportRow {
  date: string;
  lesson: string;
  schedule: Record<string, PlanningScheduleCellValue>;
}

export interface PlanningExportLevelData {
  groups: string[];
  rows: PlanningExportRow[];
}

export interface PlanningExportJSON {
  exportedAt: string;
  scope: string;
  session?: {
    id: string;
    name: string;
    shortCode: string;
  } | null;
  levels: Record<string, PlanningExportLevelData>;
}

export interface BuildPlanningExportOptions {
  timetable: TimetableSlot[];
  teachers?: Teacher[];
  activeSession?: Pick<SchoolSession, 'id' | 'name' | 'shortCode'> | null;
  selectedLevel?: string | null;
  exportedAt?: string;
}

/**
 * Normalizes a level filter string to `'ALL'` or an uppercase level code (`'A1'`, `'A2'`, `'B1'`, `'B2'`, etc.).
 */
export function normalizeExportScope(selectedLevel?: string | null): string {
  const raw = (selectedLevel || '').trim().toUpperCase();
  if (!raw || raw === 'ALL') return 'ALL';
  return raw;
}

/**
 * Maps any slot's level/group into its canonical tab key (`A1`, `A2`, `B1`, `B2`, ...).
 */
function canonicalSlotLevel(slot: Pick<TimetableSlot, 'level' | 'groupName'>): string {
  for (const lvl of SUPPORTED_LEVELS) {
    if (slotBelongsToSelectedLevel(slot, lvl)) return lvl;
  }
  const raw = (slot.level || '').trim().toUpperCase();
  const match = /^([AB][12])(?:\.\d+)?/.exec(raw);
  if (match) return match[1];
  return raw || 'OTHER';
}

function compareNatural(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
}

function canonicalGroupDisplay(slot: Pick<TimetableSlot, 'groupName' | 'level'>): string {
  const raw = (slot.groupName || '').trim();
  if (!raw) return 'Sans groupe';
  if (raw.length <= 2) {
    return (formatGroupWithLevel(raw, slot.level) || raw).trim();
  }
  return raw;
}

function canonicalLessonLabel(slot: Pick<TimetableSlot, 'lessonTitle' | 'lessonNumber'>): string {
  const title = (slot.lessonTitle || '').trim();
  if (title) return title;
  if (typeof slot.lessonNumber === 'number' && Number.isFinite(slot.lessonNumber)) {
    return `Leçon ${slot.lessonNumber}`;
  }
  return 'Cours régulier';
}

function isIsoDate(val: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(val);
}

function serializeSession(
  slot: TimetableSlot,
  teacherZoomByKey: Map<string, string>
): PlanningExportSessionData {
  const zoom =
    (slot.teacherId && teacherZoomByKey.get(`id:${slot.teacherId}`)) ||
    (slot.teacherName && teacherZoomByKey.get(`name:${slot.teacherName.trim().toLowerCase()}`)) ||
    undefined;

  const entry: PlanningExportSessionData = {
    id: slot.id,
    schoolSessionId: slot.schoolSessionId,
    groupName: canonicalGroupDisplay(slot),
    level: slot.level || '',
    date: (slot.date || '').trim(),
    dayName: slot.dayName || '',
    startTime: (slot.startTime || '').trim(),
    endTime: (slot.endTime || '').trim(),
    teacherName: (slot.teacherName || '').trim(),
    lessonTitle: canonicalLessonLabel(slot),
    category: (slot.category || 'Lesson').trim(),
    status: slot.status || 'VALID',
  };

  if (typeof slot.lessonNumber === 'number') entry.lessonNumber = slot.lessonNumber;
  if (slot.sharedGroupLabel) entry.sharedGroupLabel = slot.sharedGroupLabel;
  if (slot.reviewWarning) entry.reviewWarning = slot.reviewWarning;
  if (zoom) entry.zoomLink = zoom;
  if (slot.manualEdit) entry.manualEdit = true;
  if (slot.updatedAt) entry.updatedAt = slot.updatedAt;
  if (slot.updatedBy) entry.updatedBy = slot.updatedBy;

  return entry;
}

/**
 * Formats a single session entry into a human-readable grid cell string.
 * Returns `""` when `cellValue` is `null` (group has no session on that Date + Lesson row).
 */
export function formatScheduleCell(cellValue: PlanningScheduleCellValue): string {
  if (!cellValue) return '';
  const list = Array.isArray(cellValue) ? cellValue : [cellValue];
  return list
    .map((s) => {
      const timeRange =
        s.startTime && s.endTime
          ? `${s.startTime}-${s.endTime}`
          : s.startTime || 'Horaire à vérifier';
      const parts: string[] = [
        timeRange,
        s.teacherName || 'Enseignant non assigné',
      ];
      if (s.category && s.category.toLowerCase() !== 'lesson') {
        parts.push(`[${s.category}]`);
      }
      if (s.zoomLink) {
        parts.push(`Zoom: ${s.zoomLink}`);
      }
      if (s.status === 'NEEDS_REVIEW') {
        parts.push(`⚠ ${s.reviewWarning || 'À vérifier'}`);
      }
      if (s.manualEdit) {
        parts.push('Modifié');
      }
      return parts.join(' · ');
    })
    .join('\n');
}

/**
 * Builds the complete, deterministic export data model strictly from live records.
 * Scopes to `activeSession.id` when provided, and ignores transient UI sub-filters
 * (week pagination, search text, group/teacher/date filters) so exports are complete.
 */
export function buildPlanningExportJSON(options: BuildPlanningExportOptions): PlanningExportJSON {
  const scope = normalizeExportScope(options.selectedLevel);
  const exportedAt = options.exportedAt || new Date().toISOString();

  const teacherZoomByKey = new Map<string, string>();
  for (const teacher of options.teachers || []) {
    const link = (teacher?.defaultZoomLink || '').trim();
    if (!link) continue;
    if (teacher.id) teacherZoomByKey.set(`id:${teacher.id}`, link);
    if (teacher.fullName) teacherZoomByKey.set(`name:${teacher.fullName.trim().toLowerCase()}`, link);
  }

  const sessionSlots = (options.timetable || []).filter(
    (slot) => !options.activeSession?.id || slot.schoolSessionId === options.activeSession.id
  );

  // Determine ordered level tabs/keys to export
  const targetLevels: string[] = [];
  if (scope === 'ALL') {
    for (const lvl of SUPPORTED_LEVELS) targetLevels.push(lvl);
    for (const slot of sessionSlots) {
      const lvl = canonicalSlotLevel(slot);
      if (!targetLevels.includes(lvl)) targetLevels.push(lvl);
    }
  } else {
    targetLevels.push(scope);
  }

  const levels: Record<string, PlanningExportLevelData> = {};

  for (const levelKey of targetLevels) {
    const levelSlots =
      scope === 'ALL'
        ? sessionSlots.filter((s) => canonicalSlotLevel(s) === levelKey)
        : sessionSlots.filter((s) => slotBelongsToSelectedLevel(s, scope));

    const groupsSet = new Set<string>();
    for (const slot of levelSlots) {
      groupsSet.add(canonicalGroupDisplay(slot));
    }
    const groups = Array.from(groupsSet).sort(compareNatural);

    // Group rows by (date, canonical lesson label)
    interface InternalRowBucket {
      date: string;
      lesson: string;
      minStartTime: string;
      minLessonNumber: number;
      byGroup: Map<string, PlanningExportSessionData[]>;
    }
    const rowBuckets = new Map<string, InternalRowBucket>();

    for (const slot of levelSlots) {
      const dateVal = (slot.date || '').trim() || '—';
      const lessonLabel = canonicalLessonLabel(slot);
      const rowKey = `${dateVal}|||${lessonLabel.toLowerCase()}`;
      const groupLabel = canonicalGroupDisplay(slot);
      const sessionObj = serializeSession(slot, teacherZoomByKey);

      let bucket = rowBuckets.get(rowKey);
      if (!bucket) {
        bucket = {
          date: dateVal,
          lesson: lessonLabel,
          minStartTime: sessionObj.startTime || '99:99',
          minLessonNumber:
            typeof slot.lessonNumber === 'number' && Number.isFinite(slot.lessonNumber)
              ? slot.lessonNumber
              : Number.MAX_SAFE_INTEGER,
          byGroup: new Map(),
        };
        rowBuckets.set(rowKey, bucket);
      } else {
        if (sessionObj.startTime && sessionObj.startTime < bucket.minStartTime) {
          bucket.minStartTime = sessionObj.startTime;
        }
        if (
          typeof slot.lessonNumber === 'number' &&
          Number.isFinite(slot.lessonNumber) &&
          slot.lessonNumber < bucket.minLessonNumber
        ) {
          bucket.minLessonNumber = slot.lessonNumber;
        }
      }

      const existing = bucket.byGroup.get(groupLabel);
      if (existing) {
        existing.push(sessionObj);
      } else {
        bucket.byGroup.set(groupLabel, [sessionObj]);
      }
    }

    const sortedBuckets = Array.from(rowBuckets.values()).sort((a, b) => {
      const aIso = isIsoDate(a.date);
      const bIso = isIsoDate(b.date);
      if (aIso !== bIso) return aIso ? -1 : 1;
      if (a.date !== b.date) return a.date.localeCompare(b.date);
      if (a.minStartTime !== b.minStartTime) return a.minStartTime.localeCompare(b.minStartTime);
      if (a.minLessonNumber !== b.minLessonNumber) return a.minLessonNumber - b.minLessonNumber;
      return compareNatural(a.lesson, b.lesson);
    });

    const rows: PlanningExportRow[] = sortedBuckets.map((bucket) => {
      const schedule: Record<string, PlanningScheduleCellValue> = {};
      for (const groupName of groups) {
        const list = bucket.byGroup.get(groupName);
        if (!list || list.length === 0) {
          schedule[groupName] = null;
        } else if (list.length === 1) {
          schedule[groupName] = list[0];
        } else {
          schedule[groupName] = [...list].sort((x, y) => x.startTime.localeCompare(y.startTime));
        }
      }
      return {
        date: bucket.date,
        lesson: bucket.lesson,
        schedule,
      };
    });

    levels[levelKey] = { groups, rows };
  }

  return {
    exportedAt,
    scope,
    session: options.activeSession
      ? {
          id: options.activeSession.id,
          name: options.activeSession.name,
          shortCode: options.activeSession.shortCode,
        }
      : null,
    levels,
  };
}

/**
 * Builds the 2D grid matrix (`[Date, Lesson, ...groups]`) for a single level.
 */
export function buildLevelSheetMatrix(levelData: PlanningExportLevelData): string[][] {
  const headers = ['Date', 'Lesson', ...levelData.groups];
  const body = levelData.rows.map((row) => [
    row.date,
    row.lesson,
    ...levelData.groups.map((grp) => formatScheduleCell(row.schedule[grp] ?? null)),
  ]);
  return [headers, ...body];
}

/**
 * RFC-4180 CSV cell escaping (handles commas, quotes, CR/LF newlines).
 */
export function escapeCSVCell(value: string): string {
  const str = value ?? '';
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * Builds UTF-8 BOM CSV text.
 * - Single-level scope: exact grid `Date, Lesson, Group 1, Group 2, ...` (headers cleanly included even when empty).
 * - Multi-level (`ALL`) scope: `Level, Date, Lesson, ...allGroups` so every level exports cleanly in one valid CSV.
 */
export function buildPlanningCSV(exportData: PlanningExportJSON): string {
  const levelKeys = Object.keys(exportData.levels);
  if (levelKeys.length === 0) {
    return '\uFEFFDate,Lesson';
  }

  if (levelKeys.length === 1) {
    const matrix = buildLevelSheetMatrix(exportData.levels[levelKeys[0]]);
    const lines = matrix.map((row) => row.map(escapeCSVCell).join(','));
    return '\uFEFF' + lines.join('\r\n');
  }

  const allGroupsSet = new Set<string>();
  for (const key of levelKeys) {
    for (const grp of exportData.levels[key].groups) {
      allGroupsSet.add(grp);
    }
  }
  const allGroups = Array.from(allGroupsSet).sort(compareNatural);
  const headers = ['Level', 'Date', 'Lesson', ...allGroups];
  const lines: string[] = [headers.map(escapeCSVCell).join(',')];

  for (const key of levelKeys) {
    const lvlData = exportData.levels[key];
    for (const row of lvlData.rows) {
      const cells = [
        key,
        row.date,
        row.lesson,
        ...allGroups.map((grp) =>
          Object.prototype.hasOwnProperty.call(row.schedule, grp)
            ? formatScheduleCell(row.schedule[grp] ?? null)
            : ''
        ),
      ];
      lines.push(cells.map(escapeCSVCell).join(','));
    }
  }

  return '\uFEFF' + lines.join('\r\n');
}

function sanitizeSheetTabName(raw: string, usedNames: Set<string>): string {
  const base = (raw || 'Sheet')
    .replace(/[\\/?*[\]:]/g, '_')
    .trim()
    .slice(0, 31) || 'Sheet';
  let candidate = base;
  let suffix = 2;
  while (usedNames.has(candidate)) {
    const tag = `_${suffix++}`;
    candidate = `${base.slice(0, 31 - tag.length)}${tag}`;
  }
  usedNames.add(candidate);
  return candidate;
}

/**
 * Generates a real multi-tab Excel workbook (`.xlsx`) via SheetJS.
 * One sheet tab per level (`A1`, `A2`, `B1`, `B2`, ...), each using the exact
 * `Date | Lesson | Group 1 | ...` matrix layout.
 */
export function buildPlanningWorkbookBytes(exportData: PlanningExportJSON): Uint8Array {
  const workbook = XLSX.utils.book_new();
  const usedSheetNames = new Set<string>();
  const levelKeys = Object.keys(exportData.levels);

  if (levelKeys.length === 0) {
    const emptyWs = XLSX.utils.aoa_to_sheet([['Date', 'Lesson']]);
    XLSX.utils.book_append_sheet(workbook, emptyWs, 'Planning');
  } else {
    for (const levelKey of levelKeys) {
      const levelData = exportData.levels[levelKey];
      const matrix = buildLevelSheetMatrix(levelData);
      const ws = XLSX.utils.aoa_to_sheet(matrix);
      ws['!cols'] = [
        { wch: 13 },
        { wch: 36 },
        ...levelData.groups.map(() => ({ wch: 30 })),
      ];
      const sheetName = sanitizeSheetTabName(levelKey, usedSheetNames);
      XLSX.utils.book_append_sheet(workbook, ws, sheetName);
    }
  }

  const out = XLSX.write(workbook, { bookType: 'xlsx', type: 'array' }) as ArrayBuffer | Uint8Array;
  return out instanceof Uint8Array ? out : new Uint8Array(out);
}

export function serializePlanningJSON(exportData: PlanningExportJSON): string {
  return JSON.stringify(exportData, null, 2);
}

/**
 * Counts total rows across all exported levels (used to show clear empty-state toast notices).
 */
export function countExportRows(exportData: PlanningExportJSON): number {
  return Object.values(exportData.levels).reduce((acc, lvl) => acc + lvl.rows.length, 0);
}

/**
 * Builds deterministic download filenames:
 * e.g. `ORM_Planning_All_Levels_2026-12-18.xlsx` or `ORM_Planning_A1_2026-12-18.json`.
 */
export function buildPlanningExportFilename(
  scope: string,
  format: PlanningExportFormat,
  dateIso: string
): string {
  const normScope = normalizeExportScope(scope);
  const scopePart =
    normScope === 'ALL' ? 'All_Levels' : normScope.replace(/[^A-Za-z0-9_-]/g, '_');
  const safeDate = isIsoDate(dateIso) ? dateIso : new Date().toISOString().slice(0, 10);
  return `ORM_Planning_${scopePart}_${safeDate}.${format}`;
}
