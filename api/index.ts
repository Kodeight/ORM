import express from 'express';
import cookieParser from 'cookie-parser';
import { testSheetsConnection, fetchSheetRows, fetchSheetRowsWithColors } from '../src/server/googleSheets.ts';
import {
  DEFAULT_ADMIN_EMAIL,
  DEFAULT_ADMIN_NAME,
  createSession,
  invalidateSession,
  isAdministratorConfigured,
  provisionAdministrator,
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
  const token = req.cookies?.[COOKIE_NAME];
  const session = validateSession(token);
  if (!session) {
    return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Accès refusé.' });
  }
  (req as any).user = session.user;
  next();
}

// Authentication Endpoints
app.get('/api/auth/status', (req, res) => {
  const configured = isAdministratorConfigured();
  res.json({
    configured,
    setupRequired: !configured,
    adminEmail: DEFAULT_ADMIN_EMAIL,
    adminName: DEFAULT_ADMIN_NAME,
    message: configured
      ? 'Système authentifié prêt.'
      : 'Configuration requise : le mot de passe initial de l’administrateur ODAK Pedago doit être défini.',
  });
});

app.post('/api/auth/provision', (req, res) => {
  try {
    const { password } = req.body;
    if (!password || typeof password !== 'string' || password.length < 8) {
      return res.status(400).json({
        error: 'INVALID_PASSWORD',
        message: 'Le mot de passe doit comporter au moins 8 caractères.',
      });
    }

    const result = provisionAdministrator(password);
    res.json(result);
  } catch (err: any) {
    res.status(403).json({
      error: 'PROVISIONING_FAILED',
      message: err.message || 'Impossible de provisionner l’administrateur.',
    });
  }
});

app.post('/api/auth/login', (req, res) => {
  const { email, password } = req.body;
  const clientIdentifier = (email || req.ip || 'unknown').trim().toLowerCase();
  
  setTimeout(async () => {
    const user = await verifyCredentialsAsync(email, password);
    if (!user) {
      recordFailedAttempt(clientIdentifier);
      return res.status(401).json({ error: 'INVALID_CREDENTIALS' });
    }
    resetRateLimit(clientIdentifier);
    const session = createSession(user);
    res.cookie(COOKIE_NAME, session.token, COOKIE_OPTIONS);
    res.json({ success: true, user: session.user });
  }, 100);
});

app.get('/api/auth/me', (req, res) => {
  const token = req.cookies?.[COOKIE_NAME];
  const session = validateSession(token);
  if (!session) return res.status(401).json({ authenticated: false, user: null });
  res.json({ authenticated: true, user: session.user });
});

app.post('/api/auth/logout', (req, res) => {
  const token = req.cookies?.[COOKIE_NAME];
  invalidateSession(token);
  res.clearCookie(COOKIE_NAME, { path: '/' });
  res.json({ success: true });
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
