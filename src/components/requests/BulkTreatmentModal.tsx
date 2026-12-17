import React, { useEffect, useRef, useState } from 'react';
import { X, Loader2, CheckCircle, RotateCcw } from 'lucide-react';
import { MakeUpRequest } from '../../types';
import { useLanguage } from '../../i18n/LanguageContext';
import { TreatmentClient, RecommendResponse } from '../../services/treatmentClient';
import {
  displayLessonTitle,
  formatGroupWithLevel,
  isSameStudent,
  rawSubmittedDate,
  rawSubmittedGroup,
  rawSubmittedLesson,
} from '../../services/planningManage';
import { ModalShell } from '../layout/ModalShell';
import { DarkSelect, type DarkSelectOption } from '../layout/DarkSelect';

interface BulkTreatmentModalProps {
  requests: MakeUpRequest[];
  onClose: () => void;
  onComplete: (updated: MakeUpRequest[]) => void;
}

interface RowState {
  request: MakeUpRequest;
  phase: 'pending' | 'ready' | 'failed';
  data?: RecommendResponse;
  selected: { kind: 'slot' | 'lesson'; id: string } | null;
  reject: boolean;
  manualStatus?: 'planned_today' | 'planned_other';
  batchNote?: string;
  error?: string;
  result?: { ok: boolean; message?: string };
}

const rowKey = (s: RowState['selected']) => (s ? `${s.kind}:${s.id}` : '');

/**
 * Real bulk-treatment workflow: each selected request is analyzed
 * independently via a batched backend snapshot with the same rules as
 * individual treatment, reviewed in one table/card list, confirmed with
 * per-request commits (partial failures preserved), and exported as a
 * contact list. Nothing is fabricated.
 */
const BULK_DRAFT_KEY = 'orm_bulk_draft_v1';

interface BulkRowDraftOverride {
  selected: RowState['selected'];
  reject: boolean;
  manualStatus?: 'planned_today' | 'planned_other';
}

function readBulkDraftOverrides(): Record<string, BulkRowDraftOverride> {
  try {
    const raw = sessionStorage.getItem(BULK_DRAFT_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, BulkRowDraftOverride>) : {};
  } catch {
    return {};
  }
}

function writeBulkDraftOverride(id: string, override: BulkRowDraftOverride): void {
  try {
    const current = readBulkDraftOverrides();
    current[id] = override;
    sessionStorage.setItem(BULK_DRAFT_KEY, JSON.stringify(current));
  } catch {}
}

export const BulkTreatmentModal: React.FC<BulkTreatmentModalProps> = ({ requests, onClose, onComplete }) => {
  const { t } = useLanguage();
  const [rows, setRows] = useState<RowState[]>(() =>
    requests.map((r) => ({ request: r, phase: 'pending', selected: null, reject: false }))
  );
  const [confirming, setConfirming] = useState(false);
  const [bulkError, setBulkError] = useState<string | null>(null);
  const confirmingRef = useRef(false);
  const mountedRef = useRef(true);

  const friendlyError = (code?: string, serverMessage?: string, fallback?: string): string => {
    if (code === 'NETWORK_ERROR') return t.bulk.networkError;
    if (code === 'REQUEST_TIMEOUT') return t.bulk.requestTimeout;
    if (code === 'UNAUTHORIZED') return t.requests.matchExpired;
    return serverMessage || fallback || t.treatment.loadFailed;
  };

  const parseHm = (raw?: string): number | null => {
    const m = /^(\d{1,2})[:h](\d{2})/i.exec((raw || '').trim());
    if (!m) return null;
    return parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
  };

  const timesOverlap = (aStart?: string, aEnd?: string, bStart?: string, bEnd?: string): boolean => {
    const as = parseHm(aStart);
    const bs = parseHm(bStart);
    if (as === null || bs === null) return true;
    const ae = parseHm(aEnd) ?? as + 120;
    const be = parseHm(bEnd) ?? bs + 120;
    return as < be && bs < ae;
  };

  const analyzeIds = async (targetIds: string[]) => {
    if (targetIds.length === 0) return;
    const idSet = new Set(targetIds);
    try {
      const items = await TreatmentClient.recommendBulk(targetIds);
      if (!mountedRef.current) return;
      const byId = new Map(items.map((it) => [it.requestId, it]));
      setRows((prev) => {
        // Track per-student commitments across the batch so two requests for
        // the SAME student never double-book at overlapping times. Multiple
        // different students can make up in the same target group/slot without
        // conflicting with each other.
        const assignedByStudent: Array<{
          request: MakeUpRequest;
          kind: 'slot' | 'lesson';
          id: string;
          date: string;
          startTime: string;
          endTime: string;
        }> = [];

        const registerExisting = (row: RowState) => {
          if (row.phase !== 'ready' || !row.selected || row.reject || !row.data) return;
          if (row.selected.kind === 'slot') {
            const c = row.data.candidates.find((x) => x.slotId === row.selected!.id);
            if (c) {
              assignedByStudent.push({
                request: row.request,
                kind: 'slot',
                id: c.slotId,
                date: (c.date || '').slice(0, 10),
                startTime: c.startTime || '',
                endTime: c.endTime || '',
              });
            }
          } else {
            const c = (row.data.planningCandidates || []).find((x) => x.lessonId === row.selected!.id);
            if (c) {
              assignedByStudent.push({
                request: row.request,
                kind: 'lesson',
                id: c.lessonId,
                date: (c.date || '').slice(0, 10),
                startTime: c.startTime || '',
                endTime: c.endTime || '',
              });
            }
          }
        };

        for (const r of prev) {
          if (!idSet.has(r.request.id)) registerExisting(r);
        }

        return prev.map((row) => {
          if (!idSet.has(row.request.id)) return row;
          const item = byId.get(row.request.id);
          if (!item) {
            return {
              ...row,
              phase: 'failed',
              selected: null,
              reject: false,
              manualStatus: undefined,
              batchNote: undefined,
              error: t.treatment.loadFailed,
            };
          }
          if (!item.ok || !item.data) {
            return {
              ...row,
              phase: 'failed',
              selected: null,
              reject: false,
              manualStatus: undefined,
              batchNote: undefined,
              error: friendlyError(item.error, item.message, t.treatment.loadFailed),
            };
          }
          const data = item.data;
          const missedIso = (data.missedLesson?.date || data.request.missedDate || '').slice(0, 10);
          const isSameDayCand = (c: { date?: string; isSameDay?: boolean }) =>
            Boolean(c.isSameDay || (missedIso && /^\d{4}-\d{2}-\d{2}$/.test(missedIso) && (c.date || '').slice(0, 10) === missedIso));
          const eligibleSlots = data.candidates.filter((c) => c.eligible && !c.hasGroupConflict && !isSameDayCand(c));
          const eligibleLessons = (data.planningCandidates || []).filter((c) => c.eligible && !c.hasGroupConflict && !isSameDayCand(c));
          const hasOnlyGroupConflicts =
            eligibleSlots.length === 0 &&
            eligibleLessons.length === 0 &&
            (data.candidates.some((c) => Boolean(c.hasGroupConflict) && !isSameDayCand(c)) ||
              (data.planningCandidates || []).some((c) => Boolean(c.hasGroupConflict) && !isSameDayCand(c)));

          let selected: RowState['selected'] = null;
          let batchNote: string | undefined;
          let sawStudentConflict = false;

          const verifiedLessons = eligibleLessons.filter((c) => !c.conflictUnverified);
          const unverifiedLessons = eligibleLessons.filter((c) => c.conflictUnverified);

          const pool: Array<{ kind: 'slot' | 'lesson'; id: string; date: string; startTime: string; endTime: string }> = [
            ...eligibleSlots.map((c) => ({
              kind: 'slot' as const,
              id: c.slotId,
              date: (c.date || '').slice(0, 10),
              startTime: c.startTime || '',
              endTime: c.endTime || '',
            })),
            ...verifiedLessons.map((c) => ({
              kind: 'lesson' as const,
              id: c.lessonId,
              date: (c.date || '').slice(0, 10),
              startTime: c.startTime || '',
              endTime: c.endTime || '',
            })),
            ...unverifiedLessons.map((c) => ({
              kind: 'lesson' as const,
              id: c.lessonId,
              date: (c.date || '').slice(0, 10),
              startTime: c.startTime || '',
              endTime: c.endTime || '',
            })),
          ];

          for (const cand of pool) {
            const hasStudentConflict = assignedByStudent.some((a) => {
              if (!isSameStudent(a.request, data.request)) return false;
              if (a.kind === cand.kind && a.id === cand.id) return true;
              return Boolean(cand.date && a.date === cand.date && timesOverlap(a.startTime, a.endTime, cand.startTime, cand.endTime));
            });
            if (hasStudentConflict) {
              sawStudentConflict = true;
              continue;
            }
            selected = { kind: cand.kind, id: cand.id };
            assignedByStudent.push({
              request: data.request,
              kind: cand.kind,
              id: cand.id,
              date: cand.date,
              startTime: cand.startTime,
              endTime: cand.endTime,
            });
            break;
          }

          if (!selected && pool.length > 0 && sawStudentConflict) {
            batchNote = t.bulk.reasonBatchStudentConflict;
          } else if (!selected && hasOnlyGroupConflicts) {
            batchNote = t.treatment.hasGroupLessonAtTime;
          }

          const draftOverride = readBulkDraftOverrides()[data.request.id];
          if (draftOverride) {
            if (draftOverride.reject) {
              selected = null;
              batchNote = undefined;
            } else if (draftOverride.manualStatus) {
              selected = null;
              batchNote = undefined;
            } else if (draftOverride.selected) {
              const candExists =
                draftOverride.selected.kind === 'slot'
                  ? eligibleSlots.some((c) => c.slotId === draftOverride.selected!.id)
                  : eligibleLessons.some((c) => c.lessonId === draftOverride.selected!.id);
              if (candExists) {
                selected = draftOverride.selected;
                batchNote = undefined;
              }
            } else {
              selected = null;
              batchNote = undefined;
            }
          }

          return {
            request: data.request,
            phase: 'ready' as const,
            data,
            selected,
            // Never auto-reject: without an eligible session the request
            // simply stays untreated (the administrator may still reject).
            reject: Boolean(draftOverride?.reject),
            manualStatus: draftOverride?.manualStatus,
            batchNote,
            error: undefined,
          };
        });
      });
    } catch (err: any) {
      if (!mountedRef.current) return;
      const msg = friendlyError(err?.code, err?.serverMessage, t.treatment.loadFailed);
      setBulkError(msg);
      setRows((prev) =>
        prev.map((row) =>
          idSet.has(row.request.id)
            ? { ...row, phase: 'failed', selected: null, reject: false, manualStatus: undefined, batchNote: undefined, error: msg }
            : row
        )
      );
    }
  };

  // Analyze all initially selected requests in a single batched snapshot call.
  // ModalShell owns Escape, focus and the shared scroll lock.
  useEffect(() => {
    mountedRef.current = true;
    void analyzeIds(requests.map((r) => r.id));
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const handleRetryFailed = () => {
    const failedIds = rows.filter((r) => r.phase === 'failed').map((r) => r.request.id);
    if (failedIds.length === 0) return;
    const failedSet = new Set(failedIds);
    setBulkError(null);
    setRows((prev) =>
      prev.map((row) =>
        failedSet.has(row.request.id)
          ? { ...row, phase: 'pending', error: undefined }
          : row
      )
    );
    void analyzeIds(failedIds);
  };

  const setRow = (id: string, patch: Partial<RowState>) => {
    setBulkError(null);
    setRows((prev) =>
      prev.map((row) => {
        if (row.request.id !== id) return row;
        const nextRow = { ...row, ...patch };
        writeBulkDraftOverride(id, {
          selected: nextRow.selected,
          reject: nextRow.reject,
          manualStatus: nextRow.manualStatus,
        });
        return nextRow;
      })
    );
  };

  const handleConfirm = async () => {
    if (confirmingRef.current || confirming) return;
    confirmingRef.current = true;
    setConfirming(true);
    setBulkError(null);
    try {
      // Only explicit choices reach the API. Rows without a session are left
      // untouched ("non traitée") instead of being automatically rejected.
      const confirmable = rows.filter(
        (row) =>
          (row.phase === 'ready' && (row.reject || row.selected)) ||
          (row.phase === 'ready' && Boolean(row.manualStatus))
      );
      const items = confirmable.map((row) => {
        if (row.manualStatus) {
          return {
            requestId: row.request.id,
            decision: row.manualStatus,
          };
        }
        const scheduled = !row.reject && row.selected;
        const slotCand =
          scheduled && row.selected!.kind === 'slot'
            ? row.data?.candidates.find((c) => c.slotId === row.selected!.id)
            : undefined;
        const lessonCand =
          scheduled && row.selected!.kind === 'lesson'
            ? row.data?.planningCandidates?.find((c) => c.lessonId === row.selected!.id)
            : undefined;
        return {
          requestId: row.request.id,
          decision: (scheduled ? 'scheduled' : 'rejected') as 'scheduled' | 'rejected',
          slotId: slotCand ? row.selected!.id : undefined,
          lessonId: lessonCand ? row.selected!.id : undefined,
          scheduledDate: slotCand?.date || lessonCand?.date,
        };
      });
      if (items.length === 0) {
        setBulkError(t.bulk.nothingEligible);
        return;
      }
      const res = await TreatmentClient.bulk(items);
      try {
        sessionStorage.removeItem(BULK_DRAFT_KEY);
      } catch {}
      onComplete(res.requests);
      onClose();
    } catch (err: any) {
      setBulkError(friendlyError(err?.code, err?.serverMessage, t.bulk.confirmFailed));
    } finally {
      confirmingRef.current = false;
      setConfirming(false);
    }
  };

  const failedAnalysisRows = rows.filter((r) => r.phase === 'failed');
  const confirmableCount = rows.filter(
    (row) =>
      (row.phase === 'ready' && (row.reject || row.selected)) ||
      (row.phase === 'ready' && Boolean(row.manualStatus))
  ).length;
  const analyzing = rows.some((r) => r.phase === 'pending');

  // Essential per-student details shared by the desktop table and the mobile
  // cards — identical data, no clipped columns, no horizontal scrolling.
  const missedDisplay = (row: RowState) => {
    const rawLesson = rawSubmittedLesson(row.request);
    const literalLesson = rawLesson
      ? displayLessonTitle(rawLesson, row.request.missedDate, row.request.missedDateRaw)
      : '';
    const recognizedTitle = row.data?.missedLesson?.found
      ? `${row.data.missedLesson.lessonTitle || ''}${
          typeof row.data.missedLesson.lessonNumber === 'number' && row.data.missedLesson.lessonNumber > 0
            ? ` (#${row.data.missedLesson.lessonNumber})`
            : ''
        }`.trim()
      : '';
    const showLiteral =
      Boolean(literalLesson) &&
      (!recognizedTitle || literalLesson.toLowerCase() !== recognizedTitle.toLowerCase());
    return {
      recognizedTitle,
      literalLesson: showLiteral ? literalLesson : '',
      rawLesson,
      rawDate: rawSubmittedDate(row.request),
    };
  };

  const resolvedGroupHint = (row: RowState): string | null => {
    const state = row.data?.groupMatch?.state;
    const cand = row.data?.groupMatch?.candidates?.[0];
    if ((state === 'exact' || state === 'normalized') && cand) {
      const formattedCand = formatGroupWithLevel(cand, row.request.level);
      const raw = rawSubmittedGroup(row.request);
      if (raw !== formattedCand) return formattedCand;
    }
    return null;
  };

  const noSessionReason = (row: RowState): string | null => {
    if (row.phase !== 'ready' || row.selected || row.reject || row.manualStatus) return null;
    if (row.batchNote) return row.batchNote;
    const raw = row.data?.noSessionExplanation || [];
    if (raw.length === 0) return null;
    const translated = raw
      .map((code) => {
        if (code === 'NO_PLANNING_DATA_FOR_SESSION') return t.bulk.reasonNoPlanning;
        if (code === 'NO_ELIGIBLE_SESSION_FOUND') return t.bulk.reasonNoSession;
        return code;
      })
      .filter(Boolean);
    return translated.slice(0, 2).join(' · ') || null;
  };

  const proposedSelect = (row: RowState) => {
    if (row.phase === 'failed') return <span className="text-amber-300 text-[11px]">⚠ {row.error}</span>;
    if (!row.data) return null;

    const missedIso = (row.data.missedLesson?.date || row.request.missedDate || '').slice(0, 10);
    const isSameDayCand = (c: { date?: string; isSameDay?: boolean }) =>
      Boolean(c.isSameDay || (missedIso && /^\d{4}-\d{2}-\d{2}$/.test(missedIso) && (c.date || '').slice(0, 10) === missedIso));

    const options: DarkSelectOption[] = [];
    // 1. Eligible conflict-free dedicated slots
    row.data.candidates
      .filter((c) => c.eligible && !c.hasGroupConflict && !isSameDayCand(c))
      .forEach((c) => {
        const star = c.matchesPreference || c.satisfiesAfter ? ' ★' : '';
        options.push({
          value: `slot:${c.slotId}`,
          label: `${c.date} ${c.startTime} · ${c.teacherName}${star}`,
          dateText: c.date,
          timeText: c.startTime,
          groupBadge: c.groupLabel || undefined,
          metaText: `${c.teacherName}${star}`,
        });
      });

    // 2. Eligible Planning lessons (verified conflict-free first, then conflictUnverified)
    const eligiblePlanning = (row.data.planningCandidates || [])
      .filter((c) => c.eligible && !c.hasGroupConflict && !isSameDayCand(c))
      .sort((a, b) => Number(Boolean(a.conflictUnverified)) - Number(Boolean(b.conflictUnverified)));

    eligiblePlanning.forEach((c) => {
      const dispGroup = formatGroupWithLevel(c.groupName, c.level || row.request.level);
      const star = c.matchesPreference || c.satisfiesAfter ? ' ★' : '';
      options.push({
        value: `lesson:${c.lessonId}`,
        label: `${c.date} ${c.startTime} · ${dispGroup} · ${c.teacherName}${star}`,
        dateText: c.date,
        timeText: c.startTime,
        groupBadge: dispGroup || undefined,
        metaText: `${c.teacherName}${star}`,
        conflictBadge: c.conflictUnverified ? t.treatment.conflictUnverified : undefined,
        conflictVariant: c.conflictUnverified ? 'warning' : undefined,
      });
    });

    // 3. Conflicting sessions (student already has own group lesson at this time) — ALWAYS LAST among sessions
    row.data.candidates
      .filter((c) => !c.eligible && c.hasGroupConflict && !isSameDayCand(c))
      .forEach((c) => {
        const detail = c.groupConflictDetail ? ` (${c.groupConflictDetail})` : '';
        options.push({
          value: `slot-conflict:${c.slotId}`,
          label: `${c.date} ${c.startTime} · ${c.teacherName} — ⚠ ${t.treatment.hasGroupLessonAtTime}${detail}`,
          dateText: c.date,
          timeText: c.startTime,
          groupBadge: c.groupLabel || undefined,
          metaText: `${c.teacherName}${detail}`,
          conflictBadge: t.treatment.hasGroupLessonAtTime,
          conflictVariant: 'error',
          disabled: true,
        });
      });

    (row.data.planningCandidates || [])
      .filter((c) => !c.eligible && c.hasGroupConflict && !isSameDayCand(c))
      .forEach((c) => {
        const dispGroup = formatGroupWithLevel(c.groupName, c.level || row.request.level);
        const detail = c.groupConflictDetail ? ` (${c.groupConflictDetail})` : '';
        options.push({
          value: `lesson-conflict:${c.lessonId}`,
          label: `${c.date} ${c.startTime} · ${dispGroup} · ${c.teacherName} — ⚠ ${t.treatment.hasGroupLessonAtTime}${detail}`,
          dateText: c.date,
          timeText: c.startTime,
          groupBadge: dispGroup || undefined,
          metaText: `${c.teacherName}${detail}`,
          conflictBadge: t.treatment.hasGroupLessonAtTime,
          conflictVariant: 'error',
          disabled: true,
        });
      });

    options.push(
      { value: '__none', label: t.bulk.leaveUntreated },
      { value: '__reject', label: t.treatment.reject },
      { value: '__planned_other', label: t.bulk.planOtherDay },
      { value: '__planned_today', label: t.bulk.planSameDay }
    );

    const currentValue = row.reject
      ? '__reject'
      : row.manualStatus === 'planned_other'
        ? '__planned_other'
        : row.manualStatus === 'planned_today'
          ? '__planned_today'
          : row.selected
            ? rowKey(row.selected)
            : '__none';

    const emptyReason = noSessionReason(row);

    return (
      <div className="space-y-1">
        <DarkSelect
          value={currentValue}
          options={options}
          disabled={confirming}
          ariaLabel={`${t.bulk.colProposed} — ${row.request.studentName}`}
          onChange={(value) => {
            if (value === '__reject') setRow(row.request.id, { reject: true, selected: null, manualStatus: undefined, batchNote: undefined });
            else if (value === '__none') setRow(row.request.id, { reject: false, selected: null, manualStatus: undefined, batchNote: undefined });
            else if (value === '__planned_other') setRow(row.request.id, { reject: false, selected: null, manualStatus: 'planned_other', batchNote: undefined });
            else if (value === '__planned_today') setRow(row.request.id, { reject: false, selected: null, manualStatus: 'planned_today', batchNote: undefined });
            else {
              const [kind, ...rest] = value.split(':');
              setRow(row.request.id, {
                reject: false,
                manualStatus: undefined,
                batchNote: undefined,
                selected: { kind: kind as 'slot' | 'lesson', id: rest.join(':') },
              });
            }
          }}
        />
        {emptyReason && (
          <p className="text-[11px] text-amber-300/90 leading-snug">{emptyReason}</p>
        )}
      </div>
    );
  };

  return (
    <ModalShell onClose={confirming ? undefined : onClose} ariaLabel={t.bulk.title}>
      <div className="odak-modal-surface max-w-4xl">
        <div className="odak-modal-header">
          <div className="min-w-0">
            <h2 className="text-base font-bold text-white">
              {t.bulk.title} ({rows.length})
            </h2>
            <p className="text-xs text-neutral-400">{t.bulk.subtitle}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={confirming}
            className="p-1.5 rounded-lg text-neutral-400 hover:text-white hover:bg-white/10 disabled:opacity-40 cursor-pointer touch-manipulation"
            aria-label={t.common.close}
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="odak-modal-content space-y-4">
          {analyzing && (
            <div className="flex items-center justify-center gap-2 py-6 text-sm text-neutral-300">
              <Loader2 className="w-5 h-5 animate-spin" /> {t.bulk.analyzing}
            </div>
          )}

          {!analyzing && (
            <>
              {/* Desktop: wide review table */}
              <div className="overflow-x-auto rounded-xl border border-white/10 hidden md:block">
                <table className="w-full text-left text-xs min-w-[720px]">
                  <thead className="bg-white/5 text-neutral-400 uppercase text-[10px] tracking-wider">
                    <tr>
                      <th className="px-3 py-2">{t.bulk.colStudent}</th>
                      <th className="px-3 py-2">{t.bulk.colGroup}</th>
                      <th className="px-3 py-2">{t.bulk.colMissed}</th>
                      <th className="px-3 py-2">{t.bulk.colProposed}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/10">
                    {rows.map((row) => {
                      const resolved = resolvedGroupHint(row);
                      const missed = missedDisplay(row);
                      return (
                        <tr key={row.request.id}>
                          <td className="px-3 py-2">
                            <p className="font-bold text-white">{row.request.studentName}</p>
                            {row.request.studentPhone && (
                              <p className="text-neutral-400 text-[11px] font-mono">{row.request.studentPhone}</p>
                            )}
                            {row.request.studentEmail && (
                              <p className="text-neutral-400 text-[11px] truncate">{row.request.studentEmail}</p>
                            )}
                          </td>
                          <td className="px-3 py-2 text-neutral-300">
                            <span className="block">{rawSubmittedGroup(row.request) || '—'}</span>
                            {resolved && (
                              <span className="block text-[10px] text-emerald-300 mt-0.5">✓ {resolved}</span>
                            )}
                          </td>
                          <td className="px-3 py-2 text-neutral-300">
                            {missed.recognizedTitle && (
                              <span className="block font-semibold text-neutral-100">{missed.recognizedTitle}</span>
                            )}
                            {missed.literalLesson && (
                              <span
                                className={`block break-words ${
                                  missed.recognizedTitle
                                    ? 'text-[11px] text-neutral-300'
                                    : 'font-semibold text-neutral-100'
                                }`}
                                title={missed.rawLesson}
                              >
                                {missed.literalLesson}
                              </span>
                            )}
                            <span className="block text-[11px] text-neutral-400 font-mono">
                              {missed.rawDate || '—'}
                            </span>
                          </td>
                          <td className="px-3 py-2">{proposedSelect(row)}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {/* Mobile: one card per student (no horizontal scrolling) */}
              <div className="md:hidden space-y-3">
                {rows.map((row) => {
                  const resolved = resolvedGroupHint(row);
                  const missed = missedDisplay(row);
                  return (
                    <div key={row.request.id} className="rounded-xl border border-white/10 bg-white/5 p-3 space-y-2.5">
                      <div className="min-w-0 space-y-0.5">
                        <p className="font-bold text-white text-sm truncate">{row.request.studentName}</p>
                        <p className="text-neutral-400 text-[11px] truncate">
                          {rawSubmittedGroup(row.request) || '—'} · {row.request.level}
                        </p>
                        {row.request.studentPhone && (
                          <p className="text-neutral-400 text-[11px] font-mono truncate">{row.request.studentPhone}</p>
                        )}
                        {row.request.studentEmail && (
                          <p className="text-neutral-400 text-[11px] truncate">{row.request.studentEmail}</p>
                        )}
                        {resolved && (
                          <p className="text-[10px] text-emerald-300 font-semibold truncate">✓ {resolved}</p>
                        )}
                      </div>
                      <div className="text-xs">
                        {missed.recognizedTitle && (
                          <p className="font-semibold text-neutral-100">{missed.recognizedTitle}</p>
                        )}
                        {missed.literalLesson && (
                          <p
                            className={`break-words ${
                              missed.recognizedTitle
                                ? 'text-[11px] text-neutral-300'
                                : 'font-semibold text-neutral-100'
                            }`}
                            title={missed.rawLesson}
                          >
                            {missed.literalLesson}
                          </p>
                        )}
                        <p className="text-[11px] text-neutral-400 font-mono">
                          {missed.rawDate || '—'}
                        </p>
                      </div>
                      <div>
                        <label className="block text-[10px] font-bold uppercase tracking-wider text-neutral-400 mb-1">
                          {t.bulk.colProposed}
                        </label>
                        {proposedSelect(row)}
                      </div>
                    </div>
                  );
                })}
              </div>
            </>
          )}

        </div>

        {!analyzing && (
          <div className="odak-modal-footer space-y-2">
            {bulkError && (
              <p className="text-[11px] font-semibold text-red-200 bg-red-500/15 border border-red-500/30 rounded-lg px-2.5 py-1.5" role="alert">
                {bulkError}
              </p>
            )}
            {!bulkError && confirmableCount === 0 && (
              <p className="text-[11px] text-amber-300 text-center">
                {t.bulk.nothingEligible}
              </p>
            )}
            {failedAnalysisRows.length > 0 && (
              <button
                type="button"
                onClick={handleRetryFailed}
                disabled={confirming}
                className="w-full min-h-[40px] py-2 rounded-lg border border-amber-500/40 bg-amber-500/10 hover:bg-amber-500/20 disabled:opacity-50 text-amber-200 font-bold text-xs transition cursor-pointer flex items-center justify-center gap-1.5 touch-manipulation"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                {t.bulk.retryAnalysis} ({failedAnalysisRows.length})
              </button>
            )}
            <button
              type="button"
              onClick={() => void handleConfirm()}
              disabled={confirming || confirmableCount === 0}
              className="w-full min-h-[44px] py-2.5 rounded-lg bg-red-600 hover:bg-red-700 active:bg-red-800 disabled:opacity-50 disabled:cursor-not-allowed text-white font-bold text-xs transition cursor-pointer flex items-center justify-center gap-1.5 touch-manipulation select-none"
            >
              {confirming ? <Loader2 className="w-4 h-4 animate-spin" /> : <CheckCircle className="w-4 h-4" />}
              {confirming ? t.bulk.processing : t.bulk.confirm}
            </button>
          </div>
        )}
      </div>
    </ModalShell>
  );
};
