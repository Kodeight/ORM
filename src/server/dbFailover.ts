/**
 * @file dbFailover.ts
 * Centralized dual-database router, outage classifier, health probe, circuit breaker,
 * failover readiness gate, and automatic recovery state machine.
 *
 * Primary:   Neon PostgreSQL (DATABASE_URL — permanent primary).
 * Secondary: Prisma Postgres (automatic fallback ONLY when verified ready).
 *
 * Safe by design:
 * - Distinguishes real DB outages (network/timeout/shutdown/Neon quota) from SQL/validation errors.
 * - Never activates failover if secondary is unconfigured, unreachable, or lacks a verified copy.
 * - Keeps secondary active during recovery while pending writes sync back to Neon.
 * - Uses injectable pool interfaces so all failover scenarios (A–I) are testable without live DBs.
 */

import {
  DatabaseUnavailableError,
  DB_ROUTE_MAPPING,
  getSanitizedDbConfigDiagnostics,
  isQuotaError,
  sanitizeDbErrorMessage,
  type DbRouteMappingEntry,
  type SanitizedDbConfigDiagnostics,
} from './dbConfig.ts';
import { ORM_DATA_TABLES, SYNC_METADATA_TABLES, type DbClientLike } from './dbSchema.ts';

if (typeof window !== 'undefined') {
  throw new Error('FATAL: src/server/dbFailover.ts is server-only and must never be loaded in browser bundles.');
}

export type DbRole = 'primary' | 'secondary';
export type FailoverMode = 'normal' | 'failover_active' | 'recovering';

export interface SecondaryReadinessRecord {
  initialCopyVerified: boolean;
  verifiedAt: string | null;
  lastSyncAt: string | null;
  lastSyncDirection: 'primary_to_secondary' | 'secondary_to_primary' | null;
  lastError: string | null;
  schemaVersion: string | null;
  rowCounts: Record<string, number>;
  checksums: Record<string, string>;
  pendingToSecondary?: number;
  pendingToPrimary?: number;
}

export interface RecoveryResult {
  recovered: boolean;
  reason?: string;
  syncedCount: number;
  conflictCount: number;
  failedCount: number;
  pendingRemaining: number;
  verifiedAt?: string | null;
  error?: string | null;
}

export interface RoleDiagnosticsReport {
  role: DbRole;
  configured: boolean;
  reachable: boolean;
  latencyMs: number | null;
  quotaBlocked: boolean;
  errorCode: string | null;
  error: string | null;
  schemaReady: boolean;
  missingTables: string[];
  tableRowCounts: Record<string, number>;
}

export interface DualDbStatusSnapshot {
  mode: FailoverMode;
  activeDb: DbRole | 'none';
  routeMapping: readonly DbRouteMappingEntry[];
  config: SanitizedDbConfigDiagnostics;
  primary: {
    configured: boolean;
    healthy: boolean | null;
    latencyMs: number | null;
    quotaBlocked: boolean;
    lastCheckedAt: string | null;
    lastError: string | null;
    consecutiveFailures: number;
  };
  secondary: {
    configured: boolean;
    healthy: boolean | null;
    latencyMs: number | null;
    quotaBlocked: boolean;
    ready: boolean;
    readinessVerifiedAt: string | null;
    lastCheckedAt: string | null;
    lastError: string | null;
    lastSyncAt: string | null;
    lastSyncDirection: 'primary_to_secondary' | 'secondary_to_primary' | null;
    rowCounts: Record<string, number>;
  };
  circuitOpenUntil: string | null;
  lastFailoverAt: string | null;
  lastRecoveryAt: string | null;
  lastRecoveryError: string | null;
}

export interface DualDbExecutionResult<T> {
  result: T;
  role: DbRole;
  failedOver: boolean;
}

export interface DualDbManagerDeps {
  getPrimaryPool: () => DbClientLike | null;
  getSecondaryPool: () => DbClientLike | null;
  failoverEnabled?: boolean;
  healthTimeoutMs?: number;
  healthCacheTtlMs?: number;
  circuitCooldownMs?: number;
  quotaCooldownMs?: number;
  outageRetryCount?: number;
  now?: () => number;
  getConfigDiagnostics?: () => SanitizedDbConfigDiagnostics;
  readSecondaryReadiness?: (pool: DbClientLike) => Promise<SecondaryReadinessRecord | null>;
  onRecoveryCheck?: (manager: DualDatabaseManager) => Promise<RecoveryResult>;
  onStateChange?: (event: string, detail: Record<string, unknown>) => void;
}

export const SYNC_STATE_KEY_READINESS = 'secondary_readiness';
export const SYNC_STATE_KEY_CHECKPOINT = 'replication_checkpoint';

const NON_OUTAGE_ERROR_PREFIXES = [
  'INVALID_',
  'MISSING_',
  'REFUSES_',
  'PROFILE_',
  'USER_',
  'SECONDARY_ALREADY_POPULATED',
  'SECONDARY_COLLIDES_WITH_PRIMARY',
  'SECONDARY_INCOMPATIBLE_PROTOCOL',
];

const OUTAGE_SQLSTATES = new Set([
  '08000',
  '08001',
  '08003',
  '08004',
  '08006',
  '08007',
  '08P01',
  '57P01',
  '57P02',
  '57P03',
  '53300',
  '53400',
]);

const OUTAGE_NET_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ECONNABORTED',
]);

const OUTAGE_HTTP_STATUSES = new Set([429, 502, 503, 504]);

const OUTAGE_MESSAGE_PATTERN =
  /econnrefused|enotfound|econnreset|etimedout|epipe|eai_again|ehostunreach|enetunreach|connection timeout|timeout expired|connection terminated|socket hang up|server closed the connection|cannot connect now|shutting down|too many clients|too many requests|remaining connection slots|compute is suspended|endpoint is disabled|endpoint.*unavailable|service unavailable|\b503\b|exceeded the data transfer|data transfer quota|network transfer|transfer limit|compute time quota|usage limit|quota exceeded|transfer allowance|bandwidth limit|over quota|account exceeded|project has exceeded|database_quota_exceeded|control plane|db_probe_timeout|database unavailable|all_databases_unavailable/i;

/**
 * Strictly distinguishes real availability/connectivity/quota outages from SQL syntax,
 * schema, constraint, or business-logic validation errors.
 */
export function isOutageError(err: unknown): boolean {
  if (!err) return false;
  const anyErr = err as { code?: unknown; status?: unknown; statusCode?: unknown; message?: unknown; cause?: unknown };
  const msg = String(anyErr?.message || err || '');
  const code = String(anyErr?.code || '').toUpperCase();
  const httpStatus = Number(anyErr?.status ?? anyErr?.statusCode ?? 0);

  // Business-logic / validation error codes never trigger failover.
  if (NON_OUTAGE_ERROR_PREFIXES.some((p) => msg.startsWith(p))) {
    return false;
  }

  // PostgreSQL SQLSTATE classes: 22 (data), 23 (constraint), 42 (syntax/undefined object)
  if (/^(22|23|42)[0-9A-Z]{3}$/.test(code)) {
    return false;
  }

  if (OUTAGE_NET_CODES.has(code) || OUTAGE_SQLSTATES.has(code) || OUTAGE_HTTP_STATUSES.has(httpStatus)) {
    return true;
  }

  if (OUTAGE_MESSAGE_PATTERN.test(msg)) {
    return true;
  }

  if (anyErr?.cause && anyErr.cause !== err) {
    return isOutageError(anyErr.cause);
  }

  return false;
}

export async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, code = 'DB_PROBE_TIMEOUT'): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          const e = new Error(code) as Error & { code: string };
          e.code = 'ETIMEDOUT';
          reject(e);
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function defaultReadSecondaryReadiness(
  pool: DbClientLike
): Promise<SecondaryReadinessRecord | null> {
  try {
    const res = await pool.query<{ value_json: string }>(
      `SELECT value_json FROM db_sync_state WHERE key = $1 LIMIT 1`,
      [SYNC_STATE_KEY_READINESS]
    );
    if (!res.rows || res.rows.length === 0 || !res.rows[0]?.value_json) {
      return null;
    }
    const parsed = JSON.parse(res.rows[0].value_json) as SecondaryReadinessRecord;
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      initialCopyVerified: parsed.initialCopyVerified === true,
      verifiedAt: parsed.verifiedAt || null,
      lastSyncAt: parsed.lastSyncAt || null,
      lastSyncDirection: parsed.lastSyncDirection || null,
      lastError: parsed.lastError || null,
      schemaVersion: parsed.schemaVersion || null,
      rowCounts: parsed.rowCounts && typeof parsed.rowCounts === 'object' ? parsed.rowCounts : {},
      checksums: parsed.checksums && typeof parsed.checksums === 'object' ? parsed.checksums : {},
    };
  } catch {
    return null;
  }
}

async function hasPopulatedFallbackData(pool: DbClientLike, timeoutMs: number): Promise<boolean> {
  try {
    const appRes = await withTimeout(
      pool.query<{ present: boolean }>(`SELECT EXISTS (SELECT 1 FROM app_data WHERE id = 'main') AS present`),
      timeoutMs
    );
    if (appRes.rows?.[0]?.present === true) return true;
  } catch {
    /* table may not exist */
  }
  try {
    const userRes = await withTimeout(
      pool.query<{ present: boolean }>(`SELECT EXISTS (SELECT 1 FROM users LIMIT 1) AS present`),
      timeoutMs
    );
    if (userRes.rows?.[0]?.present === true) return true;
  } catch {
    /* table may not exist */
  }
  return false;
}

export class DualDatabaseManager {
  private readonly deps: DualDbManagerDeps;
  private mode: FailoverMode = 'normal';
  private primaryHealthy: boolean | null = null;
  private secondaryHealthy: boolean | null = null;
  private primaryLastCheckMs = 0;
  private secondaryLastCheckMs = 0;
  private primaryLastError: string | null = null;
  private secondaryLastError: string | null = null;
  private primaryLatencyMs: number | null = null;
  private secondaryLatencyMs: number | null = null;
  private primaryQuotaBlocked = false;
  private secondaryQuotaBlocked = false;
  private consecutivePrimaryFailures = 0;
  private circuitOpenUntilMs = 0;
  private lastFailoverAt: string | null = null;
  private lastRecoveryAt: string | null = null;
  private lastRecoveryError: string | null = null;
  private readinessCache: SecondaryReadinessRecord | null = null;
  private readinessCheckedMs = 0;
  private recoveryInflight: Promise<RecoveryResult> | null = null;
  private recoveryHandler: ((manager: DualDatabaseManager) => Promise<RecoveryResult>) | null = null;

  constructor(deps: DualDbManagerDeps) {
    this.deps = deps;
    if (deps.onRecoveryCheck) {
      this.recoveryHandler = deps.onRecoveryCheck;
    }
  }

  private nowMs(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private get failoverEnabled(): boolean {
    return this.deps.failoverEnabled !== false;
  }

  private get healthTimeoutMs(): number {
    return this.deps.healthTimeoutMs ?? 2_500;
  }

  private get healthCacheTtlMs(): number {
    return this.deps.healthCacheTtlMs ?? 15_000;
  }

  private get circuitCooldownMs(): number {
    return this.deps.circuitCooldownMs ?? 30_000;
  }

  private get quotaCooldownMs(): number {
    return this.deps.quotaCooldownMs ?? 10 * 60_000;
  }

  private get outageRetryCount(): number {
    return this.deps.outageRetryCount ?? 1;
  }

  public setRecoveryHandler(fn: (manager: DualDatabaseManager) => Promise<RecoveryResult>): void {
    this.recoveryHandler = fn;
  }

  public getPrimaryPool(): DbClientLike | null {
    return this.deps.getPrimaryPool();
  }

  public getSecondaryPool(): DbClientLike | null {
    return this.deps.getSecondaryPool();
  }

  public getPool(role: DbRole): DbClientLike | null {
    return role === 'primary' ? this.getPrimaryPool() : this.getSecondaryPool();
  }

  public hasAnyConfiguredPool(): boolean {
    return Boolean(this.getPrimaryPool() || this.getSecondaryPool());
  }

  public getMode(): FailoverMode {
    return this.mode;
  }

  public isPrimaryQuotaBlocked(): boolean {
    return this.primaryQuotaBlocked;
  }

  public isSecondaryQuotaBlocked(): boolean {
    if (!this.secondaryQuotaBlocked) return false;
    if (this.secondaryLastCheckMs > 0 && this.nowMs() - this.secondaryLastCheckMs >= this.quotaCooldownMs) {
      return false;
    }
    return true;
  }

  public markSecondaryQuotaBlocked(reason: string): void {
    this.secondaryHealthy = false;
    this.secondaryQuotaBlocked = true;
    this.secondaryLastCheckMs = this.nowMs();
    this.secondaryLastError = sanitizeDbErrorMessage(reason);
  }

  public getActiveRole(): DbRole | 'none' {
    const primary = this.getPrimaryPool();
    const secondary = this.getSecondaryPool();
    if (!primary && !secondary) return 'none';
    if (this.mode === 'failover_active' || this.mode === 'recovering') {
      return secondary ? 'secondary' : primary ? 'primary' : 'none';
    }
    return primary ? 'primary' : secondary ? 'secondary' : 'none';
  }

  public getActivePool(): DbClientLike | null {
    const role = this.getActiveRole();
    return role === 'none' ? null : this.getPool(role);
  }

  /**
   * Invalidates cached readiness/health state (e.g., after replication completes or on tests).
   */
  public invalidateCaches(): void {
    this.primaryLastCheckMs = 0;
    this.secondaryLastCheckMs = 0;
    this.readinessCheckedMs = 0;
  }

  public async probeRole(role: DbRole, force = false): Promise<{ ok: boolean; error: string | null }> {
    const pool = this.getPool(role);
    if (!pool) {
      return { ok: false, error: role === 'primary' ? 'PRIMARY_NOT_CONFIGURED' : 'SECONDARY_NOT_CONFIGURED' };
    }

    const now = this.nowMs();
    const lastCheck = role === 'primary' ? this.primaryLastCheckMs : this.secondaryLastCheckMs;
    const cachedHealth = role === 'primary' ? this.primaryHealthy : this.secondaryHealthy;
    const cachedErr = role === 'primary' ? this.primaryLastError : this.secondaryLastError;

    if (!force && lastCheck > 0 && now - lastCheck < this.healthCacheTtlMs && cachedHealth !== null) {
      return { ok: cachedHealth, error: cachedErr };
    }

    let lastErr: unknown = null;
    for (let attempt = 0; attempt <= this.outageRetryCount; attempt += 1) {
      const started = this.nowMs();
      try {
        await withTimeout(pool.query('SELECT 1 AS ok'), this.healthTimeoutMs);
        const latencyMs = Math.max(0, this.nowMs() - started);
        if (role === 'primary') {
          this.primaryHealthy = true;
          this.primaryLastCheckMs = now;
          this.primaryLastError = null;
          this.primaryLatencyMs = latencyMs;
          this.primaryQuotaBlocked = false;
          this.consecutivePrimaryFailures = 0;
        } else {
          this.secondaryHealthy = true;
          this.secondaryLastCheckMs = now;
          this.secondaryLastError = null;
          this.secondaryLatencyMs = latencyMs;
          this.secondaryQuotaBlocked = false;
        }
        return { ok: true, error: null };
      } catch (err) {
        lastErr = err;
        // Never waste a retry against a hard quota-blocked database (eco mode).
        if (!isOutageError(err) || isQuotaError(err)) break;
      }
    }

    const sanitized = sanitizeDbErrorMessage(lastErr);
    const quotaHit = isQuotaError(lastErr);
    if (role === 'primary') {
      this.primaryHealthy = false;
      this.primaryLastCheckMs = now;
      this.primaryLastError = sanitized;
      this.primaryLatencyMs = null;
      this.primaryQuotaBlocked = quotaHit;
      this.consecutivePrimaryFailures += 1;
    } else {
      this.secondaryHealthy = false;
      this.secondaryLastCheckMs = now;
      this.secondaryLastError = sanitized;
      this.secondaryLatencyMs = null;
      this.secondaryQuotaBlocked = quotaHit;
    }
    return { ok: false, error: sanitized };
  }

  public async getSecondaryReadiness(force = false): Promise<SecondaryReadinessRecord | null> {
    const secondary = this.getSecondaryPool();
    if (!secondary) return null;
    const now = this.nowMs();
    if (!force && this.readinessCheckedMs > 0 && now - this.readinessCheckedMs < this.healthCacheTtlMs) {
      return this.readinessCache;
    }
    const reader = this.deps.readSecondaryReadiness || defaultReadSecondaryReadiness;
    const record = await withTimeout(reader(secondary), this.healthTimeoutMs).catch(() => null);
    this.readinessCache = record;
    this.readinessCheckedMs = now;
    return record;
  }

  public async isSecondaryReadyForFailover(force = false): Promise<boolean> {
    if (!this.failoverEnabled) return false;
    const secondary = this.getSecondaryPool();
    if (!secondary) return false;
    const probe = await this.probeRole('secondary', force);
    if (!probe.ok) return false;
    const readiness = await this.getSecondaryReadiness(force);
    return Boolean(readiness && readiness.initialCopyVerified === true);
  }

  private emit(event: string, detail: Record<string, unknown>): void {
    try {
      this.deps.onStateChange?.(event, detail);
    } catch {
      /* never let listeners break DB routing */
    }
  }

  private enterFailover(reason: string, quotaHit = false): void {
    const now = this.nowMs();
    this.mode = 'failover_active';
    const cooldown = quotaHit ? this.quotaCooldownMs : this.circuitCooldownMs;
    this.circuitOpenUntilMs = now + cooldown;
    this.lastFailoverAt = new Date(now).toISOString();
    this.primaryHealthy = false;
    this.primaryLastCheckMs = now;
    this.primaryLastError = sanitizeDbErrorMessage(reason);
    this.primaryQuotaBlocked = quotaHit;
    this.consecutivePrimaryFailures += 1;
    this.emit('failover_activated', {
      reason: this.primaryLastError,
      quotaBlocked: quotaHit,
      circuitOpenUntil: new Date(this.circuitOpenUntilMs).toISOString(),
    });
  }

  /**
   * Forces mode to recovering while recovery sync runs (keeps secondary active).
   */
  public markRecovering(): void {
    if (this.mode === 'failover_active') {
      this.mode = 'recovering';
      this.emit('recovery_started', { at: new Date(this.nowMs()).toISOString() });
    }
  }

  /**
   * Completes recovery ONLY when caller has verified 0 pending ops + consistency.
   */
  public completeRecoveryToPrimary(): void {
    const now = this.nowMs();
    this.mode = 'normal';
    this.circuitOpenUntilMs = 0;
    this.consecutivePrimaryFailures = 0;
    this.primaryHealthy = true;
    this.primaryQuotaBlocked = false;
    this.primaryLastCheckMs = now;
    this.primaryLastError = null;
    this.lastRecoveryAt = new Date(now).toISOString();
    this.lastRecoveryError = null;
    this.emit('recovery_completed', { at: this.lastRecoveryAt });
  }

  public failRecoveryStayOnSecondary(errorMessage: string): void {
    const now = this.nowMs();
    this.mode = 'failover_active';
    const cooldown = this.primaryQuotaBlocked ? this.quotaCooldownMs : this.circuitCooldownMs;
    this.circuitOpenUntilMs = now + cooldown;
    this.lastRecoveryError = sanitizeDbErrorMessage(errorMessage);
    this.emit('recovery_failed', { error: this.lastRecoveryError });
  }

  /**
   * Triggers a recovery check against Neon if currently in failover_active.
   * Safe against concurrent calls (deduplicated via single inflight promise).
   */
  public async tryRecoverToPrimary(force = false): Promise<RecoveryResult> {
    if (this.mode === 'normal') {
      return { recovered: true, reason: 'ALREADY_ON_PRIMARY', syncedCount: 0, conflictCount: 0, failedCount: 0, pendingRemaining: 0 };
    }
    if (this.recoveryInflight) {
      return this.recoveryInflight;
    }

    const now = this.nowMs();
    if (!force && now < this.circuitOpenUntilMs) {
      return { recovered: false, reason: 'COOLDOWN_ACTIVE', syncedCount: 0, conflictCount: 0, failedCount: 0, pendingRemaining: 0 };
    }

    if (!this.recoveryHandler) {
      return { recovered: false, reason: 'NO_RECOVERY_HANDLER', syncedCount: 0, conflictCount: 0, failedCount: 0, pendingRemaining: 0 };
    }

    const p = (async (): Promise<RecoveryResult> => {
      const probe = await this.probeRole('primary', true);
      if (!probe.ok) {
        const cooldown = this.primaryQuotaBlocked ? this.quotaCooldownMs : this.circuitCooldownMs;
        this.circuitOpenUntilMs = this.nowMs() + cooldown;
        return {
          recovered: false,
          reason: this.primaryQuotaBlocked ? 'PRIMARY_QUOTA_EXCEEDED' : 'PRIMARY_STILL_UNAVAILABLE',
          syncedCount: 0,
          conflictCount: 0,
          failedCount: 0,
          pendingRemaining: 0,
          error: probe.error,
        };
      }

      this.markRecovering();
      try {
        const res = await this.recoveryHandler!(this);
        if (res.recovered && res.pendingRemaining === 0 && res.failedCount === 0) {
          this.completeRecoveryToPrimary();
          return res;
        }
        this.failRecoveryStayOnSecondary(res.error || res.reason || 'RECOVERY_INCOMPLETE');
        return { ...res, recovered: false };
      } catch (err) {
        const msg = sanitizeDbErrorMessage(err);
        this.failRecoveryStayOnSecondary(msg);
        return {
          recovered: false,
          reason: 'RECOVERY_EXCEPTION',
          syncedCount: 0,
          conflictCount: 0,
          failedCount: 0,
          pendingRemaining: 0,
          error: msg,
        };
      }
    })().finally(() => {
      this.recoveryInflight = null;
    });

    this.recoveryInflight = p;
    return p;
  }

  /**
   * Executes a DB operation against the active database with automatic failover
   * on genuine primary outages when secondary is verified ready.
   * SQL/validation errors are rethrown immediately without switching databases.
   */
  public async execute<T>(
    opName: string,
    fn: (pool: DbClientLike, role: DbRole) => Promise<T>,
    options?: { allowFailover?: boolean; skipRecoveryCheck?: boolean }
  ): Promise<DualDbExecutionResult<T>> {
    const primary = this.getPrimaryPool();
    const secondary = this.getSecondaryPool();
    if (!primary && !secondary) {
      throw new Error('NO_DATABASE_CONFIGURED');
    }

    // Strict eco mode: never fire unsolicited background polling/retries against
    // a quota-blocked or failed primary during normal user requests. Recovery back
    // to Neon runs only when explicitly invoked via tryRecoverToPrimary(true).
    const activeRole = this.getActiveRole();
    if (activeRole === 'none') {
      throw new Error('NO_DATABASE_CONFIGURED');
    }

    // Serving from secondary (failover or recovering, or primary absent)
    if (activeRole === 'secondary' && secondary) {
      try {
        const result = await fn(secondary, 'secondary');
        this.secondaryHealthy = true;
        this.secondaryQuotaBlocked = false;
        this.secondaryLastCheckMs = this.nowMs();
        this.secondaryLastError = null;
        return { result, role: 'secondary', failedOver: this.mode !== 'normal' };
      } catch (err) {
        if (isOutageError(err)) {
          const secQuota = isQuotaError(err);
          this.secondaryHealthy = false;
          this.secondaryQuotaBlocked = secQuota;
          this.secondaryLastCheckMs = this.nowMs();
          this.secondaryLastError = sanitizeDbErrorMessage(err);
          const anyQuota = secQuota || this.primaryQuotaBlocked;
          throw new DatabaseUnavailableError(
            anyQuota ? 'DATABASE_QUOTA_EXCEEDED' : 'ALL_DATABASES_UNAVAILABLE',
            `${anyQuota ? 'DATABASE_QUOTA_EXCEEDED' : 'ALL_DATABASES_UNAVAILABLE'}: ${opName} (${this.secondaryLastError})`,
            anyQuota
          );
        }
        throw err;
      }
    }

    // Primary path
    if (!primary) {
      throw new DatabaseUnavailableError('ALL_DATABASES_UNAVAILABLE', 'ALL_DATABASES_UNAVAILABLE');
    }

    // Helper: validate secondary reachability and data safety before entering failover.
    const tryActivateSecondary = async (
      sanitizedPrimaryErr: string,
      primaryQuotaHit: boolean
    ): Promise<DualDbExecutionResult<T>> => {
      const secondaryProbe = await this.probeRole('secondary', true);
      if (!secondaryProbe.ok) {
        throw new DatabaseUnavailableError(
          primaryQuotaHit ? 'DATABASE_QUOTA_EXCEEDED' : 'ALL_DATABASES_UNAVAILABLE',
          `${primaryQuotaHit ? 'DATABASE_QUOTA_EXCEEDED' : 'ALL_DATABASES_UNAVAILABLE'}: primary down (${sanitizedPrimaryErr}); secondary unreachable (${secondaryProbe.error || 'unknown'})`,
          primaryQuotaHit
        );
      }
      const readiness = await this.getSecondaryReadiness(true);
      const explicitlyFailedCopy = readiness !== null && readiness.initialCopyVerified === false;
      const verifiedReady = readiness?.initialCopyVerified === true;
      const populatedWithoutMarker =
        !explicitlyFailedCopy &&
        !verifiedReady &&
        (await hasPopulatedFallbackData(secondary!, this.healthTimeoutMs));
      if (!verifiedReady && !populatedWithoutMarker) {
        throw new DatabaseUnavailableError(
          primaryQuotaHit ? 'DATABASE_QUOTA_EXCEEDED' : 'ALL_DATABASES_UNAVAILABLE',
          `${primaryQuotaHit ? 'DATABASE_QUOTA_EXCEEDED' : 'ALL_DATABASES_UNAVAILABLE'}: primary down (${sanitizedPrimaryErr}); secondary reachable but not replicated yet`,
          primaryQuotaHit
        );
      }

      this.enterFailover(sanitizedPrimaryErr, primaryQuotaHit);
      try {
        const result = await fn(secondary!, 'secondary');
        this.secondaryHealthy = true;
        this.secondaryQuotaBlocked = false;
        this.secondaryLastCheckMs = this.nowMs();
        this.secondaryLastError = null;
        return { result, role: 'secondary', failedOver: true };
      } catch (secondaryErr) {
        if (isOutageError(secondaryErr)) {
          const secQuota = isQuotaError(secondaryErr);
          this.secondaryHealthy = false;
          this.secondaryQuotaBlocked = secQuota;
          this.secondaryLastCheckMs = this.nowMs();
          this.secondaryLastError = sanitizeDbErrorMessage(secondaryErr);
          const anyQuota = primaryQuotaHit || secQuota;
          throw new DatabaseUnavailableError(
            anyQuota ? 'DATABASE_QUOTA_EXCEEDED' : 'ALL_DATABASES_UNAVAILABLE',
            `${anyQuota ? 'DATABASE_QUOTA_EXCEEDED' : 'ALL_DATABASES_UNAVAILABLE'}: primary (${sanitizedPrimaryErr}) and secondary (${this.secondaryLastError}) unavailable`,
            anyQuota
          );
        }
        throw secondaryErr;
      }
    };

    // Eco mode fast-path: if primary already hit a hard quota within cooldown on this warm
    // instance, skip wasting another query on Neon and route directly to secondary.
    if (
      this.primaryQuotaBlocked &&
      options?.allowFailover !== false &&
      this.failoverEnabled &&
      secondary &&
      this.primaryLastCheckMs > 0 &&
      this.nowMs() - this.primaryLastCheckMs < this.quotaCooldownMs
    ) {
      return tryActivateSecondary(this.primaryLastError || 'DATABASE_QUOTA_EXCEEDED', true);
    }

    try {
      const result = await fn(primary, 'primary');
      this.primaryHealthy = true;
      this.primaryQuotaBlocked = false;
      this.primaryLastCheckMs = this.nowMs();
      this.primaryLastError = null;
      this.consecutivePrimaryFailures = 0;
      return { result, role: 'primary', failedOver: false };
    } catch (primaryErr) {
      // NEVER fail over on SQL syntax, schema, constraint, or business validation errors.
      if (!isOutageError(primaryErr)) {
        throw primaryErr;
      }

      const sanitizedPrimaryErr = sanitizeDbErrorMessage(primaryErr);
      const primaryQuotaHit = isQuotaError(primaryErr);
      this.primaryHealthy = false;
      this.primaryQuotaBlocked = primaryQuotaHit;
      this.primaryLastCheckMs = this.nowMs();
      this.primaryLastError = sanitizedPrimaryErr;
      this.consecutivePrimaryFailures += 1;

      const allowFailover = options?.allowFailover !== false && this.failoverEnabled;
      if (!allowFailover || !secondary) {
        if (primaryQuotaHit) {
          throw new DatabaseUnavailableError(
            'DATABASE_QUOTA_EXCEEDED',
            `DATABASE_QUOTA_EXCEEDED: ${sanitizedPrimaryErr}; secondary not configured`,
            true
          );
        }
        throw primaryErr;
      }

      // Limited confirmation probe so a single transient hiccup doesn't flap unnecessarily
      // (skip extra probe if error was already a hard timeout, refused socket, or hard quota).
      const confirmedDown =
        primaryQuotaHit ||
        /etimedout|econnrefused|enotfound|compute is suspended|endpoint is disabled|quota|503|service unavailable/i.test(
          sanitizedPrimaryErr
        ) ||
        !(await this.probeRole('primary', true)).ok;

      if (!confirmedDown) {
        const retryResult = await fn(primary, 'primary');
        this.primaryHealthy = true;
        this.primaryQuotaBlocked = false;
        this.primaryLastCheckMs = this.nowMs();
        this.primaryLastError = null;
        this.consecutivePrimaryFailures = 0;
        return { result: retryResult, role: 'primary', failedOver: false };
      }

      return tryActivateSecondary(sanitizedPrimaryErr, primaryQuotaHit);
    }
  }

  /**
   * Read-only deep diagnostic check for a database role: latency, quota status,
   * presence of all 7 ORM tables, and row counts (zero secrets or user data).
   */
  public async inspectRoleDiagnostics(role: DbRole): Promise<RoleDiagnosticsReport> {
    const pool = this.getPool(role);
    if (!pool) {
      return {
        role,
        configured: false,
        reachable: false,
        latencyMs: null,
        quotaBlocked: false,
        errorCode: role === 'primary' ? 'PRIMARY_NOT_CONFIGURED' : 'SECONDARY_NOT_CONFIGURED',
        error: null,
        schemaReady: false,
        missingTables: [...ORM_DATA_TABLES, ...SYNC_METADATA_TABLES],
        tableRowCounts: {},
      };
    }

    const started = this.nowMs();
    try {
      await withTimeout(pool.query('SELECT 1 AS ok'), this.healthTimeoutMs);
    } catch (err) {
      const quotaHit = isQuotaError(err);
      const sanitized = sanitizeDbErrorMessage(err);
      if (role === 'primary') {
        this.primaryHealthy = false;
        this.primaryQuotaBlocked = quotaHit;
        this.primaryLastError = sanitized;
        this.primaryLastCheckMs = this.nowMs();
        this.primaryLatencyMs = null;
      } else {
        this.secondaryHealthy = false;
        this.secondaryQuotaBlocked = quotaHit;
        this.secondaryLastError = sanitized;
        this.secondaryLastCheckMs = this.nowMs();
        this.secondaryLatencyMs = null;
      }
      return {
        role,
        configured: true,
        reachable: false,
        latencyMs: null,
        quotaBlocked: quotaHit,
        errorCode: quotaHit ? 'DATABASE_QUOTA_EXCEEDED' : 'DATABASE_UNAVAILABLE',
        error: sanitized,
        schemaReady: false,
        missingTables: [],
        tableRowCounts: {},
      };
    }

    const latencyMs = Math.max(0, this.nowMs() - started);
    if (role === 'primary') {
      this.primaryHealthy = true;
      this.primaryQuotaBlocked = false;
      this.primaryLastError = null;
      this.primaryLastCheckMs = this.nowMs();
      this.primaryLatencyMs = latencyMs;
    } else {
      this.secondaryHealthy = true;
      this.secondaryQuotaBlocked = false;
      this.secondaryLastError = null;
      this.secondaryLastCheckMs = this.nowMs();
      this.secondaryLatencyMs = latencyMs;
    }

    const expectedTables = [...ORM_DATA_TABLES, ...SYNC_METADATA_TABLES];
    const missingTables: string[] = [];
    const tableRowCounts: Record<string, number> = {};

    for (const table of expectedTables) {
      try {
        const res = await withTimeout(
          pool.query<{ c: string }>(`SELECT COUNT(*)::text AS c FROM ${table}`),
          this.healthTimeoutMs
        );
        const count = parseInt(String(res.rows?.[0]?.c ?? '0'), 10);
        tableRowCounts[table] = Number.isFinite(count) ? count : 0;
      } catch (err: any) {
        const code = String(err?.code || '');
        const msg = sanitizeDbErrorMessage(err);
        if (code === '42P01' || /does not exist/i.test(msg)) {
          missingTables.push(table);
        } else if (isQuotaError(err)) {
          return {
            role,
            configured: true,
            reachable: false,
            latencyMs,
            quotaBlocked: true,
            errorCode: 'DATABASE_QUOTA_EXCEEDED',
            error: msg,
            schemaReady: false,
            missingTables,
            tableRowCounts,
          };
        }
      }
    }

    return {
      role,
      configured: true,
      reachable: true,
      latencyMs,
      quotaBlocked: false,
      errorCode: null,
      error: null,
      schemaReady: missingTables.length === 0,
      missingTables,
      tableRowCounts,
    };
  }

  /**
   * Produces a safe, credential-free operational snapshot for /api/admin/db/status and /api/health.
   */
  public async getStatusSnapshot(options?: { liveProbe?: boolean }): Promise<DualDbStatusSnapshot> {
    const config = this.deps.getConfigDiagnostics
      ? this.deps.getConfigDiagnostics()
      : getSanitizedDbConfigDiagnostics();

    if (options?.liveProbe) {
      await Promise.all([
        this.getPrimaryPool() ? this.probeRole('primary', true) : Promise.resolve(),
        this.getSecondaryPool() ? this.probeRole('secondary', true) : Promise.resolve(),
      ]);
    }

    const readiness = this.getSecondaryPool()
      ? await this.getSecondaryReadiness(Boolean(options?.liveProbe))
      : null;

    return {
      mode: this.mode,
      activeDb: this.getActiveRole(),
      routeMapping: DB_ROUTE_MAPPING,
      config,
      primary: {
        configured: Boolean(this.getPrimaryPool()),
        healthy: this.getPrimaryPool() ? this.primaryHealthy : null,
        latencyMs: this.primaryLatencyMs,
        quotaBlocked: this.primaryQuotaBlocked,
        lastCheckedAt: this.primaryLastCheckMs ? new Date(this.primaryLastCheckMs).toISOString() : null,
        lastError: this.primaryLastError,
        consecutiveFailures: this.consecutivePrimaryFailures,
      },
      secondary: {
        configured: Boolean(this.getSecondaryPool()),
        healthy: this.getSecondaryPool() ? this.secondaryHealthy : null,
        latencyMs: this.secondaryLatencyMs,
        quotaBlocked: this.secondaryQuotaBlocked,
        ready: Boolean(readiness?.initialCopyVerified === true),
        readinessVerifiedAt: readiness?.verifiedAt || null,
        lastCheckedAt: this.secondaryLastCheckMs ? new Date(this.secondaryLastCheckMs).toISOString() : null,
        lastError: this.secondaryLastError || readiness?.lastError || null,
        lastSyncAt: readiness?.lastSyncAt || null,
        lastSyncDirection: readiness?.lastSyncDirection || null,
        rowCounts: readiness?.rowCounts || {},
      },
      circuitOpenUntil: this.circuitOpenUntilMs ? new Date(this.circuitOpenUntilMs).toISOString() : null,
      lastFailoverAt: this.lastFailoverAt,
      lastRecoveryAt: this.lastRecoveryAt,
      lastRecoveryError: this.lastRecoveryError,
    };
  }
}
