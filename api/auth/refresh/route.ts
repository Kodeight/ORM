import { refreshSessionAsync } from '../../../src/server/auth.ts';
import {
  buildClearSessionCookieHeaders,
  buildSessionCookieHeaders,
  extractAuthTokens,
  verifyCookieCsrf,
} from '../../../src/server/sessionHttp.ts';

export const dynamic = 'force-dynamic';

/**
 * POST /api/auth/refresh
 * Silently issues fresh access + refresh session cookies and bearer token.
 */
export async function POST(req: Request) {
  const { bearerToken, cookieToken, refreshToken } = extractAuthTokens(req);
  if (!bearerToken && !verifyCookieCsrf(req, false)) {
    return Response.json(
      { error: 'CSRF_REJECTED', message: 'Requête refusée : vérification de sécurité d’origine échouée.' },
      { status: 403 }
    );
  }

  const refreshed = await refreshSessionAsync({
    refreshToken,
    accessToken: bearerToken || cookieToken,
  });

  if (refreshed.status === 'ok') {
    const headers = new Headers();
    for (const cookie of buildSessionCookieHeaders(req, refreshed.session)) {
      headers.append('Set-Cookie', cookie);
    }
    return Response.json(
      {
        success: true,
        authenticated: true,
        user: refreshed.session.user,
        token: refreshed.session.token,
        expiresAt: refreshed.session.expiresAt,
      },
      { headers }
    );
  }

  if (refreshed.status === 'transient_error') {
    return Response.json(
      {
        error: refreshed.errorCode || 'SERVER_UNAVAILABLE',
        retryable: true,
        message: refreshed.message || 'Le serveur est momentanément indisponible.',
      },
      { status: 503 }
    );
  }

  const headers = new Headers();
  for (const cookie of buildClearSessionCookieHeaders(req)) {
    headers.append('Set-Cookie', cookie);
  }
  return Response.json(
    {
      error: 'UNAUTHORIZED',
      authenticated: false,
      user: null,
      message: 'Session expirée ou révoquée.',
    },
    { status: 401, headers }
  );
}
