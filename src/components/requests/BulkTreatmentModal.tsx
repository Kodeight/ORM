import React, { useEffect, useRef, useState } from 'react';
import { X, Loader2, CheckCircle, Copy, Download, RotateCcw } from 'lucide-react';
import { MakeUpRequest } from '../../types';
import { useLanguage } from '../../i18n/LanguageContext';
import { TreatmentClient, RecommendResponse } from '../../services/treatmentClient';
import { displayLessonTitle, formatGroupWithLevel, isSameStudent } from '../../services/planningManage';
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
  /** No eligible session chosen: leave the request untouched (non traitée). */
  skipped?: boolean;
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
export const BulkTreatmentModal: React.FC<BulkTreatmentModalProps> = ({ requests, onClose, onComplete }) => {
  const { t } = useLanguage();
  const [rows, setRows] = useState<RowState[]>(() =>
    requests.map((r) => ({ request: r, phase: 'pending', selected: null, reject: false }))
  );
  const [confirming, setConfirming] = useState(false);
  const [bulkError, setBulkError] = useState<string | null>(null);
  const [finished, setFinished] = useState(false);
  const [copied, setCopied] = useState(false);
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
        // Track virtual remaining capacity and per-student assignments across the batch
        // so two requests in the same bulk batch never double-book a student or exceed limits.
        const slotRemaining = new Map<string, number>();
        const lessonRemaining = new Map<string, number>();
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
              if (typeof c.remainingCapacity === 'number' && !slotRemaining.has(c.slotId)) {
                slotRemaining.set(c.slotId, c.remainingCapacity);
              }
              if (slotRemaining.has(c.slotId)) {
                slotRemaining.set(c.slotId, slotRemaining.get(c.slotId)! - 1);
              }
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
              if (c.capacityVerified && typeof c.remainingCapacity === 'number' && !lessonRemaining.has(c.lessonId)) {
                lessonRemaining.set(c.lessonId, c.remainingCapacity);
              }
              if (lessonRemaining.has(c.lessonId)) {
                lessonRemaining.set(c.lessonId, lessonRemaining.get(c.lessonId)! - 1);
              }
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
          const eligibleSlots = data.candidates.filter((c) => c.eligible && !isSameDayCand(c));
          const eligibleLessons = (data.planningCandidates || []).filter((c) => c.eligible && !isSameDayCand(c));

          for (const c of eligibleSlots) {
            if (typeof c.remainingCapacity === 'number' && !slotRemaining.has(c.slotId)) {
              slotRemaining.set(c.slotId, c.remainingCapacity);
            }
          }
          for (const c of eligibleLessons) {
            if (c.capacityVerified && typeof c.remainingCapacity === 'number' && !lessonRemaining.has(c.lessonId)) {
              lessonRemaining.set(c.lessonId, c.remainingCapacity);
            }
          }

          let selected: RowState['selected'] = null;
          let batchNote: string | undefined;
          let sawStudentConflict = false;
          let sawCapacityExhausted = false;

          const pool: Array<{ kind: 'slot' | 'lesson'; id: string; date: string; startTime: string; endTime: string }> = [
            ...eligibleSlots.map((c) => ({
              kind: 'slot' as const,
              id: c.slotId,
              date: (c.date || '').slice(0, 10),
              startTime: c.startTime || '',
              endTime: c.endTime || '',
            })),
            ...eligibleLessons.map((c) => ({
              kind: 'lesson' as const,
              id: c.lessonId,
              date: (c.date || '').slice(0, 10),
              startTime: c.startTime || '',
              endTime: c.endTime || '',
            })),
          ];

          for (const cand of pool) {
            const rem = cand.kind === 'slot' ? slotRemaining.get(cand.id) : lessonRemaining.get(cand.id);
            if (typeof rem === 'number' && rem <= 0) {
              sawCapacityExhausted = true;
              continue;
            }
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
            if (cand.kind === 'slot' && slotRemaining.has(cand.id)) {
              slotRemaining.set(cand.id, slotRemaining.get(cand.id)! - 1);
            } else if (cand.kind === 'lesson' && lessonRemaining.has(cand.id)) {
              lessonRemaining.set(cand.id, lessonRemaining.get(cand.id)! - 1);
            }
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

          if (!selected && pool.length > 0) {
            if (sawStudentConflict) batchNote = t.bulk.reasonBatchStudentConflict;
            else if (sawCapacityExhausted) batchNote = t.bulk.reasonBatchCapacity;
          }

          return {
            request: data.request,
            phase: 'ready' as const,
            data,
            selected,
            // Never auto-reject: without an eligible session the request
            // simply stays untreated (the administrator may still reject).
            reject: false,
            manualStatus: undefined,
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
    setRows((prev) => prev.map((row) => (row.request.id === id ? { ...row, ...patch } : row)));
  };

  const handleConfirm = async () => {
    if (confirmingRef.current || confirming || finished) return;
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
      const byId = new Map(res.results.map((r) => [r.requestId, r]));
      const updatedById = new Map((res.requests || []).map((u) => [u.id, u]));
      setRows((prev) =>
        prev.map((row) => {
          const updatedReq = updatedById.get(row.request.id) || row.request;
          const r = byId.get(row.request.id);
          if (!r) {
            // Explicitly left untreated: keep the record as-is.
            return row.phase === 'ready' && !row.result
              ? { ...row, request: updatedReq, skipped: true }
              : { ...row, request: updatedReq };
          }
          return {
            ...row,
            request: updatedReq,
            result: { ok: r.ok, message: r.ok ? undefined : r.message || r.error },
          };
        })
      );
      onComplete(res.requests);
      setFinished(true);
    } catch (err: any) {
      setBulkError(friendlyError(err?.code, err?.serverMessage, t.bulk.confirmFailed));
    } finally {
      confirmingRef.current = false;
      setConfirming(false);
    }
  };

  const okRows = rows.filter((r) => r.result?.ok);
  const failRows = rows.filter((r) => r.result && !r.result.ok);
  const skippedRows = rows.filter((r) => r.skipped);
  const failedAnalysisRows = rows.filter((r) => r.phase === 'failed');
  const confirmableCount = rows.filter(
    (row) =>
      (row.phase === 'ready' && (row.reject || row.selected)) ||
      (row.phase === 'ready' && Boolean(row.manualStatus))
  ).length;
  const analyzing = rows.some((r) => r.phase === 'pending');

  const contactText = okRows
    .map((r) => {
      const updated = r.request;
      return [updated.studentName, updated.studentPhone || updated.studentEmail || '', updated.scheduledDate || '', updated.level].filter(Boolean).join(' · ');
    })
    .join('\n');

  const copyContacts = async () => {
    try {
      await navigator.clipboard.writeText(contactText);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      /* clipboard unavailable */
    }
  };

  const downloadCsv = () => {
    const header = 'student;contact;date;level;status\n';
    const body = okRows
      .map((r) => {
        const u = r.request;
        const statusVal =
          u.sourceStatus === 'rejected' || u.status === 'CANCELLED'
            ? 'rejected'
            : u.sourceStatus === 'planned_today'
              ? 'planned_today'
              : u.sourceStatus === 'planned_other_day'
                ? 'planned_other_day'
                : 'scheduled';
        return [u.studentName, u.studentPhone || u.studentEmail || '', u.scheduledDate || '', u.level, statusVal]
          .map((v) => `"${String(v).replace(/"/g, '""')}"`)
          .join(';');
      })
      .join('\n');
    const blob = new Blob([header + body], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'bulk-treatment-contacts.csv';
    a.click();
    URL.revokeObjectURL(url);
  };

  // Essential per-student details shared by the desktop table and the mobile
  // cards — identical data, no clipped columns, no horizontal scrolling.
  const missedLabel = (row: RowState) => {
    if (row.data?.missedLesson?.found) {
      const base =
        `${row.data.missedLesson.lessonTitle || ''}` +
        (typeof row.data.missedLesson.lessonNumber === 'number' && row.data.missedLesson.lessonNumber > 0
          ? ` (#${row.data.missedLesson.lessonNumber})`
          : '');
      return base || displayLessonTitle(row.request.missedLessonTitle, row.request.missedDate);
    }
    return displayLessonTitle(row.request.missedLessonTitle, row.request.missedDate);
  };

  const resolvedGroupHint = (row: RowState): string | null => {
    const state = row.data?.groupMatch?.state;
    const cand = row.data?.groupMatch?.candidates?.[0];
    if ((state === 'exact' || state === 'normalized') && cand) {
      const formattedCand = formatGroupWithLevel(cand, row.request.level);
      const raw = formatGroupWithLevel(row.request.submittedGroup || row.request.regularGroupId || '', row.request.level);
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
    row.data.candidates
      .filter((c) => c.eligible && !isSameDayCand(c))
      .forEach((c) => {
        options.push({
          value: `slot:${c.slotId}`,
          label: `${c.date} ${c.startTime} · ${c.teacherName}${c.matchesPreference || c.satisfiesAfter ? ' ★' : ''}`,
        });
      });
    (row.data.planningCandidates || [])
      .filter((c) => c.eligible && !isSameDayCand(c))
      .forEach((c) => {
        const dispGroup = formatGroupWithLevel(c.groupName, c.level || row.request.level);
        options.push({
          value: `lesson:${c.lessonId}`,
          label: `${c.date} ${c.startTime} · ${dispGroup} · ${c.teacherName}${c.matchesPreference || c.satisfiesAfter ? ' ★' : ''}`,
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

  const statusBadge = (row: RowState) => {
    if (row.phase === 'failed') return <span className="text-amber-300 text-[11px] font-bold">{t.bulk.needsManual}</span>;
    if (row.result) {
      return row.result.ok
        ? <span className="text-emerald-300 text-[11px] font-bold">{t.bulk.succeeded}</span>
        : <span className="text-red-300 text-[11px] font-bold">{t.bulk.failed}</span>;
    }
    if (row.reject) return <span className="text-red-300 text-[11px] font-bold">{t.bulk.willReject}</span>;
    if (row.manualStatus === 'planned_other') return <span className="text-amber-300 text-[11px] font-bold">{t.bulk.planOtherDay}</span>;
    if (row.manualStatus === 'planned_today') return <span className="text-emerald-300 text-[11px] font-bold">{t.bulk.planSameDay}</span>;
    if (!row.selected) return <span className="text-neutral-300 text-[11px] font-bold">{t.bulk.leaveUntreated}</span>;
    return <span className="text-emerald-300 text-[11px] font-bold">{t.bulk.ready}</span>;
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

          {!analyzing && !finished && (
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
                      <th className="px-3 py-2">{t.bulk.colStatus}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/10">
                    {rows.map((row) => {
                      const resolved = resolvedGroupHint(row);
                      return (
                        <tr key={row.request.id}>
                          <td className="px-3 py-2">
                            <p className="font-bold text-white">{row.request.studentName}</p>
                            <p className="text-neutral-400 text-[11px]">{row.request.studentPhone || row.request.studentEmail}</p>
                          </td>
                          <td className="px-3 py-2 text-neutral-300">
                            <span className="block">{row.request.regularGroupId ? formatGroupWithLevel(row.request.regularGroupId, row.request.level) : '—'}</span>
                            {resolved && (
                              <span className="block text-[10px] text-emerald-300 mt-0.5">✓ {resolved}</span>
                            )}
                          </td>
                          <td className="px-3 py-2 text-neutral-300">
                            <span className="block font-semibold text-neutral-100">{missedLabel(row)}</span>
                            <span className="block text-[11px] text-neutral-400 font-mono">{row.request.missedDate}</span>
                          </td>
                          <td className="px-3 py-2">{proposedSelect(row)}</td>
                          <td className="px-3 py-2">{statusBadge(row)}</td>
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
                  return (
                    <div key={row.request.id} className="rounded-xl border border-white/10 bg-white/5 p-3 space-y-2.5">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <p className="font-bold text-white text-sm truncate">{row.request.studentName}</p>
                          <p className="text-neutral-400 text-[11px] truncate">
                            {row.request.regularGroupId ? formatGroupWithLevel(row.request.regularGroupId, row.request.level) : '—'} · {row.request.level}
                            {row.request.studentPhone || row.request.studentEmail
                              ? ` · ${row.request.studentPhone || row.request.studentEmail}`
                              : ''}
                          </p>
                          {resolved && (
                            <p className="text-[10px] text-emerald-300 font-semibold truncate">✓ {resolved}</p>
                          )}
                        </div>
                        <div className="shrink-0">{statusBadge(row)}</div>
                      </div>
                      <div className="text-xs">
                        <p className="font-semibold text-neutral-100">{missedLabel(row)}</p>
                        <p className="text-[11px] text-neutral-400 font-mono">{row.request.missedDate}</p>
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

          {finished && (
            <div className="space-y-3">
              <div className="grid grid-cols-3 gap-2 text-center text-xs font-bold">
                <div className="p-3 rounded-xl border border-emerald-500/30 bg-emerald-500/10 text-emerald-200">
                  {t.bulk.succeeded}: {okRows.length}
                </div>
                <div className="p-3 rounded-xl border border-neutral-500/30 bg-neutral-500/10 text-neutral-200">
                  {t.bulk.skipped}: {skippedRows.length}
                </div>
                <div className="p-3 rounded-xl border border-amber-500/30 bg-amber-500/10 text-amber-200">
                  {t.bulk.failed}: {failRows.length}
                </div>
              </div>
              {failRows.length > 0 && (
                <div className="text-xs text-amber-200 space-y-1">
                  {failRows.map((r) => (
                    <p key={r.request.id}>⚠ {r.request.studentName} — {r.result?.message}</p>
                  ))}
                </div>
              )}
              {okRows.length > 0 && (
                <div className="space-y-2">
                  <h3 className="text-xs font-bold text-neutral-100">{t.bulk.contactList}</h3>
                  <textarea readOnly value={contactText} rows={Math.min(8, okRows.length + 1)} className="w-full text-xs p-2 rounded-lg border border-white/10 bg-black/60 text-neutral-100 font-mono" />
                  <div className="flex gap-2">
                    <button type="button" onClick={copyContacts} className="flex-1 py-2 rounded-lg border border-white/10 bg-white/5 hover:bg-white/10 text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer touch-manipulation">
                      <Copy className="w-3.5 h-3.5" /> {copied ? t.common.copied : t.common.copy}
                    </button>
                    <button type="button" onClick={downloadCsv} className="flex-1 py-2 rounded-lg border border-white/10 bg-white/5 hover:bg-white/10 text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer touch-manipulation">
                      <Download className="w-3.5 h-3.5" /> CSV
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {!analyzing && (
          <div className="odak-modal-footer space-y-2">
            {finished ? (
              <button
                type="button"
                onClick={onClose}
                className="w-full min-h-[44px] py-2.5 rounded-lg bg-white/10 hover:bg-white/15 text-xs font-bold cursor-pointer touch-manipulation"
              >
                {t.common.close}
              </button>
            ) : (
              <>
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
              </>
            )}
          </div>
        )}
      </div>
    </ModalShell>
  );
};
