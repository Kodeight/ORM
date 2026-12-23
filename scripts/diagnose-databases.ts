/**
 * @file scripts/diagnose-databases.ts
 * Non-destructive direct diagnostic script for ODAK Rattrapage dual PostgreSQL setup
 * (Primary: Neon PostgreSQL, Secondary: Prisma Postgres).
 *
 * Usage:
 *   vercel env pull .env.local
 *   npx tsx scripts/diagnose-databases.ts
 *   npx tsx scripts/diagnose-databases.ts --check-login-email=admin@example.com
 *   npx tsx scripts/diagnose-databases.ts --probe-write
 *
 * Security guarantees:
 * - NEVER prints connection strings, hostnames, usernames, passwords, tokens, or password hashes.
 * - Read-only by default (`--probe-write` uses a rolled-back transaction so zero data is mutated).
 */

import fs from 'fs';
import path from 'path';
import pg from 'pg';
import {
  classifyDbError,
  DB_ROUTE_MAPPING,
  getSanitizedDbConfigDiagnostics,
  getSslMode,
  resolveDualDbConfig,
  sanitizeDbErrorMessage,
} from '../src/server/dbConfig.ts';
import { ORM_DATA_TABLES, SYNC_METADATA_TABLES } from '../src/server/dbSchema.ts';

function loadDotEnvIfPresent(filename: string): void {
  const fullPath = path.resolve(process.cwd(), filename);
  if (!fs.existsSync(fullPath)) return;
  const content = fs.readFileSync(fullPath, 'utf-8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (process.env[key] !== undefined) continue;
    const val = line.slice(eq + 1).trim().replace(/^["'](.+)["']$/, '$1');
    process.env[key] = val;
  }
}

loadDotEnvIfPresent('.env.local');
loadDotEnvIfPresent('.env');

const args = process.argv.slice(2);
const probeWrite = args.includes('--probe-write');
const checkEmailArg = args.find((a) => a.startsWith('--check-login-email='));
const checkEmail = checkEmailArg ? checkEmailArg.split('=')[1]?.trim().toLowerCase() : '';

function classifyHashFormat(passwordHash: unknown, salt: unknown): string {
  const h = typeof passwordHash === 'string' ? passwordHash.trim() : '';
  const s = typeof salt === 'string' ? salt.trim() : '';
  if (!h) return 'empty';
  if (/^\$2[aby]\$/.test(h)) return 'bcrypt';
  if (h.includes(':')) return 'scrypt_salt_colon_hash';
  if (s) return 'scrypt_separate_salt';
  return 'unknown';
}

function detectPoolingMode(url: string): string {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    const pgbouncer = parsed.searchParams.get('pgbouncer');
    if (host.includes('-pooler.') || pgbouncer === 'true' || parsed.port === '6543') {
      return 'pooled';
    }
    return 'direct';
  } catch {
    return 'unknown';
  }
}

interface TargetResult {
  role: 'primary' | 'secondary';
  sourceVar: string | null;
  configured: boolean;
  sslMode: string;
  poolingMode: string;
  reachable: boolean;
  latencyMs: number | null;
  errorCode: string | null;
  isQuota: boolean;
  errorMessage: string | null;
  schemaReady: boolean;
  missingTables: string[];
  rowCounts: Record<string, number>;
  passwordHashFormats: Record<string, number>;
  emailCheck?: { found: boolean; status: string | null; hashFormat: string | null };
  secondaryReadiness?: { initialCopyVerified: boolean; verifiedAt: string | null; lastSyncAt: string | null } | null;
  writeProbe?: 'ok_rolled_back' | 'skipped' | 'failed';
  writeProbeError?: string | null;
}

async function inspectTarget(role: 'primary' | 'secondary', url: string, sourceVar: string | null): Promise<TargetResult> {
  const base: TargetResult = {
    role,
    sourceVar,
    configured: Boolean(url),
    sslMode: getSslMode(url),
    poolingMode: url ? detectPoolingMode(url) : 'none',
    reachable: false,
    latencyMs: null,
    errorCode: null,
    isQuota: false,
    errorMessage: null,
    schemaReady: false,
    missingTables: [],
    rowCounts: {},
    passwordHashFormats: {},
    writeProbe: 'skipped',
  };

  if (!url) {
    base.errorCode = role === 'primary' ? 'PRIMARY_NOT_CONFIGURED' : 'SECONDARY_NOT_CONFIGURED';
    return base;
  }

  const sslDisabled = base.sslMode === 'disabled';
  const pool = new pg.Pool({
    connectionString: url,
    ssl: sslDisabled ? false : { rejectUnauthorized: false },
    max: 2,
    connectionTimeoutMillis: 8_000,
    idleTimeoutMillis: 5_000,
  });

  try {
    const start = Date.now();
    await pool.query('SELECT 1 AS ok');
    base.latencyMs = Date.now() - start;
    base.reachable = true;

    const allTables = [...ORM_DATA_TABLES, ...SYNC_METADATA_TABLES];
    for (const table of allTables) {
      try {
        const res = await pool.query<{ c: string }>(`SELECT COUNT(*)::text AS c FROM ${table}`);
        base.rowCounts[table] = parseInt(String(res.rows?.[0]?.c ?? '0'), 10) || 0;
      } catch (err: any) {
        const code = String(err?.code || '');
        const msg = sanitizeDbErrorMessage(err);
        if (code === '42P01' || /does not exist/i.test(msg)) {
          base.missingTables.push(table);
        } else {
          const classified = classifyDbError(err);
          if (classified.isQuota) {
            base.reachable = false;
            base.isQuota = true;
            base.errorCode = classified.code;
            base.errorMessage = classified.message;
            return base;
          }
        }
      }
    }
    base.schemaReady = base.missingTables.length === 0;

    if (!base.missingTables.includes('users')) {
      try {
        const usersRes = await pool.query<{ password_hash: string; salt: string | null }>(
          `SELECT password_hash, salt FROM users`
        );
        for (const row of usersRes.rows) {
          const fmt = classifyHashFormat(row.password_hash, row.salt);
          base.passwordHashFormats[fmt] = (base.passwordHashFormats[fmt] || 0) + 1;
        }
      } catch {
        /* ignore format audit error */
      }

      if (checkEmail) {
        try {
          const uRes = await pool.query<{ status: string; password_hash: string; salt: string | null }>(
            `SELECT status, password_hash, salt FROM users WHERE LOWER(email) = $1 OR LOWER(username) = $1 LIMIT 1`,
            [checkEmail]
          );
          if (uRes.rows.length > 0) {
            base.emailCheck = {
              found: true,
              status: uRes.rows[0].status || 'active',
              hashFormat: classifyHashFormat(uRes.rows[0].password_hash, uRes.rows[0].salt),
            };
          } else {
            base.emailCheck = { found: false, status: null, hashFormat: null };
          }
        } catch {
          base.emailCheck = { found: false, status: null, hashFormat: null };
        }
      }
    }

    if (role === 'secondary' && !base.missingTables.includes('db_sync_state')) {
      try {
        const sRes = await pool.query<{ value_json: string }>(
          `SELECT value_json FROM db_sync_state WHERE key = 'secondary_readiness' LIMIT 1`
        );
        if (sRes.rows.length > 0 && sRes.rows[0].value_json) {
          const parsed = JSON.parse(sRes.rows[0].value_json);
          base.secondaryReadiness = {
            initialCopyVerified: parsed?.initialCopyVerified === true,
            verifiedAt: parsed?.verifiedAt || null,
            lastSyncAt: parsed?.lastSyncAt || null,
          };
        } else {
          base.secondaryReadiness = null;
        }
      } catch {
        base.secondaryReadiness = null;
      }
    }

    if (probeWrite && !base.missingTables.includes('db_sync_state')) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `INSERT INTO db_sync_state (key, value_json, updated_at)
           VALUES ('__diag_probe__', $1, NOW())
           ON CONFLICT (key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = NOW()`,
          [JSON.stringify({ probedAt: new Date().toISOString() })]
        );
        await client.query('ROLLBACK');
        base.writeProbe = 'ok_rolled_back';
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        base.writeProbe = 'failed';
        base.writeProbeError = sanitizeDbErrorMessage(err);
      } finally {
        client.release();
      }
    }
  } catch (err) {
    const classified = classifyDbError(err);
    base.reachable = false;
    base.isQuota = classified.isQuota;
    base.errorCode = classified.code;
    base.errorMessage = sanitizeDbErrorMessage(err);
  } finally {
    await pool.end().catch(() => {});
  }

  return base;
}

async function main(): Promise<void> {
  const envCfg = resolveDualDbConfig();
  const sanitizedCfg = getSanitizedDbConfigDiagnostics();

  const [primary, secondary] = await Promise.all([
    inspectTarget('primary', envCfg.primaryUrl, envCfg.primarySourceVar),
    inspectTarget('secondary', envCfg.secondaryUrl, envCfg.secondarySourceVar),
  ]);

  const authEnvCheck = {
    hasSessionSecret: Boolean(process.env.SESSION_SECRET?.trim()),
    hasPreviousSessionSecret: Boolean(process.env.PREVIOUS_SESSION_SECRET?.trim()),
    hasAdminPasswordHash: Boolean(process.env.ADMIN_PASSWORD_HASH?.trim() && process.env.ADMIN_PASSWORD_SALT?.trim()),
    warning: !process.env.SESSION_SECRET?.trim()
      ? 'SESSION_SECRET is unset: HMAC signing falls back to DATABASE_URL-derived key. Changing DATABASE_URL or differing Vercel env vars will invalidate sessions.'
      : null,
  };

  const report = {
    checkedAt: new Date().toISOString(),
    config: sanitizedCfg,
    authEnvCheck,
    routeMapping: DB_ROUTE_MAPPING,
    primary,
    secondary,
  };

  console.log(JSON.stringify(report, null, 2));

  if (!primary.configured && !secondary.configured) {
    console.error(
      '\nDIAGNOSTIC RESULT: No database URLs are set in this environment. Pull Vercel env vars first (`vercel env pull .env.local`) and re-run.'
    );
    process.exitCode = 2;
  } else if (!primary.reachable && (!secondary.reachable || !secondary.secondaryReadiness?.initialCopyVerified)) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('Diagnostic failed:', sanitizeDbErrorMessage(err));
  process.exit(1);
});
