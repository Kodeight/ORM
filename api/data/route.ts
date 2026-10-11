import { validateSession } from '@/src/server/auth.ts';
import { getAppData, saveAppData } from '@/src/server/dataStore.ts';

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
 * GET /api/data & PUT /api/data
 * Next.js App Router compatible data endpoints, strictly protected by session validation.
 */
export async function GET(req: Request) {
  const token = getSessionToken(req);
  const session = validateSession(token);

  if (!session) {
    return Response.json(
      { error: 'UNAUTHORIZED', message: 'Session administrateur valide requise.' },
      { status: 401 }
    );
  }

  const data = getAppData();
  return Response.json(data);
}

export async function PUT(req: Request) {
  const token = getSessionToken(req);
  const session = validateSession(token);

  if (!session) {
    return Response.json(
      { error: 'UNAUTHORIZED', message: 'Session administrateur valide requise.' },
      { status: 401 }
    );
  }

  const payload = await req.json();
  const saved = saveAppData(payload);
  return Response.json({ success: true, data: saved });
}
