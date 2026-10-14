/**
 * @file rateLimit.ts
 * Server-only shared fixed-window rate limiter for expensive/authenticated
 * operations (imports, syncs, treatment, AI generation, data writes).
 * Login keeps its dedicated lockout in auth.ts (stronger semantics).
 *
 * In-memory by design (same posture as the existing auth/AI limiters):
 * each server instance tracks its own windows. Note for serverless: windows
 * do not span Vercel instances — this blunts floods and accidents, it is
 * not a distributed quota. Never throws; fail-open on misuse.
 */

import type express from 'express';

if (typeof window !== 'undefined') {
  throw new Error('FATAL: src/server/rateLimit.ts is server-only and must never be loaded in browser bundles.');
}

export interface RateLimitOptions {
  /** Window length in milliseconds. */
  windowMs: number;
  /** Max allowed hits per window per key. */
  max: number;
  /** Prefix to namespace buckets (e.g. 'sheets-sync'). */
  keyPrefix: string;
}

interface Bucket {
  count: number;
  resetAt: number;
}

const buckets = new Map<string, Bucket>();

/** Pure core: returns allowed + retry delay. Exported for tests. */
export function checkFixedWindow(
  store: Map<string, Bucket>,
  key: string,
  now: number,
  windowMs: number,
  max: number
): { allowed: boolean; retryAfterSeconds?: number } {
  const bucket = store.get(key);
  if (!bucket || bucket.resetAt <= now) {
    store.set(key, { count: 1, resetAt: now + windowMs });
    return { allowed: true };
  }
  if (bucket.count >= max) {
    return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)) };
  }
  bucket.count += 1;
  return { allowed: true };
}

/** Test/support helper: clears all in-memory windows. */
export function resetRateLimitWindows(): void {
  buckets.clear();
}

function requestKey(req: express.Request, prefix: string): string {
  const user = String((req as any).user?.email || '').trim().toLowerCase();
  const ip = String((req as any).ip || req.headers['x-forwarded-for'] || 'unknown').split(',')[0].trim();
  return `${prefix}:${user || ip}`;
}

/** Express middleware enforcing a fixed window. Responds 429 with Retry-After. */
export function apiRateLimit(opts: RateLimitOptions): express.RequestHandler {
  return (req, res, next) => {
    try {
      const verdict = checkFixedWindow(buckets, requestKey(req, opts.keyPrefix), Date.now(), opts.windowMs, opts.max);
      if (!verdict.allowed) {
        res.setHeader('Retry-After', String(verdict.retryAfterSeconds || 60));
        return res.status(429).json({
          error: 'TOO_MANY_REQUESTS',
          message: 'Trop de requêtes. Veuillez réessayer dans quelques instants.',
          retryAfterSeconds: verdict.retryAfterSeconds,
        });
      }
      return next();
    } catch {
      return next();
    }
  };
}

/** Presets (generous: legitimate bulk/admin flows must never trip these). */
export const sheetsReadLimit = () =>
  apiRateLimit({ windowMs: 60 * 1000, max: 60, keyPrefix: 'sheets-read' });
/** Sync/reset/import commits: expensive Google + DB work. */
export const sheetsWriteLimit = () =>
  apiRateLimit({ windowMs: 60 * 1000, max: 12, keyPrefix: 'sheets-write' });
/** Single-request treatment analysis. */
export const treatmentLimit = () =>
  apiRateLimit({ windowMs: 60 * 1000, max: 60, keyPrefix: 'treatment' });
/** Bulk commits (each call fans out to per-request saves). */
export const treatmentBulkLimit = () =>
  apiRateLimit({ windowMs: 60 * 1000, max: 20, keyPrefix: 'treatment-bulk' });
/** Full-state writes. */
export const dataWriteLimit = () =>
  apiRateLimit({ windowMs: 60 * 1000, max: 120, keyPrefix: 'data-write' });
/** Dev/fixture/destructive endpoints. */
export const devLimit = () =>
  apiRateLimit({ windowMs: 60 * 1000, max: 10, keyPrefix: 'dev' });
