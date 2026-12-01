import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import cookieParser from 'cookie-parser';
import {
  DEFAULT_ADMIN_EMAIL,
  DEFAULT_ADMIN_NAME,
  canManageUsers,
  createSession,
  createUserAsync,
  invalidateSession,
  isAdministratorConfigured,
  isAdministratorConfiguredAsync,
  listUsersAsync,
  provisionAdministrator,
  provisionAdministratorAsync,
  refreshSessionUserFromDb,
  updateProfileAsync,
  validateSession,
  verifyCredentialsAsync,
  checkRateLimit,
  recordFailedAttempt,
  resetRateLimit,
} from './src/server/auth.ts';
import {
  clearAllData,
  clearAllDataAsync,
  clearRequestsAsync,
  getAppData,
  getAppDataAsync,
  loadDevFixture,
  loadDevFixtureAsync,
  saveAppData,
  saveAppDataAsync,
} from './src/server/dataStore.ts';
import { createAIRouter } from './src/server/aiRoutes.ts';
import { createTreatmentRouter } from './src/server/treatmentRoutes.ts';
import { createTimetableRouter } from './src/server/timetableRoutes.ts';
import { dataWriteLimit, devLimit } from './src/server/rateLimit.ts';
import { appWaf } from './src/server/waf.ts';
import { createSheetsRouter } from './src/server/sheetsRoutes.ts';
import { getHealth } from './src/server/health.ts';
import { attachLiveVoiceWebSocketServer } from './src/server/liveVoiceService.ts';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;

// Planning imports persist ~1200 lessons per PUT (~0.5MB); the Express
// default 100kb JSON limit rejects them with 413. Well under typical
// reverse-proxy / serverless payload ceilings at this size.
app.use(appWaf);
app.use(express.json({ limit: '10mb' }));
app.use(cookieParser());

// Cookie configuration: HttpOnly, SameSite=Lax, 24h
const COOKIE_NAME = 'odak_session';
const COOKIE_OPTIONS = {
  httpOnly: true,
  sameSite: 'lax' as const,
  path: '/',
  maxAge: 24 * 60 * 60 * 1000,
  secure: process.env.NODE_ENV === 'production',
};

/**
 * Server Authentication Middleware
 * Enforces valid active administrator session before any privileged data can be accessed.
 */
function requireAuth(req: express.Request, res: express.Response, next: express.NextFunction) {
  const token = req.cookies?.[COOKIE_NAME] || req.headers.authorization?.replace(/^Bearer\s+/i, '');
  const session = validateSession(token);

  if (!session) {
    return res.status(401).json({
      error: 'UNAUTHORIZED',
      message: 'Accès refusé. Session administrateur ODAK valide requise.',
    });
  }

  (req as any).user = session.user;
  next();
}

// ==========================================
// AUTHENTICATION & SETUP API ENDPOINTS
// ==========================================

/**
 * GET /api/auth/status
 * Reports whether the administrator has been provisioned.
 * Never leaks passwords or private secrets.
 */
app.get('/api/auth/status', async (req, res) => {
  try {
    const status = await isAdministratorConfiguredAsync();
    res.json({
      configured: status.configured,
      setupRequired: !status.configured,
      adminEmail: status.adminEmail || '',
      adminName: status.adminName || 'ODAK Pedago',
      // Deployment revision marker (proves which build serves the API).
      revision: (process.env.VERCEL_GIT_COMMIT_SHA || 'local-dev').slice(0, 12),
      message: status.configured
        ? 'Système authentifié prêt.'
        : 'Configuration requise : le mot de passe initial de l’administrateur ODAK Pedago doit être défini.',
    });
  } catch (err: any) {
    res.status(500).json({
      error: 'SERVER_ERROR',
      message: 'Impossible de vérifier l’état du serveur d’authentification.',
    });
  }
});

/**
 * POST /api/auth/provision
 * One-time setup endpoint to initialize the administrator password.
 * Permanently locks once provisioned.
 */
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

/**
 * POST /api/auth/login
 * Validates administrator credentials using secure password verification.
 * Sets secure HttpOnly cookie and returns signed bearer token.
 */
app.post('/api/auth/login', async (req, res) => {
  const { email, password } = req.body;

  if (!email || !password) {
    return res.status(400).json({
      error: 'MISSING_FIELDS',
      message: 'Veuillez saisir votre identifiant/e-mail et votre mot de passe.',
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

    res.json({
      success: true,
      user: session.user,
      token: session.token,
      message: 'Authentification réussie.',
    });
  } catch (err: any) {
    console.error('[auth] Login error:', err);
    res.status(500).json({
      error: 'SERVER_ERROR',
      message: 'Le serveur est momentanément indisponible. Réessayez dans quelques instants.',
    });
  }
});

/**
 * GET /api/auth/me
 * Validates current session cookie or Bearer token and returns user profile.
 */
app.get('/api/auth/me', async (req, res) => {
  const token = req.cookies?.[COOKIE_NAME] || req.headers.authorization?.replace(/^Bearer\s+/i, '');
  const session = validateSession(token);

  if (!session) {
    return res.status(401).json({
      authenticated: false,
      user: null,
    });
  }

  // Re-attach DB-backed profile fields (avatar survives cold starts).
  const user = await refreshSessionUserFromDb(session.user);
  res.json({
    authenticated: true,
    user,
  });
});

/**
 * POST /api/auth/logout
 * Destroys session token and clears cookie.
 */
app.post('/api/auth/logout', (req, res) => {
  const token = req.cookies?.[COOKIE_NAME] || req.headers.authorization?.replace(/^Bearer\s+/i, '');
  invalidateSession(token);
  res.clearCookie(COOKIE_NAME, { path: '/' });
  res.json({ success: true, message: 'Session terminée avec succès.' });
});

/**
 * GET /api/users
 * Returns list of registered users. Requires active administrator session.
 */
app.get('/api/users', requireAuth, async (req, res) => {
  try {
    const users = await listUsersAsync();
    res.json({ success: true, users });
  } catch (err: any) {
    res.status(500).json({ error: 'SERVER_ERROR', message: err.message });
  }
});

/**
 * POST /api/users
 * Creates a new user in Neon PostgreSQL. Requires active administrator session.
 */
app.post('/api/users', requireAuth, async (req, res) => {
  try {
    if (!canManageUsers((req as any).user?.role)) {
      return res.status(403).json({ error: 'USER_CREATION_FORBIDDEN', message: 'Seul un administrateur peut créer des comptes.' });
    }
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

app.patch('/api/profile', requireAuth, async (req, res) => {
  try {
    const updated = await updateProfileAsync((req as any).user?.id, req.body || {});
    const oldToken = req.cookies?.[COOKIE_NAME] || req.headers.authorization?.replace(/^Bearer\s+/i, '');
    const fresh = createSession(updated);
    invalidateSession(oldToken);
    res.cookie(COOKIE_NAME, fresh.token, COOKIE_OPTIONS);
    // Return the rotated token too: Bearer clients must replace the
    // invalidated one or the new name/avatar won't survive refresh/sign-in.
    res.json({ success: true, user: fresh.user, token: fresh.token });
  } catch (err: any) {
    const code = String(err.message || 'PROFILE_UPDATE_FAILED');
    const status = code === 'PROFILE_NOT_FOUND' ? 404 : 400;
    res.status(status).json({ error: code, message: err.message });
  }
});

// ==========================================
// PROTECTED DATA & PERSISTENCE ENDPOINTS
// ==========================================

/**
 * GET /api/data
 * Retrieves persisted school administration records (Neon PostgreSQL first).
 * STRICTLY PROTECTED by requireAuth.
 */
app.get('/api/data', requireAuth, async (req, res) => {
  try {
    const opId = `get-${Date.now().toString(36)}`;
    const data = await getAppDataAsync(opId);
    res.json(data);
  } catch (err: any) {
    console.error('[api/data] GET failed:', err);
    res.status(500).json({
      error: 'DATA_READ_FAILED',
      message: 'Impossible de charger les données persistées.',
    });
  }
});

/**
 * PUT /api/data
 * Atomically updates persisted records. Returns success ONLY after the
 * database transaction commits.
 * STRICTLY PROTECTED by requireAuth.
 */
app.put('/api/data', requireAuth, dataWriteLimit(), async (req, res) => {
  try {
    const opId = `put-${Date.now().toString(36)}`;
    if (!req.body || typeof req.body !== 'object') {
      return res.status(400).json({
        error: 'INVALID_PAYLOAD',
        message: 'Corps de requête invalide.',
      });
    }
    const updated = await saveAppDataAsync(req.body, opId);
    res.json({ success: true, data: updated });
  } catch (err: any) {
    console.error('[api/data] PUT failed:', err);
    const status =
      err.message === 'REFUSES_SILENT_SESSION_DELETE' ? 409 : 500;
    res.status(status).json({
      error:
        err.message === 'DATABASE_WRITE_FAILED'
          ? 'DATABASE_WRITE_FAILED'
          : err.message === 'REFUSES_SILENT_SESSION_DELETE'
            ? 'SESSION_DELETE_BLOCKED'
            : 'DATA_WRITE_FAILED',
      message:
        err.message === 'REFUSES_SILENT_SESSION_DELETE'
          ? 'Suppression de session bloquée : des enregistrements dépendants existent.'
          : 'Échec de l’enregistrement des données. Aucune modification n’a été validée.',
    });
  }
});

/**
 * POST /api/dev/load-fixture
 * Explicit development-only fixture loader.
 * NEVER loaded automatically in production.
 * STRICTLY PROTECTED by requireAuth.
 */
app.post('/api/dev/load-fixture', requireAuth, devLimit(), async (req, res) => {
  try {
    const fixture = await loadDevFixtureAsync();
    res.json({
      success: true,
      message: 'Fixture de développement chargée avec succès.',
      data: fixture,
    });
  } catch (err: any) {
    console.error('[api/dev/load-fixture] failed:', err);
    res.status(500).json({
      error: 'FIXTURE_LOAD_FAILED',
      message: 'Échec du chargement de la fixture.',
    });
  }
});

/**
 * POST /api/dev/clear-data
 * Resets all records back to clean empty state.
 * STRICTLY PROTECTED by requireAuth.
 */
app.post('/api/dev/clear-data', requireAuth, devLimit(), async (req, res) => {
  try {
    const cleared = await clearAllDataAsync();
    res.json({
      success: true,
      message: 'Toutes les données ont été réinitialisées à l’état vide.',
      data: cleared,
    });
  } catch (err: any) {
    console.error('[api/dev/clear-data] failed:', err);
    res.status(500).json({
      error: 'CLEAR_DATA_FAILED',
      message: 'Échec de la réinitialisation.',
    });
  }
});

/**
 * POST /api/dev/clear-requests { confirm: true }
 * Deletes EVERY request (all sessions) without seeding anything in return.
 * Administrator-only with explicit confirmation. Sessions, Planning, slots
 * definitions, teachers, users, and manual exceptions are preserved; seat
 * counters are recomputed. STRICTLY PROTECTED by requireAuth.
 */
app.post('/api/dev/clear-requests', requireAuth, devLimit(), async (req, res) => {
  try {
    if (!canManageUsers((req as any).user?.role)) {
      return res.status(403).json({ error: 'ADMIN_ONLY', message: 'Suppression réservée à l’administrateur.' });
    }
    if ((req.body || {}).confirm !== true) {
      return res.status(400).json({ error: 'CONFIRM_REQUIRED', message: 'Confirmation explicite requise.' });
    }
    const before = await getAppDataAsync('clear-requests:count');
    const cleared = await clearRequestsAsync();
    res.json({
      success: true,
      message: `${before.requests.length} demande(s) supprimée(s). Aucune donnée de démonstration ajoutée.`,
      removed: before.requests.length,
      keptManualExceptions: cleared.exceptions.length,
      data: cleared,
    });
  } catch (err: any) {
    console.error('[api/dev/clear-requests] failed:', err);
    res.status(500).json({
      error: 'CLEAR_REQUESTS_FAILED',
      message: 'Échec de la suppression des demandes.',
    });
  }
});

// ==========================================
// GOOGLE SHEETS READ-ONLY ROUTES (shared router: status, test, worksheets,
// import resolve the same session configuration — one source of truth)
// ==========================================
app.use('/api/sheets', createSheetsRouter(requireAuth));

// ==========================================
// GEMINI AI INTELLIGENCE (server-side only)
// ==========================================
app.use('/api/ai', createAIRouter(requireAuth));
app.use('/api/treatment', createTreatmentRouter(requireAuth));
app.use('/api/timetable', createTimetableRouter(requireAuth));

/**
 * GET /api/health — live integration health (Google Sheets + Neon).
 * Public (no secrets in response). 200 when all verified, 503 otherwise.
 */
app.get('/api/health', async (req, res) => {
  try {
    const report = await getHealth();
    res.status(report.status === 'ok' ? 200 : 503).json(report);
  } catch (err: any) {
    res.status(503).json({
      status: 'degraded',
      revision: (process.env.VERCEL_GIT_COMMIT_SHA || 'local-dev').slice(0, 12),
      checks: { google: null, neon: null, gemini: null },
      checkedAt: new Date().toISOString(),
    });
  }
});

// Mount Vite in development mode or serve dist in production
async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    app.get('/sw.js', (_req, res) => {
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.send(
        [
          "self.addEventListener('install', () => { self.skipWaiting(); });",
          "self.addEventListener('activate', (event) => {",
          "  event.waitUntil((async () => {",
          "    const keys = await caches.keys();",
          "    await Promise.all(keys.map((k) => caches.delete(k)));",
          "    await self.registration.unregister();",
          "    const clients = await self.clients.matchAll({ type: 'window' });",
          "    for (const c of clients) c.navigate(c.url);",
          "  })());",
          "});",
        ].join('\n')
      );
    });
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: process.env.DISABLE_HMR !== 'true',
        watch: process.env.DISABLE_HMR === 'true' ? null : {},
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(
      express.static(path.resolve(__dirname, 'dist'), {
        setHeaders(res, filePath) {
          const base = path.basename(filePath);
          if (
            base === 'index.html' ||
            base === 'sw.js' ||
            base === 'registerSW.js' ||
            base.startsWith('workbox-') ||
            base === 'manifest.json' ||
            base === 'manifest.webmanifest'
          ) {
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
          } else if (filePath.includes(`${path.sep}assets${path.sep}`)) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          }
        },
      })
    );
    app.get('*', (req, res) => {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.sendFile(path.resolve(__dirname, 'dist', 'index.html'));
    });
  }

  const httpServer = app.listen(PORT, '0.0.0.0', () => {
    console.log(`ODAK Rattrapage Server running on http://0.0.0.0:${PORT}`);
  });
  httpServer.requestTimeout = 0;
  attachLiveVoiceWebSocketServer(httpServer, COOKIE_NAME);
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
