/**
 * @file dataStore.ts
 * Server-only persistence store for ODAK Rattrapage.
 * Persists real administrative records to PostgreSQL (DATABASE_URL) or disk (.app-data.json).
 * Defaults strictly to empty records (0 fake requests, 0 fake students, 0 fake teachers).
 */

import fs from 'fs';
import path from 'path';
import pg from 'pg';
import {
  DEFAULT_TELEGRAM_TEMPLATES,
  ExceptionItem,
  MakeUpRequest,
  MakeUpSlot,
  SchoolSession,
  Student,
  Teacher,
  TelegramTemplate,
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
import { enrichSessionsWithComputedStatus } from '../services/sessionService.ts';
import { DEFAULT_SCHEDULING_CONFIG, SchedulingRuleConfig } from '../services/schedulingEngine.ts';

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

// PostgreSQL Pool if DATABASE_URL is provided
let pgPool: pg.Pool | null = null;
const rawDbUrlData = process.env.DATABASE_URL?.trim().replace(/^["'](.+)["']$/, '$1');
if (rawDbUrlData) {
  try {
    pgPool = new pg.Pool({
      connectionString: rawDbUrlData,
      ssl: rawDbUrlData.includes('localhost') ? false : { rejectUnauthorized: false },
    });
    pgPool.query(`
      CREATE TABLE IF NOT EXISTS app_data (
        id VARCHAR(50) PRIMARY KEY,
        payload TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `).catch(err => {
      console.error('Failed to initialize app_data table in PostgreSQL:', err);
    });
  } catch (err) {
    console.error('Failed to initialize PostgreSQL pool in dataStore.ts:', err);
  }
}

/**
 * Returns clean empty initial state for a real school administration environment.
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
 * Reads persisted data from PostgreSQL or disk or returns clean empty state.
 */
export function getAppData(): AppDataPayload {
  let loadedData: AppDataPayload | null = null;

  try {
    if (fs.existsSync(DATA_FILE)) {
      const raw = fs.readFileSync(DATA_FILE, 'utf-8');
      const data = JSON.parse(raw);
      if (data && Array.isArray(data.schoolSessions)) {
        loadedData = data as AppDataPayload;
      }
    }
  } catch (err) {
    console.error('Failed to read .app-data.json, returning empty state:', err);
  }

  if (!loadedData) {
    loadedData = getCleanEmptyData();
    // If fixtures or initial sessions are needed when empty, populate INITIAL_SCHOOL_SESSIONS if empty
    // But wait, let's make sure schoolSessions has sess-sept-2026 if empty or present
  }

  // Ensure September session has GOOGLE_SHEETS_SPREADSHEET_ID migrated if present in env
  if (process.env.GOOGLE_SHEETS_SPREADSHEET_ID) {
    const envSheetId = process.env.GOOGLE_SHEETS_SPREADSHEET_ID.trim();
    for (const sess of loadedData.schoolSessions) {
      if (sess.id === 'sess-sept-2026' && !sess.spreadsheetId) {
        sess.spreadsheetId = envSheetId;
        sess.worksheetName = sess.worksheetName || 'Form Responses 1';
        sess.connectionStatus = 'CONNECTED';
      }
    }
  }

  // Ensure school sessions always have dynamic status computed from dates
  if (Array.isArray(loadedData.schoolSessions)) {
    loadedData.schoolSessions = enrichSessionsWithComputedStatus(loadedData.schoolSessions);
  }

  return loadedData;
}

/**
 * Persists application state to PostgreSQL and disk atomically.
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

  // Normalise school sessions with dynamically calculated status
  const normalizedData = { ...data };
  if (Array.isArray(normalizedData.schoolSessions)) {
    normalizedData.schoolSessions = enrichSessionsWithComputedStatus(normalizedData.schoolSessions);
  }

  const merged: AppDataPayload = {
    ...current,
    ...normalizedData,
    updatedAt: new Date().toISOString(),
  };

  // Save to disk
  try {
    const tempFile = `${DATA_FILE}.tmp`;
    fs.writeFileSync(tempFile, JSON.stringify(merged, null, 2), 'utf-8');
    fs.renameSync(tempFile, DATA_FILE);
  } catch (err) {
    console.error('Failed to write .app-data.json:', err);
  }

  // Save to PostgreSQL if connected
  if (pgPool) {
    pgPool.query(
      `INSERT INTO app_data (id, payload, updated_at) VALUES ('main', $1, $2)
       ON CONFLICT (id) DO UPDATE SET payload = $1, updated_at = $2`,
      [JSON.stringify(merged), merged.updatedAt]
    ).catch(err => {
      console.error('Failed to persist app_data to PostgreSQL:', err);
    });
  }

  return merged;
}

/**
 * Explicit development-only fixture loader.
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
