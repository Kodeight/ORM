import { isAdministratorConfiguredAsync } from '@/src/server/auth.ts';
import { hasAnyDatabaseConfigured } from '@/src/server/db.ts';
import { classifyDbError } from '@/src/server/dbConfig.ts';

export const dynamic = 'force-dynamic';

/**
 * GET /api/auth/status
 * Route reporting administrator provisioning status without exposing credentials.
 */
export async function GET() {
  const dbConfigured = hasAnyDatabaseConfigured();
  try {
    const status = await isAdministratorConfiguredAsync();
    const canInitialize = dbConfigured && !status.configured;
    return Response.json({
      configured: status.configured,
      setupRequired: canInitialize,
      dbConfigured,
      adminEmail: status.adminEmail || '',
      adminName: status.adminName || 'ODAK Pedago',
      message: status.configured
        ? 'Système authentifié prêt.'
        : !dbConfigured
          ? 'Base de données non configurée dans cet environnement.'
          : 'Configuration requise : le compte administrateur doit être initialisé.',
    });
  } catch (err) {
    const classified = classifyDbError(err);
    return Response.json(
      {
        error: classified.isOutage ? classified.code : 'SERVER_ERROR',
        retryable: classified.retryable,
        message: classified.isOutage
          ? classified.message
          : 'Impossible de vérifier l’état du serveur d’authentification.',
      },
      { status: classified.isOutage ? 503 : 500 }
    );
  }
}
