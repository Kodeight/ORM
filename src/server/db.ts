/**
 * @file db.ts
 * Server-only shared PostgreSQL pool manager for the dual-database architecture:
 * - PRIMARY:   Neon PostgreSQL (DATABASE_URL — unchanged)
 * - SECONDARY: Prisma Postgres (automatic fallback when verified ready)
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
import type { DbClientLike } from './dbSchema.ts';

if (typeof window !== 'undefined') {
  throw new Error('FATAL: src/server/db.ts is server-only and must never be loaded in browser bundles.');
}

let primaryPool: pg.Pool | null = null;
let primaryInitializedUrl = '';

let fallbackPool: pg.Pool | null = null;
let fallbackInitializedUrl = '';

const initPromises = new Map<string, Promise<void>>();
const rlsAppliedTables = new Map<string, Set<string>>();
const rlsInflightTables = new Map<string, Promise<void>>();

let dualManager: DualDatabaseManager | null = null;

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
  if (primaryPool && primaryInitializedUrl === cfg.primaryUrl) {
    return primaryPool;
  }
  primaryPool = createPgPool(cfg.primaryUrl, 'primary', cfg.maxPool);
  primaryInitializedUrl = cfg.primaryUrl;
  return primaryPool;
}

export function getFallbackPool(): pg.Pool | null {
  const cfg = resolveDualDbConfig();
  if (!cfg.secondaryUrl) return null;
  if (fallbackPool && fallbackInitializedUrl === cfg.secondaryUrl) {
    return fallbackPool;
  }
  fallbackPool = createPgPool(cfg.secondaryUrl, 'secondary', cfg.maxPool);
  fallbackInitializedUrl = cfg.secondaryUrl;
  return fallbackPool;
}

/**
 * Returns the shared singleton DualDatabaseManager wired with real pg pools
 * and automatic verified recovery back to Neon primary.
 */
export function getDualDbManager(): DualDatabaseManager {
  if (!dualManager) {
    const cfg = resolveDualDbConfig();
    dualManager = new DualDatabaseManager({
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
  return dualManager;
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
 * Backward-compatible helper returning the active pool (primary Neon when healthy).
 */
export function getPgPool(): pg.Pool | null {
  return getPrimaryPool();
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

