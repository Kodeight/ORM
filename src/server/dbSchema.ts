/**
 * @file dbSchema.ts
 * Idempotent, non-destructive PostgreSQL schema definitions for all existing
 * ORM tables plus durable dual-database sync/state coordination tables.
 *
 * Strictly additive: NEVER drops, truncates, or recreates any table.
 */

import { applyRowLevelSecurityForTables, type RlsTableName } from './rls.ts';

if (typeof window !== 'undefined') {
  throw new Error('FATAL: src/server/dbSchema.ts is server-only and must never be loaded in browser bundles.');
}

export interface DbQueryResult<T = any> {
  rows: T[];
  rowCount?: number | null;
}

export interface DbClientLike {
  query<T = any>(text: string, values?: unknown[]): Promise<DbQueryResult<T>>;
}

export const ORM_DATA_TABLES = [
  'users',
  'admin_credentials',
  'user_sessions',
  'app_data',
  'agent_chat_history',
] as const;

export type OrmDataTableName = (typeof ORM_DATA_TABLES)[number];

export const SYNC_METADATA_TABLES = ['db_sync_outbox', 'db_sync_state'] as const;

export const CURRENT_SCHEMA_VERSION = '2026-12-dual-db-v1';

export async function ensureAppDataTableOn(db: DbClientLike): Promise<void> {
  await db.query(`
    CREATE TABLE IF NOT EXISTS app_data (
      id VARCHAR(50) PRIMARY KEY,
      payload TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
}

export async function ensureAuthTablesOn(db: DbClientLike): Promise<void> {
  await db.query(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT UNIQUE,
      email TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      salt TEXT,
      role TEXT NOT NULL DEFAULT 'Administrateur',
      status TEXT NOT NULL DEFAULT 'active',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS user_sessions (
      token TEXT PRIMARY KEY,
      session_id TEXT,
      refresh_token TEXT,
      refresh_expires_at BIGINT,
      revoked BOOLEAN NOT NULL DEFAULT FALSE,
      user_id TEXT NOT NULL,
      email TEXT NOT NULL,
      name TEXT NOT NULL,
      role TEXT NOT NULL,
      expires_at BIGINT NOT NULL,
      created_at BIGINT NOT NULL
    );
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS admin_credentials (
      id SERIAL PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      salt TEXT NOT NULL,
      hash TEXT NOT NULL,
      provisioned_at TEXT NOT NULL
    );
  `);

  // Idempotent additive migrations & query indexes (safe to re-run on cold start).
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_url TEXT`).catch(() => {});
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active'`).catch(() => {});
  await db.query(`ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS session_id TEXT`).catch(() => {});
  await db.query(`ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS refresh_token TEXT`).catch(() => {});
  await db.query(`ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS refresh_expires_at BIGINT`).catch(() => {});
  await db.query(`ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS revoked BOOLEAN NOT NULL DEFAULT FALSE`).catch(() => {});
  await db.query(`CREATE INDEX IF NOT EXISTS idx_user_sessions_refresh_token ON user_sessions (refresh_token)`).catch(() => {});
  await db.query(`CREATE INDEX IF NOT EXISTS idx_user_sessions_session_id ON user_sessions (session_id)`).catch(() => {});
}

export async function ensureAgentChatTableOn(db: DbClientLike): Promise<void> {
  await db.query(`
    CREATE TABLE IF NOT EXISTS agent_chat_history (
      user_email VARCHAR(255) PRIMARY KEY,
      payload TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
}

export async function ensureSyncTablesOn(db: DbClientLike): Promise<void> {
  await db.query(`
    CREATE TABLE IF NOT EXISTS db_sync_outbox (
      op_key VARCHAR(255) PRIMARY KEY,
      direction VARCHAR(32) NOT NULL,
      table_name VARCHAR(64) NOT NULL,
      record_key VARCHAR(512) NOT NULL,
      operation VARCHAR(16) NOT NULL,
      payload_json TEXT NOT NULL,
      updated_at_ts BIGINT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      status VARCHAR(16) NOT NULL DEFAULT 'pending',
      last_error TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      synced_at TIMESTAMPTZ
    );
  `);

  await db.query(
    `CREATE INDEX IF NOT EXISTS idx_db_sync_outbox_dir_status ON db_sync_outbox (direction, status, created_at)`
  ).catch(() => {});

  await db.query(`
    CREATE TABLE IF NOT EXISTS db_sync_state (
      key VARCHAR(100) PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
}

export async function ensureAllOrmTablesOn(
  db: DbClientLike,
  options?: { applyRls?: boolean }
): Promise<void> {
  await ensureAuthTablesOn(db);
  await ensureAppDataTableOn(db);
  await ensureAgentChatTableOn(db);
  await ensureSyncTablesOn(db);

  if (options?.applyRls !== false) {
    const tables: readonly RlsTableName[] = [
      'app_data',
      'users',
      'user_sessions',
      'admin_credentials',
      'agent_chat_history',
      'db_sync_outbox',
      'db_sync_state',
    ];
    await applyRowLevelSecurityForTables((sql) => db.query(sql), tables).catch(() => {});
  }
}
