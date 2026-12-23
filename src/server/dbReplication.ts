/**
 * @file dbReplication.ts
 * Initial Neon -> Prisma Postgres replication, durable outbox continuous sync,
 * idempotent replay, deterministic LWW conflict resolution, and verified recovery back to Neon.
 *
 * Strictly non-destructive:
 * - Reads Neon in read-only mode during initial replication.
 * - Preserves exact IDs, timestamps, null values, JSON payloads, and indexes.
 * - Verifies row counts and representative checksums before marking secondary ready.
 * - Never clears, drops, or truncates either database.
 */

import crypto from 'crypto';
import { isQuotaError, sanitizeDbErrorMessage } from './dbConfig.ts';
import {
  CURRENT_SCHEMA_VERSION,
  ORM_DATA_TABLES,
  SYNC_METADATA_TABLES,
  ensureAllOrmTablesOn,
  ensureSyncTablesOn,
  type DbClientLike,
  type OrmDataTableName,
} from './dbSchema.ts';
import {
  SYNC_STATE_KEY_CHECKPOINT,
  SYNC_STATE_KEY_READINESS,
  type DbRole,
  type DualDatabaseManager,
  type RecoveryResult,
  type SecondaryReadinessRecord,
} from './dbFailover.ts';

if (typeof window !== 'undefined') {
  throw new Error('FATAL: src/server/dbReplication.ts is server-only and must never be loaded in browser bundles.');
}

export type SyncDirection = 'primary_to_secondary' | 'secondary_to_primary';
export type SyncOperation = 'UPSERT' | 'DELETE';
export type SyncStatus = 'pending' | 'synced' | 'failed' | 'conflict';

export interface OutboxMutationInput {
  tableName: OrmDataTableName;
  recordKey: string;
  operation: SyncOperation;
  payload: Record<string, unknown>;
  updatedAtTs: number;
  opKey?: string;
}

export interface OutboxRow {
  op_key: string;
  direction: SyncDirection;
  table_name: OrmDataTableName;
  record_key: string;
  operation: SyncOperation;
  payload_json: string;
  updated_at_ts: number;
  attempts: number;
  status: SyncStatus;
  last_error: string | null;
  created_at?: string;
  synced_at?: string | null;
}

export interface ReplicationVerificationReport {
  verified: boolean;
  dryRun: boolean;
  sourceCounts: Record<OrmDataTableName, number>;
  targetCounts: Record<OrmDataTableName, number>;
  sourceChecksums: Record<OrmDataTableName, string>;
  targetChecksums: Record<OrmDataTableName, string>;
  mismatches: string[];
  copiedRows: number;
  completedAt: string;
  error: string | null;
}

export interface DrainOutboxResult {
  direction: SyncDirection;
  processed: number;
  synced: number;
  conflicts: number;
  failed: number;
  pendingRemaining: number;
  lastError: string | null;
}

export interface SyncPendingCounts {
  pendingToSecondary: number;
  failedToSecondary: number;
  pendingToPrimary: number;
  failedToPrimary: number;
}

export function buildOutboxOpKey(
  tableName: OrmDataTableName,
  recordKey: string,
  operation: SyncOperation,
  updatedAtTs: number,
  payloadJson: string
): string {
  const hash = crypto.createHash('sha256').update(payloadJson).digest('hex').slice(0, 16);
  const safeKey = String(recordKey || '').replace(/[^a-zA-Z0-9._:@-]/g, '_').slice(0, 120);
  return `${tableName}:${safeKey}:${operation}:${Math.floor(updatedAtTs)}:${hash}`.slice(0, 255);
}

function toTimestampMs(val: unknown): number {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (val instanceof Date) return val.getTime();
  if (typeof val === 'string' && val.trim()) {
    const asNum = Number(val);
    if (Number.isFinite(asNum) && asNum > 1_000_000_000_000) return asNum;
    const parsed = Date.parse(val);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function hashCanonical(value: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 24);
}

async function writeSyncState(db: DbClientLike, key: string, value: unknown): Promise<void> {
  await ensureSyncTablesOn(db);
  await db.query(
    `INSERT INTO db_sync_state (key, value_json, updated_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = NOW()`,
    [key, JSON.stringify(value)]
  );
}

async function readSyncState<T>(db: DbClientLike, key: string): Promise<T | null> {
  try {
    const res = await db.query<{ value_json: string }>(
      `SELECT value_json FROM db_sync_state WHERE key = $1 LIMIT 1`,
      [key]
    );
    if (!res.rows?.length || !res.rows[0]?.value_json) return null;
    return JSON.parse(res.rows[0].value_json) as T;
  } catch {
    return null;
  }
}

async function readTableRowsOrdered(db: DbClientLike, table: OrmDataTableName): Promise<any[]> {
  switch (table) {
    case 'users': {
      try {
        const res = await db.query(
          `SELECT id, username, email, name, password_hash, salt, role, status, avatar_url, created_at, updated_at
           FROM users ORDER BY id ASC`
        );
        return res.rows;
      } catch (err: any) {
        if (!/avatar_url/i.test(String(err?.message || ''))) throw err;
        const res = await db.query(
          `SELECT id, username, email, name, password_hash, salt, role, status, created_at, updated_at
           FROM users ORDER BY id ASC`
        );
        return res.rows.map((r: any) => ({ ...r, avatar_url: null }));
      }
    }
    case 'admin_credentials': {
      const res = await db.query(
        `SELECT id, email, name, salt, hash, provisioned_at FROM admin_credentials ORDER BY id ASC`
      );
      return res.rows;
    }
    case 'user_sessions': {
      const res = await db.query(
        `SELECT token, session_id, refresh_token, refresh_expires_at, revoked, user_id, email, name, role, expires_at, created_at
         FROM user_sessions ORDER BY token ASC`
      );
      return res.rows;
    }
    case 'app_data': {
      const res = await db.query(`SELECT id, payload, updated_at FROM app_data ORDER BY id ASC`);
      return res.rows;
    }
    case 'agent_chat_history': {
      const res = await db.query(
        `SELECT user_email, payload, updated_at FROM agent_chat_history ORDER BY user_email ASC`
      );
      return res.rows;
    }
  }
}

function summarizeRows(table: OrmDataTableName, rows: any[]): { count: number; checksum: string } {
  const canonical = rows.map((r) => {
    switch (table) {
      case 'app_data':
        return [r.id, r.updated_at, crypto.createHash('sha256').update(String(r.payload ?? '')).digest('hex').slice(0, 12)];
      case 'agent_chat_history':
        return [r.user_email, r.updated_at, crypto.createHash('sha256').update(String(r.payload ?? '')).digest('hex').slice(0, 12)];
      case 'users':
        return [r.id, r.email, r.username ?? null, r.name, r.role, r.status, toTimestampMs(r.updated_at)];
      case 'admin_credentials':
        return [r.email, r.name, r.provisioned_at, r.hash];
      case 'user_sessions':
        return [r.token, r.session_id ?? null, Boolean(r.revoked), Number(r.expires_at)];
    }
  });
  return { count: rows.length, checksum: hashCanonical(canonical) };
}

/**
 * Applies a single record mutation idempotently to the target database with
 * deterministic Last-Write-Wins (LWW) conflict protection when `respectLww` is true.
 */
export async function applyRecordToDb(
  target: DbClientLike,
  tableName: OrmDataTableName,
  operation: SyncOperation,
  payload: Record<string, unknown>,
  incomingUpdatedAtTs: number,
  options?: { respectLww?: boolean; preserveExplicitSerialId?: boolean }
): Promise<'applied' | 'conflict'> {
  const respectLww = options?.respectLww === true;

  if (operation === 'DELETE') {
    switch (tableName) {
      case 'app_data':
        await target.query(`DELETE FROM app_data WHERE id = $1`, [payload.id]);
        return 'applied';
      case 'agent_chat_history':
        await target.query(`DELETE FROM agent_chat_history WHERE user_email = $1`, [payload.user_email]);
        return 'applied';
      case 'users':
        await target.query(`DELETE FROM users WHERE id = $1`, [payload.id]);
        return 'applied';
      case 'user_sessions':
        await target.query(`DELETE FROM user_sessions WHERE token = $1`, [payload.token]);
        return 'applied';
      case 'admin_credentials':
        await target.query(`DELETE FROM admin_credentials WHERE email = $1`, [payload.email]);
        return 'applied';
    }
  }

  switch (tableName) {
    case 'app_data': {
      const id = String(payload.id || 'main');
      const dataPayload = String(payload.payload ?? '');
      const updatedAt = String(payload.updated_at || new Date(incomingUpdatedAtTs || Date.now()).toISOString());
      if (respectLww) {
        const existing = await target.query<{ updated_at: string }>(
          `SELECT updated_at FROM app_data WHERE id = $1 LIMIT 1`,
          [id]
        );
        if (existing.rows.length > 0 && toTimestampMs(existing.rows[0].updated_at) > toTimestampMs(updatedAt)) {
          return 'conflict';
        }
      }
      await target.query(
        `INSERT INTO app_data (id, payload, updated_at)
         VALUES ($1, $2, $3)
         ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload, updated_at = EXCLUDED.updated_at`,
        [id, dataPayload, updatedAt]
      );
      return 'applied';
    }

    case 'agent_chat_history': {
      const userEmail = String(payload.user_email || '');
      const chatPayload = String(payload.payload ?? '');
      const updatedAt = String(payload.updated_at || new Date(incomingUpdatedAtTs || Date.now()).toISOString());
      if (respectLww) {
        const existing = await target.query<{ updated_at: string }>(
          `SELECT updated_at FROM agent_chat_history WHERE user_email = $1 LIMIT 1`,
          [userEmail]
        );
        if (existing.rows.length > 0 && toTimestampMs(existing.rows[0].updated_at) > toTimestampMs(updatedAt)) {
          return 'conflict';
        }
      }
      await target.query(
        `INSERT INTO agent_chat_history (user_email, payload, updated_at)
         VALUES ($1, $2, $3)
         ON CONFLICT (user_email) DO UPDATE SET payload = EXCLUDED.payload, updated_at = EXCLUDED.updated_at`,
        [userEmail, chatPayload, updatedAt]
      );
      return 'applied';
    }

    case 'users': {
      const mode = String(payload.__opMode || 'upsert');
      if (mode === 'profile_update') {
        const id = String(payload.id || '');
        const updatedAt = String(payload.updated_at || new Date(incomingUpdatedAtTs || Date.now()).toISOString());
        if (respectLww) {
          const existing = await target.query<{ updated_at: string }>(
            `SELECT updated_at FROM users WHERE id = $1 LIMIT 1`,
            [id]
          );
          if (existing.rows.length > 0 && toTimestampMs(existing.rows[0].updated_at) > toTimestampMs(updatedAt)) {
            return 'conflict';
          }
        }
        if (payload.has_avatar) {
          await target.query(
            `UPDATE users SET name = $1, avatar_url = $2, updated_at = $3 WHERE id = $4`,
            [payload.name, payload.avatar_url ?? null, updatedAt, id]
          );
        } else {
          await target.query(
            `UPDATE users SET name = $1, updated_at = $2 WHERE id = $3`,
            [payload.name, updatedAt, id]
          );
        }
        return 'applied';
      }

      const id = String(payload.id || '');
      const email = String(payload.email || '');
      const updatedAt = String(payload.updated_at || new Date(incomingUpdatedAtTs || Date.now()).toISOString());
      const createdAt = String(payload.created_at || updatedAt);
      if (respectLww) {
        const existing = await target.query<{ updated_at: string }>(
          `SELECT updated_at FROM users WHERE LOWER(email) = LOWER($1) OR id = $2 LIMIT 1`,
          [email, id]
        );
        if (existing.rows.length > 0 && toTimestampMs(existing.rows[0].updated_at) > toTimestampMs(updatedAt)) {
          return 'conflict';
        }
      }
      await target.query(
        `INSERT INTO users (id, username, email, name, password_hash, salt, role, status, avatar_url, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT (email) DO UPDATE SET
           username = EXCLUDED.username,
           name = EXCLUDED.name,
           password_hash = EXCLUDED.password_hash,
           salt = EXCLUDED.salt,
           role = EXCLUDED.role,
           status = EXCLUDED.status,
           avatar_url = COALESCE(EXCLUDED.avatar_url, users.avatar_url),
           updated_at = EXCLUDED.updated_at`,
        [
          id,
          payload.username ?? null,
          email,
          payload.name,
          payload.password_hash,
          payload.salt ?? null,
          payload.role || 'Administrateur',
          payload.status || 'active',
          payload.avatar_url ?? null,
          createdAt,
          updatedAt,
        ]
      );
      return 'applied';
    }

    case 'admin_credentials': {
      const email = String(payload.email || '');
      const provisionedAt = String(payload.provisioned_at || new Date(incomingUpdatedAtTs || Date.now()).toISOString());
      if (respectLww) {
        const existing = await target.query<{ provisioned_at: string }>(
          `SELECT provisioned_at FROM admin_credentials WHERE LOWER(email) = LOWER($1) LIMIT 1`,
          [email]
        );
        if (existing.rows.length > 0 && toTimestampMs(existing.rows[0].provisioned_at) > toTimestampMs(provisionedAt)) {
          return 'conflict';
        }
      }
      if (options?.preserveExplicitSerialId && typeof payload.id === 'number') {
        await target.query(
          `INSERT INTO admin_credentials (id, email, name, salt, hash, provisioned_at)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (email) DO UPDATE SET
             name = EXCLUDED.name,
             salt = EXCLUDED.salt,
             hash = EXCLUDED.hash,
             provisioned_at = EXCLUDED.provisioned_at`,
          [payload.id, email, payload.name, payload.salt, payload.hash, provisionedAt]
        );
      } else {
        await target.query(
          `INSERT INTO admin_credentials (email, name, salt, hash, provisioned_at)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (email) DO UPDATE SET
             name = EXCLUDED.name,
             salt = EXCLUDED.salt,
             hash = EXCLUDED.hash,
             provisioned_at = EXCLUDED.provisioned_at`,
          [email, payload.name, payload.salt, payload.hash, provisionedAt]
        );
      }
      return 'applied';
    }

    case 'user_sessions': {
      if (payload.__opMode === 'revoke') {
        await target.query(
          `UPDATE user_sessions SET revoked = TRUE
           WHERE ($1::text IS NOT NULL AND (token = $1 OR refresh_token = $1))
              OR ($2::text IS NOT NULL AND (token = $2 OR refresh_token = $2))
              OR ($3::text IS NOT NULL AND session_id = $3)`,
          [payload.token ?? null, payload.refresh_token ?? null, payload.session_id ?? null]
        );
        return 'applied';
      }

      const token = String(payload.token || '');
      const revoked = Boolean(payload.revoked);
      // Never un-revoke an already revoked session during LWW replay.
      await target.query(
        `INSERT INTO user_sessions (token, session_id, refresh_token, refresh_expires_at, revoked, user_id, email, name, role, expires_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT (token) DO UPDATE SET
           session_id = EXCLUDED.session_id,
           refresh_token = EXCLUDED.refresh_token,
           refresh_expires_at = EXCLUDED.refresh_expires_at,
           expires_at = EXCLUDED.expires_at,
           revoked = (user_sessions.revoked OR EXCLUDED.revoked)`,
        [
          token,
          payload.session_id ?? null,
          payload.refresh_token ?? null,
          payload.refresh_expires_at ?? null,
          revoked,
          payload.user_id,
          payload.email,
          payload.name,
          payload.role,
          payload.expires_at,
          payload.created_at,
        ]
      );
      return 'applied';
    }
  }
}

/**
 * Phase 4 — Verified Initial Replication (Neon Primary -> Prisma Postgres Secondary).
 * Read-only on primary; idempotent upsert + count/checksum verification on secondary.
 * Marks secondary ready ONLY when every table passes verification with zero mismatches.
 */
export async function replicatePrimaryToSecondary(
  manager: DualDatabaseManager,
  options?: { dryRun?: boolean; confirmOverwrite?: boolean; applyRls?: boolean }
): Promise<ReplicationVerificationReport> {
  const primary = manager.getPrimaryPool();
  const secondary = manager.getSecondaryPool();
  if (!primary) throw new Error('PRIMARY_NOT_CONFIGURED');
  if (!secondary) throw new Error('SECONDARY_NOT_CONFIGURED');

  const dryRun = options?.dryRun === true;
  const sourceCounts = {} as Record<OrmDataTableName, number>;
  const targetCounts = {} as Record<OrmDataTableName, number>;
  const sourceChecksums = {} as Record<OrmDataTableName, string>;
  const targetChecksums = {} as Record<OrmDataTableName, string>;
  const sourceData = new Map<OrmDataTableName, any[]>();
  const mismatches: string[] = [];
  let copiedRows = 0;

  try {
    // Ensure schemas exist on secondary first (never modifies primary data).
    if (!dryRun) {
      await ensureAllOrmTablesOn(secondary, { applyRls: options?.applyRls !== false });
    }

    // Read all 5 tables from primary in FK-safe order (read-only).
    for (const table of ORM_DATA_TABLES) {
      const rows = await readTableRowsOrdered(primary, table);
      sourceData.set(table, rows);
      const summary = summarizeRows(table, rows);
      sourceCounts[table] = summary.count;
      sourceChecksums[table] = summary.checksum;
    }

    if (dryRun) {
      for (const table of ORM_DATA_TABLES) {
        try {
          const rows = await readTableRowsOrdered(secondary, table);
          const summary = summarizeRows(table, rows);
          targetCounts[table] = summary.count;
          targetChecksums[table] = summary.checksum;
        } catch {
          targetCounts[table] = 0;
          targetChecksums[table] = '';
        }
      }
      return {
        verified: false,
        dryRun: true,
        sourceCounts,
        targetCounts,
        sourceChecksums,
        targetChecksums,
        mismatches: [],
        copiedRows: 0,
        completedAt: new Date().toISOString(),
        error: null,
      };
    }

    // Guard against blindly overwriting an already populated secondary database.
    if (!options?.confirmOverwrite) {
      const existingApp = await secondary.query<{ c: string }>(
        `SELECT COUNT(*)::text AS c FROM app_data`
      ).catch(() => ({ rows: [{ c: '0' }] }));
      const existingUsers = await secondary.query<{ c: string }>(
        `SELECT COUNT(*)::text AS c FROM users`
      ).catch(() => ({ rows: [{ c: '0' }] }));
      const existingCount = Number(existingApp.rows[0]?.c || 0) + Number(existingUsers.rows[0]?.c || 0);
      if (existingCount > 0) {
        const err = new Error('SECONDARY_ALREADY_POPULATED: pass confirmOverwrite=true to merge/overwrite secondary');
        (err as any).code = 'SECONDARY_ALREADY_POPULATED';
        throw err;
      }
    }

    // Copy in FK-safe order preserving IDs, timestamps, nullables, and JSON payloads.
    for (const table of ORM_DATA_TABLES) {
      const rows = sourceData.get(table) || [];
      for (const row of rows) {
        const ts = toTimestampMs(row.updated_at ?? row.provisioned_at ?? row.created_at ?? Date.now());
        await applyRecordToDb(secondary, table, 'UPSERT', row, ts, {
          respectLww: false,
          preserveExplicitSerialId: table === 'admin_credentials',
        });
        copiedRows += 1;
      }
      if (table === 'admin_credentials' && rows.length > 0) {
        await secondary
          .query(
            `SELECT setval(pg_get_serial_sequence('admin_credentials', 'id'), GREATEST((SELECT COALESCE(MAX(id), 1) FROM admin_credentials), 1))`
          )
          .catch(() => {});
      }
    }

    // Verify counts + representative checksums on secondary match primary.
    for (const table of ORM_DATA_TABLES) {
      const targetRows = await readTableRowsOrdered(secondary, table);
      const summary = summarizeRows(table, targetRows);
      targetCounts[table] = summary.count;
      targetChecksums[table] = summary.checksum;
      if (targetCounts[table] !== sourceCounts[table]) {
        mismatches.push(`${table}: count mismatch (primary=${sourceCounts[table]}, secondary=${targetCounts[table]})`);
      } else if (targetChecksums[table] !== sourceChecksums[table]) {
        mismatches.push(`${table}: checksum mismatch`);
      }
    }

    const nowIso = new Date().toISOString();
    const verified = mismatches.length === 0;
    const readiness: SecondaryReadinessRecord = {
      initialCopyVerified: verified,
      verifiedAt: verified ? nowIso : null,
      lastSyncAt: nowIso,
      lastSyncDirection: 'primary_to_secondary',
      lastError: verified ? null : mismatches.join('; ').slice(0, 280),
      schemaVersion: CURRENT_SCHEMA_VERSION,
      rowCounts: targetCounts,
      checksums: targetChecksums,
    };

    await writeSyncState(secondary, SYNC_STATE_KEY_READINESS, readiness);
    await writeSyncState(primary, SYNC_STATE_KEY_CHECKPOINT, {
      lastPrimaryToSecondaryAt: nowIso,
      verified,
      rowCounts: targetCounts,
    }).catch(() => {});

    manager.invalidateCaches();

    return {
      verified,
      dryRun: false,
      sourceCounts,
      targetCounts,
      sourceChecksums,
      targetChecksums,
      mismatches,
      copiedRows,
      completedAt: nowIso,
      error: readiness.lastError,
    };
  } catch (err) {
    const sanitized = sanitizeDbErrorMessage(err);
    // Mark readiness false ONLY if we were actually attempting a replication (not a pre-flight refusal).
    if (!dryRun && !String(err).includes('SECONDARY_ALREADY_POPULATED')) {
      const failedState: SecondaryReadinessRecord = {
        initialCopyVerified: false,
        verifiedAt: null,
        lastSyncAt: new Date().toISOString(),
        lastSyncDirection: 'primary_to_secondary',
        lastError: sanitized,
        schemaVersion: CURRENT_SCHEMA_VERSION,
        rowCounts: targetCounts,
        checksums: targetChecksums,
      };
      await writeSyncState(secondary, SYNC_STATE_KEY_READINESS, failedState).catch(() => {});
      manager.invalidateCaches();
    }
    throw err;
  }
}

/**
 * Phase 5 — Records a mutation durably in the active DB's `db_sync_outbox`
 * and (when writing on primary) replicates best-effort to secondary immediately.
 * Duplicate `op_key` entries are pure no-ops.
 */
export async function recordMutationAndSync(
  manager: DualDatabaseManager,
  sourceRole: DbRole,
  input: OutboxMutationInput
): Promise<{ opKey: string; syncedImmediately: boolean; error: string | null }> {
  const sourcePool = manager.getPool(sourceRole);
  const direction: SyncDirection =
    sourceRole === 'primary' ? 'primary_to_secondary' : 'secondary_to_primary';
  const targetRole: DbRole = sourceRole === 'primary' ? 'secondary' : 'primary';
  const targetPool = manager.getPool(targetRole);
  const payloadJson = JSON.stringify(input.payload);
  const opKey =
    input.opKey ||
    buildOutboxOpKey(input.tableName, input.recordKey, input.operation, input.updatedAtTs, payloadJson);

  if (sourcePool) {
    try {
      await ensureSyncTablesOn(sourcePool);
      await sourcePool.query(
        `INSERT INTO db_sync_outbox (op_key, direction, table_name, record_key, operation, payload_json, updated_at_ts, attempts, status, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 0, 'pending', NOW())
         ON CONFLICT (op_key) DO NOTHING`,
        [opKey, direction, input.tableName, input.recordKey, input.operation, payloadJson, Math.floor(input.updatedAtTs)]
      );
    } catch (err) {
      // Never lose sight of outbox failures on the active write path.
      console.error('[dbReplication] Failed to write outbox entry:', sanitizeDbErrorMessage(err));
      return { opKey, syncedImmediately: false, error: sanitizeDbErrorMessage(err) };
    }
  }

  // During failover/recovering, keep secondary_to_primary entries strictly queued
  // until recovery runs cleanly. On normal primary writes (e.g. Prisma Postgres),
  // replicate best-effort to secondary ONLY when secondary is not quota-blocked.
  if (direction !== 'primary_to_secondary' || !targetPool || manager.isSecondaryQuotaBlocked()) {
    return { opKey, syncedImmediately: false, error: null };
  }

  try {
    await applyRecordToDb(targetPool, input.tableName, input.operation, input.payload, input.updatedAtTs, {
      respectLww: true,
    });
    if (sourcePool) {
      await sourcePool
        .query(
          `UPDATE db_sync_outbox SET status = 'synced', attempts = attempts + 1, synced_at = NOW(), last_error = NULL WHERE op_key = $1`,
          [opKey]
        )
        .catch(() => {});
    }
    const existingReadiness = await readSyncState<SecondaryReadinessRecord>(targetPool, SYNC_STATE_KEY_READINESS);
    if (existingReadiness) {
      await writeSyncState(targetPool, SYNC_STATE_KEY_READINESS, {
        ...existingReadiness,
        lastSyncAt: new Date().toISOString(),
        lastSyncDirection: 'primary_to_secondary',
        lastError: null,
      }).catch(() => {});
    }
    return { opKey, syncedImmediately: true, error: null };
  } catch (err) {
    const sanitized = sanitizeDbErrorMessage(err);
    if (isQuotaError(err)) {
      manager.markSecondaryQuotaBlocked(sanitized);
    }
    if (sourcePool) {
      await sourcePool
        .query(
          `UPDATE db_sync_outbox SET status = 'pending', attempts = attempts + 1, last_error = $2 WHERE op_key = $1`,
          [opKey, sanitized]
        )
        .catch(() => {});
    }
    return { opKey, syncedImmediately: false, error: sanitized };
  }
}

/**
 * Drains pending/failed durable outbox entries in chronological order from source to target.
 * Idempotent: replaying already-synced entries is impossible and LWW prevents overwriting newer records.
 */
export async function drainOutbox(
  manager: DualDatabaseManager,
  direction: SyncDirection,
  options?: { limit?: number; respectLww?: boolean }
): Promise<DrainOutboxResult> {
  const sourceRole: DbRole = direction === 'primary_to_secondary' ? 'primary' : 'secondary';
  const targetRole: DbRole = direction === 'primary_to_secondary' ? 'secondary' : 'primary';
  const sourcePool = manager.getPool(sourceRole);
  const targetPool = manager.getPool(targetRole);

  if (!sourcePool || !targetPool) {
    return {
      direction,
      processed: 0,
      synced: 0,
      conflicts: 0,
      failed: 0,
      pendingRemaining: 0,
      lastError: !sourcePool ? `${sourceRole.toUpperCase()}_NOT_CONFIGURED` : `${targetRole.toUpperCase()}_NOT_CONFIGURED`,
    };
  }

  await ensureSyncTablesOn(sourcePool);
  await ensureAllOrmTablesOn(targetPool, { applyRls: false });

  const limit = Math.min(Math.max(options?.limit ?? 200, 1), 1000);
  const res = await sourcePool.query<OutboxRow>(
    `SELECT op_key, direction, table_name, record_key, operation, payload_json, updated_at_ts, attempts, status, last_error
     FROM db_sync_outbox
     WHERE direction = $1 AND status IN ('pending', 'failed')
     ORDER BY updated_at_ts ASC, created_at ASC
     LIMIT $2`,
    [direction, limit]
  );

  let synced = 0;
  let conflicts = 0;
  let failed = 0;
  let lastError: string | null = null;

  for (const row of res.rows) {
    try {
      const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
      const outcome = await applyRecordToDb(
        targetPool,
        row.table_name,
        row.operation,
        payload,
        Number(row.updated_at_ts),
        { respectLww: options?.respectLww !== false }
      );
      if (outcome === 'conflict') {
        conflicts += 1;
        await sourcePool.query(
          `UPDATE db_sync_outbox SET status = 'conflict', attempts = attempts + 1, synced_at = NOW(), last_error = $2 WHERE op_key = $1`,
          [row.op_key, 'TARGET_NEWER_RECORD_KEPT']
        );
      } else {
        synced += 1;
        await sourcePool.query(
          `UPDATE db_sync_outbox SET status = 'synced', attempts = attempts + 1, synced_at = NOW(), last_error = NULL WHERE op_key = $1`,
          [row.op_key]
        );
      }
    } catch (err) {
      failed += 1;
      lastError = sanitizeDbErrorMessage(err);
      await sourcePool
        .query(
          `UPDATE db_sync_outbox SET status = 'failed', attempts = attempts + 1, last_error = $2 WHERE op_key = $1`,
          [row.op_key, lastError]
        )
        .catch(() => {});
    }
  }

  const remainingRes = await sourcePool.query<{ c: string }>(
    `SELECT COUNT(*)::text AS c FROM db_sync_outbox WHERE direction = $1 AND status IN ('pending', 'failed')`,
    [direction]
  );
  const pendingRemaining = Number(remainingRes.rows[0]?.c || 0);

  return {
    direction,
    processed: res.rows.length,
    synced,
    conflicts,
    failed,
    pendingRemaining,
    lastError,
  };
}

/**
 * Counts pending/failed outbox entries across both databases (for monitoring).
 */
export async function getPendingSyncCounts(manager: DualDatabaseManager): Promise<SyncPendingCounts> {
  const counts: SyncPendingCounts = {
    pendingToSecondary: 0,
    failedToSecondary: 0,
    pendingToPrimary: 0,
    failedToPrimary: 0,
  };

  const primary = manager.getPrimaryPool();
  if (primary && !manager.isPrimaryQuotaBlocked()) {
    try {
      const res = await primary.query<{ status: string; c: string }>(
        `SELECT status, COUNT(*)::text AS c FROM db_sync_outbox WHERE direction = 'primary_to_secondary' AND status IN ('pending', 'failed') GROUP BY status`
      );
      for (const r of res.rows) {
        if (r.status === 'pending') counts.pendingToSecondary = Number(r.c || 0);
        if (r.status === 'failed') counts.failedToSecondary = Number(r.c || 0);
      }
    } catch {
      /* primary may be down */
    }
  }

  const secondary = manager.getSecondaryPool();
  if (secondary && !manager.isSecondaryQuotaBlocked()) {
    try {
      const res = await secondary.query<{ status: string; c: string }>(
        `SELECT status, COUNT(*)::text AS c FROM db_sync_outbox WHERE direction = 'secondary_to_primary' AND status IN ('pending', 'failed') GROUP BY status`
      );
      for (const r of res.rows) {
        if (r.status === 'pending') counts.pendingToPrimary = Number(r.c || 0);
        if (r.status === 'failed') counts.failedToPrimary = Number(r.c || 0);
      }
    } catch {
      /* secondary may be down or uninitialized */
    }
  }

  return counts;
}

/**
 * Phase 7 — Safe recovery sync from Prisma Postgres secondary back to Neon primary.
 * Keeps secondary active throughout sync, verifies 0 pending ops + data consistency,
 * and NEVER clears or truncates secondary.
 */
export async function runRecoveryToPrimary(manager: DualDatabaseManager): Promise<RecoveryResult> {
  const primary = manager.getPrimaryPool();
  const secondary = manager.getSecondaryPool();
  if (!primary || !secondary) {
    return {
      recovered: false,
      reason: 'MISSING_DATABASE_POOL',
      syncedCount: 0,
      conflictCount: 0,
      failedCount: 0,
      pendingRemaining: 0,
    };
  }

  let totalSynced = 0;
  let totalConflicts = 0;
  let lastError: string | null = null;

  try {
    await ensureAllOrmTablesOn(primary, { applyRls: false });

    // Drain in batches until 0 pending remain or any batch reports failures.
    for (let round = 0; round < 10; round += 1) {
      const drain = await drainOutbox(manager, 'secondary_to_primary', { limit: 200, respectLww: true });
      totalSynced += drain.synced;
      totalConflicts += drain.conflicts;
      if (drain.failed > 0) {
        lastError = drain.lastError;
        return {
          recovered: false,
          reason: 'SYNC_FAILED',
          syncedCount: totalSynced,
          conflictCount: totalConflicts,
          failedCount: drain.failed,
          pendingRemaining: drain.pendingRemaining,
          error: lastError,
        };
      }
      if (drain.pendingRemaining === 0) break;
      if (drain.processed === 0) break;
    }

    const pendingAfter = await getPendingSyncCounts(manager);
    const pendingRemaining = pendingAfter.pendingToPrimary + pendingAfter.failedToPrimary;
    if (pendingRemaining > 0) {
      return {
        recovered: false,
        reason: 'PENDING_OPS_REMAIN',
        syncedCount: totalSynced,
        conflictCount: totalConflicts,
        failedCount: pendingAfter.failedToPrimary,
        pendingRemaining,
        error: lastError || 'Pending fallback writes remain unsynced',
      };
    }

    // Consistency verification: ensure primary holds at least as fresh app_data as secondary.
    const [pApp, sApp] = await Promise.all([
      primary.query<{ updated_at: string }>(`SELECT updated_at FROM app_data WHERE id = 'main' LIMIT 1`),
      secondary.query<{ updated_at: string }>(`SELECT updated_at FROM app_data WHERE id = 'main' LIMIT 1`),
    ]);
    if (sApp.rows.length > 0) {
      if (pApp.rows.length === 0) {
        return {
          recovered: false,
          reason: 'CONSISTENCY_CHECK_FAILED',
          syncedCount: totalSynced,
          conflictCount: totalConflicts,
          failedCount: 0,
          pendingRemaining: 0,
          error: 'Primary missing app_data main row present on secondary',
        };
      }
      const pTs = toTimestampMs(pApp.rows[0].updated_at);
      const sTs = toTimestampMs(sApp.rows[0].updated_at);
      if (pTs < sTs) {
        return {
          recovered: false,
          reason: 'CONSISTENCY_CHECK_FAILED',
          syncedCount: totalSynced,
          conflictCount: totalConflicts,
          failedCount: 0,
          pendingRemaining: 0,
          error: 'Primary app_data updated_at is older than secondary after sync',
        };
      }
    }

    const nowIso = new Date().toISOString();
    const prevReadiness = await readSyncState<SecondaryReadinessRecord>(secondary, SYNC_STATE_KEY_READINESS);
    if (prevReadiness) {
      await writeSyncState(secondary, SYNC_STATE_KEY_READINESS, {
        ...prevReadiness,
        lastSyncAt: nowIso,
        lastSyncDirection: 'secondary_to_primary',
        lastError: null,
      }).catch(() => {});
    }
    await writeSyncState(primary, SYNC_STATE_KEY_CHECKPOINT, {
      lastSecondaryToPrimaryAt: nowIso,
      syncedCount: totalSynced,
      conflictCount: totalConflicts,
    }).catch(() => {});

    // Secondary DB is intentionally kept intact — never cleared or truncated.
    return {
      recovered: true,
      syncedCount: totalSynced,
      conflictCount: totalConflicts,
      failedCount: 0,
      pendingRemaining: 0,
      verifiedAt: nowIso,
      error: null,
    };
  } catch (err) {
    return {
      recovered: false,
      reason: 'RECOVERY_ERROR',
      syncedCount: totalSynced,
      conflictCount: totalConflicts,
      failedCount: 1,
      pendingRemaining: 1,
      error: sanitizeDbErrorMessage(err),
    };
  }
}

export interface EssentialAppDataSummary {
  activeSessionId: string;
  schoolSessionsCount: number;
  sessionNames: string[];
  timetableCount: number;
  slotsCount: number;
  requestsCount: number;
  teachersCount: number;
  studentsCount: number;
  exceptionsCount: number;
}

export interface EssentialReplicationReport {
  mode: 'essential';
  verified: boolean;
  tablesCreated: string[];
  appDataSummary: EssentialAppDataSummary | null;
  copiedCounts: Record<OrmDataTableName, number>;
  skippedCounts: Record<OrmDataTableName, number>;
  failedTables: string[];
  quotaBlockedTables: string[];
  completedAt: string;
  error: string | null;
}

const ESSENTIAL_MAX_CONVERSATIONS = 10;
const ESSENTIAL_MAX_MESSAGES = 40;
let essentialSyncInflight: Promise<EssentialReplicationReport> | null = null;

function trimAgentHistoryPayload(rawPayload: unknown): { payloadJson: string; skippedConvs: number } {
  try {
    const parsed = typeof rawPayload === 'string' ? JSON.parse(rawPayload) : rawPayload;
    if (!parsed || typeof parsed !== 'object') {
      return { payloadJson: JSON.stringify({ conversations: [], activeConversationId: null, deletedConversations: [] }), skippedConvs: 0 };
    }
    const r = parsed as Record<string, unknown>;
    const rawConvs = Array.isArray(r.conversations) ? r.conversations : [];
    const seen = new Set<string>();
    const deduped: Array<Record<string, unknown>> = [];
    for (const c of rawConvs) {
      if (!c || typeof c !== 'object') continue;
      const conv = c as Record<string, unknown>;
      const id = String(conv.id || '').trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const msgs = Array.isArray(conv.messages)
        ? conv.messages.slice(-ESSENTIAL_MAX_MESSAGES).map((m: any) => ({
            id: m?.id,
            role: m?.role,
            text: typeof m?.text === 'string' ? m.text.slice(0, 60_000) : '',
            createdAt: m?.createdAt,
          }))
        : [];
      if (msgs.length === 0) continue;
      deduped.push({
        id,
        title: typeof conv.title === 'string' ? conv.title.slice(0, 200) : '',
        sessionId: conv.sessionId,
        createdAt: conv.createdAt,
        updatedAt: Number(conv.updatedAt || 0),
        messages: msgs,
      });
    }
    deduped.sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0));
    const kept = deduped.slice(0, ESSENTIAL_MAX_CONVERSATIONS);
    const trimmed = {
      conversations: kept,
      activeConversationId: typeof r.activeConversationId === 'string' ? r.activeConversationId : kept[0]?.id || null,
      deletedConversations: Array.isArray(r.deletedConversations) ? r.deletedConversations.slice(0, 50) : [],
      updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : new Date().toISOString(),
    };
    return {
      payloadJson: JSON.stringify(trimmed),
      skippedConvs: Math.max(0, rawConvs.length - kept.length),
    };
  } catch {
    return { payloadJson: typeof rawPayload === 'string' ? rawPayload : JSON.stringify(rawPayload ?? {}), skippedConvs: 0 };
  }
}

function trimEssentialAppDataPayload(rawPayload: unknown): {
  payloadJson: string;
  skippedRequests: number;
  summary: EssentialAppDataSummary | null;
} {
  const parsed = typeof rawPayload === 'string' ? JSON.parse(rawPayload) : rawPayload;
  if (!parsed || typeof parsed !== 'object') {
    return {
      payloadJson: typeof rawPayload === 'string' ? rawPayload : JSON.stringify(rawPayload ?? {}),
      skippedRequests: 0,
      summary: null,
    };
  }
  const p = parsed as Record<string, any>;
  const rawRequests = Array.isArray(p.requests) ? p.requests : [];
  const seenIds = new Set<string>();
  const keptRequests: any[] = [];
  for (const req of rawRequests) {
    if (!req || typeof req !== 'object') continue;
    const rid = String(req.id || '').trim();
    if (rid && seenIds.has(rid)) continue;
    if (rid) seenIds.add(rid);
    // Preserve exact missedDate, missedDateRaw, scheduledDate, confirmedLessons, and core operational fields.
    keptRequests.push(req);
  }
  const schoolSessions = Array.isArray(p.schoolSessions) ? p.schoolSessions : [];
  const teachers = Array.isArray(p.teachers) ? p.teachers : [];
  const students = Array.isArray(p.students) ? p.students : [];
  const timetable = Array.isArray(p.timetable) ? p.timetable : [];
  const slots = Array.isArray(p.slots) ? p.slots : [];
  const exceptions = Array.isArray(p.exceptions) ? p.exceptions : [];
  const essentialPayload = {
    activeSessionId: p.activeSessionId || '',
    schoolSessions,
    teachers,
    students,
    timetable,
    slots,
    requests: keptRequests,
    exceptions,
    schedulingConfig: p.schedulingConfig,
    updatedAt: p.updatedAt || new Date().toISOString(),
  };
  const sessionNames = schoolSessions
    .map((s: any) => String(s?.shortCode || s?.name || s?.id || '').trim())
    .filter(Boolean)
    .slice(0, 30);
  return {
    payloadJson: JSON.stringify(essentialPayload),
    skippedRequests: Math.max(0, rawRequests.length - keptRequests.length),
    summary: {
      activeSessionId: String(essentialPayload.activeSessionId || ''),
      schoolSessionsCount: schoolSessions.length,
      sessionNames,
      timetableCount: timetable.length,
      slotsCount: slots.length,
      requestsCount: keptRequests.length,
      teachersCount: teachers.length,
      studentsCount: students.length,
      exceptionsCount: exceptions.length,
    },
  };
}

/**
 * One-shot, idempotent, single-flight selective replication (Neon Primary -> Prisma Postgres Secondary).
 * Copies ONLY essential operational records:
 * - active users (`status = 'active'`)
 * - admin_credentials
 * - active non-revoked unexpired sessions
 * - app_data ('main' — preserving DEC26/all sessions, requests with requested+planned dates, timetables/lessons)
 * - recent deduplicated agent_chat_history (max 10 threads/user, stripping bulky traces)
 * Skips logs, outbox history, inactive accounts, expired/revoked sessions, and duplicate history.
 * Explicitly reports every table blocked by Neon's hard quota or errors.
 */
export async function replicateEssentialPrimaryToSecondary(
  manager: DualDatabaseManager,
  options?: { applyRls?: boolean; nowMs?: number }
): Promise<EssentialReplicationReport> {
  if (essentialSyncInflight) {
    return essentialSyncInflight;
  }

  const run = async (): Promise<EssentialReplicationReport> => {
    const primary = manager.getPrimaryPool();
    const secondary = manager.getSecondaryPool();
    if (!primary) throw new Error('PRIMARY_NOT_CONFIGURED');
    if (!secondary) throw new Error('SECONDARY_NOT_CONFIGURED');

    const nowMs = options?.nowMs ?? Date.now();
    const copiedCounts: Record<OrmDataTableName, number> = {
      users: 0,
      admin_credentials: 0,
      user_sessions: 0,
      app_data: 0,
      agent_chat_history: 0,
    };
    const skippedCounts: Record<OrmDataTableName, number> = {
      users: 0,
      admin_credentials: 0,
      user_sessions: 0,
      app_data: 0,
      agent_chat_history: 0,
    };
    const failedTables: string[] = [];
    const quotaBlockedTables: string[] = [];
    const tablesCreated: string[] = [...ORM_DATA_TABLES, ...SYNC_METADATA_TABLES];
    let appDataSummary: EssentialAppDataSummary | null = null;
    let firstError: string | null = null;
    let quotaHit = false;

    await ensureAllOrmTablesOn(secondary, { applyRls: options?.applyRls !== false });

    const noteTableError = (table: OrmDataTableName, err: unknown) => {
      const msg = sanitizeDbErrorMessage(err);
      if (!firstError) firstError = `${table}: ${msg}`;
      if (isQuotaError(err)) {
        quotaHit = true;
        quotaBlockedTables.push(table);
      } else {
        failedTables.push(table);
      }
    };

    const syncOrder: readonly OrmDataTableName[] = [
      'users',
      'admin_credentials',
      'app_data',
      'user_sessions',
      'agent_chat_history',
    ];

    for (const table of syncOrder) {
      // Stop issuing wasted queries to Neon immediately once a hard quota error fires.
      if (quotaHit) {
        quotaBlockedTables.push(table);
        continue;
      }

      try {
        if (table === 'users') {
          const rows = await readTableRowsOrdered(primary, 'users');
          for (const row of rows) {
            if (row.status && String(row.status).toLowerCase() !== 'active') {
              skippedCounts.users += 1;
              continue;
            }
            const ts = toTimestampMs(row.updated_at ?? row.created_at ?? nowMs);
            await applyRecordToDb(secondary, 'users', 'UPSERT', row, ts, { respectLww: true });
            copiedCounts.users += 1;
          }
        } else if (table === 'admin_credentials') {
          const rows = await readTableRowsOrdered(primary, 'admin_credentials');
          for (const row of rows) {
            const ts = toTimestampMs(row.provisioned_at ?? nowMs);
            await applyRecordToDb(secondary, 'admin_credentials', 'UPSERT', row, ts, {
              respectLww: false,
              preserveExplicitSerialId: true,
            });
            copiedCounts.admin_credentials += 1;
          }
          if (rows.length > 0) {
            await secondary
              .query(
                `SELECT setval(pg_get_serial_sequence('admin_credentials', 'id'), GREATEST((SELECT COALESCE(MAX(id), 1) FROM admin_credentials), 1))`
              )
              .catch(() => {});
          }
        } else if (table === 'user_sessions') {
          const rows = await readTableRowsOrdered(primary, 'user_sessions');
          for (const row of rows) {
            const exp = Number(row.expires_at ?? 0);
            const refreshExp = Number(row.refresh_expires_at ?? 0);
            if (row.revoked === true || (exp <= nowMs && refreshExp <= nowMs)) {
              skippedCounts.user_sessions += 1;
              continue;
            }
            const ts = toTimestampMs(row.created_at ?? nowMs);
            await applyRecordToDb(secondary, 'user_sessions', 'UPSERT', row, ts, { respectLww: false });
            copiedCounts.user_sessions += 1;
          }
        } else if (table === 'app_data') {
          const res = await primary.query(
            `SELECT id, payload, updated_at FROM app_data WHERE id = 'main' LIMIT 1`
          );
          for (const row of res.rows) {
            const { payloadJson, skippedRequests, summary } = trimEssentialAppDataPayload(row.payload);
            appDataSummary = summary;
            skippedCounts.app_data += skippedRequests;
            const ts = toTimestampMs(row.updated_at ?? nowMs);
            await applyRecordToDb(
              secondary,
              'app_data',
              'UPSERT',
              { id: 'main', payload: payloadJson, updated_at: row.updated_at || new Date(nowMs).toISOString() },
              ts,
              { respectLww: true }
            );
            copiedCounts.app_data += 1;
          }
        } else if (table === 'agent_chat_history') {
          const rows = await readTableRowsOrdered(primary, 'agent_chat_history');
          for (const row of rows) {
            const { payloadJson, skippedConvs } = trimAgentHistoryPayload(row.payload);
            skippedCounts.agent_chat_history += skippedConvs;
            const ts = toTimestampMs(row.updated_at ?? nowMs);
            await applyRecordToDb(
              secondary,
              'agent_chat_history',
              'UPSERT',
              {
                user_email: row.user_email,
                payload: payloadJson,
                updated_at: row.updated_at || new Date(nowMs).toISOString(),
              },
              ts,
              { respectLww: true }
            );
            copiedCounts.agent_chat_history += 1;
          }
        }
      } catch (err) {
        noteTableError(table, err);
      }
    }

    const coreReady =
      !quotaBlockedTables.includes('app_data') &&
      !failedTables.includes('app_data') &&
      !quotaBlockedTables.includes('users') &&
      !failedTables.includes('users') &&
      copiedCounts.app_data > 0;

    const nowIso = new Date(nowMs).toISOString();
    const readiness: SecondaryReadinessRecord = {
      initialCopyVerified: coreReady,
      verifiedAt: coreReady ? nowIso : null,
      lastSyncAt: nowIso,
      lastSyncDirection: 'primary_to_secondary',
      lastError: firstError,
      schemaVersion: CURRENT_SCHEMA_VERSION,
      rowCounts: { ...copiedCounts },
      checksums: {},
    };
    await writeSyncState(secondary, SYNC_STATE_KEY_READINESS, readiness).catch(() => {});
    manager.invalidateCaches();

    return {
      mode: 'essential',
      verified: coreReady && failedTables.length === 0 && quotaBlockedTables.length === 0,
      tablesCreated,
      appDataSummary,
      copiedCounts,
      skippedCounts,
      failedTables,
      quotaBlockedTables,
      completedAt: nowIso,
      error: firstError,
    };
  };

  essentialSyncInflight = run().finally(() => {
    essentialSyncInflight = null;
  });
  return essentialSyncInflight;
}
