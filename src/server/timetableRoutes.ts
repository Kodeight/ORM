/**
 * @file timetableRoutes.ts
 * Server-only Express router for single-lesson planning updates.
 * Mounted by both server.ts (local dev) and api/index.ts (Vercel).
 *
 * Editing persists through an authenticated, transactional read-modify-write:
 * the authoritative record is loaded, the pure core validates identity,
 * session scope, field rules, and optimistic concurrency, then the commit
 * is awaited before success is returned.
 */
import express from 'express';
import { LessonUpdateError, applyLessonUpdateToState } from '../services/planningManage.ts';
import { getAppDataAsync, saveAppDataAsync } from './dataStore.ts';

if (typeof window !== 'undefined') {
  throw new Error('FATAL: src/server/timetableRoutes.ts is server-only and must never be loaded in browser bundles.');
}

export function createTimetableRouter(requireAuth: express.RequestHandler): express.Router {
  const router = express.Router();

  /**
   * POST /api/timetable/lessons/update
   * { lessonId, schoolSessionId, baseUpdatedAt?, patch, note? }
   * Only date/startTime/endTime/teacherName/lessonTitle/category are editable.
   * Identity, session, level, and group assignment are immutable.
   */
  router.post('/lessons/update', requireAuth, async (req, res) => {
    const opId = `ttu-${Date.now().toString(36)}`;
    try {
      const { lessonId, schoolSessionId, baseUpdatedAt, patch } = req.body || {};
      if (!lessonId || typeof lessonId !== 'string') {
        return res.status(400).json({ error: 'MISSING_LESSON_ID', message: 'Identifiant de leçon requis.' });
      }
      if (!schoolSessionId || typeof schoolSessionId !== 'string') {
        return res.status(400).json({ error: 'MISSING_SESSION_ID', message: 'Session scolaire requise.' });
      }
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        return res.status(400).json({ error: 'MISSING_PATCH', message: 'Modifications requises.' });
      }

      const performedBy = String((req as any).user?.email || 'coordinateur');
      const data = await getAppDataAsync(opId);
      let lesson;
      try {
        const out = applyLessonUpdateToState(data.timetable, {
          lessonId,
          schoolSessionId,
          baseUpdatedAt: typeof baseUpdatedAt === 'string' ? baseUpdatedAt : undefined,
          patch: patch as Record<string, unknown>,
          performedBy,
        });
        const saved = await saveAppDataAsync({ timetable: out.timetable }, opId, { baseData: data });
        lesson = saved.timetable.find((s) => s.id === lessonId) || out.lesson;
      } catch (coreErr: any) {
        if (coreErr instanceof LessonUpdateError) {
          const status =
            coreErr.code === 'LESSON_NOT_FOUND' || coreErr.code === 'SESSION_MISMATCH'
              ? 404
              : coreErr.code === 'STALE_CONFLICT'
                ? 409
                : 400;
          console.warn(`[timetable:${opId}] update rejected: ${coreErr.code} (${lessonId})`);
          return res.status(status).json({
            error: coreErr.code,
            message: coreErr.message,
            current: coreErr.current || null,
          });
        }
        throw coreErr;
      }

      console.log(`[timetable:${opId}] updated ${lessonId}`);
      return res.json({ success: true, lesson });
    } catch (err: any) {
      console.error(`[timetable:${opId}] update failed:`, err?.message);
      return res.status(500).json({
        error: 'LESSON_UPDATE_FAILED',
        message: 'Échec de l’enregistrement. Aucune modification validée.',
      });
    }
  });

  return router;
}
