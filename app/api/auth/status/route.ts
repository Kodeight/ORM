import {
  DEFAULT_ADMIN_EMAIL,
  DEFAULT_ADMIN_NAME,
  isAdministratorConfigured,
} from '@/src/server/auth';

export const dynamic = 'force-dynamic';

/**
 * GET /api/auth/status
 * Next.js App Router compatible endpoint reporting administrator provisioning status.
 */
export async function GET() {
  const configured = isAdministratorConfigured();
  return Response.json({
    configured,
    setupRequired: !configured,
    adminEmail: DEFAULT_ADMIN_EMAIL,
    adminName: DEFAULT_ADMIN_NAME,
    message: configured
      ? 'Système authentifié prêt.'
      : 'Configuration requise : le mot de passe initial de l’administrateur ODAK Pedago doit être défini.',
  });
}
