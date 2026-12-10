/**
 * @file sessionHttp.ts
 * Shared HTTP cookie, CSRF, and authentication middleware utilities for Express (server.ts, api/index.ts)
 * and Fetch API route handlers (api/auth/*).
 */

import type express from 'express';
import {
  REFRESH_SESSION_TTL_MS,
  SESSION_TTL_MS,
  type UserSession,
  createSessionAsync,
  validateSessionAsync,
} from './auth.ts';

if (typeof window !== 'undefined') {
  throw new Error('FATAL: src/server/sessionHttp.ts is server-only.');
}

export const COOKIE_NAME = 'odak_session';
export const REFRESH_COOKIE_NAME = 'odak_refresh';

type HeaderBag = {
  headers: Record<string, unknown> | Headers;
  secure?: boolean;
  protocol?: string;
  url?: string;
  method?: string;
  cookies?: Record<string, string>;
};

function readHeader(req: HeaderBag, name: string): string {
  const lower = name.toLowerCase();
  if (typeof (req.headers as Headers)?.get === 'function') {
    return ((req.headers as Headers).get(lower) || '').trim();
  }
  const bag = (req.headers || {}) as Record<string, unknown>;
  const raw = bag[lower] ?? bag[name];
  if (Array.isArray(raw)) return String(raw[0] || '').trim();
  return typeof raw === 'string' ? raw.trim() : '';
}

export function parseCookieString(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(rawVal);
    } catch {
      out[key] = rawVal;
    }
  }
  return out;
}

export function getRequestCookies(req: HeaderBag): Record<string, string> {
  if (req.cookies && typeof req.cookies === 'object') {
    return req.cookies;
  }
  return parseCookieString(readHeader(req, 'cookie'));
}

export function isHttpsRequest(req: HeaderBag): boolean {
  const proto = readHeader(req, 'x-forwarded-proto').toLowerCase();
  if (proto.split(',')[0]?.trim() === 'https') return true;
  if (req.secure === true || req.protocol === 'https') return true;
  const origin = readHeader(req, 'origin').toLowerCase();
  if (origin.startsWith('https://')) return true;
  const referer = readHeader(req, 'referer').toLowerCase();
  if (referer.startsWith('https://')) return true;
  if (typeof req.url === 'string' && req.url.toLowerCase().startsWith('https://')) return true;
  if (process.env.VERCEL === '1') return true;
  return false;
}

export function extractAuthTokens(req: HeaderBag): {
  bearerToken?: string;
  cookieToken?: string;
  refreshToken?: string;
} {
  const authHeader = readHeader(req, 'authorization');
  const bearerToken = /^bearer\s+/i.test(authHeader)
    ? authHeader.replace(/^bearer\s+/i, '').trim() || undefined
    : undefined;
  const cookies = getRequestCookies(req);
  const cookieToken = cookies[COOKIE_NAME] || undefined;
  const refreshToken = cookies[REFRESH_COOKIE_NAME] || undefined;
  return { bearerToken, cookieToken, refreshToken };
}

function buildCookieString(name: string, value: string, maxAgeSeconds: number, https: boolean): string {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    'HttpOnly',
    'Path=/',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
  ];
  if (https) {
    // SameSite=None + Secure + Partitioned ensures session cookies survive cross-site iframes
    // (such as AI Studio preview panes) and normal tabs/reloads.
    parts.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  return parts.join('; ');
}

export function buildSessionCookieHeaders(req: HeaderBag, session: UserSession): string[] {
  const https = isHttpsRequest(req);
  const headers = [
    buildCookieString(COOKIE_NAME, session.token, SESSION_TTL_MS / 1000, https),
  ];
  if (session.refreshToken) {
    headers.push(
      buildCookieString(REFRESH_COOKIE_NAME, session.refreshToken, REFRESH_SESSION_TTL_MS / 1000, https)
    );
  }
  return headers;
}

export function buildClearSessionCookieHeaders(req: HeaderBag): string[] {
  const https = isHttpsRequest(req);
  return [
    buildCookieString(COOKIE_NAME, '', 0, https),
    buildCookieString(REFRESH_COOKIE_NAME, '', 0, https),
  ];
}

function appendSetCookiesExpress(res: express.Response, cookies: string[]): void {
  const existing = res.getHeader('Set-Cookie');
  const prev = Array.isArray(existing)
    ? existing.map(String)
    : existing
      ? [String(existing)]
      : [];
  res.setHeader('Set-Cookie', [...prev, ...cookies]);
}

export function setSessionCookiesExpress(req: express.Request, res: express.Response, session: UserSession): void {
  appendSetCookiesExpress(res, buildSessionCookieHeaders(req, session));
}

export function clearSessionCookiesExpress(req: express.Request, res: express.Response): void {
  appendSetCookiesExpress(res, buildClearSessionCookieHeaders(req));
}

/**
 * Verifies CSRF protection for cookie-authenticated state-changing requests.
 * Passes if either:
 * - request carries a valid Bearer token, OR
 * - request includes a custom `X-Requested-With` header, OR
 * - request `Origin` host matches `X-Forwarded-Host` or `Host`.
 */
export function verifyCookieCsrf(req: HeaderBag, hasValidBearer = false): boolean {
  const method = String(req.method || 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return true;
  if (hasValidBearer) return true;

  const xRequestedWith = readHeader(req, 'x-requested-with');
  if (xRequestedWith.length > 0) return true;

  const origin = readHeader(req, 'origin');
  if (!origin) return false;

  try {
    const originHost = new URL(origin).host.toLowerCase();
    const hostCandidates = [
      readHeader(req, 'x-forwarded-host').split(',')[0]?.trim().toLowerCase(),
      readHeader(req, 'host').toLowerCase(),
    ].filter(Boolean);
    return Boolean(originHost && hostCandidates.includes(originHost));
  } catch {
    return false;
  }
}

/**
 * Resolves an active session checking Bearer first and Cookie second (so a stale
 * cookie never shadows a valid fresh Bearer token, and vice versa).
 */
export async function resolveActiveSessionAsync(req: HeaderBag): Promise<{
  session: UserSession | null;
  viaBearer: boolean;
}> {
  const { bearerToken, cookieToken } = extractAuthTokens(req);
  if (bearerToken) {
    const bearerSession = await validateSessionAsync(bearerToken);
    if (bearerSession) {
      return { session: bearerSession, viaBearer: true };
    }
  }
  if (cookieToken && cookieToken !== bearerToken) {
    const cookieSession = await validateSessionAsync(cookieToken);
    if (cookieSession) {
      return { session: cookieSession, viaBearer: false };
    }
  }
  return { session: null, viaBearer: false };
}

export function createRequireAuthMiddleware() {
  return async function requireAuth(
    req: express.Request,
    res: express.Response,
    next: express.NextFunction
  ) {
    const { session, viaBearer } = await resolveActiveSessionAsync(req);

    if (!session) {
      return res.status(401).json({
        error: 'UNAUTHORIZED',
        message: 'Accès refusé. Session administrateur ODAK valide requise.',
      });
    }

    if (!verifyCookieCsrf(req, viaBearer)) {
      return res.status(403).json({
        error: 'CSRF_REJECTED',
        message: 'Requête refusée : vérification de sécurité d’origine échouée.',
      });
    }

    (req as any).user = session.user;
    (req as any).session = session;
    (req as any).authViaBearer = viaBearer;

    // Sliding cookie renewal when remaining lifetime drops below half the 7-day access window.
    if (session.expiresAt - Date.now() < SESSION_TTL_MS / 2) {
      try {
        const renewed = await createSessionAsync(session.user, session.sessionId);
        setSessionCookiesExpress(req, res, renewed);
      } catch {
        setSessionCookiesExpress(req, res, session);
      }
    }

    next();
  };
}
