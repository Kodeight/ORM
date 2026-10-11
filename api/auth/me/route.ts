import { validateSession } from '@/src/server/auth.ts';

export const dynamic = 'force-dynamic';

function getSessionToken(req: Request): string | undefined {
  const authHeader = req.headers.get('authorization');
  if (authHeader && authHeader.toLowerCase().startsWith('bearer ')) {
    return authHeader.slice(7).trim();
  }
  const cookieHeader = req.headers.get('cookie') || '';
  const match = cookieHeader.match(/odak_session=([^;]+)/);
  return match ? match[1] : undefined;
}

/**
 * GET /api/auth/me
 * Next.js App Router compatible session validator.
 */
export async function GET(req: Request) {
  const token = getSessionToken(req);
  const session = validateSession(token);

  if (!session) {
    return Response.json({ authenticated: false, user: null }, { status: 401 });
  }

  return Response.json({ authenticated: true, user: session.user });
}
