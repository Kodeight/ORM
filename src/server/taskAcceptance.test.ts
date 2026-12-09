/**
 * @file taskAcceptance.test.ts
 * Regression tests for Task.md §§1–8 (targeted production fixes):
 * scheduling resolution, import reset scope, dashboard consistency,
 * manual-only queue, ID scrub, row colors, sync safety. No mocks of
 * production logic — pure functions tested against realistic fixtures.
 * No fake student records: fixtures are synthetic test values only.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  extractMentionedDates,
  resolveMissedLesson,
  resolveRegularSchedule,
} from './treatmentRoutes.ts';
import { backupHadDecision, isImportedRecord } from './sheetsRoutes.ts';
import { clearRequestsData } from './dataStore.ts';
import {
  categorizeRequest,
  distinctGroups,
  isManualQueueCase,
  matchSubmittedGroup,
  reconcileImport,
  requestMergeKey,
  requestTreatmentDate,
  treatmentRowClass,
} from '../services/planningManage.ts';
import { appendSyncHistory, mergeSessionRequests } from './sheetsSync.ts';
import { evaluateCandidateSlots } from '../services/schedulingEngine.ts';
import { translations } from '../i18n/translations.ts';
import type { MakeUpRequest, MakeUpSlot, TimetableSlot } from '../types/index.ts';

export interface TaskAcceptanceSummary {
  passed: number;
  failed: number;
  logs: string[];
}

function req(over: Partial<MakeUpRequest> = {}): MakeUpRequest {
  return {
    id: 'REQ-ACC-0001',
    schoolSessionId: 'sess-acc',
    studentId: 'stu-acc',
    studentName: 'Test Student',
    studentPhone: '0555000000',
    level: 'A1.1',
    regularGroupId: 'A1G Sept26',
    submittedGroup: 'A1G Sept26',
    regularSchedule: '',
    regularTeacherId: '',
    regularTeacherName: '',
    missedLessonNumber: 0,
    missedLessonTitle: '2026-10-06 L1',
    missedDate: '2026-10-06',
    reason: '',
    submissionDate: '2026-10-07',
    submittedAtRaw: '06/10/2026 14:00:00',
    status: 'NEW',
    priority: 'NORMAL',
    availabilityStatus: 'NOT_CHECKED',
    zoomStatus: 'MISSING',
    sourceStatus: 'untreated',
    auditLog: [],
    ...over,
  } as MakeUpRequest;
}

function lesson(over: Partial<TimetableSlot> = {}): TimetableSlot {
  return {
    id: 'tt-acc-1',
    schoolSessionId: 'sess-acc',
    groupId: 'grp-a1g',
    groupName: 'A1G-SEPT26',
    level: 'A1',
    teacherId: 't-acc',
    teacherName: 'Dr Test',
    dayOfWeek: 1,
    dayName: 'Mardi',
    startTime: '18:00',
    endTime: '20:00',
    date: '2026-10-06',
    lessonTitle: 'Lektion 1',
    lessonNumber: 1,
    category: 'Lesson',
    ...over,
  } as TimetableSlot;
}

function slot(over: Partial<MakeUpSlot> = {}): MakeUpSlot {
  return {
    id: 'slot-acc-1',
    schoolSessionId: 'sess-acc',
    lessonId: 'les-acc-1',
    lessonTitle: 'Rattrapage L1',
    level: 'A1.1',
    teacherId: 't-acc',
    teacherName: 'Dr Test',
    date: '2026-10-20',
    dayOfWeek: 'Mardi',
    startTime: '18:00',
    endTime: '20:00',
    maxCapacity: 3,
    bookedCount: 0,
    isActive: true,
    ...over,
  };
}

export function runTaskAcceptanceTests(): TaskAcceptanceSummary {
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

  // §1.1 — submitted group resolves to a real Planning group (separator variants)
  const groups = ['A1G-SEPT26', 'A1B-SEPT26'];
  const det = matchSubmittedGroup('A1G Sept26', groups);
  check(
    'Valid submitted group resolves to a real Planning group',
    (det.state === 'exact' || det.state === 'normalized') && det.candidates[0] === 'A1G-SEPT26',
    JSON.stringify(det)
  );

  // §1.2 — missed-lesson date resolves to the correct Planning lesson
  const tt = [lesson(), lesson({ id: 'tt-acc-2', date: '2026-10-13', lessonTitle: 'Lektion 2' })];
  const missed = resolveMissedLesson(req(), tt, ['A1G-SEPT26']);
  check(
    'Missed-lesson date resolves to the correct Planning lesson',
    missed.found === true && missed.date === '2026-10-06' && missed.lessonTitle === 'Lektion 1' && missed.teacherName === 'Dr Test'
  );
  const missedFr = resolveMissedLesson(req({ missedDate: 'absent le 06/10/2026', missedLessonTitle: 'Leçon 1' }), tt, []);
  check('French free-text missed date resolves level-wide when group unresolved', missedFr.found === true && missedFr.date === '2026-10-06');
  const missedNone = resolveMissedLesson(req({ missedDate: '2026-12-25', missedLessonTitle: '' }), tt, ['A1G-SEPT26']);
  check(
    'Unmatched missed date reports honestly without inventing',
    missedNone.found === false && (missedNone.searchedDates || []).includes('2026-12-25')
  );
  check(
    'ISO + French dates extracted without silent reinterpretation',
    JSON.stringify(extractMentionedDates('du 06/10/2026 au 2026-10-13').sort()) === JSON.stringify(['2026-10-06', '2026-10-13'])
  );

  // §1.3 — regular schedule derived from Planning, never a blocker
  const sched = resolveRegularSchedule(req(), tt, ['A1G-SEPT26']);
  check(
    'Regular schedule derives from real Planning patterns',
    sched.value.includes('Mardi') && sched.value.includes('18:00') && sched.source === 'planning',
    sched.value
  );
  const schedUnknown = resolveRegularSchedule(req(), [], []);
  check(
    'Unknown schedule reports unknown (never blocks alternative search)',
    schedUnknown.value === '' && schedUnknown.source === 'unknown'
  );

  // §1.4 — scheduler finds alternatives at the appropriate level (other groups allowed, multi-student slots never blocked by capacity)
  const recs = evaluateCandidateSlots(
    req(),
    [slot({ id: 's-other-group', lessonTitle: 'Rattrapage autre groupe' }), slot({ id: 's-full', bookedCount: 3 })],
    [],
    []
  );
  const eligible = recs.filter((r) => r.isEligible);
  check(
    'Scheduler finds valid alternative sessions at the same level without capacity blocking',
    eligible.length === 2 && eligible.some((r) => r.slot.id === 's-other-group') && eligible.some((r) => r.slot.id === 's-full')
  );

  // §1.5 — proposal is never a confirmed treatment
  const proposed = req({ proposedSlotId: 'slot-acc-1' });
  check(
    'Proposed session is not a confirmed treatment',
    categorizeRequest(proposed, [slot()], '2026-10-10') === 'UNTREATED' && !proposed.confirmedSlotId
  );

  // §1.6 — category mapping for the four persisted states
  check(
    'Same-day persisted treatment categorizes PLANNED_TODAY',
    categorizeRequest(req({ status: 'APPROVED', sourceStatus: 'planned_today', scheduledDate: '2026-10-10' }), [], '2026-10-10') === 'PLANNED_TODAY'
  );
  check(
    'Other-day persisted treatment categorizes PLANNED_OTHER',
    categorizeRequest(req({ status: 'APPROVED', sourceStatus: 'planned_other_day', scheduledDate: '2026-10-20' }), [], '2026-10-10') === 'PLANNED_OTHER'
  );
  check(
    'Rejected request categorizes REJECTED',
    categorizeRequest(req({ status: 'CANCELLED', sourceStatus: 'rejected' }), [], '2026-10-10') === 'REJECTED'
  );

  // §3.1 — reset scope: imported vs manual vs other-session records
  const imported = req({ auditLog: [{ id: 'a', timestamp: 't', action: 'SHEETS_IMPORT', performedBy: 'x', details: 'd' }] });
  const manual = req({ id: 'REQ-MAN', auditLog: [{ id: 'a', timestamp: 't', action: 'MANUAL_CREATE', performedBy: 'x', details: 'd' }] });
  check('Imported record identified by SHEETS_IMPORT provenance', isImportedRecord(imported, 'sess-acc') === true);
  check('Manual record never in reset scope', isImportedRecord(manual, 'sess-acc') === false);
  check('Other-session record never in reset scope', isImportedRecord(imported, 'sess-other') === false);
  check('Treated backup flagged for restore', backupHadDecision({ status: 'APPROVED', confirmedSlotId: 's', scheduledDate: '2026-10-20' }) === true);
  check('Untreated backup needs no restore', backupHadDecision({ status: 'NEW' }) === false);

  // §3.2 + §4 — confirmed treatment survives re-import; no duplicates; nothing deleted
  const treated = req({
    id: 'REQ-T',
    status: 'APPROVED',
    sourceStatus: 'planned_other_day',
    scheduledDate: '2026-10-20',
    confirmedSlotId: 'slot-acc-1',
    submittedAtRaw: '06/10/2026 14:00:00',
    auditLog: [{ id: 'a', timestamp: 't', action: 'TREATMENT_DECISION', performedBy: 'x', details: 'd' }],
  });
  const same = reconcileImport([treated], [{ ...treated }], []);
  check(
    'Confirmed treatment survives subsequent import unchanged',
    same.nextRequests.length === 1 &&
      same.nextRequests[0].status === 'APPROVED' &&
      same.nextRequests[0].confirmedSlotId === 'slot-acc-1' &&
      same.conflictCount === 0
  );
  check(
    'Re-import never deletes existing records',
    same.nextRequests.some((r) => r.id === 'REQ-T')
  );

  // §5 — manual-only queue
  check('System conflict is not a manual queue case', isManualQueueCase({ manual: false }) === false);
  check('Legacy record without flag is not a manual queue case', isManualQueueCase({}) === false);
  check('Deliberately sent case is a manual queue case', isManualQueueCase({ manual: true }) === true);
  const autoExc = reconcileImport(
    [req({ id: 'REQ-Q', status: 'NEW', submittedAtRaw: 's1' })],
    [{ ...req({ id: 'REQ-Q', status: 'NEW', submittedAtRaw: 's1-CHANGED', sourceStatus: 'rejected' }) }],
    []
  );
  check(
    'Automatic import diagnostics never enter the manual queue',
    autoExc.nextExceptions.every((e) => e.manual !== true)
  );

  // §7 — row colors from canonical status only
  check('Same-day → green tint class', treatmentRowClass('PLANNED_TODAY') === 'orm-row-today');
  check('Other-day → yellow tint class', treatmentRowClass('PLANNED_OTHER') === 'orm-row-other');
  check('Rejected → red tint class', treatmentRowClass('REJECTED') === 'orm-row-rejected');
  check('Untreated rows stay uncolored', treatmentRowClass('UNTREATED') === '');
  check('Needs-review rows surface in red (status-driven, recolorable)', treatmentRowClass('NEEDS_REVIEW') === 'orm-row-review');
  check('Same-day rows stay green', treatmentRowClass('PLANNED_TODAY') === 'orm-row-today');
  check('Other-day rows stay yellow', treatmentRowClass('PLANNED_OTHER') === 'orm-row-other');

  // §6 — user-facing screens show no internal identifiers. Line-based scan:
  // flags simple `{xxx.id}` / `{xxx.schoolSessionId}` interpolations that
  // render raw values, while React keys, API arguments, function calls, and
  // comparisons stay allowed (internal use).
  const compDir = path.resolve(process.cwd(), 'src', 'components');
  const scanned = ['requests/RequestsView.tsx', 'requests/TreatmentWorkflowModal.tsx', 'requests/BulkTreatmentModal.tsx', 'timetable/MakeUpSlotsView.tsx', 'timetable/LessonEditModal.tsx', 'exceptions/ExceptionQueueView.tsx'];
  const idLeaks: string[] = [];
  const idToken = /\b(req\.id|request\.id|slot\.id|item\.requestId|[\w]+\.schoolSessionId)\b/;
  for (const rel of scanned) {
    const lines = fs.readFileSync(path.join(compDir, rel), 'utf-8').split('\n');
    lines.forEach((line, i) => {
      if (!line.includes('{') || !idToken.test(line)) return;
      if (line.includes('key=') || line.includes('(') || line.includes('=>') || line.includes('?') || line.includes('===')) return;
      idLeaks.push(`${rel}:${i + 1}: ${line.trim().slice(0, 100)}`);
    });
    const text = lines.join('\n');
    if (/#\{(compactRequestNumber|[^}]*\bid\b|[^}]*(req|request|slot|item)\.[a-zA-Z]+Id)/.test(text)) idLeaks.push(`${rel}: #{...} ID interpolation`);
    if (/compactRequestNumber/.test(text)) idLeaks.push(`${rel}: compactRequestNumber`);
    if (/Non vérifié/.test(text)) idLeaks.push(`${rel}: misleading schedule fallback`);
  }
  // Availability column removed: no column key, header, or cell renderer left.
  const rvText = fs.readFileSync(path.join(compDir, 'requests/RequestsView.tsx'), 'utf-8');
  check(
    'Availability column fully removed from the requests table',
    !/['"]availability['"]/.test(rvText) && !/renderAvailabilityCell/.test(rvText)
  );
  // Manual request creation absent from every responsive layout.
  check(
    'No manual request creation UI anywhere',
    !/newRequestBtn|Créer la demande|createRequest|MANUAL_CREATE/.test(rvText)
  );

  // Dashboard contract (TODO §2): brand-red action, no slots indicator,
  // animated counts, skeleton-gated first load.
  const dashSrc = fs.readFileSync(path.join(compDir, 'dashboard/DashboardView.tsx'), 'utf-8');
  check(
    'Voir-tout uses brand red, not pink',
    dashSrc.includes('text-red-500') && !/text-pink|text-red-300 hover:text-red-200/.test(dashSrc)
  );
  check('Slots indicator removed from dashboard top bar', !dashSrc.includes('openSlots'));
  check(
    'Stat values animate through a reduced-motion-aware counter',
    dashSrc.includes('CountUp') && dashSrc.includes('useReducedMotion') && dashSrc.includes('requestAnimationFrame')
  );
  check(
    'First-load skeletons gate cards, strip, and queue (never fake zeros)',
    dashSrc.includes('isLoading') && dashSrc.includes('StatCardSkeleton') && dashSrc.includes('aria-busy')
  );

  // Routing contract (TODO §3): real URLs, anchors, popstate, no wait-gap.
  const appSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'App.tsx'), 'utf-8');
  check(
    'App syncs section state with the address bar',
    appSrc.includes('pushState') && appSrc.includes('popstate') && appSrc.includes('sectionFromPath')
  );
  for (const nav of ['layout/Sidebar.tsx', 'layout/MobileNav.tsx', 'layout/MorePage.tsx']) {
    const navSrc = fs.readFileSync(path.join(compDir, nav), 'utf-8');
    check(
      `${nav} navigates through real links`,
      navSrc.includes('pathForSection') && /<a[\s>]/.test(navSrc)
    );
  }
  const motionSrc = fs.readFileSync(path.join(compDir, 'layout/PageMotion.tsx'), 'utf-8');
  check(
    'Page entrances stay gap-free: bounded offset, no wait mode',
    /ENTRANCE_OFFSET\s*=\s*(?:1[0-6]|[0-9])\b/.test(motionSrc) && !appSrc.includes('mode="wait"')
  );
  check(
    'Route-level navigation reveals via opacity cross-fade without clipPath stagnation on iOS resume',
    appSrc.includes('AnimatePresence') && appSrc.includes('motion.div') && appSrc.includes('opacity: 1') && !appSrc.includes('clipPath')
  );
  check('User-facing screens display no internal REQ-/SESS- identifiers', idLeaks.length === 0, idLeaks.join('; '));

  // Delete-ALL: every request removed, nothing seeded, scope preserved
  const wipeBase: any = {
    schoolSessions: [{ id: 'sess-acc', name: 'Session Test' }],
    teachers: [{ id: 't1' }],
    students: [],
    timetable: [lesson()],
    slots: [slot({ bookedCount: 2 })],
    requests: [req(), req({ id: 'REQ-W2' })],
    exceptions: [
      { id: 'e-sys', requestId: 'REQ-ACC-0001', schoolSessionId: 'sess-acc', manual: false, resolved: false },
      { id: 'e-man', requestId: 'REQ-ACC-0001', schoolSessionId: 'sess-acc', manual: true, resolved: false },
    ],
    schedulingConfig: {},
  };
  const wiped = clearRequestsData(wipeBase);
  check('Wipe removes every request', wiped.requests.length === 0);
  check('Wipe seeds no demo requests', Array.isArray(wiped.requests) && wiped.requests.length === 0);
  check('Wipe preserves sessions, planning, teachers, slots definitions', wiped.schoolSessions.length === 1 && wiped.timetable.length === 1 && wiped.teachers.length === 1 && wiped.slots.length === 1);
  check('Wipe prunes system exceptions, keeps manual cases', wiped.exceptions.length === 1 && wiped.exceptions[0].id === 'e-man');
  check('Wipe recomputes seat counters to zero', wiped.slots[0].bookedCount === 0);

  // Single-modal discipline: details suspends while a workflow owns the
  // screen; both workflows trap Escape and lock background scroll.
  check(
    'Details modal suspends during treatment/bulk workflows',
    rvText.includes('!treatWorkflow && !bulkOpen')
  );
  for (const modal of ['requests/TreatmentWorkflowModal.tsx', 'requests/BulkTreatmentModal.tsx']) {
    const modalSrc = fs.readFileSync(path.join(compDir, modal), 'utf-8');
    check(
      `${modal} delegates Escape and scroll lock to the shared ModalShell`,
      modalSrc.includes('<ModalShell') &&
        !modalSrc.includes('useModalScrollLock') &&
        !modalSrc.includes("e.key === 'Escape'")
    );
  }
  // Conditional contacts: no unconditional Telegram label, no N/A fillers.
  check(
    'Telegram renders only when explicitly provided',
    !/Telegram: \{/.test(rvText) && !rvText.includes("'N/A'") && rvText.includes('studentTelegram &&')
  );
  // AI-free recommend: treatment opens without spending tokens.
  const trSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'server', 'treatmentRoutes.ts'), 'utf-8');
  const recommendBody = trSrc.slice(trSrc.indexOf("router.post('/recommend'"), trSrc.indexOf("router.post('/confirm'"));
  check(
    'Recommend triggers no AI calls (cached analysis only)',
    !recommendBody.includes('analyzeRequest(') && !recommendBody.includes('suggestGroupMatch(')
  );

  // §2/§3 — bulk STATUS change: distinct from bulk makeup scheduling, applied
  // only through the backend, confirmable, and propagated from real responses.
  check(
    'Bulk-status endpoint exists and reuses the canonical transition',
    trSrc.includes("router.post('/bulk-status'") &&
      trSrc.includes("'MISSING_REQUEST_IDS'") &&
      trSrc.includes("'INVALID_STATUS'") &&
      trSrc.includes('computeStatusTransition(')
  );
  const bulkStatusBody = trSrc.slice(
    trSrc.indexOf("router.post('/bulk-status'"),
    trSrc.indexOf("router.post('/bulk',")
  );
  check(
    'Bulk-status reports per-item results and never schedules sessions',
    bulkStatusBody.includes('okCount') &&
      bulkStatusBody.includes('failCount') &&
      bulkStatusBody.includes('results') &&
      !bulkStatusBody.includes('validatePlanningConfirm') &&
      !bulkStatusBody.includes('validateTreatmentConfirm')
  );
  const tcSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'services', 'treatmentClient.ts'), 'utf-8');
  check(
    'Client exposes setBulkStatus hitting /bulk-status',
    tcSrc.includes('setBulkStatus') && tcSrc.includes("'/bulk-status'")
  );
  check(
    'Bulk-status selector sits before the bulk-treatment button',
    rvText.indexOf('t.bulk.bulkStatusApply') > -1 &&
      rvText.indexOf('t.bulk.bulkStatusApply') < rvText.indexOf('{t.bulk.action}')
  );
  check(
    'Bulk-status never applies silently (explicit confirmation gate)',
    rvText.includes('setBulkStatusConfirming(true)') && rvText.includes('onClick={() => void applyBulkStatus()}')
  );
  check(
    'Bulk-status propagates only backend-confirmed rows',
    rvText.includes('onBulkUpdate(res.requests)') && rvText.includes('partitionBulkStatusResults(res.results)')
  );
  // §3.1 — an untreatable request is never auto-rejected: bulk treatment only
  // sends explicit choices and leaves the rest non traitées.
  const bulkModalSrc = fs.readFileSync(path.join(compDir, 'requests/BulkTreatmentModal.tsx'), 'utf-8');
  check(
    'Bulk treatment never auto-rejects rows without a session',
    bulkModalSrc.includes("row.phase === 'ready' && (row.reject || row.selected)") &&
      bulkModalSrc.includes('reject: false') &&
      !bulkModalSrc.includes('reject: !selected')
  );
  check(
    'Bulk treatment closes immediately after commit without opening a secondary recap view',
    bulkModalSrc.includes('onComplete(res.requests)') &&
      bulkModalSrc.includes('onClose()') &&
      !bulkModalSrc.includes('t.bulk.contactList') &&
      !bulkModalSrc.includes('setFinished(')
  );
  const treatModalSrc = fs.readFileSync(path.join(compDir, 'requests/TreatmentWorkflowModal.tsx'), 'utf-8');
  check(
    'Single workflow keeps an untreatable request untreated',
    treatModalSrc.includes("status: 'NEW'") && !treatModalSrc.includes("status: 'NEEDS_REVIEW',\n      auditLog")
  );

  // §1 — the details modal is portalled to the viewport (never clipped behind
  // the header) and the primary action follows the request information. The
  // shared ModalShell owns the portal, Escape handler and scroll lock.
  const modalShellSrc = fs.readFileSync(path.join(compDir, 'layout/ModalShell.tsx'), 'utf-8');
  check(
    'Details modal renders through a body portal with scroll lock',
    rvText.includes('ModalShell') &&
      modalShellSrc.includes('createPortal') &&
      modalShellSrc.includes('document.body') &&
      modalShellSrc.includes('useModalScrollLock')
  );
  check(
    'Details modal orders the primary action after the request information',
    rvText.indexOf('{t.treatment.action}') > rvText.indexOf('<StatusControls')
  );
  // §5.2 — the primary action lives in a sticky footer sibling of the scroll
  // region (not an overlay), respecting the mobile safe area.
  check(
    'Details modal keeps the primary action in a sticky safe-area footer',
    rvText.includes('odak-modal-footer') &&
      rvText.indexOf('{t.treatment.action}') > rvText.indexOf('odak-modal-content')
  );

  // §1 — the Créneaux list reads persisted assignments (slot/lesson snapshot),
  // never a status label alone, so legacy scheduled statuses cannot hide them.
  const slotsViewSrc = fs.readFileSync(path.join(compDir, 'timetable/MakeUpSlotsView.tsx'), 'utf-8');
  check(
    'Créneaux list derives assignments from persisted slot/lesson, not status',
    slotsViewSrc.includes('r.confirmedSlotId || r.confirmedLesson') &&
      !slotsViewSrc.includes("r.status === 'APPROVED' || r.status === 'CONFIRMED'")
  );

  // §4 — level, group and treatment date are distinct filters. Levels/groups
  // come from real data (no hardcoded list); the treatment date comes from the
  // decision audit trail, never from the missed/assigned session date.
  check(
    'Créneaux filters are level → group → treatment date (no hardcoded levels)',
    slotsViewSrc.includes('availableLevels') &&
      slotsViewSrc.includes('availableGroups') &&
      slotsViewSrc.includes('availableTreatmentDates') &&
      slotsViewSrc.includes('requestTreatmentDate') &&
      !slotsViewSrc.includes('<option value="A1.1">')
  );
  const groupFilterBlock = slotsViewSrc.slice(
    slotsViewSrc.indexOf('const availableGroups'),
    slotsViewSrc.indexOf('const assignments')
  );
  check(
    'Créneaux group options come only from planning JSON lessons',
    groupFilterBlock.includes('sessionPlanning') &&
      groupFilterBlock.includes('distinctGroups') &&
      !groupFilterBlock.includes('sessionRequests') &&
      slotsViewSrc.includes('planningLessons?: TimetableSlot[]')
  );
  const planningPool = [
    lesson({ id: 'pl-a1-1', groupName: 'A1-A', level: 'A1.1' }),
    lesson({ id: 'pl-a1-2', groupName: 'A1-A', level: 'A1.2' }),
    lesson({ id: 'pl-a2-1', groupName: 'A2-1', level: 'A2.1' }),
    lesson({ id: 'pl-a2-2', groupName: 'A2-1', level: 'A2.2' }),
  ];
  const a1PlanningGroups = distinctGroups(
    planningPool.filter((s) => (s.level || '').toUpperCase().startsWith('A1'))
  );
  check(
    'Planning groups dedupe exact repeats and exclude other levels',
    a1PlanningGroups.length === 1 && a1PlanningGroups[0] === 'A1-A'
  );

  // §2 — the rounded surface clips, the inner body scrolls, so the scrollbar
  // can never protrude past the modal border radius.
  const cssSrc = fs.readFileSync(path.join(process.cwd(), 'src/index.css'), 'utf-8');
  const bulkSurfaceSrc = fs.readFileSync(path.join(compDir, 'requests/BulkTreatmentModal.tsx'), 'utf-8');
  check(
    'Modal shell uses an outer rounded surface with an inner scroll body',
    cssSrc.includes('.odak-modal-content') &&
      /\.odak-modal-content\s*\{[^}]*overflow-y:\s*auto/.test(cssSrc) &&
      /\.odak-modal-surface\s*\{[^}]*overflow:\s*hidden/.test(cssSrc) &&
      bulkSurfaceSrc.includes('odak-modal-surface') &&
      bulkSurfaceSrc.includes('odak-modal-content')
  );

  // §3 — Requests toolbar: non-wrapping label, flexible trigger, fixed button.
  check(
    'Requests toolbar keeps label, sort trigger and reset button on one row',
    rvText.includes('shrink-0 whitespace-nowrap') &&
      rvText.includes('odak-select flex-1 min-w-0') &&
      rvText.includes('min-w-0 w-full sm:w-auto')
  );
  check(
    'Treatment date prefers the audit ISO timestamp over locale text',
    requestTreatmentDate({
      auditLog: [
        {
          id: 'aud-acc-1',
          timestamp: '10/23/2026, 4:05:00 PM',
          atISO: '2026-10-23T16:05:00.000Z',
          action: 'TREATMENT_DECISION',
          performedBy: 'admin',
          details: '',
        },
      ],
    }) === '2026-10-23'
  );
  check(
    'Treatment date never falls back to the missed lesson date',
    requestTreatmentDate({ auditLog: [] }) === null
  );
  check(
    'Requests default view shows every treatment status (not untreated-only)',
    !rvText.includes(": 'UNTREATED'") &&
      rvText.includes("isTreatmentInitial ? (initialFilter as TreatmentCategory) : 'ALL'")
  );
  check(
    'Dropdown triggers use the shared odak-select control',
    rvText.includes('odak-select') && slotsViewSrc.includes('odak-select')
  );

  // §3.3/§8 — obsolete Worksheet/Class Data configuration is absent from Imports.
  const importSrc = fs.readFileSync(path.join(compDir, 'imports/ImportView.tsx'), 'utf-8');
  check(
    'Imports page has no worksheet/Class Data configuration UI or messages',
    !importSrc.includes('Onglet du tableur') &&
      !importSrc.includes('tabFallbackNote') &&
      !importSrc.includes('Class Data')
  );

  // Manual-only synchronization: no scheduled job may invoke the import
  // pipeline automatically. The authenticated POST /api/sheets/sync remains.
  const vercel = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'vercel.json'), 'utf-8'));
  check(
    'No daily cron remains (manual sync only)',
    !Array.isArray(vercel?.crons) || vercel.crons.length === 0
  );

  // Numbering contract: N° shows the source row, never list position.
  check(
    'N° column renders source numbers, not positional indexes',
    rvText.includes('displaySourceNumber(req)') && !/rowIdx \+ 1|rowIndex \+ 1/.test(rvText)
  );

  // Level filter: exactly Tous + A1/A2/B1/B2, prefix-matched downstream.
  const levelBlock = rvText.slice(rvText.indexOf('aria-label="Filter by level"'), rvText.indexOf('aria-label="Filter by level"') + 1200);
  check(
    'Level selector holds exactly the four canonical levels',
    ['value="A1"', 'value="A2"', 'value="B1"', 'value="B2"'].every((o) => levelBlock.includes(o)) &&
      !/A1\.1|A2\.1|B1\.1|B2\.1/.test(levelBlock)
  );

  // Filter bar singularity: one search, one control per dimension, shared pipeline.
  for (const label of ['Filter by status', 'Filter by level', 'Filter by Google Sheet source status', 'Filter by treatment category']) {
    const occurrences = rvText.split(`aria-label="${label}"`).length - 1;
    check(`Single ${label} control`, occurrences === 1, `found ${occurrences}`);
  }
  check(
    'All filters feed one shared dataset pipeline',
    (rvText.match(/filteredRequests/g) || []).length >= 3
  );

  // Entity-separation contract: levels/groups never become lesson content.
  const slotsSrc = fs.readFileSync(path.join(compDir, 'timetable/MakeUpSlotsView.tsx'), 'utf-8');
  check(
    'Slot creation never derives a placeholder title from a level',
    !slotsSrc.includes('Leçon de rattrapage ${')
  );
  const dashSrc3 = fs.readFileSync(path.join(compDir, 'dashboard/DashboardView.tsx'), 'utf-8');
  check(
    'Dashboard queue never renders raw lesson text as-is',
    dashSrc3.includes('displayLessonTitle(req.missedLessonTitle, req.missedDate)')
  );

  // Sync reliability: merge key, bounded history, honest status surface.
  check(
    'Same submission merges across changed IDs (no duplicates)',
    requestMergeKey({ schoolSessionId: 's', submittedAtRaw: '06/10/2026 08:00:00' }) ===
      requestMergeKey({ schoolSessionId: 's', submittedAtRaw: '  06/10/2026 08:00:00 ' })
  );
  check(
    'Missing Horodateur never fabricates a merge key',
    requestMergeKey({ schoolSessionId: 's', submittedAtRaw: '' }) === null
  );
  const hist = appendSyncHistory(
    Array.from({ length: 12 }, (_, i) => ({ at: `${i}`, tab: 't', inspected: 1, fresh: 0, refreshed: 0, conflicts: 0, skipped: 0, outcome: 'synced' as const })),
    { at: 'new', tab: 't', inspected: 1, fresh: 1, refreshed: 0, conflicts: 0, skipped: 0, outcome: 'synced' as const }
  );
  check('Sync history stays bounded with newest last', hist.length === 10 && hist[hist.length - 1].at === 'new');
  const bulkSrc = fs.readFileSync(path.join(compDir, 'requests/BulkTreatmentModal.tsx'), 'utf-8');
  check(
    'Bulk options show session facts without the planning parenthetical',
    !bulkSrc.includes('planningSessions') && bulkSrc.includes('c.groupName')
  );

  // Mobile treatment action: sticky footer on mobile only, same buttons.
  const treatModal = fs.readFileSync(path.join(compDir, 'requests/TreatmentWorkflowModal.tsx'), 'utf-8');
  check(
    'Treatment action lives in the shared safe-area footer',
    treatModal.includes('odak-modal-footer') &&
      /\.odak-modal-footer\s*\{[^}]*env\(safe-area-inset-bottom\)/.test(cssSrc)
  );

  // Mobile nav: Plannings replaces exceptions (mobile only).
  const mobileNavSrc = fs.readFileSync(path.join(compDir, 'layout/MobileNav.tsx'), 'utf-8');
  check(
    'Mobile bottom nav shows Plannings instead of exceptions',
    mobileNavSrc.includes("id: 'timetable'") && !mobileNavSrc.includes("id: 'exceptions'")
  );
  const sidebarSrc = fs.readFileSync(path.join(compDir, 'layout/Sidebar.tsx'), 'utf-8');
  check('Desktop sidebar keeps the exceptions item', sidebarSrc.includes("id: 'exceptions'"));

  // Confirmed make-up assignments live on Créneaux de rattrapage (derived,
  // essential fields only) — never on the regular Planning page.
  check(
    'Créneaux derives confirmed assignments from persisted requests',
    slotsSrc.includes('confirmedSlotId') &&
      slotsSrc.includes('confirmedLesson') &&
      !/useState<.*assignment/i.test(slotsSrc)
  );
  const ttSrc = fs.readFileSync(path.join(compDir, 'timetable/TimetableView.tsx'), 'utf-8');
  check(
    'Planning no longer renders a confirmed-assignments section',
    !ttSrc.includes('assignmentsTitle') && !ttSrc.includes('confirmedSlotId')
  );
  check(
    'Créneaux has no "Ouvrir un créneau" creation entry point',
    !slotsSrc.includes('t.slots.openSlotBtn') && !slotsSrc.includes('isAddModalOpen')
  );

  // Visual contract (light badge, brand-red queue icon, zero pink).
  const cssText = fs.readFileSync(path.join(process.cwd(), 'src', 'index.css'), 'utf-8');
  check(
    'Sidebar badge number stays white in light mode (scoped, dark untouched)',
    cssText.includes('.odak-sidebar .bg-red-600\\/90') && cssText.includes('color: #ffffff')
  );
  check(
    'Light-mode buttons on solid fills keep white text (scoped, dark untouched)',
    cssText.includes('.bg-red-600.text-white') &&
      cssText.includes('.bg-emerald-600.text-white') &&
      !/html\[data-theme="light"\]\s+button\s*\{[^}]*color:\s*#fff/i.test(cssText)
  );
  const dashSrc2 = fs.readFileSync(path.join(compDir, 'dashboard/DashboardView.tsx'), 'utf-8');
  check(
    'Priority-queue icon uses brand red at the same size/position',
    dashSrc2.includes('<Clock className="w-4 h-4 text-red-500" />')
  );
  const pinkHits: string[] = [];
  const walkTsx = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walkTsx(full);
      else if (/\.tsx$/.test(entry.name) && /pink/i.test(fs.readFileSync(full, 'utf-8'))) pinkHits.push(full);
    }
  };
  walkTsx(compDir);
  check('No pink remains in any component', pinkHits.length === 0, pinkHits.join('; '));
  check('No pink remains in theme CSS', !/pink/i.test(cssText));

  // § Sync merge — each scoped record appears exactly once and new rows stay
  const existing = req({ id: 'REQ-ACC-0001' });
  const absent = req({ id: 'REQ-ACC-0002', submittedAtRaw: '07/10/2026 09:00:00' });
  const otherSession = req({ id: 'REQ-OTHER-0001', schoolSessionId: 'sess-other' });
  const fresh = req({ id: 'REQ-ACC-0003', submittedAtRaw: '08/10/2026 10:00:00' });
  const merged = mergeSessionRequests([existing, absent, otherSession], 'sess-acc', [existing, absent, fresh]);
  check(
    'Sync merge keeps each scoped record exactly once and preserves new rows',
    merged.requests.length === 4 &&
      merged.collapsedCount === 0 &&
      merged.requests.filter((r) => r.id === 'REQ-ACC-0002').length === 1 &&
      merged.requests.filter((r) => r.id === 'REQ-ACC-0003').length === 1 &&
      merged.requests.filter((r) => r.id === 'REQ-OTHER-0001').length === 1
  );
  // Legacy flow: duplicates already in the store flow through reconcileImport
  // and must collapse to a single record on the next sync.
  const legacyRec = reconcileImport([existing, existing], [existing], []);
  const legacyDup = mergeSessionRequests([existing, otherSession], 'sess-acc', legacyRec.nextRequests);
  check(
    'Legacy exact sync duplicates collapse on the next run',
    legacyDup.requests.length === 2 && legacyDup.collapsedCount === 1
  );

  // §8 — translation parity for every new string
  const fr: any = (translations.fr as any);
  const en: any = (translations.en as any);
  check(
    'Slot title error translated in both locales',
    typeof fr.slots?.courseTitleRequired === 'string' && typeof en.slots?.courseTitleRequired === 'string'
  );
  for (const ns of ['treatment', 'bulk', 'sync', 'reset', 'deleteAll', 'history']) {
    for (const key of Object.keys(fr[ns] || {})) {
      check(`${ns}.${key} translated (fr→en)`, typeof en[ns]?.[key] === 'string' && en[ns][key].length > 0);
    }
  }
  for (const key of ['filterManual', 'sendAction', 'sendTitle', 'sendPlaceholder', 'sendConfirm', 'sentByLabel', 'manualOnlyNote']) {
    check(`exceptions.${key} translated (fr→en)`, typeof fr.exceptions?.[key] === 'string' && typeof en.exceptions?.[key] === 'string');
  }

  // §9 — Initial black-screen prevention & desktop session dropdown stability
  const mainSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'main.tsx'), 'utf-8');
  const loginSrc = fs.readFileSync(path.join(compDir, 'auth/LoginView.tsx'), 'utf-8');
  const apiClientSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'services', 'apiClient.ts'), 'utf-8');
  const headerSrc = fs.readFileSync(path.join(compDir, 'layout/Header.tsx'), 'utf-8');
  const dropdownCss = fs.readFileSync(path.join(process.cwd(), 'src', 'index.css'), 'utf-8');
  check(
    'App root is protected by ErrorBoundary and initial non-blocking paint',
    mainSrc.includes('ErrorBoundary') &&
      appSrc.includes('<AnimatePresence initial={false}>') &&
      appSrc.includes('void loadPersistedData()') &&
      loginSrc.includes('initial={false}') &&
      dashSrc.includes("refractionMode: 'css'") &&
      apiClientSrc.includes('AbortController')
  );
  const popSlice = dropdownCss.slice(dropdownCss.indexOf('@keyframes odak-session-pop'), dropdownCss.indexOf('@keyframes odak-session-pop') + 180);
  check(
    'DesktopSessionDropdown isolates scroll inside listRef and avoids compositing scale/backdrop conflicts',
    headerSrc.includes('React.memo') &&
      headerSrc.includes('listRef.current') &&
      !headerSrc.includes('scrollIntoView') &&
      !/\.odak-session-menu\s*\{[^}]*backdrop-filter/.test(dropdownCss) &&
      !popSlice.includes('scale(')
  );

  // §10 — Treat with AI in workflow modal, no AI search in Planning, and bulk status options without date prompt
  check(
    'Planning removes AI search mode toggle and parseSearch call',
    !ttSrc.includes('handleNlSearch') &&
      !ttSrc.includes('parseSearch') &&
      !ttSrc.includes('searchMode') &&
      ttSrc.includes('searchQuery')
  );
  check(
    'TreatmentWorkflowModal replaces Analyze with AI by Treat with AI calling treatRequest',
    treatModalSrc.includes('AIClient.treatRequest(') &&
      treatModalSrc.includes('t.treatment.treatWithAi') &&
      !treatModalSrc.includes('analyzeExplicit')
  );
  check(
    'BulkTreatmentModal includes planOtherDay and planSameDay under leaveUntreated and reject without date prompt',
    bulkModalSrc.includes("value: '__planned_other'") &&
      bulkModalSrc.includes("value: '__planned_today'") &&
      bulkModalSrc.includes('t.bulk.planOtherDay') &&
      bulkModalSrc.includes('t.bulk.planSameDay') &&
      bulkModalSrc.indexOf("value: '__planned_other'") > bulkModalSrc.indexOf("value: '__reject'")
  );

  // §11 — Requests filter labels above selects (un-truncated) & ODAK brand-yellow AI theme
  check(
    'Requests filter labels sit above selects without truncate and AI treatment buttons/modals use brand yellow instead of purple',
    rvText.includes('htmlFor="req-filter-status"') &&
      rvText.includes('htmlFor="req-filter-treatment"') &&
      !rvText.includes('bg-purple-600') &&
      !rvText.includes('border-violet-500/30') &&
      !treatModalSrc.includes('bg-purple-600') &&
      !treatModalSrc.includes('border-violet-500/30') &&
      rvText.includes('bg-amber-500/15') &&
      treatModalSrc.includes('bg-amber-500/15')
  );

  return { passed, failed, logs };
}
