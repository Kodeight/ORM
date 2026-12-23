/**
 * @file scripts/replicate-primary-to-secondary.ts
 * Safe, non-destructive CLI script for initial Neon -> Prisma Postgres replication
 * and read-only verification.
 *
 * Usage:
 *   npx tsx scripts/replicate-primary-to-secondary.ts --dry-run
 *   npx tsx scripts/replicate-primary-to-secondary.ts
 *   npx tsx scripts/replicate-primary-to-secondary.ts --confirm-overwrite
 *
 * Security:
 * - Never prints connection strings, hosts, users, or passwords.
 * - Never modifies or deletes any record in the Neon primary database.
 */

import dotenv from 'dotenv';
import { getSanitizedDbConfigDiagnostics, sanitizeDbErrorMessage } from '../src/server/dbConfig.ts';
import { getDualDbManager, getFallbackPool, getPrimaryPool } from '../src/server/db.ts';
import { replicatePrimaryToSecondary } from '../src/server/dbReplication.ts';

dotenv.config();

async function main() {
  const args = new Set(process.argv.slice(2));
  const dryRun = args.has('--dry-run');
  const confirmOverwrite = args.has('--confirm-overwrite');

  const diag = getSanitizedDbConfigDiagnostics();
  console.log('[replicate] Config diagnostics:', JSON.stringify(diag, null, 2));

  if (!diag.primaryConfigured) {
    console.error('[replicate] ERROR: DATABASE_URL (primary Neon) is not configured.');
    process.exit(1);
  }
  if (!diag.secondaryConfigured) {
    console.error(
      `[replicate] ERROR: Secondary Prisma Postgres is not usable (${diag.secondaryIssueCode || 'NOT_CONFIGURED'}).`
    );
    if (diag.secondaryIssueCode === 'SECONDARY_INCOMPATIBLE_PROTOCOL') {
      console.error(
        '[replicate] Hint: prisma+postgres:// Accelerate URLs cannot be used with raw pg.Pool. Configure the standard postgresql:// pooled/direct URL in FALLBACK_DATABASE_URL.'
      );
    } else if (diag.secondaryIssueCode === 'SECONDARY_COLLIDES_WITH_PRIMARY') {
      console.error(
        '[replicate] Hint: Secondary URL resolves to the exact same database as DATABASE_URL. Configure a separate Prisma Postgres URL in FALLBACK_DATABASE_URL.'
      );
    }
    process.exit(1);
  }

  const manager = getDualDbManager();
  try {
    const report = await replicatePrimaryToSecondary(manager, {
      dryRun,
      confirmOverwrite,
    });
    console.log('[replicate] Report:', JSON.stringify(report, null, 2));
    if (!dryRun && !report.verified) {
      console.error('[replicate] Verification FAILED — secondary was NOT marked ready.');
      process.exit(1);
    }
    console.log(
      dryRun
        ? '[replicate] Dry run complete. No data was modified.'
        : '[replicate] SUCCESS: Secondary copy verified and marked ready for automatic failover.'
    );
  } catch (err) {
    console.error('[replicate] FAILED:', sanitizeDbErrorMessage(err));
    process.exit(1);
  } finally {
    await getPrimaryPool()?.end().catch(() => {});
    await getFallbackPool()?.end().catch(() => {});
  }
}

main().catch((err) => {
  console.error('[replicate] Fatal:', sanitizeDbErrorMessage(err));
  process.exit(1);
});
