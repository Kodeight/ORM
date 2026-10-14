/**
 * @file routing.test.ts
 * Tests for history-mode page URLs: stable paths, direct-open parsing,
 * shareable Requests state, and URL building. Pure logic — the address-bar
 * sync itself lives in App (pushState/popstate) and is covered by the
 * source-level checks in taskAcceptance.test.ts.
 */
import { parseRequestsQuery, pathForSection, SECTION_PATHS, sectionFromPath } from './routing.ts';

export interface RoutingTestSummary {
  passed: number;
  failed: number;
  logs: string[];
}

export function runRoutingTests(): RoutingTestSummary {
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

  // Every main page owns a stable, meaningful path.
  const expected: Record<string, string> = {
    dashboard: '/dashboard',
    requests: '/requests',
    exceptions: '/exceptions',
    sessions: '/sessions',
    timetable: '/timetable',
    slots: '/slots',
    students: '/students',
    teachers: '/teachers',
    imports: '/imports',
    settings: '/settings',
    more: '/more',
  };
  for (const [section, path] of Object.entries(expected)) {
    check(
      `Section ${section} maps to ${path}`,
      (SECTION_PATHS as Record<string, string>)[section] === path
    );
  }

  // Direct-open parsing: paths (and root) resolve back to sections.
  for (const [section, path] of Object.entries(expected)) {
    check(`Direct open ${path} resolves`, sectionFromPath(path) === section);
  }
  check('Root path defaults to dashboard', sectionFromPath('/') === 'dashboard');
  check('Unknown path yields null (caller defaults)', sectionFromPath('/nope') === null);
  check('Trailing slash tolerated', sectionFromPath('/requests/') === 'requests');

  // Shareable Requests state round-trips through the URL.
  check(
    'Treatment filter encoded in URL',
    pathForSection('requests', { treatment: 'UNTREATED' }) === '/requests?treatment=UNTREATED'
  );
  check(
    'Default filter produces a clean URL',
    pathForSection('requests', { treatment: 'ALL' }) === '/requests'
  );
  const parsed = parseRequestsQuery('?treatment=NEEDS_REVIEW&q=amina');
  check(
    'Query parsing restores filter + search',
    parsed.treatment === 'NEEDS_REVIEW' && parsed.q === 'amina'
  );
  check(
    'Empty query parses to defaults',
    parseRequestsQuery('').treatment === 'ALL' && parseRequestsQuery('').q === ''
  );
  check(
    'Overlong input truncated (no URL abuse)',
    parseRequestsQuery('?q=' + 'x'.repeat(500)).q.length <= 200
  );

  return { passed, failed, logs };
}
