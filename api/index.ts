import express from 'express';
import cookieParser from 'cookie-parser';
import { testSheetsConnection, fetchSheetRows, fetchSheetRowsWithColors, classifySheetsError } from '../src/server/googleSheets.ts';
import {
  DEFAULT_ADMIN_EMAIL,
  DEFAULT_ADMIN_NAME,
  createSession,
  createUserAsync,
  invalidateSession,
  isAdministratorConfigured,
  isAdministratorConfiguredAsync,
  listUsersAsync,
  provisionAdministrator,
  provisionAdministratorAsync,
  validateSession,
  verifyCredentialsAsync,
  checkRateLimit,
  recordFailedAttempt,
  resetRateLimit,
} from '../src/server/auth.ts';
import {
  clearAllDataAsync,
  getAppDataAsync,
  loadDevFixtureAsync,
  saveAppDataAsync,
} from '../src/server/dataStore.ts';
import { createAIRouter } from '../src/server/aiRoutes.ts';

const app = express();
// Planning imports persist ~1200 lessons per PUT (~0.5MB); the Express
// default 100kb JSON limit rejects them with 413. Well under Vercel's
// ~4.5MB function payload ceiling.
app.use(express.json({ limit: '10mb' }));
app.use(cookieParser());

const COOKIE_NAME = 'odak_session';
const COOKIE_OPTIONS = {
  httpOnly: true,
  sameSite: 'lax' as const,
  path: '/',
  maxAge: 24 * 60 * 60 * 1000,
  secure: process.env.NODE_ENV === 'production',
};

function requireAuth(req: express.Request, res: express.Response, next: express.NextFunction) {
  const token = req.cookies?.[COOKIE_NAME] || req.headers.authorization?.replace(/^Bearer\s+/i, '');
  const session = validateSession(token);
  if (!session) {
    return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Accès refusé. Session administrateur requise.' });
  }
  (req as any).user = session.user;
  next();
}

// Authentication Endpoints
app.get('/api/auth/status', async (req, res) => {
  try {
    const status = await isAdministratorConfiguredAsync();
    res.json({
      configured: status.configured,
      setupRequired: !status.configured,
      adminEmail: status.adminEmail || '',
      adminName: status.adminName || 'ODAK Pedago',
      message: status.configured
        ? 'Système authentifié prêt.'
        : 'Configuration requise : le mot de passe initial de l’administrateur ODAK Pedago doit être défini.',
    });
  } catch (err: any) {
    res.status(500).json({ error: 'SERVER_ERROR', message: 'Impossible de vérifier l’état du serveur.' });
  }
});

app.post('/api/auth/provision', async (req, res) => {
  try {
    const { password, email, name } = req.body;
    if (!password || typeof password !== 'string' || password.length < 8) {
      return res.status(400).json({
        error: 'INVALID_PASSWORD',
        message: 'Le mot de passe doit comporter au moins 8 caractères.',
      });
    }

    const result = await provisionAdministratorAsync(password, email, name);
    res.json(result);
  } catch (err: any) {
    res.status(403).json({
      error: 'PROVISIONING_FAILED',
      message: err.message || 'Impossible de provisionner l’administrateur.',
    });
  }
});

app.post('/api/auth/login', async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) {
    return res.status(400).json({
      error: 'MISSING_FIELDS',
      message: 'Veuillez saisir votre identifiant et votre mot de passe.',
    });
  }

  const clientIdentifier = (email || req.ip || 'unknown').trim().toLowerCase();
  const rateLimit = checkRateLimit(clientIdentifier);
  if (!rateLimit.allowed) {
    return res.status(429).json({
      error: 'TOO_MANY_REQUESTS',
      message: `Trop de tentatives infructueuses. Veuillez réessayer dans ${Math.ceil((rateLimit.retryAfterSeconds || 900) / 60)} minutes.`,
    });
  }

  try {
    const authResult = await verifyCredentialsAsync(email, password);
    if (!authResult.success || !authResult.user) {
      recordFailedAttempt(clientIdentifier);
      if (authResult.errorCode === 'ACCOUNT_DISABLED') {
        return res.status(403).json({
          error: 'ACCOUNT_DISABLED',
          message: 'Ce compte est désactivé. Veuillez contacter un administrateur.',
        });
      }
      return res.status(401).json({
        error: 'INVALID_CREDENTIALS',
        message: 'Identifiants invalides. Veuillez vérifier votre adresse e-mail et votre mot de passe.',
      });
    }

    resetRateLimit(clientIdentifier);
    const session = createSession(authResult.user);
    res.cookie(COOKIE_NAME, session.token, COOKIE_OPTIONS);
    return res.json({
      success: true,
      user: session.user,
      token: session.token,
      message: 'Authentification réussie.',
    });
  } catch (err: any) {
    console.error('[auth] Login error:', err);
    return res.status(500).json({
      error: 'SERVER_ERROR',
      message: 'Le serveur est momentanément indisponible. Réessayez dans quelques instants.',
    });
  }
});

app.get('/api/auth/me', (req, res) => {
  const token = req.cookies?.[COOKIE_NAME] || req.headers.authorization?.replace(/^Bearer\s+/i, '');
  const session = validateSession(token);
  if (!session) return res.status(401).json({ authenticated: false, user: null });
  return res.json({ authenticated: true, user: session.user });
});

app.post('/api/auth/logout', (req, res) => {
  const token = req.cookies?.[COOKIE_NAME] || req.headers.authorization?.replace(/^Bearer\s+/i, '');
  invalidateSession(token);
  res.clearCookie(COOKIE_NAME, { path: '/' });
  return res.json({ success: true, message: 'Session terminée avec succès.' });
});

app.get('/api/users', requireAuth, async (req, res) => {
  try {
    const users = await listUsersAsync();
    res.json({ success: true, users });
  } catch (err: any) {
    res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
});

app.post('/api/users', requireAuth, async (req, res) => {
  try {
    const { email, name, password, username, role } = req.body;
    if (!email || !password || !name) {
      return res.status(400).json({ error: 'MISSING_FIELDS', message: 'Nom, e-mail et mot de passe requis.' });
    }
    const result = await createUserAsync({ email, name, password, username, role });
    res.json(result);
  } catch (err: any) {
    res.status(400).json({ error: 'USER_CREATION_FAILED', message: err.message });
  }
});

// Data Endpoints (Neon PostgreSQL first, success only after commit)
app.get('/api/data', requireAuth, async (req, res) => {
  try {
    const data = await getAppDataAsync(`get-${Date.now().toString(36)}`);
    res.json(data);
  } catch (err) {
    console.error('[api/data] GET failed:', err);
    res.status(500).json({ error: 'DATA_READ_FAILED', message: 'Impossible de charger les données persistées.' });
  }
});
app.put('/api/data', requireAuth, async (req, res) => {
  try {
    if (!req.body || typeof req.body !== 'object') {
      return res.status(400).json({ error: 'INVALID_PAYLOAD', message: 'Corps de requête invalide.' });
    }
    const updated = await saveAppDataAsync(req.body, `put-${Date.now().toString(36)}`);
    res.json({ success: true, data: updated });
  } catch (err: any) {
    console.error('[api/data] PUT failed:', err);
    const status = err.message === 'REFUSES_SILENT_SESSION_DELETE' ? 409 : 500;
    res.status(status).json({
      error: err.message === 'DATABASE_WRITE_FAILED' ? 'DATABASE_WRITE_FAILED' : err.message === 'REFUSES_SILENT_SESSION_DELETE' ? 'SESSION_DELETE_BLOCKED' : 'DATA_WRITE_FAILED',
      message: err.message === 'REFUSES_SILENT_SESSION_DELETE'
        ? 'Suppression de session bloquée : des enregistrements dépendants existent.'
        : 'Échec de l’enregistrement des données. Aucune modification n’a été validée.',
    });
  }
});

app.post('/api/dev/load-fixture', requireAuth, async (req, res) => {
  try {
    const fixture = await loadDevFixtureAsync();
    res.json({
      success: true,
      message: 'Fixture de développement chargée avec succès.',
      data: fixture,
    });
  } catch (err) {
    console.error('[api/dev/load-fixture] failed:', err);
    res.status(500).json({ error: 'FIXTURE_LOAD_FAILED', message: 'Échec du chargement de la fixture.' });
  }
});

app.post('/api/dev/clear-data', requireAuth, async (req, res) => {
  try {
    const cleared = await clearAllDataAsync();
    res.json({
      success: true,
      message: 'Toutes les données ont été réinitialisées à l’état vide.',
      data: cleared,
    });
  } catch (err) {
    console.error('[api/dev/clear-data] failed:', err);
    res.status(500).json({ error: 'CLEAR_DATA_FAILED', message: 'Échec de la réinitialisation.' });
  }
});

// Sheets Endpoints
app.get('/api/sheets/status', async (req, res) => {
  try {
    const status = await testSheetsConnection();
    res.json(status);
  } catch (err) {
    res.status(500).json({
      configured: false,
      connected: false,
      scope: 'https://www.googleapis.com/auth/spreadsheets.readonly',
      status: 'CONNECTION_ERROR',
      message: 'Failed to verify Google Sheets integration status.',
      checkedAt: new Date().toISOString(),
    });
  }
});

app.post('/api/sheets/test-spreadsheet', requireAuth, async (req, res) => {
  try {
    const { spreadsheetId } = req.body;
    const status = await testSheetsConnection(spreadsheetId);
    res.json(status);
  } catch (err: any) {
    res.status(500).json({
      configured: false,
      connected: false,
      scope: 'https://www.googleapis.com/auth/spreadsheets.readonly',
      status: 'CONNECTION_ERROR',
      message: err.message || 'Failed to test spreadsheet connection.',
      checkedAt: new Date().toISOString(),
    });
  }
});

app.post('/api/sheets/import-session', requireAuth, async (req, res) => {
  const opId = `sheets-${Date.now().toString(36)}`;
  try {
    const { spreadsheetId, worksheetName } = req.body || {};
    if (!spreadsheetId || typeof spreadsheetId !== 'string' || !spreadsheetId.trim()) {
      return res.status(400).json({ error: 'MISSING_SPREADSHEET_ID', message: 'ID du tableur Google requis.' });
    }
    if (!worksheetName || typeof worksheetName !== 'string' || !worksheetName.trim()) {
      return res.status(400).json({ error: 'MISSING_WORKSHEET', message: 'Nom de l’onglet requis.' });
    }
    // Read-only fetch only — this route never mutates sessions or records.
    const result = await fetchSheetRowsWithColors(spreadsheetId.trim(), worksheetName.trim());
    console.log(`[api:${opId}] import fetch ok (${result.rows.length} rows)`);
    res.json({ success: true, rows: result.rows });
  } catch (err: any) {
    const classified = classifySheetsError(err);
    console.warn(`[api:${opId}] import fetch failed: ${classified.code}`);
    res.status(classified.httpStatus).json({
      error: classified.code,
      message: classified.message,
    });
  }
});

// Gemini AI intelligence (server-side only, authenticated)
app.use('/api/ai', createAIRouter(requireAuth));

export default app;
