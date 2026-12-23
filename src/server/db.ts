/**
 * @file db.ts
 * Server-only shared PostgreSQL pool manager for the dual-database architecture:
 * - PRIMARY:   Prisma Postgres (active operational DB when configured)
 * - SECONDARY: Neon PostgreSQL (DATABASE_URL — preserved as fallback/failover)
 *
 * Keeps backward-compatible helpers (`getDatabaseUrl`, `getPgPool`, `runInitOnce`,
 * `ensureRlsOnce`) while exposing centralized routed execution (`executeDb`,
 * `getDualDbManager`, `getActivePool`, `getPrimaryPool`, `getFallbackPool`).
 */

import pg from 'pg';
import { applyRowLevelSecurityForTables, type RlsTableName } from './rls.ts';
import {
  getPrimaryDatabaseUrl,
  getSanitizedDbConfigDiagnostics,
  resolveDualDbConfig,
  sanitizeDbErrorMessage,
} from './dbConfig.ts';
import {
  DualDatabaseManager,
  type DbRole,
  type DualDbExecutionResult,
} from './dbFailover.ts';
import { runRecoveryToPrimary } from './dbReplication.ts';
import { ensureAllOrmTablesOn, ORM_DATA_TABLES, SYNC_METADATA_TABLES, type DbClientLike } from './dbSchema.ts';

if (typeof window !== 'undefined') {
  throw new Error('FATAL: src/server/db.ts is server-only and must never be loaded in browser bundles.');
}

interface GlobalDualDbState {
  primaryPool: pg.Pool | null;
  primaryInitializedUrl: string;
  fallbackPool: pg.Pool | null;
  fallbackInitializedUrl: string;
  initPromises: Map<string, Promise<void>>;
  rlsAppliedTables: Map<string, Set<string>>;
  rlsInflightTables: Map<string, Promise<void>>;
  dualManager: DualDatabaseManager | null;
}

const GLOBAL_STATE_KEY = '__odakDualDbState';
const g = globalThis as unknown as Record<string, GlobalDualDbState | undefined>;
if (!g[GLOBAL_STATE_KEY]) {
  g[GLOBAL_STATE_KEY] = {
    primaryPool: null,
    primaryInitializedUrl: '',
    fallbackPool: null,
    fallbackInitializedUrl: '',
    initPromises: new Map<string, Promise<void>>(),
    rlsAppliedTables: new Map<string, Set<string>>(),
    rlsInflightTables: new Map<string, Promise<void>>(),
    dualManager: null,
  };
}
const dbState = g[GLOBAL_STATE_KEY]!;

const initPromises = dbState.initPromises;
const rlsAppliedTables = dbState.rlsAppliedTables;
const rlsInflightTables = dbState.rlsInflightTables;

function createPgPool(url: string, label: DbRole, maxPool: number): pg.Pool | null {
  try {
    const pool = new pg.Pool({
      connectionString: url,
      ssl: url.includes('localhost') || url.includes('127.0.0.1') ? false : { rejectUnauthorized: false },
      max: maxPool,
      idleTimeoutMillis: 20_000,
      connectionTimeoutMillis: 10_000,
    });
    pool.on('error', (err) => {
      console.error(`[db:${label}] Unexpected error on idle PostgreSQL client:`, sanitizeDbErrorMessage(err));
    });
    return pool;
  } catch (err) {
    console.error(`[db:${label}] Failed to initialize PostgreSQL pool:`, sanitizeDbErrorMessage(err));
    return null;
  }
}

export function getDatabaseUrl(): string {
  return getPrimaryDatabaseUrl();
}

export function getPrimaryPool(): pg.Pool | null {
  const cfg = resolveDualDbConfig();
  if (!cfg.primaryUrl) return null;
  if (dbState.primaryPool && dbState.primaryInitializedUrl === cfg.primaryUrl) {
    return dbState.primaryPool;
  }
  dbState.primaryPool = createPgPool(cfg.primaryUrl, 'primary', cfg.maxPool);
  dbState.primaryInitializedUrl = cfg.primaryUrl;
  return dbState.primaryPool;
}

export function getFallbackPool(): pg.Pool | null {
  const cfg = resolveDualDbConfig();
  if (!cfg.secondaryUrl) return null;
  if (dbState.fallbackPool && dbState.fallbackInitializedUrl === cfg.secondaryUrl) {
    return dbState.fallbackPool;
  }
  dbState.fallbackPool = createPgPool(cfg.secondaryUrl, 'secondary', cfg.maxPool);
  dbState.fallbackInitializedUrl = cfg.secondaryUrl;
  return dbState.fallbackPool;
}

/**
 * Returns the shared singleton DualDatabaseManager wired with real pg pools
 * and cached on globalThis for warm serverless reuse across all routes.
 */
export function getDualDbManager(): DualDatabaseManager {
  if (!dbState.dualManager) {
    const cfg = resolveDualDbConfig();
    dbState.dualManager = new DualDatabaseManager({
      getPrimaryPool: () => getPrimaryPool(),
      getSecondaryPool: () => getFallbackPool(),
      failoverEnabled: cfg.failoverEnabled,
      healthTimeoutMs: cfg.healthTimeoutMs,
      healthCacheTtlMs: cfg.healthCacheTtlMs,
      circuitCooldownMs: cfg.circuitCooldownMs,
      quotaCooldownMs: cfg.quotaCooldownMs,
      getConfigDiagnostics: () => getSanitizedDbConfigDiagnostics(),
      onRecoveryCheck: (mgr) => runRecoveryToPrimary(mgr),
      onStateChange: (event, detail) => {
        console.warn(`[db:failover] ${event}`, JSON.stringify(detail));
      },
    });
  }
  return dbState.dualManager;
}

export function hasAnyDatabaseConfigured(): boolean {
  return getDualDbManager().hasAnyConfiguredPool();
}

/**
 * Returns the currently active pool (primary Neon normally, secondary Prisma Postgres during failover).
 */
export function getActivePool(): pg.Pool | null {
  return getDualDbManager().getActivePool() as pg.Pool | null;
}

/**
 * Backward-compatible helper returning the active routed pool so legacy callers
 * also follow warm-instance failover state instead of pinning to primary.
 */
export function getPgPool(): pg.Pool | null {
  return getActivePool();
}

/**
 * Centralized routed DB execution with automatic failover on genuine primary outages
 * when secondary is verified ready.
 */
export async function executeDb<T>(
  opName: string,
  fn: (pool: DbClientLike, role: DbRole) => Promise<T>,
  options?: { allowFailover?: boolean; skipRecoveryCheck?: boolean }
): Promise<DualDbExecutionResult<T>> {
  return getDualDbManager().execute(opName, fn, options);
}

/**
 * Ensures all 7 ORM + sync tables exist on the active primary database
 * (strictly additive `CREATE TABLE IF NOT EXISTS`, runs at most once per process).
 */
export async function ensureAllTablesOnPrimary(): Promise<{
  ensured: boolean;
  provider: string;
  tables: string[];
}> {
  const cfg = resolveDualDbConfig();
  const pool = getPrimaryPool();
  if (!pool) {
    return { ensured: false, provider: cfg.primaryProvider, tables: [] };
  }
  await runInitOnceOn('primary', pool, 'all_orm_tables', async (db) => {
    await ensureAllOrmTablesOn(db, { applyRls: true });
  });
  return {
    ensured: true,
    provider: cfg.primaryProvider,
    tables: [...ORM_DATA_TABLES, ...SYNC_METADATA_TABLES],
  };
}

/**
 * Runs an idempotent schema initialization callback at most once per (role, key) per process
 * (re-runs only if the initialization threw before completing).
 */
export function runInitOnceOn(
  role: DbRole,
  pool: DbClientLike,
  key: string,
  fn: (db: DbClientLike) => Promise<void>
): Promise<void> {
  const mapKey = `${role}:${key}`;
  const existing = initPromises.get(mapKey);
  if (existing) return existing;

  const p = fn(pool).catch((err) => {
    initPromises.delete(mapKey);
    throw err;
  });
  initPromises.set(mapKey, p);
  return p;
}

/**
 * Legacy helper: runs an idempotent schema init once on the primary pool.
 */
export function runInitOnce(key: string, fn: (pool: pg.Pool) => Promise<void>): Promise<void> {
  const pool = getPrimaryPool();
  if (!pool) return Promise.resolve();
  return runInitOnceOn('primary', pool, key, (db) => fn(db as pg.Pool));
}

/**
 * Applies Row Level Security statements at most once per (role, table) per process.
 * Best-effort: never throws so an under-privileged role cannot take the app offline.
 */
export async function ensureRlsOnceOn(
  role: DbRole,
  pool: DbClientLike,
  tables: readonly RlsTableName[]
): Promise<void> {
  let applied = rlsAppliedTables.get(role);
  if (!applied) {
    applied = new Set<string>();
    rlsAppliedTables.set(role, applied);
  }
  const pending = tables.filter((t) => !applied!.has(t));
  if (pending.length === 0) return;

  const waitPromises: Promise<void>[] = [];
  const toRun: RlsTableName[] = [];

  for (const t of pending) {
    const inflightKey = `${role}:${t}`;
    const inflight = rlsInflightTables.get(inflightKey);
    if (inflight) {
      waitPromises.push(inflight);
    } else {
      toRun.push(t);
    }
  }

  if (toRun.length > 0) {
    const batchPromise = applyRowLevelSecurityForTables((sql) => pool.query(sql), toRun)
      .then(() => {
        for (const t of toRun) {
          applied!.add(t);
          rlsInflightTables.delete(`${role}:${t}`);
        }
      })
      .catch(() => {
        for (const t of toRun) {
          rlsInflightTables.delete(`${role}:${t}`);
        }
      });

    for (const t of toRun) {
      rlsInflightTables.set(`${role}:${t}`, batchPromise);
    }
    waitPromises.push(batchPromise);
  }

  await Promise.all(waitPromises);
}

/**
 * Legacy helper: applies RLS statements once per table on the primary pool.
 */
export async function ensureRlsOnce(tables: readonly RlsTableName[]): Promise<void> {
  const pool = getPrimaryPool();
  if (!pool) return;
  return ensureRlsOnceOn('primary', pool, tables);
}

