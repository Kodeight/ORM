/**
 * @file health.ts
 * Server-only integration health checks for ODAK Rattrapage Manager.
 *
 * GET /api/health reports whether the deployed backend can REALLY reach
 * Google Sheets and Neon PostgreSQL — live checks only, no mocks, fixtures,
 * caches, or stored records. Read-only everywhere:
 * - Google: service-account auth + spreadsheet metadata (title + tab count).
 * - Neon: TCP/TLS connect + `SELECT 1` + `app_data` row existence probe.
 *
 * The response never contains secrets, keys, URLs, tokens, student rows, or
 * personal data. Safe to expose without authentication (like /api/auth/status).
 */
import pg from 'pg';
import {
  getSheetsConfigurationState,
  probeSpreadsheet,
} from './googleSheets.ts';

if (typeof window !== 'undefined') {
  throw new Error('FATAL: src/server/health.ts is server-only and must never be loaded in browser bundles.');
}

export interface GoogleHealth {
  configured: boolean;
  authenticated: boolean | null;
  sheetsAccess: boolean | null;
  spreadsheetAccessible: boolean | null;
  spreadsheetTitle: string | null;
  worksheetsCount: number | null;
  errorCode: string | null;
}

export interface NeonHealth {
  configured: boolean;
  connected: boolean | null;
  readOk: boolean | null;
  appDataPresent: boolean | null;
  errorCode: string | null;
}

export interface HealthReport {
  status: 'ok' | 'degraded';
  revision: string;
  checks: {
    google: GoogleHealth;
    neon: NeonHealth;
  };
  checkedAt: string;
}

function classifyNeonError(err: unknown): string {
  const msg = String((err as Error)?.message || '').toLowerCase();
  if (/enotfound|econnrefused|etimedout|timeout|network|getaddrinfo/i.test(msg)) return 'NEON_UNREACHABLE';
  if (/password|authentication|28p01|28000/i.test(msg)) return 'NEON_AUTH_FAILED';
  if (/does not exist|42p01/i.test(msg)) return 'NEON_SCHEMA_MISSING';
  return 'NEON_UNAVAILABLE';
}

async function checkNeon(): Promise<NeonHealth> {
  const rawUrl = process.env.DATABASE_URL?.trim().replace(/^["'](.+)["']$/, '$1');
  if (!rawUrl) {
    return { configured: false, connected: null, readOk: null, appDataPresent: null, errorCode: null };
  }
  let pool: pg.Pool | null = null;
  try {
    pool = new pg.Pool({
      connectionString: rawUrl,
      ssl: rawUrl.includes('localhost') ? false : { rejectUnauthorized: false },
      max: 1,
      connectionTimeoutMillis: 8000,
    });
    await pool.query('SELECT 1');
    let appDataPresent: boolean | null = null;
    let readOk = true;
    try {
      const res = await pool.query(`SELECT EXISTS (SELECT 1 FROM app_data WHERE id = 'main') AS present`);
      appDataPresent = res.rows?.[0]?.present === true;
    } catch {
      // Table may not exist yet — connectivity itself succeeded.
      appDataPresent = false;
    }
    return { configured: true, connected: true, readOk, appDataPresent, errorCode: null };
  } catch (err) {
    return { configured: true, connected: false, readOk: false, appDataPresent: null, errorCode: classifyNeonError(err) };
  } finally {
    if (pool) {
      await pool.end().catch(() => {});
    }
  }
}

async function checkGoogle(): Promise<GoogleHealth> {
  const { hasServiceAccountEmail, hasPrivateKey } = getSheetsConfigurationState();
  const configured = Boolean(hasServiceAccountEmail && hasPrivateKey);
  if (!configured) {
    return {
      configured: false,
      authenticated: null,
      sheetsAccess: null,
      spreadsheetAccessible: null,
      spreadsheetTitle: null,
      worksheetsCount: null,
      errorCode: null,
    };
  }
  try {
    const probe = await probeSpreadsheet();
    const ok = probe.connected;
    return {
      configured: true,
      authenticated: ok ? true : null,
      sheetsAccess: ok,
      spreadsheetAccessible: ok,
      spreadsheetTitle: ok ? probe.spreadsheetTitle : null,
      worksheetsCount: ok ? probe.worksheets.length : null,
      errorCode: ok ? null : probe.errorCode || 'GOOGLE_UNAVAILABLE',
    };
  } catch {
    return {
      configured: true,
      authenticated: null,
      sheetsAccess: false,
      spreadsheetAccessible: false,
      spreadsheetTitle: null,
      worksheetsCount: null,
      errorCode: 'GOOGLE_UNAVAILABLE',
    };
  }
}

export async function getHealth(): Promise<HealthReport> {
  const [google, neon] = await Promise.all([checkGoogle(), checkNeon()]);
  // Unconfigured counts as degraded: without credentials/connectivity the
  // integrations cannot be verified (null fields say why, not just "down").
  const googleOk = google.configured && Boolean(google.sheetsAccess);
  const neonOk = neon.configured && Boolean(neon.connected && neon.readOk);
  return {
    status: googleOk && neonOk ? 'ok' : 'degraded',
    revision: (process.env.VERCEL_GIT_COMMIT_SHA || 'local-dev').slice(0, 12),
    checks: { google, neon },
    checkedAt: new Date().toISOString(),
  };
}
