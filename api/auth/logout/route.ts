import { invalidateSession } from '@/src/server/auth.ts';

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
 * POST /api/auth/logout
 * Next.js App Router compatible logout handler.
 */
export async function POST(req: Request) {
  const token = getSessionToken(req);
  invalidateSession(token);

  const headers = new Headers();
  headers.append('Set-Cookie', 'odak_session=; HttpOnly; Path=/; Max-Age=0');

  return Response.json({ success: true, message: 'Session terminée.' }, { headers });
}
