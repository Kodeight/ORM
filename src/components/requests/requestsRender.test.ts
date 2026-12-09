/**
 * @file requestsRender.test.ts
 * Render-order regression tests (Task.md console crash):
 * `RequestsView` once threw `Cannot access 'selectedIds' before
 * initialization` — a hook declaration used before its `useState` line,
 * invisible to tsc and fatal in the production bundle on first Requests
 * render. Server-rendering executes every component body (no effects), so
 * any declaration-order TDZ fails loudly here instead of in production.
 */
import React from 'react';
import { renderToString } from 'react-dom/server';
import { LanguageProvider } from '../../i18n/LanguageContext.tsx';
import { RequestsView } from './RequestsView.tsx';
import { displayLessonTitle } from '../../services/planningManage.ts';
import { TreatmentWorkflowModal } from './TreatmentWorkflowModal.tsx';
import { BulkTreatmentModal } from './BulkTreatmentModal.tsx';
import { DEFAULT_SCHEDULING_CONFIG } from '../../services/schedulingEngine.ts';
import type { MakeUpRequest } from '../../types/index.ts';

export interface RequestsRenderSummary {
  passed: number;
  failed: number;
  logs: string[];
}

function req(over: Partial<MakeUpRequest> = {}): MakeUpRequest {
  return {
    id: 'REQ-RENDER-0001',
    schoolSessionId: 'sess-render',
    studentId: 'stu-render',
    studentName: 'Render Test',
    studentPhone: '0555000000',
    level: 'A1.1',
    regularGroupId: 'GRP-A1',
    regularSchedule: '',
    regularTeacherId: '',
    regularTeacherName: '',
    missedLessonNumber: 1,
    missedLessonTitle: 'Lektion 1',
    missedDate: '2026-10-06',
    reason: '',
    submissionDate: '2026-10-07',
    status: 'NEW',
    priority: 'NORMAL',
    availabilityStatus: 'NOT_CHECKED',
    zoomStatus: 'MISSING',
    sourceStatus: 'untreated',
    auditLog: [],
    ...over,
  } as MakeUpRequest;
}

function render(el: React.ReactElement): string {
  return renderToString(React.createElement(LanguageProvider, null, el));
}

export function runRequestsRenderTests(): RequestsRenderSummary {
  const logs: string[] = [];
  let passed = 0;
  let failed = 0;

  function check(name: string, fn: () => void) {
    try {
      fn();
      passed += 1;
      logs.push(`PASS: ${name}`);
    } catch (err: any) {
      failed += 1;
      logs.push(`FAIL: ${name} — ${err?.message || err}`);
    }
  }

  const baseProps = {
    slots: [],
    timetable: [],
    activeSession: undefined,
    schedulingConfig: DEFAULT_SCHEDULING_CONFIG,
    onUpdateRequest: () => {},
  } as any;

  check('RequestsView renders empty without declaration-order crash', () => {
    const html = render(React.createElement(RequestsView, { ...baseProps, requests: [] }));
    if (!html.includes('demande')) throw new Error('empty view missing expected content');
  });

  check('RequestsView renders populated rows without crash', () => {
    const html = render(
      React.createElement(RequestsView, {
        ...baseProps,
        requests: [req(), req({ id: 'REQ-RENDER-0002', status: 'CANCELLED', sourceStatus: 'rejected' })],
      })
    );
    if (!html.includes('Render Test')) throw new Error('populated view missing student name');
  });

  check('RequestsView renders directly opened request detail when initialSelectedRequest is provided', () => {
    const html = render(
      React.createElement(RequestsView, {
        ...baseProps,
        requests: [req({ studentName: 'Direct Open Student' })],
        initialSelectedRequest: req({ studentName: 'Direct Open Student' }),
      })
    );
    if (!html.includes('Direct Open Student')) throw new Error('initialSelectedRequest missing student name');
  });

  check('TreatmentWorkflowModal initial render does not crash', () => {
    render(React.createElement(TreatmentWorkflowModal, { request: req(), onClose: () => {}, onTreated: () => {} }));
  });

  check('BulkTreatmentModal initial render does not crash', () => {
    render(React.createElement(BulkTreatmentModal, { requests: [req()], onClose: () => {}, onComplete: () => {} }));
  });

  check('RequestsView resolves compact group A1A/DEC26 in rendered output', () => {
    const html = render(
      React.createElement(RequestsView, {
        ...baseProps,
        activeSession: { id: 'sess-dec', name: 'Décembre 2026', shortCode: 'DEC26', startDate: '2026-12-01', endDate: '2026-12-31', status: 'ACTIVE' as any, totalStudents: 0, totalRequests: 0 },
        timetable: [
          {
            id: 'tt-r-1',
            schoolSessionId: 'sess-dec',
            groupId: 'g1',
            groupName: 'A1A-DEC26',
            level: 'A1.1',
            teacherId: 't1',
            teacherName: 'T',
            dayOfWeek: 1,
            dayName: 'Lundi',
            startTime: '18:00',
            endTime: '20:00',
            category: 'Lesson',
          } as any,
        ],
        requests: [req({ schoolSessionId: 'sess-dec', level: 'A1.1', regularGroupId: 'A1A/DEC26', submittedGroup: 'A1A/DEC26' })],
      })
    );
    if (!html.includes('A1A/DEC26') || !html.includes('Vérifié')) {
      throw new Error('compact group A1A/DEC26 should render as verified against Planning');
    }
  });

  // Missed-lesson cell de-duplication: the date has its own line, so a
  // title repeating it is trimmed — distinct lesson info always survives.
  const lessonCases: Array<[string, string, string, string]> = [
    ['date-prefixed title keeps the lesson part', '2026-10-06 L4', '2026-10-06', 'L4'],
    ['bare date title collapses to the date line', '2026-10-06', '2026-10-06', ''],
    ['french-format date prefix stripped', '06/10/2026 : Perfekt', '2026-10-06', 'Perfekt'],
    ['genuine lesson title untouched', 'Lektion 5 : Perfekt', '2026-10-06', 'Lektion 5 : Perfekt'],
    ['empty title stays empty', '', '2026-10-06', ''],
  ];
  for (const [name, title, date, want] of lessonCases) {
    check(name, () => {
      const got = displayLessonTitle(title, date);
      if (got !== want) throw new Error(`got "${got}"`);
    });
  }

  check('Every request row renders desktop and mobile checkboxes regardless of status or sourceStatus', () => {
    const mixedRequests: MakeUpRequest[] = [
      req({ id: 'REQ-M-1', studentName: 'Student Untreated', status: 'NEW', sourceStatus: 'untreated' }),
      req({ id: 'REQ-M-2', studentName: 'Student PlannedToday', status: 'APPROVED', sourceStatus: 'planned_today', confirmedSlotId: 'slot-1', scheduledDate: '2026-10-08' }),
      req({ id: 'REQ-M-3', studentName: 'Student PlannedOther', status: 'APPROVED', sourceStatus: 'planned_other_day', scheduledDate: '2026-10-12' }),
      req({ id: 'REQ-M-4', studentName: 'Student Rejected', status: 'CANCELLED', sourceStatus: 'rejected' }),
      req({ id: 'REQ-M-5', studentName: 'Student Review', status: 'NEEDS_REVIEW', sourceStatus: 'needs_review' }),
      req({ id: 'REQ-M-6', studentName: 'Student Confirmed', status: 'CONFIRMED', sourceStatus: 'planned_today' }),
      req({ id: 'REQ-M-7', studentName: 'Student Completed', status: 'COMPLETED', sourceStatus: 'planned_other_day' }),
    ];
    const html = render(
      React.createElement(RequestsView, {
        ...baseProps,
        requests: mixedRequests,
      })
    );
    const checkboxCount = (html.match(/type="checkbox"/g) || []).length;
    // 1 bulk-bar select-all + 1 table-header select-all + 7 desktop row checkboxes + 7 mobile card checkboxes = 16
    if (checkboxCount !== 16) {
      throw new Error(`expected 16 checkboxes across 7 mixed-status rows (desktop + mobile + headers), got ${checkboxCount}`);
    }
    for (const r of mixedRequests) {
      if (!html.includes(`Sélectionner la demande de ${r.studentName}`)) {
        throw new Error(`missing row checkbox aria-label for ${r.studentName}`);
      }
    }
    if (!html.includes('data-req-col="select"') || !html.includes('data-mobile-select-cell="true"')) {
      throw new Error('missing clickable checkbox column / mobile touch cell markers');
    }
  });

  check('Bulk selection bar remains available even when all visible requests are non-untreated', () => {
    const html = render(
      React.createElement(RequestsView, {
        ...baseProps,
        requests: [
          req({ id: 'REQ-DONE-1', studentName: 'Already Rejected', status: 'CANCELLED', sourceStatus: 'rejected' }),
          req({ id: 'REQ-DONE-2', studentName: 'Already Confirmed', status: 'CONFIRMED', sourceStatus: 'planned_today', confirmedSlotId: 'slot-9' }),
        ],
      })
    );
    const text = html.replace(/<!-- -->/g, '');
    if (!text.includes('Sélectionner tout (2)')) {
      throw new Error('bulk bar should show Sélectionner tout (2) for non-untreated rows');
    }
  });

  check('Filter bar renders top-aligned un-truncated labels above selects and bulk toolbar omits Traiter avec l’IA', () => {
    const html = render(
      React.createElement(RequestsView, {
        ...baseProps,
        requests: [req({ id: 'REQ-FILT-1' })],
      })
    ).replace(/<!-- -->/g, '');
    if (!html.includes('for="req-filter-status"') || !html.includes('for="req-filter-treatment"')) {
      throw new Error('filter labels missing explicit htmlFor associations above selects');
    }
    if (!html.includes('flex-col items-start gap-1.5')) {
      throw new Error('filter labels top-aligned layout missing');
    }
    if (html.includes('Traiter avec l’IA') || html.includes('Treat with AI')) {
      throw new Error('Traiter avec l’IA button should not appear in the bulk toolbar');
    }
  });

  check('Details modal renders Traiter avec l’IA inside a collapsed-by-default brand-yellow container without purple', () => {
    const failedReq = req({
      id: 'REQ-DIAG-1',
      studentName: 'Diag Student',
      aiTreatmentState: {
        status: 'FAILED',
        totalMissedCount: 1,
        assignedCount: 0,
        unresolvedCount: 1,
        retryable: true,
        completedAt: '2026-12-01T10:00:00Z',
        summary: 'Aucune séance éligible.',
        diagnostics: {
          sessionId: 'sess-dec',
          sessionShortCode: 'DEC26',
          todayISO: '2026-12-01',
          resolvedGroups: ['B1A-DEC26'],
          groupResolutionState: 'exact',
          timetableInSession: 12,
          slotsInSession: 2,
          units: [
            {
              missedIndex: 0,
              missedDate: '2026-11-29',
              missedLessonTitle: 'Lektion 4',
              lessonIdentity: 'Lektion 4',
              kind: 'RESOLVED',
              timetableInSession: 12,
              slotsInSession: 2,
              levelMatched: 5,
              dateMatched: 4,
              identityMatched: 2,
              excludedMissedDay: 0,
              excludedOwnGroupConflict: 2,
              excludedTeacherConflict: 0,
              excludedCapacity: 0,
              excludedStudentConflict: 0,
              excludedConstraints: 0,
              eligibleCount: 0,
              topBlockReasons: ['Conflit emploi du temps étudiant (B1A-DEC26)'],
            },
          ],
        },
      },
      unresolvedLessons: [
        {
          missedIndex: 0,
          missedDate: '2026-11-29',
          missedDateRaw: '29/11/2026',
          missedLessonTitle: 'Lektion 4',
          reasonCode: 'STUDENT_CONFLICT',
          reason: 'Toutes les séances sont en conflit.',
        },
      ],
    });
    const html = render(
      React.createElement(RequestsView, {
        ...baseProps,
        requests: [failedReq],
        initialSelectedRequest: failedReq,
      })
    ).replace(/<!-- -->/g, '');
    const collapsibleIdx = html.indexOf('data-ai-collapsible="true"');
    if (collapsibleIdx < 0) {
      throw new Error('Details modal missing data-ai-collapsible container');
    }
    const collapsibleHtml = html.slice(Math.max(0, collapsibleIdx - 120), collapsibleIdx + 1200);
    if (
      !collapsibleHtml.includes('aria-expanded="false"') ||
      !collapsibleHtml.includes('Traiter avec l’IA') ||
      !collapsibleHtml.includes('border-amber-500/30') ||
      !collapsibleHtml.includes('bg-amber-500/10') ||
      !collapsibleHtml.includes('text-amber-300')
    ) {
      throw new Error('Collapsible AI container must default collapsed with brand-yellow styling');
    }
    if (collapsibleHtml.includes('purple') || collapsibleHtml.includes('violet')) {
      throw new Error('Collapsible AI container must not use purple styling');
    }
    if (html.includes('Conflit emploi du temps étudiant (B1A-DEC26)')) {
      throw new Error('Collapsible AI body should stay collapsed by default on initial open');
    }
  });

  return { passed, failed, logs };
}
