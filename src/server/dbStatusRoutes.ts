/**
 * @file dbStatusRoutes.ts
 * Admin-only monitoring and controlled maintenance routes for the dual-database
 * architecture (Neon Primary + Prisma Postgres Fallback).
 *
 * Security:
 * - Every route requires authentication (`requireAuth`) AND administrator role (`canManageUsers`).
 * - Zero connection strings, hosts, users, passwords, or raw error stacks are ever returned.
 */

import express from 'express';
import { canManageUsers } from './auth.ts';
import { ensureAllTablesOnPrimary, getDualDbManager } from './db.ts';
import {
  drainOutbox,
  getPendingSyncCounts,
  replicateEssentialPrimaryToSecondary,
  replicatePrimaryToSecondary,
} from './dbReplication.ts';
import { sanitizeDbErrorMessage } from './dbConfig.ts';
import type { DualDatabaseManager } from './dbFailover.ts';

if (typeof window !== 'undefined') {
  throw new Error('FATAL: src/server/dbStatusRoutes.ts is server-only and must never be loaded in browser bundles.');
}

export interface DbStatusRouterOptions {
  manager?: DualDatabaseManager;
}

export function createDbStatusRouter(
  requireAuth: express.RequestHandler,
  options?: DbStatusRouterOptions
): express.Router {
  const router = express.Router();
  const resolveManager = () => options?.manager || getDualDbManager();

  const requireAdmin: express.RequestHandler = (req, res, next) => {
    if (!canManageUsers((req as any).user?.role)) {
      res.status(403).json({
        error: 'ADMIN_ONLY',
        message: 'Accès réservé à l’administrateur.',
      });
      return;
    }
    next();
  };

  /**
   * GET /api/admin/db/status
   * Returns credential-free operational status for primary, secondary, sync queue,
   * failover state, readiness verification, and recovery state.
   */
  router.get('/status', requireAuth, requireAdmin, async (req, res) => {
    try {
      const manager = resolveManager();
      const liveProbe = req.query.live === '1' || req.query.live === 'true';
      const [snapshot, pending, primaryDiag, secondaryDiag] = await Promise.all([
        manager.getStatusSnapshot({ liveProbe }),
        getPendingSyncCounts(manager),
        liveProbe ? manager.inspectRoleDiagnostics('primary') : Promise.resolve(null),
        liveProbe ? manager.inspectRoleDiagnostics('secondary') : Promise.resolve(null),
      ]);
      res.json({
        ...snapshot,
        ...(liveProbe
          ? {
              diagnostics: {
                primary: primaryDiag,
                secondary: secondaryDiag,
              },
            }
          : {}),
        sync: {
          pendingToSecondary: pending.pendingToSecondary,
          failedToSecondary: pending.failedToSecondary,
          pendingToPrimary: pending.pendingToPrimary,
          failedToPrimary: pending.failedToPrimary,
          totalPending:
            pending.pendingToSecondary +
            pending.failedToSecondary +
            pending.pendingToPrimary +
            pending.failedToPrimary,
          lastSyncAt: snapshot.secondary.lastSyncAt,
          lastSyncDirection: snapshot.secondary.lastSyncDirection,
          lastSyncError: snapshot.secondary.lastError || snapshot.lastRecoveryError,
        },
        checkedAt: new Date().toISOString(),
      });
    } catch (err) {
      res.status(500).json({
        error: 'DB_STATUS_FAILED',
        message: sanitizeDbErrorMessage(err),
      });
    }
  });

  /**
   * POST /api/admin/db/replicate
   * Triggers verified Neon Primary -> Prisma Postgres Secondary replication.
   * Supports `{ mode: 'essential' }` for one-shot selective operational sync.
   * Refuses blind overwrite when secondary already holds data unless confirmOverwrite === true.
   */
  router.post('/replicate', requireAuth, requireAdmin, async (req, res) => {
    try {
      const manager = resolveManager();
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      if (body.mode === 'essential') {
        const essentialReport = await replicateEssentialPrimaryToSecondary(manager);
        const partial = essentialReport.quotaBlockedTables.length > 0 || essentialReport.failedTables.length > 0;
        res.status(essentialReport.verified ? 200 : partial ? 207 : 409).json({
          success: essentialReport.verified,
          report: essentialReport,
        });
        return;
      }
      const dryRun = body.dryRun === true;
      const confirmOverwrite = body.confirmOverwrite === true;

      const report = await replicatePrimaryToSecondary(manager, {
        dryRun,
        confirmOverwrite,
      });

      const statusCode = dryRun || report.verified ? 200 : 409;
      res.status(statusCode).json({
        success: dryRun ? true : report.verified,
        report,
      });
    } catch (err) {
      const msg = sanitizeDbErrorMessage(err);
      const isConflict = msg.includes('SECONDARY_ALREADY_POPULATED');
      const isConfig = msg.includes('NOT_CONFIGURED');
      res.status(isConflict ? 409 : isConfig ? 503 : 500).json({
        success: false,
        error: isConflict
          ? 'SECONDARY_ALREADY_POPULATED'
          : isConfig
            ? 'DB_NOT_CONFIGURED'
            : 'REPLICATION_FAILED',
        message: msg,
      });
    }
  });

  /**
   * POST /api/admin/db/init-schema
   * Non-destructively creates all 7 ORM + sync tables (and indexes/RLS) on the active primary DB.
   */
  router.post('/init-schema', requireAuth, requireAdmin, async (_req, res) => {
    try {
      const result = await ensureAllTablesOnPrimary();
      if (!result.ensured) {
        res.status(503).json({
          success: false,
          error: 'PRIMARY_NOT_CONFIGURED',
          message: 'Aucune base principale configurée.',
        });
        return;
      }
      res.json({
        success: true,
        provider: result.provider,
        tables: result.tables,
      });
    } catch (err) {
      res.status(500).json({
        success: false,
        error: 'SCHEMA_INIT_FAILED',
        message: sanitizeDbErrorMessage(err),
      });
    }
  });

  /**
   * POST /api/admin/db/sync
   * Drains durable outbox queues and/or attempts verified recovery back to Neon primary.
   */
  router.post('/sync', requireAuth, requireAdmin, async (req, res) => {
    try {
      const manager = resolveManager();
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const attemptRecovery = body.attemptRecovery === true;
      const direction =
        body.direction === 'primary_to_secondary' ||
        body.direction === 'secondary_to_primary' ||
        body.direction === 'both'
          ? body.direction
          : manager.getMode() === 'normal'
            ? 'primary_to_secondary'
            : 'secondary_to_primary';

      if (attemptRecovery && manager.getMode() !== 'normal') {
        const recovery = await manager.tryRecoverToPrimary(true);
        res.status(recovery.recovered ? 200 : 409).json({
          success: recovery.recovered,
          mode: manager.getMode(),
          activeDb: manager.getActiveRole(),
          recovery,
        });
        return;
      }

      const results = [];
      if (direction === 'primary_to_secondary' || direction === 'both') {
        results.push(await drainOutbox(manager, 'primary_to_secondary'));
      }
      if (direction === 'secondary_to_primary' || direction === 'both') {
        results.push(await drainOutbox(manager, 'secondary_to_primary'));
      }

      res.json({
        success: results.every((r) => r.failed === 0),
        mode: manager.getMode(),
        activeDb: manager.getActiveRole(),
        results,
      });
    } catch (err) {
      res.status(500).json({
        success: false,
        error: 'SYNC_FAILED',
        message: sanitizeDbErrorMessage(err),
      });
    }
  });

  return router;
}
