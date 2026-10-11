import {
  createSession,
  verifyCredentials,
} from '@/src/server/auth';

export const dynamic = 'force-dynamic';

/**
 * POST /api/auth/login
 * Next.js App Router compatible login route handler.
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

    const user = verifyCredentials(email, password);
    if (!user) {
      return Response.json(
        {
          error: 'INVALID_CREDENTIALS',
          message: 'Identifiants invalides. Veuillez vérifier votre adresse e-mail et votre mot de passe.',
        },
        { status: 401 }
      );
    }

    const session = createSession(user);
    const headers = new Headers();
    headers.append(
      'Set-Cookie',
      `odak_session=${session.token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=86400`
    );

    return Response.json(
      { success: true, user: session.user, message: 'Authentification réussie.' },
      { headers }
    );
  } catch {
    return Response.json(
      { error: 'SERVER_ERROR', message: 'Échec de traitement de la demande de connexion.' },
      { status: 500 }
    );
  }
}
