/**
 * @file rls.ts
 * Server-only Row Level Security lockdown for the Neon PostgreSQL tables
 * (`app_data`, `users`, `user_sessions`). Applied automatically at startup,
 * right after each store ensures its tables — idempotent, best-effort, and
 * NEVER throwing (an RLS failure must not take the app offline; it is
 * logged server-side instead).
 *
 * What it does per table, in dependency-safe order:
 * 1. `ENABLE ROW LEVEL SECURITY` (baseline posture).
 * 2. Permissive `orm_app_full_access` policy (created first, so access can
 *    never be cut before the allow-rule exists). The app uses one shared
 *    role for all admin operations, so the policy is intentionally broad —
 *    RLS here is a deny-by-default floor for any *other* present or future
 *    role, not a per-user filter.
 * 3. Explicit `GRANT ALL` to the migrating role (so step 4 cannot lock out
 *    the app itself, whatever the default grants are).
 * 4. `FORCE ROW LEVEL SECURITY` (policies apply even to table owners).
 * 5. `REVOKE ALL FROM PUBLIC` (least privilege for everyone else).
 *
 * Operational note: for true least-privilege separation, create a dedicated
 * Neon role holding only this policy path and point a restricted
 * DATABASE_URL at it. That step lives in the Neon dashboard, not in code.
 */

if (typeof window !== 'undefined') {
  throw new Error('FATAL: src/server/rls.ts is server-only and must never be loaded in browser bundles.');
}

export const RLS_TABLES = [
  'app_data',
  'users',
  'user_sessions',
  'admin_credentials',
  'agent_chat_history',
  'db_sync_outbox',
  'db_sync_state',
] as const;
export type RlsTableName = (typeof RLS_TABLES)[number];
export const RLS_POLICY_NAME = 'orm_app_full_access';

/** Pure SQL builder (statement list per table). Exported for tests. */
export function rlsStatements(table: string): string[] {
  const t = table.replace(/[^a-z_]/g, '');
  return [
    `ALTER TABLE "${t}" ENABLE ROW LEVEL SECURITY`,
    `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = '${t}' AND policyname = '${RLS_POLICY_NAME}') THEN CREATE POLICY "${RLS_POLICY_NAME}" ON "${t}" FOR ALL USING (true) WITH CHECK (true); END IF; END $$`,
    `DO $$ BEGIN EXECUTE format('GRANT ALL ON %I TO %I', '${t}', current_user); END $$`,
    `ALTER TABLE "${t}" FORCE ROW LEVEL SECURITY`,
    `REVOKE ALL ON "${t}" FROM PUBLIC`,
  ];
}

export interface RlsOutcome {
  applied: string[];
  skipped: string[];
}

/**
 * Applies the lockdown to a chosen subset of known tables.
 */
export async function applyRowLevelSecurityForTables(
  query: (sql: string) => Promise<unknown>,
  tables: readonly RlsTableName[] = RLS_TABLES
): Promise<RlsOutcome> {
  const applied: string[] = [];
  const skipped: string[] = [];
  for (const table of tables) {
    try {
      for (const sql of rlsStatements(table)) {
        try {
          await query(sql);
        } catch (err: any) {
          console.warn(`[rls] statement skipped on ${table}: ${err?.message || err}`.slice(0, 200));
        }
      }
      applied.push(table);
    } catch {
      skipped.push(table);
    }
  }
  return { applied, skipped };
}

/**
 * Applies the lockdown to every known table. Each statement is isolated in
 * its own try/catch: a missing table (fresh DB, lazily created stores) or
 * an under-privileged role only skips — the app keeps serving.
 */
export async function applyRowLevelSecurity(
  query: (sql: string) => Promise<unknown>
): Promise<RlsOutcome> {
  return applyRowLevelSecurityForTables(query, RLS_TABLES);
}
