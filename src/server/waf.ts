/**
 * @file waf.ts
 * Server-only application-layer firewall for ODAK Rattrapage Manager.
 * Mounted first in both server.ts (local) and api/index.ts (Vercel).
 *
 * - Security headers on every response (no CSP: Vite injects inline
 *   module scripts that a static CSP would break — noted, not silently
 *   half-applied).
 * - Scanner/probe paths (wp-admin, .env, .git, phpmyadmin, …) → 404 before
 *   they reach the SPA fallback or any route.
 * - Conservative malicious-URL signatures (SQLi fragments, script tags,
 *   path traversal) on path+query only — POST bodies are JSON validated
 *   per-route and every DB write is parameterized, so body scanning would
 *   only risk false positives on French free text.
 * - HTTP method allowlist (API vs static/SPA).
 *
 * This complements — not replaces — the Vercel Firewall (dashboard WAF,
 * available on Pro/Enterprise). Network-layer filtering, bot management,
 * and geo rules still belong there.
 */

import type express from 'express';

if (typeof window !== 'undefined') {
  throw new Error('FATAL: src/server/waf.ts is server-only and must never be loaded in browser bundles.');
}

const SCANNER_TOKENS = [
  'wp-admin',
  'wp-login',
  'wp-content',
  'wordpress',
  'xmlrpc',
  'phpmyadmin',
  'pma/',
  'administrator/index.php',
  'cgi-bin',
  '.env',
  '.git/',
  '.svn/',
  '.hg/',
  'actuator',
  'server-status',
  'server-info',
  '.php',
  '.asp',
  '.aspx',
  '.jsp',
  'webshell',
  'shell.php',
  'alfa-shell',
  'sqlbak',
  '.sql',
  'backup.zip',
  'dump.sql',
  'phpinfo',
  'elFinder',
  'filemanager',
];

const MALICIOUS_URL_PATTERNS = [
  /union\s+.*select/i,
  /<script/i,
  /javascript\s*:/i,
  /onerror\s*=/i,
  /onload\s*=/i,
  /\.\.(\/|%2f)/i,
  /%2e%2e/i,
  /%00/,
  /\/etc\/passwd/i,
  /\/proc\/self/i,
  /;\s*cat\s/i,
  /\|\s*ls/i,
];

const API_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD']);
const STATIC_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** True when the path is a known scanner/probe target. Exported for tests. */
export function isScannerPath(pathname: string): boolean {
  const p = (pathname || '').toLowerCase();
  if (!p || p === '/' || p.startsWith('/api/') || p === '/api' || p.startsWith('/assets/')) return false;
  return SCANNER_TOKENS.some((t) => p.includes(t));
}

/** True when path+query carries an attack signature. Exported for tests. */
export function hasMaliciousUrl(url: string): boolean {
  const raw = String(url || '');
  if (!raw) return false;
  // Match both raw and percent-decoded forms: attackers encode spaces and
  // dots (`UNION%20SELECT`, `%2e%2e`) precisely to dodge naive regexes.
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    decoded = raw;
  }
  return MALICIOUS_URL_PATTERNS.some((re) => re.test(raw) || re.test(decoded));
}

/** Method allowlist check. Exported for tests. */
export function isMethodAllowed(method: string, isApi: boolean): boolean {
  const m = String(method || '').toUpperCase();
  return isApi ? API_METHODS.has(m) : STATIC_METHODS.has(m);
}

function setSecurityHeaders(res: express.Response): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(self), geolocation=(), payment=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  // No `Cross-Origin-Embedder-Policy: require-corp` — it would break the
  // Vite dev HMR channel and cross-origin font/CDN loads.
}

/**
 * Application firewall middleware. Never throws — fail-open on internal
 * errors so a WAF bug can never take the app offline.
 */
export function appWaf(req: express.Request, res: express.Response, next: express.NextFunction): void {
  try {
    setSecurityHeaders(res);
    const rawUrl = String(req.url || '/');
    const pathname = rawUrl.split('?')[0] || '/';
    const isApi = pathname === '/api' || pathname.startsWith('/api/');

    if (!isMethodAllowed(req.method || '', isApi)) {
      return void res.status(405).json({ error: 'METHOD_NOT_ALLOWED', message: 'Méthode non autorisée.' });
    }
    if (isScannerPath(pathname)) {
      console.warn(`[waf] blocked scanner path: ${pathname.slice(0, 120)}`);
      return void res.status(404).json({ error: 'NOT_FOUND', message: 'Introuvable.' });
    }
    if (hasMaliciousUrl(rawUrl)) {
      console.warn(`[waf] blocked malicious URL: ${rawUrl.slice(0, 160)}`);
      return void res.status(400).json({ error: 'BAD_REQUEST', message: 'Requête rejetée.' });
    }
    return void next();
  } catch {
    return void next();
  }
}
