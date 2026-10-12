import {
  calculateSessionStatus,
  getTodayInAlgiers,
  normalizeDateToISO,
  getSessionStatusLabel,
  enrichSessionWithComputedStatus,
  enrichSessionsWithComputedStatus,
  applySessionSheetsUpdate,
} from './sessionService';
import { SchoolSession } from '../types';

export function runSessionServiceTests(): { passed: number; failed: number } {
  let passed = 0;
  let failed = 0;

  function assert(condition: boolean, message: string) {
    if (condition) {
      console.log(`✅ PASS: ${message}`);
      passed++;
    } else {
      console.error(`❌ FAIL: ${message}`);
      failed++;
    }
  }

  console.log('--- Running ODAK Rattrapage School Session Status Date Logic Tests ---');

  // Test 1: Case 1 - Before the start date -> UPCOMING
  const case1 = calculateSessionStatus('2026-11-01', '2026-12-31', '2026-10-12');
  assert(case1 === 'UPCOMING', 'Rule 1: Date before start date yields UPCOMING');

  // Test 2: Case 2 - On the start date -> ACTIVE (Inclusive boundary)
  const case2 = calculateSessionStatus('2026-10-12', '2026-11-30', '2026-10-12');
  assert(case2 === 'ACTIVE', 'Rule 2a: Date exactly on start date yields ACTIVE (inclusive boundary)');

  // Test 3: Case 3 - Between start and end dates -> ACTIVE
  const case3 = calculateSessionStatus('2026-09-01', '2026-11-30', '2026-10-12');
  assert(case3 === 'ACTIVE', 'Rule 2b: Date strictly between start and end dates yields ACTIVE');

  // Test 4: Case 4 - On the end date -> ACTIVE (Inclusive boundary)
  const case4 = calculateSessionStatus('2026-09-01', '2026-10-12', '2026-10-12');
  assert(case4 === 'ACTIVE', 'Rule 2c: Date exactly on end date yields ACTIVE (inclusive boundary)');

  // Test 5: Case 5 - After the end date -> COMPLETED
  const case5 = calculateSessionStatus('2026-07-01', '2026-09-30', '2026-10-12');
  assert(case5 === 'COMPLETED', 'Rule 3: Date strictly after end date yields COMPLETED');

  // Test 6: Case 6 - Screenshot specific session (2026-09-01 to 2026-11-30 on 2026-10-12) -> ACTIVE
  const screenshotCase = calculateSessionStatus('2026-09-01', '2026-11-30', '2026-10-12');
  assert(
    screenshotCase === 'ACTIVE',
    'Screenshot Session: 2026-09-01 to 2026-11-30 on October 12, 2026 correctly evaluates to ACTIVE'
  );

  // Test 7: Localized badge labels
  assert(getSessionStatusLabel('ACTIVE', 'fr') === 'EN COURS', 'Badge Label: ACTIVE in French renders EN COURS');
  assert(getSessionStatusLabel('UPCOMING', 'fr') === 'À VENIR', 'Badge Label: UPCOMING in French renders À VENIR');
  assert(getSessionStatusLabel('COMPLETED', 'fr') === 'TERMINÉE', 'Badge Label: COMPLETED in French renders TERMINÉE');

  // Test 8: Timezone Africa/Algiers evaluation (UTC+1 boundary check)
  // At 2026-10-11T23:30:00Z, UTC is Oct 11, but Africa/Algiers is Oct 12 at 00:30
  const utcLate = new Date('2026-10-11T23:30:00Z');
  const algiersDate = getTodayInAlgiers(utcLate);
  assert(
    algiersDate === '2026-10-12',
    'Timezone Invariant: Late UTC time (23:30Z) correctly translates to Africa/Algiers date (2026-10-12)'
  );

  // Test 9: Date normalization for non-standard formats
  assert(normalizeDateToISO('2026-09-01T00:00:00.000Z') === '2026-09-01', 'Normalization: ISO datetime string truncated to YYYY-MM-DD');
  assert(normalizeDateToISO('01/09/2026') === '2026-09-01', 'Normalization: DD/MM/YYYY formatted to YYYY-MM-DD');

  // Test 10: Session enrichment maintains all fields while computing chronological status
  const sampleSession: SchoolSession = {
    id: 'sess-test',
    name: 'Session Test',
    shortCode: 'TEST',
    startDate: '2026-09-01',
    endDate: '2026-11-30',
    status: 'UPCOMING', // Stale/hardcoded status
    totalStudents: 10,
    totalRequests: 2,
  };
  const enriched = enrichSessionWithComputedStatus(sampleSession, '2026-10-12');
  assert(
    enriched.status === 'ACTIVE' && enriched.name === 'Session Test',
    'Enrichment: Replaces stale status with dynamic ACTIVE status while preserving session properties'
  );

  // Test 11: Decoupling invariant - multiple sessions can be ACTIVE simultaneously
  const multipleSessions: SchoolSession[] = [
    {
      id: 'sess-1',
      name: 'Session 1',
      shortCode: 'S1',
      startDate: '2026-09-01',
      endDate: '2026-11-30',
      status: 'UPCOMING',
      totalStudents: 10,
      totalRequests: 0,
    },
    {
      id: 'sess-2',
      name: 'Session 2',
      shortCode: 'S2',
      startDate: '2026-10-01',
      endDate: '2026-12-15',
      status: 'UPCOMING',
      totalStudents: 20,
      totalRequests: 0,
    },
  ];
  const enrichedMultiple = enrichSessionsWithComputedStatus(multipleSessions, '2026-10-12');
  assert(
    enrichedMultiple[0].status === 'ACTIVE' && enrichedMultiple[1].status === 'ACTIVE',
    'Decoupling Invariant: Both concurrent sessions in progress correctly calculate ACTIVE status independently'
  );

  // Label/worksheet separation: renaming labels never touches Sheets config.
  const cfgSessions: SchoolSession[] = [
    {
      id: 'sess-a', name: 'Demandes Sept26', shortCode: 'SEPT-26',
      startDate: '2026-09-01', endDate: '2026-11-30', status: 'ACTIVE',
      totalStudents: 0, totalRequests: 0,
      spreadsheetId: 'sheet-AAA', worksheetName: 'Réponses au formulaire 1',
    },
    {
      id: 'sess-b', name: 'Session principale', shortCode: 'JAN-27',
      startDate: '2027-01-01', endDate: '2027-03-31', status: 'UPCOMING',
      totalStudents: 0, totalRequests: 0,
      spreadsheetId: 'sheet-BBB', worksheetName: 'Form Responses 1',
    },
  ];
  const updated = applySessionSheetsUpdate(cfgSessions, 'sess-a', {
    spreadsheetId: 'sheet-AAA',
    worksheetName: 'Demandes Sept26',
    connectionStatus: 'CONNECTED',
  });
  const a = updated.find((s) => s.id === 'sess-a')!;
  const b = updated.find((s) => s.id === 'sess-b')!;
  assert(
    a.worksheetName === 'Demandes Sept26' && a.spreadsheetId === 'sheet-AAA',
    'Sheets config: worksheet selection persists independently of the ORM label'
  );
  // Renaming the ORM label (name/shortCode/dates) never alters sheets config.
  const renamed = cfgSessions.map((s) =>
    s.id === 'sess-a' ? { ...s, name: 'Rattrapages automne', shortCode: 'AUTO-26' } : s
  );
  const afterRename = applySessionSheetsUpdate(renamed, 'sess-a', {
    spreadsheetId: 'sheet-AAA',
    worksheetName: 'Réponses au formulaire 1',
    connectionStatus: 'CONNECTED',
  });
  const ar = afterRename.find((s) => s.id === 'sess-a')!;
  assert(
    ar.name === 'Rattrapages automne' && ar.worksheetName === 'Réponses au formulaire 1',
    'Sheets config: label rename and worksheet selection vary independently'
  );
  assert(
    b.spreadsheetId === 'sheet-BBB' && b.worksheetName === 'Form Responses 1' && b.name === 'Session principale',
    'Sheets config: other sessions keep independent configuration (isolation)'
  );
  assert(
    applySessionSheetsUpdate(cfgSessions, 'sess-ghost', {
      spreadsheetId: 'x', worksheetName: 'y', connectionStatus: 'CONNECTED',
    }).every((s, i) => s === cfgSessions[i]),
    'Sheets config: unknown session ID changes nothing'
  );

  return { passed, failed };
}
