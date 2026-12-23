import {
  createSessionAsync,
  verifyCredentialsAsync,
} from '../../../src/server/auth.ts';
import { classifyDbError } from '../../../src/server/dbConfig.ts';
import { buildSessionCookieHeaders } from '../../../src/server/sessionHttp.ts';

export const dynamic = 'force-dynamic';

/**
 * POST /api/auth/login
 * Standalone route handler with async DB verification and persistent iframe-compatible cookies.
 */
export async function POST(req: Request) {
  try {
    const { email, password } = await req.json();
    if (!email || !password) {
      return Response.json(
        { error: 'MISSING_FIELDS', message: 'Veuillez saisir votre e-mail et mot de passe.' },
        { status: 400 }
      );
    }

    const authResult = await verifyCredentialsAsync(email, password);
    if (!authResult.success || !authResult.user) {
      if (
        authResult.errorCode === 'DATABASE_QUOTA_EXCEEDED' ||
        authResult.errorCode === 'DATABASE_UNAVAILABLE' ||
        authResult.errorCode === 'ALL_DATABASES_UNAVAILABLE' ||
        authResult.errorCode === 'SERVER_ERROR'
      ) {
        return Response.json(
          {
            error: authResult.errorCode,
            retryable: true,
            message:
              authResult.message ||
              'La base de données est momentanément indisponible. Réessayez dans quelques instants.',
          },
          { status: 503 }
        );
      }
      if (authResult.errorCode === 'ACCOUNT_DISABLED') {
        return Response.json(
          { error: 'ACCOUNT_DISABLED', message: 'Ce compte est désactivé.' },
          { status: 403 }
        );
      }
      return Response.json(
        {
          error: 'INVALID_CREDENTIALS',
          message: 'Identifiants invalides. Veuillez vérifier votre adresse e-mail et votre mot de passe.',
        },
        { status: 401 }
      );
    }

    const session = await createSessionAsync(authResult.user);
    const headers = new Headers();
    for (const cookie of buildSessionCookieHeaders(req, session)) {
      headers.append('Set-Cookie', cookie);
    }

    return Response.json(
      {
        success: true,
        user: session.user,
        token: session.token,
        expiresAt: session.expiresAt,
        refreshExpiresAt: session.refreshExpiresAt,
        message: 'Authentification réussie.',
      },
      { headers }
    );
  } catch (err) {
    const classified = classifyDbError(err);
    return Response.json(
      {
        error: classified.isOutage ? classified.code : 'SERVER_ERROR',
        retryable: true,
        message: classified.isOutage
          ? classified.message
          : 'Échec de traitement de la demande de connexion.',
      },
      { status: classified.isOutage ? 503 : 500 }
    );
  }
}
