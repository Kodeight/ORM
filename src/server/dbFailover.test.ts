/**
 * @file dbFailover.test.ts
 * Comprehensive dual-database failover, replication, recovery, and security test suite.
 * Uses an in-memory PostgreSQL simulator for all 7 tables (zero network, zero live DBs).
 *
 * Covers ALL 9 scenarios (A–I) plus config collision/Accelerate guards,
 * outage vs SQL error classification, and admin endpoint auth/secret safety.
 */

import http from 'http';
import express from 'express';
import {
  classifyDbError,
  DatabaseUnavailableError,
  DB_ROUTE_MAPPING,
  getSanitizedDbConfigDiagnostics,
  getSslMode,
  isQuotaError,
  resolveDualDbConfig,
  sanitizeDbErrorMessage,
} from './dbConfig.ts';
import {
  DualDatabaseManager,
  isOutageError,
} from './dbFailover.ts';
import { verifyPassword, hashPassword, generateSalt } from './auth.ts';
import { createAIRouter } from './aiRoutes.ts';
import { ApiClient } from '../services/apiClient.ts';
import bcrypt from 'bcryptjs';
import {
  buildOutboxOpKey,
  drainOutbox,
  getPendingSyncCounts,
  recordMutationAndSync,
  replicatePrimaryToSecondary,
  runRecoveryToPrimary,
} from './dbReplication.ts';
import { createDbStatusRouter } from './dbStatusRoutes.ts';
import type { DbClientLike, DbQueryResult } from './dbSchema.ts';

export interface DbFailoverTestSummary {
  passed: number;
  failed: number;
  logs: string[];
}

interface FakeTableState {
  app_data: Map<string, any>;
  users: Map<string, any>;
  user_sessions: Map<string, any>;
  admin_credentials: Map<string, any>;
  agent_chat_history: Map<string, any>;
  db_sync_outbox: Map<string, any>;
  db_sync_state: Map<string, any>;
  adminCredSeq: number;
}

class FakePgPool implements DbClientLike {
  public readonly state: FakeTableState;
  public offlineError: Error | null = null;
  public failOutboxWriteError: Error | null = null;
  public failTableReadError: { table: string; error: Error } | null = null;
  public queryCount = 0;

  constructor(existingState?: FakeTableState) {
    this.state = existingState || {
      app_data: new Map(),
      users: new Map(),
      user_sessions: new Map(),
      admin_credentials: new Map(),
      agent_chat_history: new Map(),
      db_sync_outbox: new Map(),
      db_sync_state: new Map(),
      adminCredSeq: 1,
    };
  }

  public async query<T = any>(text: string, values: unknown[] = []): Promise<DbQueryResult<T>> {
    this.queryCount += 1;
    if (this.offlineError) {
      throw this.offlineError;
    }

    const sql = text.replace(/\s+/g, ' ').trim();
    const upper = sql.toUpperCase();

    // No-op DDL & RLS & setval
    if (
      upper.startsWith('CREATE TABLE') ||
      upper.startsWith('CREATE INDEX') ||
      upper.startsWith('ALTER TABLE') ||
      upper.startsWith('DO $$') ||
      upper.startsWith('REVOKE ') ||
      upper.startsWith('SELECT SETVAL(')
    ) {
      return { rows: [], rowCount: 0 };
    }

    if (upper === 'SELECT 1 AS OK' || upper === 'SELECT 1') {
      return { rows: [{ ok: 1 } as unknown as T], rowCount: 1 };
    }

    // COUNT(*) and EXISTS probes
    if (upper.startsWith('SELECT EXISTS (SELECT 1 FROM APP_DATA')) {
      return { rows: [{ present: this.state.app_data.has('main') } as unknown as T], rowCount: 1 };
    }
    if (upper.startsWith('SELECT EXISTS (SELECT 1 FROM USERS')) {
      return { rows: [{ present: this.state.users.size > 0 } as unknown as T], rowCount: 1 };
    }
    if (upper.startsWith('SELECT COUNT(*)::TEXT AS C FROM APP_DATA')) {
      return { rows: [{ c: String(this.state.app_data.size) } as unknown as T], rowCount: 1 };
    }
    if (upper.startsWith('SELECT COUNT(*)::TEXT AS C FROM USERS')) {
      return { rows: [{ c: String(this.state.users.size) } as unknown as T], rowCount: 1 };
    }
    if (upper.includes('FROM DB_SYNC_OUTBOX') && upper.includes('GROUP BY STATUS')) {
      const dir = upper.includes("'PRIMARY_TO_SECONDARY'") ? 'primary_to_secondary' : 'secondary_to_primary';
      let pending = 0;
      let failed = 0;
      for (const r of this.state.db_sync_outbox.values()) {
        if (r.direction === dir && r.status === 'pending') pending += 1;
        if (r.direction === dir && r.status === 'failed') failed += 1;
      }
      const rows: any[] = [];
      if (pending > 0) rows.push({ status: 'pending', c: String(pending) });
      if (failed > 0) rows.push({ status: 'failed', c: String(failed) });
      return { rows, rowCount: rows.length };
    }
    if (upper.includes('COUNT(*)::TEXT AS C FROM DB_SYNC_OUTBOX')) {
      const dir = String(values[0]);
      let c = 0;
      for (const r of this.state.db_sync_outbox.values()) {
        if (r.direction === dir && (r.status === 'pending' || r.status === 'failed')) c += 1;
      }
      return { rows: [{ c: String(c) } as unknown as T], rowCount: 1 };
    }

    // db_sync_state
    if (upper.startsWith('SELECT VALUE_JSON FROM DB_SYNC_STATE')) {
      const row = this.state.db_sync_state.get(String(values[0]));
      return { rows: row ? ([{ value_json: row.value_json }] as unknown as T[]) : [], rowCount: row ? 1 : 0 };
    }
    if (upper.startsWith('INSERT INTO DB_SYNC_STATE')) {
      const key = String(values[0]);
      this.state.db_sync_state.set(key, { key, value_json: String(values[1]), updated_at: new Date().toISOString() });
      return { rows: [], rowCount: 1 };
    }

    // db_sync_outbox
    if (upper.startsWith('INSERT INTO DB_SYNC_OUTBOX')) {
      if (this.failOutboxWriteError) throw this.failOutboxWriteError;
      const opKey = String(values[0]);
      if (!this.state.db_sync_outbox.has(opKey)) {
        this.state.db_sync_outbox.set(opKey, {
          op_key: opKey,
          direction: String(values[1]),
          table_name: String(values[2]),
          record_key: String(values[3]),
          operation: String(values[4]),
          payload_json: String(values[5]),
          updated_at_ts: Number(values[6]),
          attempts: 0,
          status: 'pending',
          last_error: null,
          created_at: new Date().toISOString(),
          synced_at: null,
        });
      }
      return { rows: [], rowCount: 1 };
    }
    if (upper.includes('FROM DB_SYNC_OUTBOX') && upper.includes('ORDER BY UPDATED_AT_TS ASC')) {
      const dir = String(values[0]);
      const limit = Number(values[1] || 200);
      const rows = [...this.state.db_sync_outbox.values()]
        .filter((r) => r.direction === dir && (r.status === 'pending' || r.status === 'failed'))
        .sort((a, b) => a.updated_at_ts - b.updated_at_ts)
        .slice(0, limit);
      return { rows: rows as unknown as T[], rowCount: rows.length };
    }
    if (upper.startsWith('UPDATE DB_SYNC_OUTBOX SET STATUS =')) {
      const opKey = String(values[0]);
      const row = this.state.db_sync_outbox.get(opKey);
      if (row) {
        row.attempts += 1;
        if (upper.includes("STATUS = 'SYNCED'")) {
          row.status = 'synced';
          row.synced_at = new Date().toISOString();
          row.last_error = null;
        } else if (upper.includes("STATUS = 'CONFLICT'")) {
          row.status = 'conflict';
          row.synced_at = new Date().toISOString();
          row.last_error = String(values[1] ?? '');
        } else if (upper.includes("STATUS = 'FAILED'")) {
          row.status = 'failed';
          row.last_error = String(values[1] ?? '');
        } else {
          row.status = 'pending';
          row.last_error = String(values[1] ?? '');
        }
      }
      return { rows: [], rowCount: row ? 1 : 0 };
    }

    // app_data
    if (this.failTableReadError?.table === 'app_data' && upper.includes('FROM APP_DATA')) {
      throw this.failTableReadError.error;
    }
    if (upper.startsWith('SELECT ID, PAYLOAD, UPDATED_AT FROM APP_DATA')) {
      const rows = [...this.state.app_data.values()].sort((a, b) => a.id.localeCompare(b.id));
      return { rows: rows as unknown as T[], rowCount: rows.length };
    }
    if (upper.startsWith('SELECT UPDATED_AT FROM APP_DATA WHERE ID =')) {
      const id = upper.includes("'MAIN'") ? 'main' : String(values[0]);
      const r = this.state.app_data.get(id);
      return { rows: r ? ([{ updated_at: r.updated_at }] as unknown as T[]) : [], rowCount: r ? 1 : 0 };
    }
    if (upper.startsWith('SELECT PAYLOAD, UPDATED_AT FROM APP_DATA WHERE ID =')) {
      const id = upper.includes("'MAIN'") ? 'main' : String(values[0]);
      const r = this.state.app_data.get(id);
      return { rows: r ? ([{ payload: r.payload, updated_at: r.updated_at }] as unknown as T[]) : [], rowCount: r ? 1 : 0 };
    }
    if (upper.startsWith('INSERT INTO APP_DATA')) {
      if (this.failTableReadError?.table === 'app_data_write') throw this.failTableReadError.error;
      const [id, payload, updated_at] = values;
      this.state.app_data.set(String(id), { id: String(id), payload: String(payload), updated_at: String(updated_at) });
      return { rows: [], rowCount: 1 };
    }
    if (upper.startsWith('DELETE FROM APP_DATA')) {
      this.state.app_data.delete(String(values[0]));
      return { rows: [], rowCount: 1 };
    }

    // agent_chat_history
    if (upper.startsWith('SELECT USER_EMAIL, PAYLOAD, UPDATED_AT FROM AGENT_CHAT_HISTORY')) {
      const rows = [...this.state.agent_chat_history.values()].sort((a, b) => a.user_email.localeCompare(b.user_email));
      return { rows: rows as unknown as T[], rowCount: rows.length };
    }
    if (upper.startsWith('SELECT UPDATED_AT FROM AGENT_CHAT_HISTORY WHERE USER_EMAIL = $1')) {
      const r = this.state.agent_chat_history.get(String(values[0]));
      return { rows: r ? ([{ updated_at: r.updated_at }] as unknown as T[]) : [], rowCount: r ? 1 : 0 };
    }
    if (upper.startsWith('INSERT INTO AGENT_CHAT_HISTORY')) {
      const [user_email, payload, updated_at] = values;
      this.state.agent_chat_history.set(String(user_email), {
        user_email: String(user_email),
        payload: String(payload),
        updated_at: String(updated_at),
      });
      return { rows: [], rowCount: 1 };
    }
    if (upper.startsWith('DELETE FROM AGENT_CHAT_HISTORY')) {
      this.state.agent_chat_history.delete(String(values[0]));
      return { rows: [], rowCount: 1 };
    }

    // users
    if (upper.includes('FROM USERS') && upper.includes('ORDER BY ID ASC')) {
      const rows = [...this.state.users.values()].sort((a, b) => a.id.localeCompare(b.id));
      return { rows: rows as unknown as T[], rowCount: rows.length };
    }
    if (upper.startsWith('SELECT UPDATED_AT FROM USERS WHERE LOWER(EMAIL) = LOWER($1)')) {
      const email = String(values[0] || '').toLowerCase();
      const id = String(values[1] || '');
      const found = [...this.state.users.values()].find((u) => u.email.toLowerCase() === email || u.id === id);
      return { rows: found ? ([{ updated_at: found.updated_at }] as unknown as T[]) : [], rowCount: found ? 1 : 0 };
    }
    if (upper.startsWith('SELECT UPDATED_AT FROM USERS WHERE ID = $1')) {
      const found = [...this.state.users.values()].find((u) => u.id === String(values[0]));
      return { rows: found ? ([{ updated_at: found.updated_at }] as unknown as T[]) : [], rowCount: found ? 1 : 0 };
    }
    if (upper.startsWith('INSERT INTO USERS')) {
      const [id, username, email, name, password_hash, salt, role, status, avatar_url, created_at, updated_at] = values;
      const key = String(email).toLowerCase();
      const prev = this.state.users.get(key);
      this.state.users.set(key, {
        id: prev ? prev.id : String(id),
        username: username ?? null,
        email: String(email),
        name: String(name),
        password_hash: String(password_hash),
        salt: salt ?? null,
        role: String(role || 'Administrateur'),
        status: String(status || 'active'),
        avatar_url: avatar_url ?? prev?.avatar_url ?? null,
        created_at: String(created_at),
        updated_at: String(updated_at),
      });
      return { rows: [], rowCount: 1 };
    }
    if (upper.startsWith('DELETE FROM USERS')) {
      for (const [k, u] of this.state.users.entries()) {
        if (u.id === String(values[0])) this.state.users.delete(k);
      }
      return { rows: [], rowCount: 1 };
    }

    // admin_credentials
    if (upper.includes('FROM ADMIN_CREDENTIALS') && upper.includes('ORDER BY ID ASC')) {
      const rows = [...this.state.admin_credentials.values()].sort((a, b) => a.id - b.id);
      return { rows: rows as unknown as T[], rowCount: rows.length };
    }
    if (upper.startsWith('SELECT PROVISIONED_AT FROM ADMIN_CREDENTIALS')) {
      const r = this.state.admin_credentials.get(String(values[0] || '').toLowerCase());
      return { rows: r ? ([{ provisioned_at: r.provisioned_at }] as unknown as T[]) : [], rowCount: r ? 1 : 0 };
    }
    if (upper.startsWith('INSERT INTO ADMIN_CREDENTIALS (ID,')) {
      const [id, email, name, salt, hash, provisioned_at] = values;
      const numId = Number(id);
      if (numId >= this.state.adminCredSeq) this.state.adminCredSeq = numId + 1;
      this.state.admin_credentials.set(String(email).toLowerCase(), {
        id: numId,
        email: String(email),
        name: String(name),
        salt: String(salt),
        hash: String(hash),
        provisioned_at: String(provisioned_at),
      });
      return { rows: [], rowCount: 1 };
    }
    if (upper.startsWith('INSERT INTO ADMIN_CREDENTIALS (EMAIL,')) {
      const [email, name, salt, hash, provisioned_at] = values;
      const key = String(email).toLowerCase();
      const prev = this.state.admin_credentials.get(key);
      this.state.admin_credentials.set(key, {
        id: prev ? prev.id : this.state.adminCredSeq++,
        email: String(email),
        name: String(name),
        salt: String(salt),
        hash: String(hash),
        provisioned_at: String(provisioned_at),
      });
      return { rows: [], rowCount: 1 };
    }

    // user_sessions
    if (upper.includes('FROM USER_SESSIONS') && upper.includes('ORDER BY TOKEN ASC')) {
      const rows = [...this.state.user_sessions.values()].sort((a, b) => a.token.localeCompare(b.token));
      return { rows: rows as unknown as T[], rowCount: rows.length };
    }
    if (upper.startsWith('INSERT INTO USER_SESSIONS')) {
      const [
        token,
        session_id,
        refresh_token,
        refresh_expires_at,
        revoked,
        user_id,
        email,
        name,
        role,
        expires_at,
        created_at,
      ] = values;
      const prev = this.state.user_sessions.get(String(token));
      this.state.user_sessions.set(String(token), {
        token: String(token),
        session_id: session_id ?? null,
        refresh_token: refresh_token ?? null,
        refresh_expires_at: refresh_expires_at ?? null,
        revoked: Boolean(prev?.revoked || revoked),
        user_id: String(user_id),
        email: String(email),
        name: String(name),
        role: String(role),
        expires_at: Number(expires_at),
        created_at: Number(created_at),
      });
      return { rows: [], rowCount: 1 };
    }
    if (upper.startsWith('UPDATE USER_SESSIONS SET REVOKED = TRUE')) {
      const [tokA, tokB, sid] = values;
      for (const s of this.state.user_sessions.values()) {
        if (
          (tokA && (s.token === tokA || s.refresh_token === tokA)) ||
          (tokB && (s.token === tokB || s.refresh_token === tokB)) ||
          (sid && s.session_id === sid)
        ) {
          s.revoked = true;
        }
      }
      return { rows: [], rowCount: 1 };
    }

    throw new Error(`FakePgPool: unhandled SQL: ${sql}`);
  }
}

async function seedPrimarySampleData(pool: FakePgPool): Promise<void> {
  pool.state.users.set('admin@odak.test', {
    id: 'usr-admin-1',
    username: 'admin',
    email: 'admin@odak.test',
    name: 'ODAK Admin',
    password_hash: 'hash-scrypt-123',
    salt: 'salt-123',
    role: 'Administrateur',
    status: 'active',
    avatar_url: null,
    created_at: '2026-09-01T08:00:00.000Z',
    updated_at: '2026-09-01T08:00:00.000Z',
  });
  pool.state.admin_credentials.set('admin@odak.test', {
    id: 42,
    email: 'admin@odak.test',
    name: 'ODAK Admin',
    salt: 'salt-123',
    hash: 'hash-scrypt-123',
    provisioned_at: '2026-09-01T08:00:00.000Z',
  });
  pool.state.user_sessions.set('tok-1', {
    token: 'tok-1',
    session_id: 'sid-1',
    refresh_token: 'ref-1',
    refresh_expires_at: 1893456000000,
    revoked: false,
    user_id: 'usr-admin-1',
    email: 'admin@odak.test',
    name: 'ODAK Admin',
    role: 'Administrateur',
    expires_at: 1800000000000,
    created_at: 1700000000000,
  });
  pool.state.app_data.set('main', {
    id: 'main',
    payload: JSON.stringify({
      activeSessionId: 'sess-sept-2026',
      schoolSessions: [{ id: 'sess-sept-2026', name: 'Sept 2026' }],
      requests: [{ id: 'REQ-001', studentName: 'Ali', lesson: 7 }],
      updatedAt: '2026-10-01T10:00:00.000Z',
    }),
    updated_at: '2026-10-01T10:00:00.000Z',
  });
  pool.state.agent_chat_history.set('admin@odak.test', {
    user_email: 'admin@odak.test',
    payload: JSON.stringify({ conversations: [{ id: 'c1', title: 'Test' }], updatedAt: '2026-10-01T09:00:00.000Z' }),
    updated_at: '2026-10-01T09:00:00.000Z',
  });
}

function makeManager(
  primary: FakePgPool | null,
  secondary: FakePgPool | null,
  nowRef: { ms: number } = { ms: 1_760_000_000_000 }
): DualDatabaseManager {
  const mgr = new DualDatabaseManager({
    getPrimaryPool: () => primary,
    getSecondaryPool: () => secondary,
    failoverEnabled: true,
    healthTimeoutMs: 500,
    healthCacheTtlMs: 10_000,
    circuitCooldownMs: 30_000,
    outageRetryCount: 1,
    now: () => nowRef.ms,
    onRecoveryCheck: (m) => runRecoveryToPrimary(m),
    getConfigDiagnostics: () => ({
      primaryConfigured: Boolean(primary),
      primarySourceVar: primary ? 'DATABASE_URL' : null,
      primarySslMode: primary ? 'require' : 'none',
      secondaryConfigured: Boolean(secondary),
      secondarySourceVar: secondary ? 'FALLBACK_DATABASE_URL' : null,
      secondarySslMode: secondary ? 'require' : 'none',
      secondaryDirectConfigured: Boolean(secondary),
      secondaryProtocol: secondary ? 'postgres' : 'none',
      secondaryIssueCode: secondary ? null : 'SECONDARY_NOT_CONFIGURED',
      failoverEnabled: true,
      healthTimeoutMs: 500,
      healthCacheTtlMs: 10_000,
      circuitCooldownMs: 30_000,
      quotaCooldownMs: 600_000,
    }),
  });
  return mgr;
}

export async function runDbFailoverTests(): Promise<DbFailoverTestSummary> {
  const logs: string[] = [];
  let passed = 0;
  let failed = 0;

  const check = (name: string, cond: boolean, detail = '') => {
    if (cond) {
      passed += 1;
      logs.push(`PASS: ${name}`);
    } else {
      failed += 1;
      logs.push(`FAIL: ${name}${detail ? ` — ${detail}` : ''}`);
    }
  };

  // --- Config & security guards ---
  {
    const cfgCollision = resolveDualDbConfig({
      DATABASE_URL: 'postgresql://user:pass@ep-cool-123-pooler.us-east-1.aws.neon.tech/neondb?sslmode=require',
      POSTGRES_URL: 'postgresql://user:pass@ep-cool-123.us-east-1.aws.neon.tech/neondb?sslmode=require',
    } as NodeJS.ProcessEnv);
    check(
      'Config detects Neon pooled/direct collision with primary DATABASE_URL',
      !cfgCollision.secondaryUrl && cfgCollision.secondaryIssueCode === 'SECONDARY_COLLIDES_WITH_PRIMARY'
    );

    const cfgAccelerate = resolveDualDbConfig({
      DATABASE_URL: 'postgresql://u:p@neon-host.example/neondb',
      PRISMA_DATABASE_URL: 'prisma+postgres://accelerate.prisma-data.net/?api_key=secret123',
    } as NodeJS.ProcessEnv);
    check(
      'Config rejects prisma+postgres:// Accelerate URL cleanly for raw pg',
      !cfgAccelerate.secondaryUrl && cfgAccelerate.secondaryIssueCode === 'SECONDARY_INCOMPATIBLE_PROTOCOL'
    );

    const cfgMixed = resolveDualDbConfig({
      DATABASE_URL: 'postgresql://u:p@neon-host.example/neondb',
      PRISMA_DATABASE_URL: 'prisma+postgres://accelerate.prisma-data.net/?api_key=secret123',
      FALLBACK_DATABASE_URL: 'postgresql://u2:p2@prisma-pg-host.example/orm_fallback',
    } as NodeJS.ProcessEnv);
    check(
      'Config selects valid FALLBACK_DATABASE_URL without touching DATABASE_URL',
      cfgMixed.primarySourceVar === 'DATABASE_URL' &&
        cfgMixed.secondarySourceVar === 'FALLBACK_DATABASE_URL' &&
        cfgMixed.secondaryProtocol === 'postgres' &&
        cfgMixed.secondaryIssueCode === null
    );

    const diag = getSanitizedDbConfigDiagnostics({
      DATABASE_URL: 'postgresql://admin:supersecret@neon.example/db',
      FALLBACK_DATABASE_URL: 'postgresql://fb:othersecret@prisma.example/db',
    } as NodeJS.ProcessEnv);
    check(
      'Sanitized diagnostics expose zero credentials or URLs',
      !/supersecret|othersecret|neon\.example|prisma\.example|postgresql:/i.test(JSON.stringify(diag))
    );

    const sanitizedErr = sanitizeDbErrorMessage(
      new Error('Failed connecting to postgresql://alice:MyPass99@db.example.com:5432/prod password=abc')
    );
    check(
      'Error sanitizer redacts connection URLs and passwords',
      !sanitizedErr.includes('MyPass99') && !sanitizedErr.includes('db.example.com') && sanitizedErr.includes('[REDACTED_DB_URL]')
    );
  }

  // --- Error classification ---
  {
    check('ECONNREFUSED classified as outage', isOutageError(Object.assign(new Error('connect failed'), { code: 'ECONNREFUSED' })));
    check('Neon suspended/quota classified as outage', isOutageError(new Error('Your project has exceeded the data transfer quota')));
    check('57P03 cannot connect classified as outage', isOutageError(Object.assign(new Error('starting up'), { code: '57P03' })));
    check('SQL syntax 42601 NOT classified as outage', !isOutageError(Object.assign(new Error('syntax error'), { code: '42601' })));
    check('Unique violation 23505 NOT classified as outage', !isOutageError(Object.assign(new Error('duplicate key'), { code: '23505' })));
    check('Validation error NOT classified as outage', !isOutageError(new Error('REFUSES_SILENT_SESSION_DELETE: sess-1')));
  }

  // --- Scenario H: Initial Replication + Data Integrity + Overwrite Guard ---
  const primaryA = new FakePgPool();
  const secondaryA = new FakePgPool();
  await seedPrimarySampleData(primaryA);
  const nowRef = { ms: 1_760_000_000_000 };
  const mgr = makeManager(primaryA, secondaryA, nowRef);

  const dryReport = await replicatePrimaryToSecondary(mgr, { dryRun: true });
  check(
    'Scenario H (dry-run): inspects primary without mutating secondary',
    dryReport.dryRun && dryReport.sourceCounts.users === 1 && secondaryA.state.users.size === 0
  );

  const repReport = await replicatePrimaryToSecondary(mgr);
  check(
    'Scenario H: initial replication verifies counts & checksums across all 5 tables',
    repReport.verified &&
      repReport.mismatches.length === 0 &&
      repReport.copiedRows === 5 &&
      secondaryA.state.admin_credentials.get('admin@odak.test')?.id === 42 &&
      secondaryA.state.user_sessions.get('tok-1')?.revoked === false &&
      secondaryA.state.app_data.get('main')?.updated_at === '2026-10-01T10:00:00.000Z'
  );

  let overwriteBlocked = false;
  try {
    await replicatePrimaryToSecondary(mgr);
  } catch (err: any) {
    overwriteBlocked = String(err?.message || '').includes('SECONDARY_ALREADY_POPULATED');
  }
  check('Scenario H: blind overwrite of populated secondary refused', overwriteBlocked);

  // --- Scenario A: Neon healthy -> all reads/writes use Neon ---
  const execA = await mgr.execute('read_app', async (pool) => pool.query(`SELECT payload, updated_at FROM app_data WHERE id = 'main'`));
  check('Scenario A: healthy primary serves all operations', execA.role === 'primary' && !execA.failedOver && mgr.getMode() === 'normal');

  // --- Scenario B1: SQL error does NOT trigger failover ---
  let sqlErrThrown = false;
  try {
    await mgr.execute('bad_sql', async () => {
      throw Object.assign(new Error('syntax error at or near FROM'), { code: '42601' });
    });
  } catch (err: any) {
    sqlErrThrown = err.code === '42601';
  }
  check('Scenario B: SQL syntax error never triggers failover', sqlErrThrown && mgr.getMode() === 'normal');

  // --- Scenario B2: Unverified secondary refuses failover ---
  const downPrimary = new FakePgPool();
  downPrimary.offlineError = Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' });
  const unreadySecondary = new FakePgPool();
  const mgrUnready = makeManager(downPrimary, unreadySecondary);
  let unreadyBlocked = false;
  try {
    await mgrUnready.execute('read_main', async (p) => p.query(`SELECT payload, updated_at FROM app_data WHERE id = 'main'`));
  } catch (err: any) {
    unreadyBlocked = err.code === 'ALL_DATABASES_UNAVAILABLE';
  }
  check('Scenario B: unverified secondary is never activated on primary outage', unreadyBlocked && mgrUnready.getMode() === 'normal');

  // --- Scenario B3 + C: Neon unavailable -> failover to verified secondary + durable outbox writes ---
  primaryA.offlineError = Object.assign(new Error('Your project has exceeded the data transfer quota'), { code: '57P03' });
  const failoverRead = await mgr.execute('read_during_outage', async (pool) =>
    pool.query(`SELECT payload, updated_at FROM app_data WHERE id = 'main'`)
  );
  check(
    'Scenario B: primary outage automatically activates verified Prisma Postgres fallback',
    failoverRead.role === 'secondary' && failoverRead.failedOver && mgr.getMode() === 'failover_active'
  );

  const fallbackUpdatedAt = '2026-10-02T12:00:00.000Z';
  const fallbackPayload = JSON.stringify({
    activeSessionId: 'sess-sept-2026',
    schoolSessions: [{ id: 'sess-sept-2026', name: 'Sept 2026' }],
    requests: [
      { id: 'REQ-001', studentName: 'Ali', lesson: 7 },
      { id: 'REQ-002', studentName: 'Sara', lesson: 4 },
    ],
    updatedAt: fallbackUpdatedAt,
  });
  const writeExec = await mgr.execute('write_app', async (pool) =>
    pool.query(`INSERT INTO app_data (id, payload, updated_at) VALUES ($1, $2, $3)`, ['main', fallbackPayload, fallbackUpdatedAt])
  );
  const outboxRes = await recordMutationAndSync(mgr, writeExec.role, {
    tableName: 'app_data',
    recordKey: 'main',
    operation: 'UPSERT',
    payload: { id: 'main', payload: fallbackPayload, updated_at: fallbackUpdatedAt },
    updatedAtTs: Date.parse(fallbackUpdatedAt),
  });
  // Also record a session revocation during failover
  await recordMutationAndSync(mgr, 'secondary', {
    tableName: 'user_sessions',
    recordKey: 'sid-1',
    operation: 'UPSERT',
    payload: { __opMode: 'revoke', token: 'tok-1', refresh_token: 'ref-1', session_id: 'sid-1' },
    updatedAtTs: Date.parse('2026-10-02T12:05:00.000Z'),
  });
  const pendingBeforeRestart = await getPendingSyncCounts(mgr);
  check(
    'Scenario C: fallback writes persist on secondary and queue durably for primary recovery',
    writeExec.role === 'secondary' &&
      !outboxRes.syncedImmediately &&
      pendingBeforeRestart.pendingToPrimary === 2 &&
      secondaryA.state.app_data.get('main')?.updated_at === fallbackUpdatedAt
  );

  // --- Scenario G: Duplicate prevention ---
  const dupKey = buildOutboxOpKey(
    'app_data',
    'main',
    'UPSERT',
    Date.parse(fallbackUpdatedAt),
    JSON.stringify({ id: 'main', payload: fallbackPayload, updated_at: fallbackUpdatedAt })
  );
  await recordMutationAndSync(mgr, 'secondary', {
    tableName: 'app_data',
    recordKey: 'main',
    operation: 'UPSERT',
    payload: { id: 'main', payload: fallbackPayload, updated_at: fallbackUpdatedAt },
    updatedAtTs: Date.parse(fallbackUpdatedAt),
    opKey: dupKey,
  });
  const pendingAfterDup = await getPendingSyncCounts(mgr);
  check('Scenario G: duplicate op_key replay creates zero duplicate outbox rows', pendingAfterDup.pendingToPrimary === 2);

  // --- Scenario D: Restart/redeploy simulation (fresh manager reading durable DB state) ---
  const restartedSecondaryPool = new FakePgPool(secondaryA.state);
  const restartedPrimaryPool = new FakePgPool(primaryA.state);
  const restartedMgr = makeManager(restartedPrimaryPool, restartedSecondaryPool, nowRef);
  const readyAfterRestart = await restartedMgr.isSecondaryReadyForFailover(true);
  const pendingAfterRestart = await getPendingSyncCounts(restartedMgr);
  check(
    'Scenario D: readiness metadata and pending outbox survive process restart',
    readyAfterRestart && pendingAfterRestart.pendingToPrimary === 2
  );

  // --- Scenario F: Sync failure keeps secondary active and preserves pending ops ---
  restartedPrimaryPool.offlineError = null;
  restartedPrimaryPool.failTableReadError = {
    table: 'app_data_write',
    error: new Error('disk full temporary write failure'),
  };
  // Force manager into failover_active to test failed recovery staying on secondary
  restartedPrimaryPool.offlineError = Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' });
  await restartedMgr.execute('trigger_failover', async (p) => p.query(`SELECT 1`));
  restartedPrimaryPool.offlineError = null;
  const failedRecovery = await restartedMgr.tryRecoverToPrimary(true);
  const pendingAfterFail = await getPendingSyncCounts(restartedMgr);
  check(
    'Scenario F: recovery sync failure keeps secondary active and retains failed ops',
    !failedRecovery.recovered &&
      restartedMgr.getMode() === 'failover_active' &&
      restartedMgr.getActiveRole() === 'secondary' &&
      pendingAfterFail.failedToPrimary >= 1
  );

  // --- Scenario E: Neon recovery syncs back with LWW, verifies 0 pending, keeps secondary intact ---
  restartedPrimaryPool.failTableReadError = null;
  const okRecovery = await restartedMgr.tryRecoverToPrimary(true);
  const pendingAfterRec = await getPendingSyncCounts(restartedMgr);
  check(
    'Scenario E: recovery syncs pending writes back to Neon, verifies 0 pending, switches back, preserves secondary',
    okRecovery.recovered &&
      restartedMgr.getMode() === 'normal' &&
      restartedMgr.getActiveRole() === 'primary' &&
      pendingAfterRec.pendingToPrimary === 0 &&
      pendingAfterRec.failedToPrimary === 0 &&
      restartedPrimaryPool.state.app_data.get('main')?.updated_at === fallbackUpdatedAt &&
      restartedPrimaryPool.state.user_sessions.get('tok-1')?.revoked === true &&
      restartedSecondaryPool.state.app_data.get('main')?.updated_at === fallbackUpdatedAt
  );

  // Verify LWW conflict resolution does NOT overwrite a newer primary record
  await recordMutationAndSync(restartedMgr, 'secondary', {
    tableName: 'agent_chat_history',
    recordKey: 'admin@odak.test',
    operation: 'UPSERT',
    payload: { user_email: 'admin@odak.test', payload: '{"old":true}', updated_at: '2026-08-01T00:00:00.000Z' },
    updatedAtTs: Date.parse('2026-08-01T00:00:00.000Z'),
  });
  const lwwDrain = await drainOutbox(restartedMgr, 'secondary_to_primary', { respectLww: true });
  check(
    'Scenario E (LWW): older secondary chat record never overwrites newer primary record',
    lwwDrain.conflicts === 1 &&
      restartedPrimaryPool.state.agent_chat_history.get('admin@odak.test')?.updated_at === '2026-10-01T09:00:00.000Z'
  );

  // --- Scenario I: Both databases unavailable ---
  const deadP = new FakePgPool();
  const deadS = new FakePgPool();
  deadP.offlineError = Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' });
  deadS.offlineError = Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' });
  const bothDownMgr = makeManager(deadP, deadS);
  let bothDownErr = false;
  try {
    await bothDownMgr.execute('write_when_both_down', async (p) => p.query(`SELECT 1`));
  } catch (err: any) {
    bothDownErr = err.code === 'ALL_DATABASES_UNAVAILABLE';
  }
  check('Scenario I: both databases down throws honest ALL_DATABASES_UNAVAILABLE error', bothDownErr);

  // --- Admin route authorization & zero secret leakage ---
  {
    const app = express();
    app.use(express.json());
    const stubAuth: express.RequestHandler = (req, res, next) => {
      const role = req.headers['x-test-role'];
      if (!role) {
        res.status(401).json({ error: 'UNAUTHORIZED' });
        return;
      }
      (req as any).user = { role: String(role), email: 'u@odak.test' };
      next();
    };
    app.use('/api/admin/db', createDbStatusRouter(stubAuth, { manager: restartedMgr }));

    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = (server.address() as { port: number }).port;
    const hit = async (path: string, role?: string) => {
      const headers: Record<string, string> = {};
      if (role) headers['x-test-role'] = role;
      const resp = await fetch(`http://127.0.0.1:${port}${path}`, { headers });
      const text = await resp.text();
      return { status: resp.status, text };
    };
    try {
      const r401 = await hit('/api/admin/db/status');
      const r403 = await hit('/api/admin/db/status', 'Lecteur');
      const r200 = await hit('/api/admin/db/status', 'Administrateur');
      const parsed = JSON.parse(r200.text);
      check(
        'Admin DB status route enforces 401/403 and returns sanitized snapshot with routeMapping',
        r401.status === 401 &&
          r403.status === 403 &&
          r200.status === 200 &&
          parsed.activeDb === 'primary' &&
          parsed.secondary.ready === true &&
          Array.isArray(parsed.routeMapping) &&
          parsed.routeMapping.length === DB_ROUTE_MAPPING.length &&
          !/postgres(ql)?:\/\/|password|api_key/i.test(r200.text)
      );

      const rLive = await hit('/api/admin/db/status?live=1', 'Administrateur');
      const parsedLive = JSON.parse(rLive.text);
      check(
        'Admin DB status ?live=1 includes deep diagnostics (schemaReady + rowCounts + latencyMs)',
        rLive.status === 200 &&
          parsedLive.diagnostics?.primary?.reachable === true &&
          parsedLive.diagnostics?.secondary?.reachable === true &&
          typeof parsedLive.diagnostics?.primary?.latencyMs === 'number' &&
          parsedLive.diagnostics?.primary?.schemaReady === true
      );
    } finally {
      server.close();
    }
  }

  // --- Quota error classification & SSL mode inspection ---
  {
    const quotaErr = new Error('ERROR: Your project has exceeded the data transfer quota');
    const classifiedQuota = classifyDbError(quotaErr);
    const classifiedOutage = classifyDbError(Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }));
    const classifiedEmail = classifyDbError(new Error('INVALID_USER_EMAIL'));
    const classifiedPayload = classifyDbError(new Error('PAYLOAD_TOO_LARGE'));
    check(
      'Quota, outage, email validation, and payload size classify to exact HTTP statuses',
      isQuotaError(quotaErr) === true &&
        classifiedQuota.code === 'DATABASE_QUOTA_EXCEEDED' &&
        classifiedQuota.httpStatus === 503 &&
        classifiedQuota.isQuota === true &&
        classifiedOutage.httpStatus === 503 &&
        classifiedOutage.isQuota === false &&
        classifiedEmail.httpStatus === 400 &&
        classifiedPayload.httpStatus === 413 &&
        getSslMode('postgresql://u:p@host.neon.tech/db?sslmode=require') === 'require' &&
        getSslMode('postgresql://u:p@localhost:5432/db') === 'disabled' &&
        getSslMode('') === 'none'
    );
  }

  // --- Eco mode: hard quota triggers long quotaCooldownMs and skips wasted retry ---
  {
    let clock = 1_000_000;
    const quotaPrimary = new FakePgPool();
    quotaPrimary.offlineError = new Error('Your project has exceeded the data transfer quota');
    const readySecondary = new FakePgPool();
    readySecondary.state.db_sync_state.set('secondary_readiness', {
      key: 'secondary_readiness',
      value_json: JSON.stringify({ initialCopyVerified: true, verifiedAt: new Date(clock).toISOString(), rowCounts: {} }),
    });
    const quotaMgr = new DualDatabaseManager({
      getPrimaryPool: () => quotaPrimary,
      getSecondaryPool: () => readySecondary,
      circuitCooldownMs: 30_000,
      quotaCooldownMs: 600_000,
      outageRetryCount: 2,
      now: () => clock,
    });

    const probeBefore = await quotaMgr.probeRole('primary', true);
    const queriesOnProbe = quotaPrimary.queryCount;
    const execRes = await quotaMgr.execute('test_quota_failover', async (p) => p.query('SELECT 1'));
    const snap = await quotaMgr.getStatusSnapshot();
    const circuitMs = snap.circuitOpenUntil ? Date.parse(snap.circuitOpenUntil) - clock : 0;

    check(
      'Hard quota skips wasted probe retries and applies long eco-mode cooldown',
      probeBefore.ok === false &&
        queriesOnProbe === 1 &&
        execRes.role === 'secondary' &&
        execRes.failedOver === true &&
        snap.primary.quotaBlocked === true &&
        circuitMs === 600_000
    );

    // When secondary is NOT ready and primary hits quota, throw DatabaseUnavailableError(DATABASE_QUOTA_EXCEEDED)
    const unreadySec = new FakePgPool();
    const quotaNoFallbackMgr = new DualDatabaseManager({
      getPrimaryPool: () => quotaPrimary,
      getSecondaryPool: () => unreadySec,
      quotaCooldownMs: 600_000,
      now: () => clock,
    });
    let quotaErrCode = '';
    try {
      await quotaNoFallbackMgr.execute('quota_no_ready_sec', async (p) => p.query('SELECT 1'));
    } catch (err: any) {
      quotaErrCode = err instanceof DatabaseUnavailableError ? err.code : '';
    }
    check(
      'Quota-blocked primary with unready secondary throws 503 DATABASE_QUOTA_EXCEEDED',
      quotaErrCode === 'DATABASE_QUOTA_EXCEEDED'
    );
  }

  // --- verifyPassword formats (bcrypt, scrypt salt:hash, separate salt, whitespace, uppercase hex) ---
  {
    const salt = generateSalt();
    const scryptHash = hashPassword('OdakSecret!2026', salt);
    const bcryptHash = bcrypt.hashSync('OdakSecret!2026', 4);
    check(
      'verifyPassword handles bcrypt, scrypt salt:hash, separate salt, whitespace, and uppercase hex',
      verifyPassword('OdakSecret!2026', bcryptHash) === true &&
        verifyPassword('OdakSecret!2026', ` ${bcryptHash} `) === true &&
        verifyPassword('OdakSecret!2026', `${salt}:${scryptHash.toUpperCase()}`) === true &&
        verifyPassword('OdakSecret!2026', `  ${scryptHash.toUpperCase()}  `, ` ${salt} `) === true &&
        verifyPassword('WrongPass', scryptHash, salt) === false
    );
  }

  // --- PUT /api/ai/agent/history returns clean 200 / 400 (never 500 on validation) ---
  {
    const aiApp = express();
    aiApp.use(express.json());
    const authStub: express.RequestHandler = (req, res, next) => {
      const email = req.headers['x-test-email'];
      if (!email) {
        res.status(401).json({ error: 'UNAUTHORIZED' });
        return;
      }
      (req as any).user = { email: String(email), name: 'Test Admin', role: 'Administrateur' };
      next();
    };
    aiApp.use('/api/ai', createAIRouter(authStub));

    const aiServer = await new Promise<http.Server>((resolve) => {
      const s = aiApp.listen(0, '127.0.0.1', () => resolve(s));
    });
    const aiPort = (aiServer.address() as { port: number }).port;
    try {
      const badRes = await fetch(`http://127.0.0.1:${aiPort}/api/ai/agent/history`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'x-test-email': 'not-an-email' },
        body: JSON.stringify({ conversations: [] }),
      });
      const okRes = await fetch(`http://127.0.0.1:${aiPort}/api/ai/agent/history`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'x-test-email': 'diag-test@odak.local' },
        body: JSON.stringify({
          conversations: [
            {
              id: 'conv-diag-1',
              title: 'Diag test',
              createdAt: Date.now(),
              updatedAt: Date.now(),
              messages: [{ id: 'm1', role: 'user', text: 'Bonjour', createdAt: Date.now() }],
            },
          ],
          activeConversationId: 'conv-diag-1',
        }),
      });
      const okJson = await okRes.json().catch(() => ({}));
      const badJson = await badRes.json().catch(() => ({}));
      check(
        'PUT /api/ai/agent/history returns 400 on invalid email and 200 on valid payload',
        badRes.status === 400 &&
          badJson.error === 'INVALID_USER_EMAIL' &&
          okRes.status === 200 &&
          okJson.success === true &&
          Array.isArray(okJson.conversations)
      );
    } finally {
      aiServer.close();
    }
  }

  // --- ApiClient.getCurrentUser preserves transientError on 503 (never drops session silently) ---
  {
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            error: 'DATABASE_QUOTA_EXCEEDED',
            retryable: true,
            message: 'Quota dépassé.',
          }),
          { status: 503, headers: { 'Content-Type': 'application/json' } }
        )) as typeof fetch;
      const me503 = await ApiClient.getCurrentUser();

      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ authenticated: false, user: null }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        })) as typeof fetch;
      const me401 = await ApiClient.getCurrentUser();

      check(
        'ApiClient.getCurrentUser distinguishes 503 quota transientError from real 401',
        me503.authenticated === false &&
          me503.transientError === true &&
          me503.errorCode === 'DATABASE_QUOTA_EXCEEDED' &&
          me401.authenticated === false &&
          !me401.transientError
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  }

  // --- Exact Vercel Prisma Postgres env vars (from production screenshot) ---
  {
    const vercelEnv: NodeJS.ProcessEnv = {
      DATABASE_URL: 'postgresql://neon_user:secret@ep-old-pooler.us-east-2.aws.neon.tech/neondb?sslmode=require',
      DATABASE_POSTGRES_URL: 'postgresql://neon_user:secret@ep-old-pooler.us-east-2.aws.neon.tech/neondb?sslmode=require',
      DATABASE_URL_UNPOOLED: 'postgresql://neon_user:secret@ep-old.us-east-2.aws.neon.tech/neondb?sslmode=require',
      PRISMA_POSTGRES_PRISMA_DATABASE_URL: 'prisma+postgres://accelerate.prisma-data.net/?api_key=abc',
      PRISMA_POSTGRES_DATABASE_URL_POOLED: 'postgresql://prisma_user:secret@db-pooler.prisma.io:5432/postgres?sslmode=require',
      PRISMA_POSTGRES_POSTGRES_URL: 'postgresql://prisma_user:secret@db.prisma.io:5432/postgres?sslmode=require',
      PRISMA_POSTGRES_DATABASE_URL: 'postgresql://prisma_user:secret@db.prisma.io:5432/postgres?sslmode=require',
    };
    const resolved = resolveDualDbConfig(vercelEnv);
    const diag = getSanitizedDbConfigDiagnostics(vercelEnv);
    check(
      'Resolves Vercel PRISMA_POSTGRES_DATABASE_URL_POOLED + direct URL while preserving Neon DATABASE_URL',
      resolved.primarySourceVar === 'DATABASE_URL' &&
        resolved.secondarySourceVar === 'PRISMA_POSTGRES_DATABASE_URL_POOLED' &&
        resolved.secondaryDirectSourceVar === 'PRISMA_POSTGRES_DATABASE_URL' &&
        resolved.secondaryProtocol === 'postgres' &&
        resolved.secondaryIssueCode === null &&
        diag.secondaryConfigured === true
    );

    const notReplicatedErr = new DatabaseUnavailableError(
      'DATABASE_QUOTA_EXCEEDED',
      'DATABASE_QUOTA_EXCEEDED: primary down (exceeded data transfer quota); secondary reachable but not replicated yet',
      true
    );
    const classifiedNotRep = classifyDbError(notReplicatedErr);
    check(
      'Quota error distinguishes reachable-but-not-replicated secondary clearly',
      classifiedNotRep.code === 'DATABASE_QUOTA_EXCEEDED' &&
        classifiedNotRep.httpStatus === 503 &&
        /pas encore répliquée/i.test(classifiedNotRep.message)
    );
  }

  // --- Dynamic secondary env discovery, 503 failover to populated secondary, and strict eco mode ---
  {
    const dynamicEnv: NodeJS.ProcessEnv = {
      DATABASE_URL: 'postgresql://neon_user:secret@ep-old-pooler.aws.neon.tech/neondb?sslmode=require',
      PRISMA_POSTGRES_PRISMA_DATABASE_URL: 'prisma+postgres://accelerate.prisma-data.net/?api_key=abc',
      PRISMA_POSTGRES_ALT_POOLED_URL: 'postgresql://prisma_user:secret@alt-pooler.prisma.io:5432/postgres?sslmode=require',
    };
    const dynCfg = resolveDualDbConfig(dynamicEnv);
    check(
      'Dynamic secondary env discovery resolves custom PRISMA_POSTGRES_*_URL while skipping prisma+postgres://',
      dynCfg.primarySourceVar === 'DATABASE_URL' &&
        dynCfg.secondarySourceVar === 'PRISMA_POSTGRES_ALT_POOLED_URL' &&
        dynCfg.secondaryProtocol === 'postgres' &&
        dynCfg.secondaryIssueCode === null
    );

    let clock = 5_000_000;
    const p503 = new FakePgPool();
    p503.offlineError = Object.assign(new Error('Service Unavailable'), { status: 503 });
    const populatedSec = new FakePgPool();
    populatedSec.state.app_data.set('main', {
      id: 'main',
      payload: JSON.stringify({ schoolSessions: [{ id: 's1', name: 'Sept' }] }),
      updated_at: '2026-10-05T00:00:00.000Z',
    });

    const mgrPop = new DualDatabaseManager({
      getPrimaryPool: () => p503,
      getSecondaryPool: () => populatedSec,
      circuitCooldownMs: 10_000,
      quotaCooldownMs: 600_000,
      now: () => clock,
      onRecoveryCheck: async () => {
        throw new Error('UNSOLICITED_RECOVERY_SHOULD_NOT_RUN');
      },
    });

    const r1 = await mgrPop.execute('read_app_503', async (pool) =>
      pool.query(`SELECT payload, updated_at FROM app_data WHERE id = 'main'`)
    );
    const primaryQueriesAfterFailover = p503.queryCount;

    // Advance clock past cooldown — strict eco mode must NOT background-poll primary on normal reads.
    clock += 1_000_000;
    const r2 = await mgrPop.execute('read_app_eco', async (pool) =>
      pool.query(`SELECT payload, updated_at FROM app_data WHERE id = 'main'`)
    );
    check(
      'HTTP 503 fails over automatically to populated secondary (even without marker) and eco mode sends zero background retries to primary',
      r1.role === 'secondary' &&
        r1.failedOver === true &&
        r2.role === 'secondary' &&
        p503.queryCount === primaryQueriesAfterFailover &&
        mgrPop.getMode() === 'failover_active'
    );

    // Explicitly failed replication marker (initialCopyVerified: false) must NEVER activate failover even if rows exist.
    const failedCopySec = new FakePgPool();
    failedCopySec.state.app_data.set('main', {
      id: 'main',
      payload: JSON.stringify({ schoolSessions: [] }),
      updated_at: '2026-10-05T00:00:00.000Z',
    });
    failedCopySec.state.db_sync_state.set('secondary_readiness', {
      key: 'secondary_readiness',
      value_json: JSON.stringify({ initialCopyVerified: false, verifiedAt: null, rowCounts: {} }),
    });
    const mgrFailedCopy = new DualDatabaseManager({
      getPrimaryPool: () => p503,
      getSecondaryPool: () => failedCopySec,
      now: () => clock,
    });
    let blockedFailedCopy = false;
    try {
      await mgrFailedCopy.execute('blocked_failed_copy', async (pool) => pool.query('SELECT 1'));
    } catch (err: any) {
      blockedFailedCopy = err instanceof DatabaseUnavailableError && mgrFailedCopy.getMode() === 'normal';
    }
    check('Explicitly failed replication marker blocks automatic failover safely', blockedFailedCopy);

    // Strict eco mode fast-path skips re-querying quota-blocked primary within cooldown
    let ecoClock = 9_000_000;
    const qPrimary = new FakePgPool();
    qPrimary.offlineError = new Error('Your project has exceeded the data transfer quota');
    const emptySec = new FakePgPool();
    const mgrEcoNoRep = new DualDatabaseManager({
      getPrimaryPool: () => qPrimary,
      getSecondaryPool: () => emptySec,
      quotaCooldownMs: 600_000,
      now: () => ecoClock,
    });
    await mgrEcoNoRep.execute('eco_first', async (p) => p.query('SELECT 1')).catch(() => {});
    const qCountAfterFirst = qPrimary.queryCount;
    await mgrEcoNoRep.execute('eco_second', async (p) => p.query('SELECT 1')).catch(() => {});
    check(
      'Eco mode caches quota block on warm instance and avoids re-hitting Neon on subsequent requests',
      qCountAfterFirst === 1 && qPrimary.queryCount === 1 && mgrEcoNoRep.isPrimaryQuotaBlocked() === true
    );
  }

  return { passed, failed, logs };
}
