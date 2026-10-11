/**
 * @file dataStore.ts
 * Server-only persistence store for ODAK Rattrapage.
 * Persists real administrative records to disk (.app-data.json) or PostgreSQL.
 * Defaults strictly to empty records (0 fake requests, 0 fake students, 0 fake teachers).
 * Provides an explicit development-only fixture loader that is never loaded automatically in production.
 */

import fs from 'fs';
import path from 'path';
import {
  ExceptionItem,
  MakeUpRequest,
  MakeUpSlot,
  SchoolSession,
  Student,
  Teacher,
  TimetableSlot,
} from '../types/index.ts';
import {
  INITIAL_EXCEPTIONS,
  INITIAL_MAKEUP_SLOTS,
  INITIAL_REQUESTS,
  INITIAL_SCHOOL_SESSIONS,
  INITIAL_STUDENTS,
  INITIAL_TEACHERS,
  INITIAL_TIMETABLE,
} from '../services/mockData.ts';
import { DEFAULT_SCHEDULING_CONFIG, SchedulingRuleConfig } from '../services/schedulingEngine.ts';
import { DEFAULT_TELEGRAM_TEMPLATES, TelegramTemplate } from '../services/storage.ts';

const DATA_FILE = path.resolve(process.cwd(), '.app-data.json');

export interface AppDataPayload {
  activeSessionId: string;
  schoolSessions: SchoolSession[];
  teachers: Teacher[];
  students: Student[];
  timetable: TimetableSlot[];
  slots: MakeUpSlot[];
  requests: MakeUpRequest[];
  exceptions: ExceptionItem[];
  schedulingConfig: SchedulingRuleConfig;
  telegramTemplates: TelegramTemplate[];
  updatedAt: string;
}

/**
 * Returns clean empty initial state for a real school administration environment.
 * Notice: 0 fake requests, 0 fake students, 0 fake teachers, 0 fake slots, 0 fake exceptions.
 */
export function getCleanEmptyData(): AppDataPayload {
  return {
    activeSessionId: '',
    schoolSessions: [],
    teachers: [],
    students: [],
    timetable: [],
    slots: [],
    requests: [],
    exceptions: [],
    schedulingConfig: DEFAULT_SCHEDULING_CONFIG,
    telegramTemplates: DEFAULT_TELEGRAM_TEMPLATES,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Reads persisted data from disk or returns clean empty state.
 */
export function getAppData(): AppDataPayload {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const raw = fs.readFileSync(DATA_FILE, 'utf-8');
      const data = JSON.parse(raw);
      if (data && Array.isArray(data.schoolSessions)) {
        return data as AppDataPayload;
      }
    }
  } catch (err) {
    console.error('Failed to read .app-data.json, returning empty state:', err);
  }

  const empty = getCleanEmptyData();
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(empty, null, 2), 'utf-8');
  } catch {}
  return empty;
}

/**
 * Persists application state to disk atomically.
 */
export function saveAppData(data: Partial<AppDataPayload>): AppDataPayload {
  let current: AppDataPayload;
  try {
    if (fs.existsSync(DATA_FILE)) {
      const raw = fs.readFileSync(DATA_FILE, 'utf-8');
      current = JSON.parse(raw);
    } else {
      current = getCleanEmptyData();
    }
  } catch {
    current = getCleanEmptyData();
  }

  const merged: AppDataPayload = {
    ...current,
    ...data,
    updatedAt: new Date().toISOString(),
  };

  try {
    const tempFile = `${DATA_FILE}.tmp`;
    fs.writeFileSync(tempFile, JSON.stringify(merged, null, 2), 'utf-8');
    fs.renameSync(tempFile, DATA_FILE);
  } catch (err) {
    console.error('Failed to write .app-data.json:', err);
  }

  return merged;
}

/**
 * Explicit development-only fixture loader.
 * Loads sample evaluation data only when explicitly called by the administrator.
 */
export function loadDevFixture(): AppDataPayload {
  const fixtureData: AppDataPayload = {
    activeSessionId: 'sess-sept-2026',
    schoolSessions: INITIAL_SCHOOL_SESSIONS,
    teachers: INITIAL_TEACHERS,
    students: INITIAL_STUDENTS,
    timetable: INITIAL_TIMETABLE,
    slots: INITIAL_MAKEUP_SLOTS,
    requests: INITIAL_REQUESTS,
    exceptions: INITIAL_EXCEPTIONS,
    schedulingConfig: DEFAULT_SCHEDULING_CONFIG,
    telegramTemplates: DEFAULT_TELEGRAM_TEMPLATES,
    updatedAt: new Date().toISOString(),
  };

  return saveAppData(fixtureData);
}

/**
 * Clears all records back to empty state.
 */
export function clearAllData(): AppDataPayload {
  const clean = getCleanEmptyData();
  return saveAppData(clean);
}
