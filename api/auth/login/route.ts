import {
  createSession,
  verifyCredentialsAsync,
} from '@/src/server/auth.ts';

export const dynamic = 'force-dynamic';

/**
 * POST /api/auth/login
 * Standalone route handler with async DB verification.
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

    const session = createSession(authResult.user);
    const headers = new Headers();
    headers.append(
      'Set-Cookie',
      `odak_session=${session.token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=86400`
    );

    return Response.json(
      { success: true, user: session.user, token: session.token, message: 'Authentification réussie.' },
      { headers }
    );
  } catch {
    return Response.json(
      { error: 'SERVER_ERROR', message: 'Échec de traitement de la demande de connexion.' },
      { status: 500 }
    );
  }
}
