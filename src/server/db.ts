/**
 * @file db.ts
 * Server-only shared PostgreSQL (Neon) connection pool & one-time bootstrap helper.
 * Eliminates fragmented per-module pg.Pool instances and redundant DDL/RLS round trips.
 */

import pg from 'pg';
import { applyRowLevelSecurityForTables, type RlsTableName } from './rls.ts';

if (typeof window !== 'undefined') {
  throw new Error('FATAL: src/server/db.ts is server-only and must never be loaded in browser bundles.');
}

let sharedPool: pg.Pool | null = null;
let initializedUrl = '';

const initPromises = new Map<string, Promise<void>>();
const rlsAppliedTables = new Set<string>();
const rlsInflightTables = new Map<string, Promise<void>>();

export function getDatabaseUrl(): string {
  return (process.env.DATABASE_URL || '').trim().replace(/^["'](.+)["']$/, '$1');
}

export function getPgPool(): pg.Pool | null {
  const url = getDatabaseUrl();
  if (!url) return null;

  if (sharedPool && initializedUrl === url) {
    return sharedPool;
  }

  try {
    const maxPool = Math.min(Math.max(parseInt(process.env.PG_POOL_MAX || '8', 10) || 8, 2), 20);
    sharedPool = new pg.Pool({
      connectionString: url,
      ssl: url.includes('localhost') ? false : { rejectUnauthorized: false },
      max: maxPool,
      idleTimeoutMillis: 20_000,
      connectionTimeoutMillis: 10_000,
    });
    initializedUrl = url;
    sharedPool.on('error', (err) => {
      console.error('[db] Unexpected error on idle PostgreSQL client:', err);
    });
    return sharedPool;
  } catch (err) {
    console.error('[db] Failed to initialize shared PostgreSQL pool:', err);
    return null;
  }
}

/**
 * Runs an idempotent schema initialization callback at most once per key per process
 * (re-runs only if the initialization threw before completing).
 */
export function runInitOnce(key: string, fn: (pool: pg.Pool) => Promise<void>): Promise<void> {
  const pool = getPgPool();
  if (!pool) return Promise.resolve();

  const existing = initPromises.get(key);
  if (existing) return existing;

  const p = fn(pool).catch((err) => {
    initPromises.delete(key);
    throw err;
  });
  initPromises.set(key, p);
  return p;
}

/**
 * Applies Row Level Security statements at most once per table per process.
 * Best-effort: never throws so an under-privileged role cannot take the app offline.
 */
export async function ensureRlsOnce(tables: readonly RlsTableName[]): Promise<void> {
  const pool = getPgPool();
  if (!pool) return;

  const pending = tables.filter((t) => !rlsAppliedTables.has(t));
  if (pending.length === 0) return;

  const waitPromises: Promise<void>[] = [];
  const toRun: RlsTableName[] = [];

  for (const t of pending) {
    const inflight = rlsInflightTables.get(t);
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
          rlsAppliedTables.add(t);
          rlsInflightTables.delete(t);
        }
      })
      .catch(() => {
        for (const t of toRun) {
          rlsInflightTables.delete(t);
        }
      });

    for (const t of toRun) {
      rlsInflightTables.set(t, batchPromise);
    }
    waitPromises.push(batchPromise);
  }

  await Promise.all(waitPromises);
}
