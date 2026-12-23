import express from 'express';
import cookieParser from 'cookie-parser';
import {
  canManageUsers,
  createSessionAsync,
  createUserAsync,
  invalidateSessionAsync,
  isAdministratorConfiguredAsync,
  listUsersAsync,
  provisionAdministratorAsync,
  refreshSessionAsync,
  refreshSessionUserFromDb,
  updateProfileAsync,
  verifyCredentialsAsync,
  checkRateLimit,
  recordFailedAttempt,
  resetRateLimit,
  type UserSession,
} from '../src/server/auth.ts';
import {
  clearSessionCookiesExpress,
  createRequireAuthMiddleware,
  extractAuthTokens,
  resolveActiveSessionAsync,
  setSessionCookiesExpress,
  verifyCookieCsrf,
} from '../src/server/sessionHttp.ts';
import {
  clearAllDataAsync,
  clearRequestsAsync,
  computeAppDataEtag,
  getAppDataAsync,
  getAppDataVersionAsync,
  loadDevFixtureAsync,
  saveAppDataAsync,
} from '../src/server/dataStore.ts';
import { createAIRouter } from '../src/server/aiRoutes.ts';
import { createTreatmentRouter } from '../src/server/treatmentRoutes.ts';
import { createTimetableRouter } from '../src/server/timetableRoutes.ts';
import { dataWriteLimit, devLimit } from '../src/server/rateLimit.ts';
import { appWaf } from '../src/server/waf.ts';
import { createSheetsRouter } from '../src/server/sheetsRoutes.ts';
import { getHealth } from '../src/server/health.ts';
import { createDbStatusRouter } from '../src/server/dbStatusRoutes.ts';
import { classifyDbError, sanitizeDbErrorMessage } from '../src/server/dbConfig.ts';
import { hasAnyDatabaseConfigured } from '../src/server/db.ts';

const app = express();
app.set('trust proxy', 1);
// Planning imports persist ~1200 lessons per PUT (~0.5MB); the Express
// default 100kb JSON limit rejects them with 413. Well under Vercel's
// ~4.5MB function payload ceiling.
app.use(appWaf);
app.use(express.json({ limit: '16mb' }));
app.use(cookieParser());

const requireAuth = createRequireAuthMiddleware();

// Authentication Endpoints
app.get('/api/auth/status', async (req, res) => {
  const dbConfigured = hasAnyDatabaseConfigured();
  try {
    const status = await isAdministratorConfiguredAsync();
    const canInitialize = dbConfigured && !status.configured;
    res.json({
      configured: status.configured,
      setupRequired: canInitialize,
      dbConfigured,
      adminEmail: status.adminEmail || '',
      adminName: status.adminName || 'ODAK Pedago',
      // Deployment revision marker (proves which build serves the API).
      revision: (process.env.VERCEL_GIT_COMMIT_SHA || 'local-dev').slice(0, 12),
      message: status.configured
        ? 'Système authentifié prêt.'
        : !dbConfigured
          ? 'Base de données non configurée dans cet environnement.'
          : 'Configuration requise : le mot de passe initial de l’administrateur ODAK Pedago doit être défini.',
    });
  } catch (err: any) {
    const classified = classifyDbError(err);
    res.status(classified.isOutage ? 503 : 500).json({
      error: classified.isOutage ? classified.code : 'SERVER_ERROR',
      retryable: classified.retryable,
      message: classified.isOutage ? classified.message : 'Impossible de vérifier l’état du serveur.',
    });
  }
});

app.post('/api/auth/provision', async (req, res) => {
  try {
    const existingStatus = await isAdministratorConfiguredAsync();
    if (existingStatus.configured) {
      return res.status(403).json({
        error: 'ALREADY_PROVISIONED',
        message: 'Un compte administrateur existe déjà. Veuillez vous connecter.',
      });
    }
    if (!hasAnyDatabaseConfigured()) {
      return res.status(503).json({
        error: 'DATABASE_NOT_CONFIGURED',
        message: 'Base de données non configurée dans cet environnement.',
      });
    }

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
    const classified = classifyDbError(err);
    res.status(classified.isOutage ? 503 : 403).json({
      error: classified.isOutage ? classified.code : 'PROVISIONING_FAILED',
      message: classified.isOutage
        ? classified.message
        : err.message || 'Impossible de provisionner l’administrateur.',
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
      if (
        authResult.errorCode === 'DATABASE_QUOTA_EXCEEDED' ||
        authResult.errorCode === 'DATABASE_UNAVAILABLE' ||
        authResult.errorCode === 'ALL_DATABASES_UNAVAILABLE' ||
        authResult.errorCode === 'SERVER_ERROR'
      ) {
        return res.status(503).json({
          error: authResult.errorCode,
          retryable: true,
          message:
            authResult.message ||
            'La base de données est momentanément indisponible. Réessayez dans quelques instants.',
        });
      }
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
    const session = await createSessionAsync(authResult.user);
    setSessionCookiesExpress(req, res, session);
    return res.json({
      success: true,
      user: session.user,
      token: session.token,
      expiresAt: session.expiresAt,
      refreshExpiresAt: session.refreshExpiresAt,
      message: 'Authentification réussie.',
    });
  } catch (err: any) {
    const classified = classifyDbError(err);
    console.error('[auth] Login error:', sanitizeDbErrorMessage(err));
    return res.status(classified.isOutage ? 503 : 500).json({
      error: classified.isOutage ? classified.code : 'SERVER_ERROR',
      retryable: true,
      message: classified.isOutage
        ? classified.message
        : 'Le serveur est momentanément indisponible. Réessayez dans quelques instants.',
    });
  }
});

app.get('/api/auth/me', async (req, res) => {
  const { session } = await resolveActiveSessionAsync(req);
  if (session) {
    const user = await refreshSessionUserFromDb(session.user);
    return res.json({ authenticated: true, user, expiresAt: session.expiresAt });
  }

  const { bearerToken, cookieToken, refreshToken } = extractAuthTokens(req);
  if (!refreshToken && !bearerToken && !cookieToken) {
    return res.status(401).json({ authenticated: false, user: null });
  }

  const refreshed = await refreshSessionAsync({
    refreshToken,
    accessToken: bearerToken || cookieToken,
  });

  if (refreshed.status === 'ok') {
    setSessionCookiesExpress(req, res, refreshed.session);
    return res.json({
      authenticated: true,
      user: refreshed.session.user,
      token: refreshed.session.token,
      expiresAt: refreshed.session.expiresAt,
    });
  }

  if (refreshed.status === 'transient_error') {
    return res.status(503).json({
      error: refreshed.errorCode || 'SERVER_UNAVAILABLE',
      retryable: true,
      message: refreshed.message || 'Le serveur est momentanément indisponible.',
    });
  }

  clearSessionCookiesExpress(req, res);
  return res.status(401).json({ authenticated: false, user: null });
});

app.post('/api/auth/refresh', async (req, res) => {
  const { bearerToken, cookieToken, refreshToken } = extractAuthTokens(req);
  if (!bearerToken && !verifyCookieCsrf(req, false)) {
    return res.status(403).json({
      error: 'CSRF_REJECTED',
      message: 'Requête refusée : vérification de sécurité d’origine échouée.',
    });
  }

  const refreshed = await refreshSessionAsync({
    refreshToken,
    accessToken: bearerToken || cookieToken,
  });

  if (refreshed.status === 'ok') {
    setSessionCookiesExpress(req, res, refreshed.session);
    return res.json({
      success: true,
      authenticated: true,
      user: refreshed.session.user,
      token: refreshed.session.token,
      expiresAt: refreshed.session.expiresAt,
    });
  }

  if (refreshed.status === 'transient_error') {
    return res.status(503).json({
      error: refreshed.errorCode || 'SERVER_UNAVAILABLE',
      retryable: true,
      message: refreshed.message || 'Le serveur est momentanément indisponible.',
    });
  }

  clearSessionCookiesExpress(req, res);
  return res.status(401).json({
    error: 'UNAUTHORIZED',
    authenticated: false,
    user: null,
    message: 'Session expirée ou révoquée.',
  });
});

app.post('/api/auth/logout', async (req, res) => {
  const { bearerToken, cookieToken, refreshToken } = extractAuthTokens(req);
  if (!bearerToken && !verifyCookieCsrf(req, false)) {
    return res.status(403).json({
      error: 'CSRF_REJECTED',
      message: 'Requête refusée : vérification de sécurité d’origine échouée.',
    });
  }

  await invalidateSessionAsync(bearerToken || cookieToken, refreshToken);
  if (bearerToken && cookieToken && bearerToken !== cookieToken) {
    await invalidateSessionAsync(cookieToken);
  }
  clearSessionCookiesExpress(req, res);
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
    const existingSession = (req as any).session as UserSession | undefined;
    const updated = await updateProfileAsync((req as any).user?.id, req.body || {});
    const fresh = await createSessionAsync(updated, existingSession?.sessionId);
    setSessionCookiesExpress(req, res, fresh);
    res.json({ success: true, user: fresh.user, token: fresh.token, expiresAt: fresh.expiresAt });
  } catch (err: any) {
    const code = String(err.message || 'PROFILE_UPDATE_FAILED');
    const status = code === 'PROFILE_NOT_FOUND' ? 404 : 400;
    res.status(status).json({ error: code, message: err.message });
  }
});

// Data Endpoints (Neon PostgreSQL first, success only after commit)
app.get('/api/data/version', requireAuth, async (req, res) => {
  try {
    const updatedAt = await getAppDataVersionAsync();
    const etag = updatedAt ? computeAppDataEtag(updatedAt) : null;
    if (etag) {
      res.setHeader('ETag', etag);
      res.setHeader('Cache-Control', 'no-cache');
    }
    res.json({ updatedAt, etag });
  } catch (err) {
    const classified = classifyDbError(err);
    console.error('[api/data/version] GET failed:', sanitizeDbErrorMessage(err));
    res.status(classified.isOutage ? 503 : 500).json({
      error: classified.isOutage ? classified.code : 'VERSION_READ_FAILED',
      retryable: classified.retryable,
      message: classified.isOutage
        ? classified.message
        : 'Impossible de vérifier la version des données.',
    });
  }
});
app.get('/api/data', requireAuth, async (req, res) => {
  try {
    const ifNoneMatch =
      typeof req.headers['if-none-match'] === 'string'
        ? req.headers['if-none-match'].trim()
        : '';
    if (ifNoneMatch) {
      const version = await getAppDataVersionAsync();
      if (version) {
        const currentEtag = computeAppDataEtag(version);
        const tags = ifNoneMatch.split(',').map((t) => t.trim());
        if (tags.includes(currentEtag) || tags.includes(`W/${currentEtag}`) || tags.includes('*')) {
          res.setHeader('ETag', currentEtag);
          res.setHeader('Cache-Control', 'no-cache');
          return res.status(304).end();
        }
      }
    }
    const data = await getAppDataAsync(`get-${Date.now().toString(36)}`);
    if (data.updatedAt) {
      res.setHeader('ETag', computeAppDataEtag(data.updatedAt));
      res.setHeader('Cache-Control', 'no-cache');
    }
    res.json(data);
  } catch (err) {
    const classified = classifyDbError(err);
    console.error('[api/data] GET failed:', sanitizeDbErrorMessage(err));
    res.status(classified.isOutage ? 503 : 500).json({
      error: classified.isOutage ? classified.code : 'DATA_READ_FAILED',
      retryable: classified.retryable,
      message: classified.isOutage
        ? classified.message
        : 'Impossible de charger les données persistées.',
    });
  }
});
app.put('/api/data', requireAuth, dataWriteLimit(), async (req, res) => {
  try {
    if (!req.body || typeof req.body !== 'object') {
      return res.status(400).json({ error: 'INVALID_PAYLOAD', message: 'Corps de requête invalide.' });
    }
    const updated = await saveAppDataAsync(req.body, `put-${Date.now().toString(36)}`);
    res.json({ success: true, data: updated });
  } catch (err: any) {
    const classified = classifyDbError(err);
    console.error('[api/data] PUT failed:', sanitizeDbErrorMessage(err));
    const isConflict = err.message === 'REFUSES_SILENT_SESSION_DELETE';
    const status = isConflict ? 409 : classified.isOutage ? 503 : 500;
    res.status(status).json({
      error: isConflict
        ? 'SESSION_DELETE_BLOCKED'
        : classified.isOutage
          ? classified.code
          : err.message === 'DATABASE_WRITE_FAILED'
            ? 'DATABASE_WRITE_FAILED'
            : 'DATA_WRITE_FAILED',
      retryable: classified.retryable,
      message: isConflict
        ? 'Suppression de session bloquée : des enregistrements dépendants existent.'
        : classified.isOutage
          ? classified.message
          : 'Échec de l’enregistrement des données. Aucune modification n’a été validée.',
    });
  }
});

app.post('/api/dev/load-fixture', requireAuth, devLimit(), async (req, res) => {
  try {
    if (!canManageUsers((req as any).user?.role)) {
      return res.status(403).json({ error: 'ADMIN_ONLY', message: 'Action réservée à l’administrateur.' });
    }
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

app.post('/api/dev/clear-data', requireAuth, devLimit(), async (req, res) => {
  try {
    if (!canManageUsers((req as any).user?.role)) {
      return res.status(403).json({ error: 'ADMIN_ONLY', message: 'Action réservée à l’administrateur.' });
    }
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

/**
 * POST /api/dev/clear-requests { confirm: true }
 * Deletes EVERY request (all sessions) without seeding anything in return.
 * Administrator-only with explicit confirmation. Sessions, Planning, slots
 * definitions, teachers, users, and manual exceptions are preserved; seat
 * counters are recomputed.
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
  } catch (err) {
    console.error('[api/dev/clear-requests] failed:', err);
    res.status(500).json({ error: 'CLEAR_REQUESTS_FAILED', message: 'Échec de la suppression des demandes.' });
  }
});

// Sheets routes (shared router: status, test, worksheets, import, sync
// resolve the same session configuration — one source of truth)
app.use('/api/sheets', createSheetsRouter(requireAuth));

/**
 * GET /api/cron/sheets-sync — Vercel Cron trigger for automatic
 * synchronization. Runs without any browser open; synced records appear in
 * the UI via the existing 30s client polling (no refresh needed).
 * Auth: Vercel Cron `Authorization: Bearer $CRON_SECRET`. Without a
 * configured CRON_SECRET the endpoint reports unconfigured (503), never
 * runs open.
 */
app.get('/api/cron/sheets-sync', async (req, res) => {
  const configured = (process.env.CRON_SECRET || '').trim();
  if (!configured) {
    return res.status(503).json({
      error: 'SYNC_NOT_CONFIGURED',
      message: 'Automatic sync is not configured (CRON_SECRET missing).',
      completedAt: new Date().toISOString(),
      sessions: [],
    });
  }
  const token = req.headers.authorization?.replace(/^Bearer\s+/i, '');
  if (token !== configured) {
    return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Invalid cron token.' });
  }
  try {
    const { syncAllSessionsFromSheets } = await import('../src/server/sheetsSync.ts');
    const summary = await syncAllSessionsFromSheets();
    res.json({ success: true, ...summary });
  } catch {
    res.status(500).json({
      error: 'SYNC_FAILED',
      message: 'Automatic synchronization failed.',
      completedAt: new Date().toISOString(),
      sessions: [],
    });
  }
});

// Gemini AI intelligence (server-side only, authenticated)
app.use('/api/ai', createAIRouter(requireAuth));
// Real request-treatment workflow (server-side validation + persistence)
app.use('/api/treatment', createTreatmentRouter(requireAuth));
app.use('/api/timetable', createTimetableRouter(requireAuth));
app.use('/api/admin/db', createDbStatusRouter(requireAuth));

/**
 * GET /api/health — live integration health (Google Sheets + Neon).
 * Public (no secrets in response). 200 when all verified, 503 otherwise.
 */
app.get('/api/health', async (req, res) => {
  try {
    const report = await getHealth();
    res.status(report.status === 'ok' ? 200 : 503).json(report);
  } catch {
    res.status(503).json({
      status: 'degraded',
      revision: (process.env.VERCEL_GIT_COMMIT_SHA || 'local-dev').slice(0, 12),
      checks: { google: null, neon: null, gemini: null },
      checkedAt: new Date().toISOString(),
    });
  }
});

export default app;
