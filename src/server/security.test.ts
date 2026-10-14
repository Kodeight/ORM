/**
 * @file security.test.ts
 * Tests for the security hardening layer: shared rate limiter, application
 * firewall matchers + middleware, and the RLS lockdown statements.
 * No network, no database — pure logic plus fake req/res and fake pools.
 */
import { apiRateLimit, checkFixedWindow, resetRateLimitWindows } from './rateLimit.ts';
import { appWaf, hasMaliciousUrl, isMethodAllowed, isScannerPath } from './waf.ts';
import { applyRowLevelSecurity, RLS_POLICY_NAME, RLS_TABLES, rlsStatements } from './rls.ts';

export interface SecurityTestSummary {
  passed: number;
  failed: number;
  logs: string[];
}

export function runSecurityTests(): SecurityTestSummary {
  const logs: string[] = [];
  let passed = 0;
  let failed = 0;

  function check(name: string, cond: boolean, detail = '') {
    if (cond) {
      passed += 1;
      logs.push(`PASS: ${name}`);
    } else {
      failed += 1;
      logs.push(`FAIL: ${name}${detail ? ` — ${detail}` : ''}`);
    }
  }

  // -- Fixed-window core ------------------------------------------------------
  const store = new Map();
  const now = 1_000_000;
  check('First hits allowed', checkFixedWindow(store, 'k', now, 60_000, 3).allowed === true);
  checkFixedWindow(store, 'k', now, 60_000, 3);
  checkFixedWindow(store, 'k', now, 60_000, 3);
  const over = checkFixedWindow(store, 'k', now, 60_000, 3);
  check('Over-limit blocked with retry delay', over.allowed === false && (over.retryAfterSeconds || 0) > 0);
  check(
    'Window reset re-allows',
    checkFixedWindow(store, 'k', now + 60_001, 60_000, 3).allowed === true
  );
  check('Independent keys isolated', checkFixedWindow(store, 'other', now, 60_000, 3).allowed === true);

  // -- Middleware 429 contract --------------------------------------------------
  resetRateLimitWindows();
  const burst = apiRateLimit({ windowMs: 60_000, max: 2, keyPrefix: 'test-burst' });
  let nextCalls = 0;
  let lastStatus = 0;
  let lastBody: any = null;
  let retryAfter: string | null = null;
  const fakeReq: any = { ip: '9.9.9.9', headers: {}, user: { email: 'burst@test' } };
  const fakeRes: any = {
    setHeader: (k: string, v: string) => { if (k === 'Retry-After') retryAfter = v; },
    status: (c: number) => { lastStatus = c; return fakeRes; },
    json: (o: any) => { lastBody = o; return fakeRes; },
  };
  const next = () => { nextCalls += 1; };
  burst(fakeReq, fakeRes, next);
  burst(fakeReq, fakeRes, next);
  burst(fakeReq, fakeRes, next);
  check(
    'Rate limiter passes budget then 429s with Retry-After',
    nextCalls === 2 && lastStatus === 429 && lastBody?.error === 'TOO_MANY_REQUESTS' && retryAfter !== null
  );
  resetRateLimitWindows();

  // -- WAF matchers ---------------------------------------------------------------
  check('Scanner paths blocked', isScannerPath('/wp-admin') && isScannerPath('/.env') && isScannerPath('/phpmyadmin/index.php'));
  check(
    'Legitimate paths pass',
    !isScannerPath('/') && !isScannerPath('/api/data') && !isScannerPath('/api/sheets/sync') && !isScannerPath('/assets/index-abc.js')
  );
  check(
    'Attack signatures detected',
    hasMaliciousUrl('/api/data?x=1%20UNION%20SELECT%20a') && hasMaliciousUrl('/x?<script>alert(1)</script>') && hasMaliciousUrl('/a/../../etc/passwd')
  );
  check(
    'French free text is not flagged',
    !hasMaliciousUrl('/api/data') && !hasMaliciousUrl("/recherche?q=élève d'aujourd'hui")
  );
  check(
    'Method allowlist enforced',
    isMethodAllowed('POST', true) && !isMethodAllowed('TRACE', true) && isMethodAllowed('GET', false) && !isMethodAllowed('POST', false)
  );

  // -- WAF middleware behavior ------------------------------------------------------
  const runWaf = (url: string, method = 'GET') => {
    let status = 0;
    let body: any = null;
    let headers: Record<string, string> = {};
    let proceeded = false;
    appWaf(
      { url, method, headers: {} } as any,
      { setHeader: (k: string, v: string) => { headers[k] = v; }, status: (c: number) => { status = c; return { json: (o: any) => { body = o; } }; } } as any,
      () => { proceeded = true; }
    );
    return { status, body, headers, proceeded };
  };
  const okReq = runWaf('/api/data');
  check(
    'Clean API request proceeds with security headers',
    okReq.proceeded === true && okReq.headers['X-Content-Type-Options'] === 'nosniff' && okReq.headers['X-Frame-Options'] === 'DENY'
  );
  const scanner = runWaf('/wp-login.php');
  check('Scanner probe 404d before routes', scanner.status === 404 && scanner.proceeded === false);
  const badMethod = runWaf('/api/data', 'TRACE');
  check('Disallowed method 405d', badMethod.status === 405 && badMethod.proceeded === false);
  const evil = runWaf('/api/data?id=1%20UNION%20SELECT%20password');
  check('Malicious URL rejected', evil.status === 400 && evil.proceeded === false);

  // -- RLS statements ----------------------------------------------------------------
  check('RLS covers all sensitive tables', RLS_TABLES.includes('app_data') && RLS_TABLES.includes('users') && RLS_TABLES.includes('user_sessions'));
  for (const t of RLS_TABLES) {
    const sql = rlsStatements(t).join('\n');
    check(
      `RLS lockdown complete for ${t}`,
      sql.includes('ENABLE ROW LEVEL SECURITY') &&
        sql.includes('FORCE ROW LEVEL SECURITY') &&
        sql.includes(RLS_POLICY_NAME) &&
        sql.includes('REVOKE ALL') &&
        sql.includes('GRANT ALL')
    );
  }
  check(
    'Policy created before FORCE (no self-lockout ordering)',
    (() => {
      const joined = rlsStatements('users').join('\n');
      return joined.indexOf('CREATE POLICY') < joined.indexOf('FORCE ROW LEVEL SECURITY');
    })()
  );

  return { passed, failed, logs };
}

export async function runSecurityAsyncTests(): Promise<{ passed: number; failed: number; logs: string[] }> {
  const logs: string[] = [];
  let passed = 0;
  let failed = 0;
  const check = (name: string, cond: boolean, detail = '') => {
    if (cond) { passed += 1; logs.push(`PASS: ${name}`); }
    else { failed += 1; logs.push(`FAIL: ${name}${detail ? ` — ${detail}` : ''}`); }
  };

  const seen: string[] = [];
  const out = await applyRowLevelSecurity(async (sql: string) => { seen.push(sql); });
  check(
    'RLS apply touches every table without throwing',
    out.applied.length === RLS_TABLES.length && seen.length === RLS_TABLES.length * 5
  );

  const flaky = await applyRowLevelSecurity(async () => { throw new Error('no db'); });
  check('RLS survives total DB failure (fail-open, never throws)', flaky.applied.length === RLS_TABLES.length);

  return { passed, failed, logs };
}
