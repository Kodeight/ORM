import express from 'express';
import cookieParser from 'cookie-parser';
import { testSheetsConnection, fetchSheetRows, fetchSheetRowsWithColors } from '../src/server/googleSheets.ts';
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
  clearAllData,
  getAppData,
  loadDevFixture,
  saveAppData,
} from '../src/server/dataStore.ts';

const app = express();
app.use(express.json());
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

// Data Endpoints
app.get('/api/data', requireAuth, (req, res) => res.json(getAppData()));
app.put('/api/data', requireAuth, (req, res) => res.json({ success: true, data: saveAppData(req.body) }));

app.post('/api/dev/load-fixture', requireAuth, (req, res) => {
  const fixture = loadDevFixture();
  res.json({
    success: true,
    message: 'Fixture de développement chargée avec succès.',
    data: fixture,
  });
});

app.post('/api/dev/clear-data', requireAuth, (req, res) => {
  const cleared = clearAllData();
  res.json({
    success: true,
    message: 'Toutes les données ont été réinitialisées à l’état vide.',
    data: cleared,
  });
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
  const { spreadsheetId, worksheetName } = req.body;
  const result = await fetchSheetRowsWithColors(spreadsheetId, worksheetName);
  res.json({ success: true, rows: result.rows });
});

export default app;
