/**
 * @file dbConfig.ts
 * Server-only configuration resolver and secret sanitizer for the dual-database
 * architecture (Primary: Neon PostgreSQL, Secondary: Prisma Postgres fallback).
 *
 * Preservation guarantees:
 * - Never overwrites or mutates process.env.DATABASE_URL (Neon stays PRIMARY).
 * - Never logs, returns, or embeds connection strings, hosts, users, or passwords.
 * - Detects collision if a candidate secondary URL points to the same database as primary.
 * - Detects incompatible Accelerate proxy URLs (prisma+postgres://) that raw `pg` cannot connect to.
 */

if (typeof window !== 'undefined') {
  throw new Error('FATAL: src/server/dbConfig.ts is server-only and must never be loaded in browser bundles.');
}

export type DbProtocolKind = 'postgres' | 'prisma_accelerate' | 'unknown' | 'none';
export type DbProviderKind = 'prisma_postgres' | 'neon' | 'custom' | 'none';

export interface DualDbEnvConfig {
  primaryUrl: string;
  primarySourceVar: string | null;
  primaryProvider: DbProviderKind;
  secondaryUrl: string;
  secondaryDirectUrl: string;
  secondarySourceVar: string | null;
  secondaryDirectSourceVar: string | null;
  secondaryProvider: DbProviderKind;
  secondaryProtocol: DbProtocolKind;
  secondaryIssueCode:
    | null
    | 'SECONDARY_NOT_CONFIGURED'
    | 'SECONDARY_COLLIDES_WITH_PRIMARY'
    | 'SECONDARY_INCOMPATIBLE_PROTOCOL'
    | 'SECONDARY_INVALID_URL';
  failoverEnabled: boolean;
  healthTimeoutMs: number;
  healthCacheTtlMs: number;
  circuitCooldownMs: number;
  quotaCooldownMs: number;
  maxPool: number;
}

export type DbSslMode = 'disabled' | 'require' | 'verify-full' | 'verify-ca' | 'prefer' | 'default' | 'none';

export interface SanitizedDbConfigDiagnostics {
  primaryConfigured: boolean;
  primarySourceVar: string | null;
  primaryProvider: DbProviderKind;
  primarySslMode: DbSslMode;
  secondaryConfigured: boolean;
  secondarySourceVar: string | null;
  secondaryProvider: DbProviderKind;
  secondarySslMode: DbSslMode;
  secondaryDirectConfigured: boolean;
  secondaryProtocol: DbProtocolKind;
  secondaryIssueCode: DualDbEnvConfig['secondaryIssueCode'];
  failoverEnabled: boolean;
  healthTimeoutMs: number;
  healthCacheTtlMs: number;
  circuitCooldownMs: number;
  quotaCooldownMs: number;
}

export interface DbRouteMappingEntry {
  routeGroup: string;
  table: string;
  strategy: 'single_active_db';
  description: string;
}

export const DB_ROUTE_MAPPING: readonly DbRouteMappingEntry[] = [
  {
    routeGroup: 'auth/users',
    table: 'users, admin_credentials',
    strategy: 'single_active_db',
    description: 'All login/user lookups and mutations strictly target the single active DB (no split-brain).',
  },
  {
    routeGroup: 'auth/sessions',
    table: 'user_sessions',
    strategy: 'single_active_db',
    description: 'Session persistence, revocation checks, and refresh strictly target the single active DB.',
  },
  {
    routeGroup: 'app_data',
    table: 'app_data',
    strategy: 'single_active_db',
    description: 'Sessions, requests, students, teachers, slots, and schedules strictly target the single active DB.',
  },
  {
    routeGroup: 'agent_chat_history',
    table: 'agent_chat_history',
    strategy: 'single_active_db',
    description: 'GET/PUT /api/ai/agent/history strictly targets the single active DB.',
  },
  {
    routeGroup: 'db_sync_outbox',
    table: 'db_sync_outbox, db_sync_state',
    strategy: 'single_active_db',
    description: 'Replication outbox and readiness state stored on the active DB for verified failover recovery.',
  },
] as const;

const SECONDARY_URL_CANDIDATES = [
  'FALLBACK_DATABASE_URL',
  'SECONDARY_DATABASE_URL',
  'PRISMA_POSTGRES_DATABASE_URL_POOLED',
  'PRISMA_POSTGRES_POSTGRES_URL',
  'PRISMA_POSTGRES_DATABASE_URL',
  'PRISMA_DATABASE_POSTGRES_URL',
  'PRISMA_POSTGRES_URL',
  'PRISMA_POSTGRES_DATABASE_URL_UNPOOLED',
  'PRISMA_POSTGRES_DATABASE_URL_NON_POOLING',
  'PRISMA_POSTGRES_URL_NON_POOLING',
  'PRISMA_POSTGRES_PRISMA_DATABASE_URL',
  'PRISMA_DATABASE_URL',
  'POSTGRES_URL_PRISMA',
  'POSTGRES_URL',
] as const;

const SECONDARY_DIRECT_CANDIDATES = [
  'FALLBACK_DATABASE_DIRECT_URL',
  'SECONDARY_DATABASE_DIRECT_URL',
  'PRISMA_POSTGRES_DATABASE_URL',
  'PRISMA_POSTGRES_POSTGRES_URL',
  'PRISMA_POSTGRES_DATABASE_URL_UNPOOLED',
  'PRISMA_POSTGRES_DATABASE_URL_NON_POOLING',
  'PRISMA_POSTGRES_URL_NON_POOLING',
  'PRISMA_POSTGRES_DIRECT_URL',
  'POSTGRES_URL_NON_POOLING',
  'DIRECT_DATABASE_URL',
] as const;

const PRISMA_URL_CANDIDATES = [
  'PRISMA_POSTGRES_DATABASE_URL_POOLED',
  'PRISMA_POSTGRES_POSTGRES_URL',
  'PRISMA_POSTGRES_DATABASE_URL',
  'PRISMA_DATABASE_POSTGRES_URL',
  'PRISMA_POSTGRES_URL',
  'PRISMA_POSTGRES_DATABASE_URL_UNPOOLED',
  'PRISMA_POSTGRES_DATABASE_URL_NON_POOLING',
  'PRISMA_POSTGRES_URL_NON_POOLING',
  'PRISMA_POSTGRES_PRISMA_DATABASE_URL',
  'PRISMA_DATABASE_URL',
  'POSTGRES_URL_PRISMA',
] as const;

const DYNAMIC_PRISMA_ENV_PATTERN = /^(?:PRISMA_POSTGRES|PRISMA_DATABASE).*URL/i;
const DYNAMIC_SECONDARY_ENV_PATTERN =
  /^(?:PRISMA_POSTGRES|PRISMA_DATABASE|FALLBACK_DATABASE|SECONDARY_DATABASE).*URL/i;

function classifyProvider(sourceVar: string | null, url: string): DbProviderKind {
  if (!url) return 'none';
  if (sourceVar && (/PRISMA/i.test(sourceVar) || /POSTGRES_URL_PRISMA/i.test(sourceVar))) {
    return 'prisma_postgres';
  }
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (host.includes('prisma.io') || host.includes('prisma-data.net')) return 'prisma_postgres';
    if (host.includes('neon.tech')) return 'neon';
  } catch {
    /* ignore malformed URL */
  }
  if (sourceVar === 'DATABASE_URL') return 'neon';
  return 'custom';
}

function cleanEnvValue(raw: string | undefined): string {
  return (raw || '').trim().replace(/^["'](.+)["']$/, '$1');
}

export function classifyDbProtocol(url: string): DbProtocolKind {
  if (!url) return 'none';
  if (/^prisma\+postgres(ql)?:\/\//i.test(url)) return 'prisma_accelerate';
  if (/^postgres(ql)?:\/\//i.test(url)) return 'postgres';
  return 'unknown';
}

/**
 * Produces a non-reversible fingerprint (scheme+host+port+db+user) to detect
 * whether two URLs target the exact same database without exposing secrets.
 */
function buildTargetIdentity(url: string): string | null {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    const port = parsed.port || '5432';
    const db = (parsed.pathname || '/').replace(/\/+$/, '').toLowerCase();
    const user = (parsed.username || '').toLowerCase();
    if (!host) return null;
    // Strip Neon "-pooler" suffix so pooled vs direct of the SAME DB still collide cleanly.
    const normalizedHost = host.replace(/-pooler(?=\.)/i, '');
    return `${normalizedHost}:${port}${db}#${user}`;
  } catch {
    return null;
  }
}

function clampInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const n = parseInt(cleanEnvValue(raw), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

export function getPrimaryDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  return resolveDualDbConfig(env).primaryUrl;
}

/**
 * Resolves dual-DB configuration purely from environment variables.
 * By default (unless DB_PRIMARY_PROVIDER='neon'), any valid non-Accelerate
 * Prisma Postgres URL is promoted to PRIMARY and Neon (`DATABASE_URL`) becomes
 * SECONDARY fallback-only so normal traffic never touches Neon's quota.
 * `process.env.DATABASE_URL` is never mutated.
 */
export function resolveDualDbConfig(env: NodeJS.ProcessEnv = process.env): DualDbEnvConfig {
  const neonUrl = cleanEnvValue(env.DATABASE_URL);
  const neonSourceVar = neonUrl ? 'DATABASE_URL' : null;
  const neonIdentity = neonUrl ? buildTargetIdentity(neonUrl) : null;

  const preferredPrimary = cleanEnvValue(env.DB_PRIMARY_PROVIDER).toLowerCase();
  const preferPrismaAsPrimary = preferredPrimary !== 'neon';

  // Helper: scan candidate env var names for the first valid postgresql:// URL not colliding with excludeIdentity.
  const findFirstValidPostgres = (
    candidates: readonly string[],
    excludeIdentity: string | null,
    excludeVarName?: string | null
  ): {
    url: string;
    sourceVar: string | null;
    protocol: DbProtocolKind;
    issueCode: DualDbEnvConfig['secondaryIssueCode'];
  } => {
    let url = '';
    let sourceVar: string | null = null;
    let protocol: DbProtocolKind = 'none';
    let issueCode: DualDbEnvConfig['secondaryIssueCode'] = 'SECONDARY_NOT_CONFIGURED';

    for (const varName of candidates) {
      if (excludeVarName && varName === excludeVarName) continue;
      const candidate = cleanEnvValue(env[varName]);
      if (!candidate) continue;

      const proto = classifyDbProtocol(candidate);
      if (proto === 'prisma_accelerate') {
        if (issueCode === 'SECONDARY_NOT_CONFIGURED') {
          sourceVar = varName;
          protocol = proto;
          issueCode = 'SECONDARY_INCOMPATIBLE_PROTOCOL';
        }
        continue;
      }
      if (proto !== 'postgres') {
        if (issueCode === 'SECONDARY_NOT_CONFIGURED') {
          sourceVar = varName;
          protocol = proto;
          issueCode = 'SECONDARY_INVALID_URL';
        }
        continue;
      }
      const candidateIdentity = buildTargetIdentity(candidate);
      if (!candidateIdentity) {
        if (issueCode === 'SECONDARY_NOT_CONFIGURED') {
          sourceVar = varName;
          protocol = 'unknown';
          issueCode = 'SECONDARY_INVALID_URL';
        }
        continue;
      }
      if (excludeIdentity && candidateIdentity === excludeIdentity) {
        if (issueCode === 'SECONDARY_NOT_CONFIGURED') {
          sourceVar = varName;
          protocol = proto;
          issueCode = 'SECONDARY_COLLIDES_WITH_PRIMARY';
        }
        continue;
      }

      url = candidate;
      sourceVar = varName;
      protocol = proto;
      issueCode = null;
      break;
    }

    return { url, sourceVar, protocol, issueCode };
  };

  const dynamicPrismaCandidates = Object.keys(env)
    .filter(
      (k) =>
        k !== 'DATABASE_URL' &&
        DYNAMIC_PRISMA_ENV_PATTERN.test(k) &&
        !(PRISMA_URL_CANDIDATES as readonly string[]).includes(k)
    )
    .sort();
  const allPrismaCandidates = [...PRISMA_URL_CANDIDATES, ...dynamicPrismaCandidates];

  const dynamicSecondaryCandidates = Object.keys(env)
    .filter(
      (k) =>
        k !== 'DATABASE_URL' &&
        DYNAMIC_SECONDARY_ENV_PATTERN.test(k) &&
        !(SECONDARY_URL_CANDIDATES as readonly string[]).includes(k)
    )
    .sort();
  const allSecondaryCandidates = [...SECONDARY_URL_CANDIDATES, ...dynamicSecondaryCandidates];

  let primaryUrl = neonUrl;
  let primarySourceVar = neonSourceVar;
  let secondaryUrl = '';
  let secondaryDirectUrl = '';
  let secondarySourceVar: string | null = null;
  let secondaryDirectSourceVar: string | null = null;
  let secondaryProtocol: DbProtocolKind = 'none';
  let secondaryIssueCode: DualDbEnvConfig['secondaryIssueCode'] = 'SECONDARY_NOT_CONFIGURED';

  const prismaCandidate = preferPrismaAsPrimary
    ? findFirstValidPostgres(allPrismaCandidates, neonIdentity)
    : null;

  if (prismaCandidate && prismaCandidate.url) {
    // Prisma Postgres is PRIMARY; Neon DATABASE_URL is demoted to SECONDARY (failover only).
    primaryUrl = prismaCandidate.url;
    primarySourceVar = prismaCandidate.sourceVar;
    const primaryIdentity = buildTargetIdentity(primaryUrl);

    if (neonUrl && neonIdentity && neonIdentity !== primaryIdentity) {
      secondaryUrl = neonUrl;
      secondarySourceVar = 'DATABASE_URL';
      secondaryDirectUrl = neonUrl;
      secondaryDirectSourceVar = 'DATABASE_URL';
      secondaryProtocol = classifyDbProtocol(neonUrl);
      secondaryIssueCode = null;
    } else {
      // No distinct Neon URL: allow any non-colliding fallback URL if configured.
      const alt = findFirstValidPostgres(allSecondaryCandidates, primaryIdentity, primarySourceVar);
      secondaryUrl = alt.url;
      secondarySourceVar = alt.sourceVar;
      secondaryProtocol = alt.protocol;
      secondaryIssueCode = alt.issueCode;
      secondaryDirectUrl = secondaryUrl;
      secondaryDirectSourceVar = secondarySourceVar;
    }
  } else {
    // Classic mode (either no Prisma URL configured, or DB_PRIMARY_PROVIDER='neon').
    const primaryIdentity = neonIdentity;
    const sec = findFirstValidPostgres(allSecondaryCandidates, primaryIdentity);
    secondaryUrl = sec.url;
    secondarySourceVar = sec.sourceVar;
    secondaryProtocol = sec.protocol;
    secondaryIssueCode = sec.issueCode;

    const allDirectCandidates = [...SECONDARY_DIRECT_CANDIDATES, ...dynamicSecondaryCandidates];
    for (const varName of allDirectCandidates) {
      const candidate = cleanEnvValue(env[varName]);
      if (!candidate) continue;
      if (classifyDbProtocol(candidate) !== 'postgres') continue;
      const candidateIdentity = buildTargetIdentity(candidate);
      if (!candidateIdentity) continue;
      if (primaryIdentity && candidateIdentity === primaryIdentity) continue;
      secondaryDirectUrl = candidate;
      secondaryDirectSourceVar = varName;
      break;
    }

    if (!secondaryUrl && secondaryDirectUrl) {
      secondaryUrl = secondaryDirectUrl;
      secondarySourceVar = secondaryDirectSourceVar;
      secondaryProtocol = 'postgres';
      secondaryIssueCode = null;
    }
  }

  const rawFailoverFlag = cleanEnvValue(env.DB_FAILOVER_ENABLED).toLowerCase();
  const failoverEnabled = rawFailoverFlag === 'false' || rawFailoverFlag === '0' ? false : true;

  return {
    primaryUrl,
    primarySourceVar,
    primaryProvider: classifyProvider(primarySourceVar, primaryUrl),
    secondaryUrl,
    secondaryDirectUrl: secondaryDirectUrl || secondaryUrl,
    secondarySourceVar,
    secondaryDirectSourceVar: secondaryDirectSourceVar || secondarySourceVar,
    secondaryProvider: classifyProvider(secondarySourceVar, secondaryUrl),
    secondaryProtocol,
    secondaryIssueCode,
    failoverEnabled,
    healthTimeoutMs: clampInt(env.DB_HEALTH_TIMEOUT_MS, 2_500, 500, 15_000),
    healthCacheTtlMs: clampInt(env.DB_HEALTH_CACHE_TTL_MS, 15_000, 1_000, 120_000),
    circuitCooldownMs: clampInt(env.DB_CIRCUIT_COOLDOWN_MS, 30_000, 2_000, 300_000),
    quotaCooldownMs: clampInt(env.DB_QUOTA_COOLDOWN_MS, 10 * 60_000, 30_000, 60 * 60_000),
    maxPool: clampInt(env.PG_POOL_MAX, 8, 2, 20),
  };
}

/**
 * Inspects SSL configuration from a PostgreSQL URL without exposing hosts or credentials.
 */
export function getSslMode(url: string): DbSslMode {
  if (!url) return 'none';
  try {
    const parsed = new URL(url);
    const mode = (parsed.searchParams.get('sslmode') || '').trim().toLowerCase();
    if (mode === 'disable' || mode === 'disabled') return 'disabled';
    if (mode === 'require') return 'require';
    if (mode === 'verify-full') return 'verify-full';
    if (mode === 'verify-ca') return 'verify-ca';
    if (mode === 'prefer') return 'prefer';
    const host = parsed.hostname.toLowerCase();
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return 'disabled';
    return 'default';
  } catch {
    return 'none';
  }
}

export function getSanitizedDbConfigDiagnostics(
  env: NodeJS.ProcessEnv = process.env
): SanitizedDbConfigDiagnostics {
  const cfg = resolveDualDbConfig(env);
  return {
    primaryConfigured: Boolean(cfg.primaryUrl),
    primarySourceVar: cfg.primarySourceVar,
    primaryProvider: cfg.primaryProvider,
    primarySslMode: getSslMode(cfg.primaryUrl),
    secondaryConfigured: Boolean(cfg.secondaryUrl),
    secondarySourceVar: cfg.secondarySourceVar,
    secondaryProvider: cfg.secondaryProvider,
    secondarySslMode: getSslMode(cfg.secondaryUrl),
    secondaryDirectConfigured: Boolean(cfg.secondaryDirectUrl),
    secondaryProtocol: cfg.secondaryProtocol,
    secondaryIssueCode: cfg.secondaryIssueCode,
    failoverEnabled: cfg.failoverEnabled,
    healthTimeoutMs: cfg.healthTimeoutMs,
    healthCacheTtlMs: cfg.healthCacheTtlMs,
    circuitCooldownMs: cfg.circuitCooldownMs,
    quotaCooldownMs: cfg.quotaCooldownMs,
  };
}

const QUOTA_ERROR_PATTERN =
  /exceeded the data transfer|data transfer quota|network transfer|transfer limit|compute time quota|usage limit|quota exceeded|transfer allowance|bandwidth limit|over quota|account exceeded|project has exceeded|database_quota_exceeded/i;

/**
 * Detects hard quota exhaustion errors (e.g., Neon data transfer limit).
 * Separate from generic transient outages so eco mode can apply a much longer cooldown
 * instead of hammering a quota-blocked database.
 */
export function isQuotaError(err: unknown): boolean {
  if (!err) return false;
  const anyErr = err as { code?: unknown; message?: unknown; isQuota?: unknown; cause?: unknown };
  if (anyErr?.isQuota === true) return true;
  if (String(anyErr?.code || '').toUpperCase() === 'DATABASE_QUOTA_EXCEEDED') return true;
  const msg = String(anyErr?.message || err || '');
  if (QUOTA_ERROR_PATTERN.test(msg)) return true;
  if (anyErr?.cause && anyErr.cause !== err) {
    return isQuotaError(anyErr.cause);
  }
  return false;
}

export type DbUnavailableErrorCode =
  | 'DATABASE_QUOTA_EXCEEDED'
  | 'DATABASE_UNAVAILABLE'
  | 'ALL_DATABASES_UNAVAILABLE';

export class DatabaseUnavailableError extends Error {
  public readonly code: DbUnavailableErrorCode;
  public readonly status = 503;
  public readonly retryable = true;
  public readonly isQuota: boolean;

  constructor(code: DbUnavailableErrorCode, message: string, isQuota = false) {
    super(message);
    this.name = 'DatabaseUnavailableError';
    this.code = code;
    this.isQuota = isQuota || code === 'DATABASE_QUOTA_EXCEEDED';
  }
}

export interface ClassifiedDbError {
  code: string;
  httpStatus: number;
  message: string;
  isOutage: boolean;
  isQuota: boolean;
  retryable: boolean;
}

const CLASSIFIED_OUTAGE_PATTERN =
  /econnrefused|enotfound|econnreset|etimedout|epipe|eai_again|ehostunreach|enetunreach|connection timeout|timeout expired|connection terminated|socket hang up|server closed the connection|cannot connect now|shutting down|too many clients|too many requests|remaining connection slots|compute is suspended|endpoint is disabled|endpoint.*unavailable|service unavailable|\b503\b|control plane|db_probe_timeout|database unavailable|all_databases_unavailable|database_unavailable|no_database_configured/i;

function formatQuotaMessage(sanitized: string): string {
  const lower = sanitized.toLowerCase();
  if (lower.includes('not replicated') || lower.includes('not verified ready')) {
    return 'Le quota de transfert de Neon est dépassé et la base secondaire Prisma Postgres n’est pas encore répliquée/vérifiée. Lancez la réplication initiale pour activer le basculement automatique.';
  }
  if (lower.includes('secondary not configured')) {
    return 'Le quota de transfert de Neon est dépassé et aucune base secondaire compatible (postgresql://) n’est détectée.';
  }
  if (lower.includes('secondary unreachable')) {
    return 'Le quota de transfert de Neon est dépassé et la base secondaire Prisma Postgres est actuellement injoignable.';
  }
  return 'Le quota de transfert de la base de données est dépassé. Veuillez réessayer après réinitialisation du quota ou bascule vers la base secondaire.';
}

/**
 * Classifies database errors into clean HTTP status codes and user-safe messages
 * without exposing connection strings, hosts, or credentials.
 */
export function classifyDbError(err: unknown): ClassifiedDbError {
  if (err instanceof DatabaseUnavailableError) {
    const sanitized = sanitizeDbErrorMessage(err.message);
    return {
      code: err.code,
      httpStatus: 503,
      message: err.isQuota ? formatQuotaMessage(sanitized) : sanitized,
      isOutage: true,
      isQuota: err.isQuota,
      retryable: true,
    };
  }
  const anyErr = err as { code?: unknown; message?: unknown } | null;
  const rawCode = String(anyErr?.code || '').trim().toUpperCase();
  const sanitized = sanitizeDbErrorMessage(err);
  if (isQuotaError(err)) {
    return {
      code: 'DATABASE_QUOTA_EXCEEDED',
      httpStatus: 503,
      message: formatQuotaMessage(sanitized),
      isOutage: true,
      isQuota: true,
      retryable: true,
    };
  }
  if (
    rawCode === 'ALL_DATABASES_UNAVAILABLE' ||
    rawCode === 'DATABASE_UNAVAILABLE' ||
    rawCode === 'ECONNREFUSED' ||
    rawCode === 'ENOTFOUND' ||
    rawCode === 'ECONNRESET' ||
    rawCode === 'ETIMEDOUT' ||
    rawCode === 'EAI_AGAIN' ||
    rawCode === '57P01' ||
    rawCode === '57P02' ||
    rawCode === '57P03' ||
    rawCode === '53300' ||
    rawCode.startsWith('08') ||
    CLASSIFIED_OUTAGE_PATTERN.test(sanitized)
  ) {
    return {
      code: rawCode === 'ALL_DATABASES_UNAVAILABLE' ? 'ALL_DATABASES_UNAVAILABLE' : 'DATABASE_UNAVAILABLE',
      httpStatus: 503,
      message: 'La base de données est momentanément indisponible. Réessayez dans quelques instants.',
      isOutage: true,
      isQuota: false,
      retryable: true,
    };
  }
  if (sanitized.includes('INVALID_USER_EMAIL')) {
    return {
      code: 'INVALID_USER_EMAIL',
      httpStatus: 400,
      message: 'Adresse e-mail utilisateur invalide.',
      isOutage: false,
      isQuota: false,
      retryable: false,
    };
  }
  if (sanitized.includes('PAYLOAD_TOO_LARGE')) {
    return {
      code: 'PAYLOAD_TOO_LARGE',
      httpStatus: 413,
      message: 'Charge utile trop volumineuse.',
      isOutage: false,
      isQuota: false,
      retryable: false,
    };
  }
  return {
    code: rawCode || 'DATABASE_ERROR',
    httpStatus: 500,
    message: sanitized || 'Erreur interne de base de données.',
    isOutage: false,
    isQuota: false,
    retryable: false,
  };
}

/**
 * Strips any potential connection URLs, passwords, or credentials from error strings
 * before logging, storing in db_sync_outbox, or returning via admin APIs.
 */
export function sanitizeDbErrorMessage(err: unknown, maxLen = 280): string {
  const raw = err instanceof Error ? err.message : String(err ?? 'Unknown database error');
  return raw
    .replace(/prisma\+postgres(ql)?:\/\/[^\s"'<>]+/gi, '[REDACTED_DB_URL]')
    .replace(/postgres(ql)?:\/\/[^\s"'<>]+/gi, '[REDACTED_DB_URL]')
    .replace(/password[=:]\s*[^\s;,&"']+/gi, 'password=[REDACTED]')
    .replace(/token[=:]\s*[^\s;,&"']+/gi, 'token=[REDACTED]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}
