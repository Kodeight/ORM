import { validateSessionAsync } from '@/src/server/auth.ts';
import { getAppDataAsync, saveAppDataAsync } from '@/src/server/dataStore.ts';
import { classifyDbError } from '@/src/server/dbConfig.ts';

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
  const session = await validateSessionAsync(token);

  if (!session) {
    return Response.json(
      { error: 'UNAUTHORIZED', message: 'Session administrateur valide requise.' },
      { status: 401 }
    );
  }

  try {
    const data = await getAppDataAsync(`route-get-${Date.now().toString(36)}`);
    return Response.json(data);
  } catch (err) {
    const classified = classifyDbError(err);
    return Response.json(
      {
        error: classified.isOutage ? classified.code : 'DATA_READ_FAILED',
        retryable: classified.retryable,
        message: classified.isOutage
          ? classified.message
          : 'Impossible de charger les données persistées.',
      },
      { status: classified.isOutage ? 503 : 500 }
    );
  }
}

export async function PUT(req: Request) {
  const token = getSessionToken(req);
  const session = await validateSessionAsync(token);

  if (!session) {
    return Response.json(
      { error: 'UNAUTHORIZED', message: 'Session administrateur valide requise.' },
      { status: 401 }
    );
  }

  try {
    const payload = await req.json();
    const saved = await saveAppDataAsync(payload, `route-put-${Date.now().toString(36)}`);
    return Response.json({ success: true, data: saved });
  } catch (err: any) {
    const classified = classifyDbError(err);
    const isConflict = err?.message === 'REFUSES_SILENT_SESSION_DELETE';
    return Response.json(
      {
        error: isConflict
          ? 'SESSION_DELETE_BLOCKED'
          : classified.isOutage
            ? classified.code
            : 'DATA_WRITE_FAILED',
        retryable: classified.retryable,
        message: isConflict
          ? 'Suppression de session bloquée : des enregistrements dépendants existent.'
          : classified.isOutage
            ? classified.message
            : 'Échec de l’enregistrement des données.',
      },
      { status: isConflict ? 409 : classified.isOutage ? 503 : 500 }
    );
  }
}
