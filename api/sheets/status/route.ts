import { testSheetsConnection } from '@/src/server/googleSheets.ts';

export const dynamic = 'force-dynamic';

/**
 * GET /api/sheets/status
 * Next.js App Router and standard web fetch compatible server-side endpoint.
 * Strictly read-only, never returns sensitive credentials or environment keys.
 */
export async function GET() {
  try {
    const status = await testSheetsConnection();
    return Response.json(status);
  } catch {
    return Response.json(
      {
        configured: false,
        connected: false,
        scope: 'https://www.googleapis.com/auth/spreadsheets.readonly',
        status: 'CONNECTION_ERROR',
        message: 'Internal server error while evaluating Sheets connection status.',
        checkedAt: new Date().toISOString(),
      },
      { status: 500 }
    );
  }
}
