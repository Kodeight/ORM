import { invalidateSessionAsync } from '../../../src/server/auth.ts';
import {
  buildClearSessionCookieHeaders,
  extractAuthTokens,
  verifyCookieCsrf,
} from '../../../src/server/sessionHttp.ts';

export const dynamic = 'force-dynamic';

/**
 * POST /api/auth/logout
 * Explicitly revokes session and clears access + refresh cookies.
 */
export async function POST(req: Request) {
  const { bearerToken, cookieToken, refreshToken } = extractAuthTokens(req);
  if (!bearerToken && !verifyCookieCsrf(req, false)) {
    return Response.json(
      { error: 'CSRF_REJECTED', message: 'Requête refusée : vérification de sécurité d’origine échouée.' },
      { status: 403 }
    );
  }

  await invalidateSessionAsync(bearerToken || cookieToken, refreshToken);
  if (bearerToken && cookieToken && bearerToken !== cookieToken) {
    await invalidateSessionAsync(cookieToken);
  }

  const headers = new Headers();
  for (const cookie of buildClearSessionCookieHeaders(req)) {
    headers.append('Set-Cookie', cookie);
  }

  return Response.json({ success: true, message: 'Session terminée.' }, { headers });
}
