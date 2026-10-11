import {
  isAdministratorConfiguredAsync,
} from '@/src/server/auth.ts';

export const dynamic = 'force-dynamic';

/**
 * GET /api/auth/status
 * Route reporting administrator provisioning status without exposing credentials.
 */
export async function GET() {
  const status = await isAdministratorConfiguredAsync();
  return Response.json({
    configured: status.configured,
    setupRequired: !status.configured,
    adminEmail: status.adminEmail || '',
    adminName: status.adminName || 'ODAK Pedago',
    message: status.configured
      ? 'Système authentifié prêt.'
      : 'Configuration requise : le compte administrateur doit être initialisé.',
  });
}
