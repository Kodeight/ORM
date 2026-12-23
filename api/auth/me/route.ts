import {
  refreshSessionAsync,
  refreshSessionUserFromDb,
} from '../../../src/server/auth.ts';
import {
  buildClearSessionCookieHeaders,
  buildSessionCookieHeaders,
  extractAuthTokens,
  resolveActiveSessionAsync,
} from '../../../src/server/sessionHttp.ts';

export const dynamic = 'force-dynamic';

/**
 * GET /api/auth/me
 * Validates active session or silently recovers from persistent refresh token.
 */
export async function GET(req: Request) {
  const { session } = await resolveActiveSessionAsync(req);
  if (session) {
    const user = await refreshSessionUserFromDb(session.user);
    return Response.json({ authenticated: true, user, expiresAt: session.expiresAt });
  }

  const { bearerToken, cookieToken, refreshToken } = extractAuthTokens(req);
  if (!refreshToken && !bearerToken && !cookieToken) {
    return Response.json({ authenticated: false, user: null }, { status: 401 });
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
  return Response.json({ authenticated: false, user: null }, { status: 401, headers });
}
