/**
 * @file dataStore.ts
 * Server-only persistence store for ODAK Rattrapage.
 * Persists real administrative records to PostgreSQL (DATABASE_URL) or disk (.app-data.json).
 * Defaults strictly to empty records (0 fake requests, 0 fake students, 0 fake teachers).
 */

import fs from 'fs';
import path from 'path';
import {
  ensureRlsOnceOn,
  executeDb,
  getDualDbManager,
  hasAnyDatabaseConfigured,
  runInitOnceOn,
} from './db.ts';
import { ensureAppDataTableOn, type DbClientLike } from './dbSchema.ts';
import { recordMutationAndSync } from './dbReplication.ts';
import { isOutageError, type DbRole } from './dbFailover.ts';
import {
  classifyDbError,
  DatabaseUnavailableError,
  sanitizeDbErrorMessage,
} from './dbConfig.ts';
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
import { enrichSessionsWithComputedStatus, getTodayInAlgiers } from '../services/sessionService.ts';
import { isPlaceholderSpreadsheetId } from './googleSheets.ts';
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
  updatedAt: string;
}

async function ensureAppDataTableOnRole(pool: DbClientLike, role: DbRole): Promise<void> {
  await runInitOnceOn(role, pool, 'app_data_table', async (db) => {
    await ensureAppDataTableOn(db);
    await ensureRlsOnceOn(role, db, ['app_data']);
  }).catch((err) => {
    console.error(`[dataStore:${role}] Failed to initialize app_data table:`, sanitizeDbErrorMessage(err));
  });
}

if (hasAnyDatabaseConfigured()) {
  const initialPool = getDualDbManager().getPrimaryPool();
  if (initialPool) {
    void ensureAppDataTableOnRole(initialPool, 'primary');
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
    updatedAt: new Date().toISOString(),
  };
}

function readDiskData(): AppDataPayload | null {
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
  return null;
}

function writeDiskData(merged: AppDataPayload): void {
  try {
    const tempFile = `${DATA_FILE}.tmp`;
    fs.writeFileSync(tempFile, JSON.stringify(merged, null, 2), 'utf-8');
    fs.renameSync(tempFile, DATA_FILE);
  } catch (err) {
    console.error('Failed to write .app-data.json:', err);
  }
}

function applyEnvMigrationAndStatus(data: AppDataPayload): AppDataPayload {
  // Never let placeholder/example/template IDs persist as session config.
  // Only an administrator-entered real spreadsheet ID is allowed.
  if (Array.isArray(data.schoolSessions)) {
    for (const sess of data.schoolSessions) {
      if (sess.spreadsheetId && isPlaceholderSpreadsheetId(sess.spreadsheetId)) {
        sess.spreadsheetId = undefined;
        sess.connectionStatus = 'NOT_CONFIGURED';
      }
    }
  }

  // Ensure school sessions always have dynamic status computed from dates
  if (Array.isArray(data.schoolSessions)) {
    data.schoolSessions = enrichSessionsWithComputedStatus(data.schoolSessions);
  }

  return data;
}

/**
 * Reads persisted data from disk (synchronous, for local dev / tests).
 * NOTE: On serverless (Vercel) disk is ephemeral — API routes must use
 * getAppDataAsync() which reads Neon PostgreSQL first.
 */
export function getAppData(): AppDataPayload {
  const loadedData = readDiskData() || getCleanEmptyData();
  return applyEnvMigrationAndStatus(loadedData);
}

export function computeAppDataEtag(updatedAt: string): string {
  return `"odak-${updatedAt}-${getTodayInAlgiers()}"`;
}

/**
 * Lightweight version check: retrieves ONLY `updated_at` (~30 bytes)
 * without transferring the monolithic JSON `payload` from Neon.
 */
export async function getAppDataVersionAsync(): Promise<string | null> {
  if (hasAnyDatabaseConfigured()) {
    try {
      const { result } = await executeDb('app_data.version', async (pool, role) => {
        await ensureAppDataTableOnRole(pool, role);
        const res = await pool.query(
          `SELECT updated_at FROM app_data WHERE id = 'main' LIMIT 1`
        );
        if (res.rows.length > 0 && res.rows[0].updated_at) {
          return String(res.rows[0].updated_at);
        }
        return null;
      });
      return result;
    } catch (err) {
      const classified = classifyDbError(err);
      console.error('[dataStore:version] Database version read failed:', sanitizeDbErrorMessage(err));
      if (err instanceof DatabaseUnavailableError) throw err;
      if (classified.isOutage || isOutageError(err)) {
        throw new DatabaseUnavailableError(
          classified.isQuota ? 'DATABASE_QUOTA_EXCEEDED' : classified.code === 'ALL_DATABASES_UNAVAILABLE' ? 'ALL_DATABASES_UNAVAILABLE' : 'DATABASE_UNAVAILABLE',
          classified.message,
          classified.isQuota
        );
      }
      throw err;
    }
  }
  const disk = readDiskData();
  return disk?.updatedAt || null;
}

/**
 * Authoritative async read: Primary Neon PostgreSQL -> verified Prisma Postgres fallback
 * on genuine outage. NEVER returns silent empty 0-count dashboards when a configured
 * database fails — throws DatabaseUnavailableError so the API returns 503 honestly.
 * Disk fallback is used strictly when no database is configured (local dev).
 */
export async function getAppDataAsync(opId = 'read'): Promise<AppDataPayload> {
  // 1. Dual-DB routed PostgreSQL read (primary Neon, automatic fallback to verified secondary)
  if (hasAnyDatabaseConfigured()) {
    try {
      const { result, role, failedOver } = await executeDb(`app_data.read:${opId}`, async (pool, activeRole) => {
        await ensureAppDataTableOnRole(pool, activeRole);
        const res = await pool.query(
          `SELECT payload, updated_at FROM app_data WHERE id = 'main' LIMIT 1`
        );
        if (res.rows.length > 0 && res.rows[0].payload) {
          const raw = res.rows[0].payload;
          const parsed: AppDataPayload =
            typeof raw === 'string' ? JSON.parse(raw) : raw;
          if (parsed && Array.isArray(parsed.schoolSessions)) {
            if (!parsed.updatedAt && res.rows[0].updated_at) {
              parsed.updatedAt = String(res.rows[0].updated_at);
            }
            return parsed;
          }
        }
        return null;
      });
      if (result) {
        console.log(
          `[dataStore:${opId}] READ ok from PostgreSQL (${role}${failedOver ? ':failover' : ''}, ${result.schoolSessions.length} sessions)`
        );
        return applyEnvMigrationAndStatus(result);
      }
      // Database responded cleanly with no app_data row yet (genuine empty DB)
      return applyEnvMigrationAndStatus(getCleanEmptyData());
    } catch (err) {
      const classified = classifyDbError(err);
      console.error(`[dataStore:${opId}] PostgreSQL read FAILED:`, sanitizeDbErrorMessage(err));
      if (err instanceof DatabaseUnavailableError) throw err;
      if (classified.isOutage || isOutageError(err)) {
        throw new DatabaseUnavailableError(
          classified.isQuota
            ? 'DATABASE_QUOTA_EXCEEDED'
            : classified.code === 'ALL_DATABASES_UNAVAILABLE'
              ? 'ALL_DATABASES_UNAVAILABLE'
              : 'DATABASE_UNAVAILABLE',
          classified.message,
          classified.isQuota
        );
      }
      throw err;
    }
  }

  // 2. Disk fallback strictly when NO database is configured (local dev)
  const disk = readDiskData();
  if (disk) {
    console.log(`[dataStore:${opId}] READ ok from disk (${disk.schoolSessions.length} sessions)`);
    return applyEnvMigrationAndStatus(disk);
  }

  // 3. Clean empty state — never mock records
  console.log(`[dataStore:${opId}] READ empty state (0 records)`);
  return applyEnvMigrationAndStatus(getCleanEmptyData());
}

/**
 * Persists application state to PostgreSQL and disk atomically.
 * (Synchronous legacy wrapper — disk + fire-and-forget PG. Prefer saveAppDataAsync.)
 */
export function saveAppData(data: Partial<AppDataPayload>): AppDataPayload {
  const current = readDiskData() || getCleanEmptyData();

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

  writeDiskData(merged);

  // Save to active PostgreSQL database if connected (routed with failover + outbox)
  if (hasAnyDatabaseConfigured()) {
    const payloadStr = JSON.stringify(merged);
    executeDb('app_data.save_sync', async (pool, role) => {
      await ensureAppDataTableOnRole(pool, role);
      await pool.query(
        `INSERT INTO app_data (id, payload, updated_at) VALUES ('main', $1, $2)
         ON CONFLICT (id) DO UPDATE SET payload = $1, updated_at = $2`,
        [payloadStr, merged.updatedAt]
      );
      return role;
    })
      .then(({ role }) =>
        recordMutationAndSync(getDualDbManager(), role, {
          tableName: 'app_data',
          recordKey: 'main',
          operation: 'UPSERT',
          payload: { id: 'main', payload: payloadStr, updated_at: merged.updatedAt },
          updatedAtTs: Date.parse(merged.updatedAt) || Date.now(),
        })
      )
      .catch((err) => {
        console.error('Failed to persist app_data to PostgreSQL:', sanitizeDbErrorMessage(err));
      });
  }

  return merged;
}

/**
 * Authoritative async write: reads current state from PostgreSQL, merges the
 * patch, validates session integrity, commits to PostgreSQL FIRST and only
 * returns success after the transaction commits. Never resolves success
 * before the commit. Throws on PG failure when DATABASE_URL is configured.
 */
export async function saveAppDataAsync(
  data: Partial<AppDataPayload>,
  opId = 'write',
  options?: { baseData?: AppDataPayload }
): Promise<AppDataPayload> {
  // Validate incoming sessions before touching storage
  if (data.schoolSessions !== undefined && !Array.isArray(data.schoolSessions)) {
    throw new Error('INVALID_SESSIONS_PAYLOAD');
  }

  const current = options?.baseData ?? (await getAppDataAsync(`${opId}:base`));

  const normalizedData = { ...data };
  if (Array.isArray(normalizedData.schoolSessions)) {
    // Guard: never persist an update that silently drops existing sessions
    // unless the caller explicitly intends a full replacement AND keeps
    // every session that still has dependent records.
    const currentIds = new Set(current.schoolSessions.map((s) => s.id));
    const nextIds = new Set(normalizedData.schoolSessions.map((s) => s.id));
    const dropped = [...currentIds].filter((id) => !nextIds.has(id));
    if (dropped.length > 0) {
      const stillReferenced = (id: string) =>
        current.requests.some((r) => r.schoolSessionId === id) ||
        current.slots.some((s) => s.schoolSessionId === id) ||
        current.timetable.some((t) => t.schoolSessionId === id) ||
        current.exceptions.some((e) => e.schoolSessionId === id) ||
        current.activeSessionId === id;
      const blocked = dropped.filter(stillReferenced);
      if (blocked.length > 0) {
        throw new Error(
          `REFUSES_SILENT_SESSION_DELETE: ${blocked.join(', ')} still has dependent records`
        );
      }
      console.warn(`[dataStore:${opId}] sessions removed with no dependents: ${dropped.join(', ')}`);
    }
    normalizedData.schoolSessions = enrichSessionsWithComputedStatus(
      normalizedData.schoolSessions
    );
  }

  // Preserve activeSessionId integrity: it must reference an existing session
  const merged: AppDataPayload = {
    ...current,
    ...normalizedData,
    updatedAt: new Date().toISOString(),
  };
  if (
    merged.activeSessionId &&
    !merged.schoolSessions.some((s) => s.id === merged.activeSessionId)
  ) {
    console.warn(
      `[dataStore:${opId}] activeSessionId ${merged.activeSessionId} has no matching session — keeping value for diagnosis`
    );
  }

  // Commit to active PostgreSQL database FIRST (authoritative, routed with failover).
  // Await commit AND durable outbox entry — success is only returned after commit resolves.
  if (hasAnyDatabaseConfigured()) {
    const payloadStr = JSON.stringify(merged);
    try {
      const { role, failedOver } = await executeDb(`app_data.write:${opId}`, async (pool, activeRole) => {
        await ensureAppDataTableOnRole(pool, activeRole);
        await pool.query(
          `INSERT INTO app_data (id, payload, updated_at) VALUES ('main', $1, $2)
           ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload, updated_at = EXCLUDED.updated_at`,
          [payloadStr, merged.updatedAt]
        );
      });
      await recordMutationAndSync(getDualDbManager(), role, {
        tableName: 'app_data',
        recordKey: 'main',
        operation: 'UPSERT',
        payload: { id: 'main', payload: payloadStr, updated_at: merged.updatedAt },
        updatedAtTs: Date.parse(merged.updatedAt) || Date.now(),
      }).catch((outboxErr) => {
        console.warn(`[dataStore:${opId}] Outbox mirror warning after commit:`, sanitizeDbErrorMessage(outboxErr));
      });
      console.log(
        `[dataStore:${opId}] WRITE committed to PostgreSQL (${role}${failedOver ? ':failover' : ''}, ${merged.schoolSessions.length} sessions)`
      );
    } catch (err) {
      const classified = classifyDbError(err);
      console.error(`[dataStore:${opId}] PostgreSQL write FAILED:`, sanitizeDbErrorMessage(err));
      if (err instanceof DatabaseUnavailableError) throw err;
      if (classified.isOutage || isOutageError(err)) {
        throw new DatabaseUnavailableError(
          classified.isQuota
            ? 'DATABASE_QUOTA_EXCEEDED'
            : classified.code === 'ALL_DATABASES_UNAVAILABLE'
              ? 'ALL_DATABASES_UNAVAILABLE'
              : 'DATABASE_UNAVAILABLE',
          classified.message,
          classified.isQuota
        );
      }
      throw new Error('DATABASE_WRITE_FAILED');
    }
  }

  // Mirror to disk for local dev (best effort, never masks PG result)
  writeDiskData(merged);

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

/**
 * Async fixture loader (awaits PG commit).
 */
export async function loadDevFixtureAsync(): Promise<AppDataPayload> {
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
    updatedAt: new Date().toISOString(),
  };

  return saveAppDataAsync(fixtureData, 'load-fixture');
}

/**
 * Async safe reset to empty state (awaits PG commit).
 */
export async function clearAllDataAsync(): Promise<AppDataPayload> {
  return saveAppDataAsync(getCleanEmptyData(), 'clear-data');
}

/**
 * Pure wipe of EVERY request (all sessions). Never seeds demo data:
 * requests become [], non-manual exceptions tied to deleted requests are
 * pruned, manual cases are preserved for audit, seat counters recomputed
 * from the (empty) remainder. Sessions, Planning, teachers, users, slots
 * definitions, and config are untouched.
 */
export function clearRequestsData(data: AppDataPayload): AppDataPayload {
  const holds = new Map<string, number>();
  return {
    ...data,
    requests: [],
    exceptions: (data.exceptions || []).filter((e) => (e as { manual?: boolean }).manual === true),
    slots: (data.slots || []).map((s) => ({ ...s, bookedCount: Math.min(s.maxCapacity, holds.get(s.id) || 0) })),
    updatedAt: new Date().toISOString(),
  };
}

/** Sync wipe of all requests (disk/local). */
export function clearRequests(): AppDataPayload {
  const current = readDiskData() || getCleanEmptyData();
  return saveAppData({ ...clearRequestsData(current) });
}

/** Async wipe of all requests (awaits PG commit). */
export async function clearRequestsAsync(): Promise<AppDataPayload> {
  const current = await getAppDataAsync('clear-requests:base');
  return saveAppDataAsync({ ...clearRequestsData(current) }, 'clear-requests', { baseData: current });
}
