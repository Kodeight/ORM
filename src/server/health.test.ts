/**
 * @file health.test.ts
 * Tests for the live integration health endpoint core.
 * Without credentials the report must be honestly degraded (never faked
 * ok), and the serialized report must never contain secret material.
 */
import { getHealth } from './health.ts';

export interface HealthTestSummary {
  passed: number;
  failed: number;
  logs: string[];
}

export async function runHealthTests(): Promise<HealthTestSummary> {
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

  const hasGoogleCreds = Boolean(
    process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL && process.env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY
  );
  const hasDb = Boolean(process.env.DATABASE_URL);
  if (hasGoogleCreds || hasDb) {
    logs.push('NOTE: credentials present in this environment — live assertions apply');
  }

  const report = await getHealth();

  check(
    'Health report has the documented shape',
    (report.status === 'ok' || report.status === 'degraded') &&
      typeof report.revision === 'string' &&
      Boolean(report.checks && report.checks.google && report.checks.neon && report.checks.gemini) &&
      typeof report.checkedAt === 'string'
  );

  check(
    'Gemini health reports configuration honestly without secrets',
    typeof report.checks.gemini.configured === 'boolean' &&
      typeof report.checks.gemini.model === 'string' &&
      (report.checks.gemini.configured
        ? report.checks.gemini.errorCode === null
        : report.checks.gemini.errorCode === 'GEMINI_NOT_CONFIGURED')
  );

  const serialized = JSON.stringify(report);
  check(
    'Health response leaks no secret material',
    !/PRIVATE KEY|BEGIN [A-Z ]*PRIVATE|sk-|AIza|postgres(ql)?:\/\/[^"]*@/i.test(serialized),
    'secret pattern found in response'
  );

  if (!hasGoogleCreds && !hasDb) {
    check(
      'Uncredentialed environment reports degraded (never faked ok)',
      report.status === 'degraded' &&
        report.checks.google.configured === false &&
        report.checks.neon.configured === false
    );
  } else {
    check(
      'Credentialed Google check resolves decisively',
      report.checks.google.configured === false || typeof report.checks.google.sheetsAccess === 'boolean'
    );
    check(
      'Credentialed Neon check resolves decisively',
      report.checks.neon.configured === false || typeof report.checks.neon.connected === 'boolean'
    );
  }

  return { passed, failed, logs };
}
