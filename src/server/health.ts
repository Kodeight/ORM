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
import { getDualDbManager, getFallbackPool, getPrimaryPool } from './db.ts';
import { isQuotaError, resolveDualDbConfig } from './dbConfig.ts';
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

export interface GeminiHealth {
  configured: boolean;
  model: string;
  /** Why AI analysis is unavailable, null when configured. No secrets. */
  errorCode: 'GEMINI_NOT_CONFIGURED' | null;
}

export interface FallbackHealthSummary {
  configured: boolean;
  connected: boolean | null;
  ready: boolean;
  activeDb: 'primary' | 'secondary' | 'none';
  mode: 'normal' | 'failover_active' | 'recovering';
}

export interface HealthReport {
  status: 'ok' | 'degraded';
  revision: string;
  checks: {
    google: GoogleHealth;
    neon: NeonHealth;
    gemini: GeminiHealth;
    failover?: FallbackHealthSummary;
  };
  checkedAt: string;
}

function classifyNeonError(err: unknown): string {
  if (isQuotaError(err)) return 'NEON_QUOTA_EXCEEDED';
  const msg = String((err as Error)?.message || '').toLowerCase();
  if (/enotfound|econnrefused|etimedout|timeout|network|getaddrinfo/i.test(msg)) return 'NEON_UNREACHABLE';
  if (/password|authentication|28p01|28000/i.test(msg)) return 'NEON_AUTH_FAILED';
  if (/does not exist|42p01/i.test(msg)) return 'NEON_SCHEMA_MISSING';
  return 'NEON_UNAVAILABLE';
}

async function checkNeon(): Promise<NeonHealth> {
  const cfg = resolveDualDbConfig();
  const neonRole: 'primary' | 'secondary' | null =
    cfg.primaryProvider === 'neon'
      ? 'primary'
      : cfg.secondaryProvider === 'neon'
        ? 'secondary'
        : null;
  if (!neonRole) {
    return { configured: false, connected: null, readOk: null, appDataPresent: null, errorCode: null };
  }
  const pool = neonRole === 'primary' ? getPrimaryPool() : getFallbackPool();
  if (!pool) {
    return { configured: false, connected: null, readOk: null, appDataPresent: null, errorCode: null };
  }
  const manager = getDualDbManager();
  if (
    (neonRole === 'primary' && manager.isPrimaryQuotaBlocked()) ||
    (neonRole === 'secondary' && manager.isSecondaryQuotaBlocked())
  ) {
    return {
      configured: true,
      connected: false,
      readOk: false,
      appDataPresent: null,
      errorCode: 'NEON_QUOTA_EXCEEDED',
    };
  }
  try {
    const res = await pool.query(`SELECT EXISTS (SELECT 1 FROM app_data WHERE id = 'main') AS present`);
    return {
      configured: true,
      connected: true,
      readOk: true,
      appDataPresent: res.rows?.[0]?.present === true,
      errorCode: null,
    };
  } catch (err: any) {
    const code = classifyNeonError(err);
    if (code === 'NEON_SCHEMA_MISSING') {
      try {
        await pool.query('SELECT 1');
        return { configured: true, connected: true, readOk: true, appDataPresent: false, errorCode: null };
      } catch (pingErr) {
        return {
          configured: true,
          connected: false,
          readOk: false,
          appDataPresent: null,
          errorCode: classifyNeonError(pingErr),
        };
      }
    }
    return { configured: true, connected: false, readOk: false, appDataPresent: null, errorCode: code };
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

function checkGemini(): GeminiHealth {
  // Synchronous config probe only — never calls the provider, never leaks
  // the key. Live analysis success/failure is reported per-request by
  // /api/ai/* with coded errors (GEMINI_AUTH_FAILED, GEMINI_QUOTA_EXHAUSTED…).
  const configured = Boolean(process.env.GEMINI_API_KEY?.trim());
  const raw = process.env.GEMINI_MODEL?.trim();
  const model = (
    !raw || raw === 'gemini-2.0-flash' || raw === 'gemini-1.5-flash'
      ? 'gemini-4-hydrogen'
      : raw
  ).slice(0, 80);
  return {
    configured,
    model,
    errorCode: configured ? null : 'GEMINI_NOT_CONFIGURED',
  };
}

async function checkFailoverSummary(): Promise<FallbackHealthSummary> {
  const manager = getDualDbManager();
  const secondaryConfigured = Boolean(getFallbackPool());
  if (!secondaryConfigured) {
    return {
      configured: false,
      connected: null,
      ready: false,
      activeDb: manager.getActiveRole(),
      mode: manager.getMode(),
    };
  }
  const [probe, ready] = await Promise.all([
    manager.probeRole('secondary', false),
    manager.isSecondaryReadyForFailover(false),
  ]);
  return {
    configured: true,
    connected: probe.ok,
    ready,
    activeDb: manager.getActiveRole(),
    mode: manager.getMode(),
  };
}

export async function getHealth(): Promise<HealthReport> {
  const manager = getDualDbManager();
  const cfg = resolveDualDbConfig();
  const primaryPool = getPrimaryPool();
  const [google, neon, failover, primaryProbe] = await Promise.all([
    checkGoogle(),
    checkNeon(),
    checkFailoverSummary(),
    primaryPool && cfg.primaryProvider !== 'neon'
      ? manager.probeRole('primary', false)
      : Promise.resolve(null),
  ]);
  const gemini = checkGemini();
  const googleOk = google.configured && Boolean(google.sheetsAccess);
  const neonOk = neon.configured && Boolean(neon.connected && neon.readOk);
  const prismaPrimaryOk = cfg.primaryProvider !== 'neon' && Boolean(primaryProbe?.ok);
  const servedViaVerifiedFallback =
    failover.configured && failover.connected === true && failover.ready && failover.activeDb === 'secondary';
  return {
    status: googleOk && (prismaPrimaryOk || neonOk || servedViaVerifiedFallback) ? 'ok' : 'degraded',
    revision: (process.env.VERCEL_GIT_COMMIT_SHA || 'local-dev').slice(0, 12),
    checks: { google, neon, gemini, failover },
    checkedAt: new Date().toISOString(),
  };
}
