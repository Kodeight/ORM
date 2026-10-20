import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { X, Loader2, CheckCircle, Copy, Download } from 'lucide-react';
import { MakeUpRequest } from '../../types';
import { useLanguage } from '../../i18n/LanguageContext';
import { TreatmentClient, RecommendResponse } from '../../services/treatmentClient';
import { displayLessonTitle } from '../../services/planningManage';
import { useModalScrollLock } from '../../hooks/useModalScrollLock';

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
  /** No eligible session chosen: leave the request untouched (non traitée). */
  skipped?: boolean;
  error?: string;
  result?: { ok: boolean; message?: string };
}

const rowKey = (s: RowState['selected']) => (s ? `${s.kind}:${s.id}` : '');

/** Bounded-concurrency mapper (protects Gemini quota, avoids stampedes). */
async function mapBounded<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = new Array(Math.min(limit, items.length)).fill(null).map(async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return out;
}

/**
 * Real bulk-treatment workflow (Phase 5): each selected request is analyzed
 * independently with the same rules as individual treatment, reviewed in one
 * table, confirmed with per-request commits (partial failures preserved),
 * and exported as a contact list. Nothing is fabricated.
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

  // Single active modal: Escape closes, background stays locked (the
  // details modal suspends itself while bulk treatment is open). Shared lock
  // freezes the page behind and restores scroll position on close.
  useModalScrollLock(true);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [onClose]);

  useEffect(() => {
    let alive = true;
    (async () => {
      const analyzed = await mapBounded(requests, 3, async (r) => {
        try {
          const data = await TreatmentClient.recommend(r.id);
          return { r, data };
        } catch (err: any) {
          return { r, error: err.serverMessage || err.message };
        }
      });
      if (!alive) return;
      setRows(
        analyzed.map(({ r, data, error }: any) => {
          if (!data) return { request: r, phase: 'failed' as const, selected: null, reject: false, error };
          const firstSlot = data.candidates.find((c: any) => c.eligible);
          const firstLesson = (data.planningCandidates || []).find((c: any) => c.eligible);
          const selected = firstSlot
            ? { kind: 'slot' as const, id: firstSlot.slotId }
            : firstLesson
              ? { kind: 'lesson' as const, id: firstLesson.lessonId }
              : null;
          return {
            request: data.request,
            phase: 'ready' as const,
            data,
            selected,
            // Never auto-reject: without an eligible session the request
            // simply stays untreated (the administrator may still reject).
            reject: false,
          };
        })
      );
    })();
    return () => {
      alive = false;
    };
  }, []);

  const setRow = (id: string, patch: Partial<RowState>) =>
    setRows((prev) => prev.map((row) => (row.request.id === id ? { ...row, ...patch } : row)));

  const handleConfirm = async () => {
    if (confirming) return;
    setConfirming(true);
    setBulkError(null);
    try {
      // Only explicit choices reach the API. Rows without a session are left
      // untouched ("non traitée") instead of being automatically rejected.
      const confirmable = rows.filter((row) => row.phase === 'ready' && (row.reject || row.selected));
      const items = confirmable
        .map((row) => {
          const scheduled = !row.reject && row.selected;
          const slotCand = scheduled && row.selected!.kind === 'slot'
            ? row.data?.candidates.find((c) => c.slotId === row.selected!.id)
            : undefined;
          const lessonCand = scheduled && row.selected!.kind === 'lesson'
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
      setRows((prev) =>
        prev.map((row) => {
          const r = byId.get(row.request.id);
          if (!r) {
            // Explicitly left untreated: keep the record as-is.
            return row.phase === 'ready' && !row.result
              ? { ...row, skipped: true }
              : row;
          }
          return { ...row, result: { ok: r.ok, message: r.ok ? undefined : r.message || r.error } };
        })
      );
      onComplete(res.requests);
      setFinished(true);
    } catch (err: any) {
      setBulkError(err.serverMessage || t.bulk.confirmFailed);
    } finally {
      setConfirming(false);
    }
  };

  const okRows = rows.filter((r) => r.result?.ok);
  const failRows = rows.filter((r) => r.result && !r.result.ok);
  const skippedRows = rows.filter((r) => r.skipped);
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
        return [u.studentName, u.studentPhone || u.studentEmail || '', u.scheduledDate || '', u.level, 'scheduled'].map((v) => `"${String(v).replace(/"/g, '""')}"`).join(';');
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

  const proposedSelect = (row: RowState) => {
    if (row.phase === 'failed') return <span className="text-amber-300 text-[11px]">⚠ {row.error}</span>;
    if (!row.data) return null;
    return (
      <select
        value={row.reject ? '__reject' : row.selected ? rowKey(row.selected) : '__none'}
        onChange={(e) => {
          const v = e.target.value;
          if (v === '__reject') setRow(row.request.id, { reject: true, selected: null });
          else if (v === '__none') setRow(row.request.id, { reject: false, selected: null });
          else {
            const [kind, ...rest] = v.split(':');
            setRow(row.request.id, {
              reject: false,
              selected: { kind: kind as 'slot' | 'lesson', id: rest.join(':') },
            });
          }
        }}
        className="w-full text-xs p-2 rounded-lg border border-white/10 bg-black/60 text-neutral-100 cursor-pointer"
      >
        {row.data.candidates.filter((c) => c.eligible).map((c) => (
          <option key={`slot-${c.slotId}`} value={`slot:${c.slotId}`}>
            {c.date} {c.startTime} · {c.teacherName}{(c.matchesPreference || c.satisfiesAfter) ? ' ★' : ''}
          </option>
        ))}
        {(row.data.planningCandidates || []).filter((c) => c.eligible).map((c) => (
          <option key={`lesson-${c.lessonId}`} value={`lesson:${c.lessonId}`}>
            {c.date} {c.startTime} · {c.groupName} · {c.teacherName}{(c.matchesPreference || c.satisfiesAfter) ? ' ★' : ''}
          </option>
        ))}
        <option value="__none">{t.bulk.leaveUntreated}</option>
        <option value="__reject">{t.treatment.reject}</option>
      </select>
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
    if (!row.selected) return <span className="text-neutral-300 text-[11px] font-bold">{t.bulk.leaveUntreated}</span>;
    return <span className="text-emerald-300 text-[11px] font-bold">{t.bulk.ready}</span>;
  };

  const modalContent = (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-6 pt-[max(1rem,env(safe-area-inset-top))] pb-0 sm:pb-6 overflow-hidden"
      role="dialog"
      aria-modal="true"
    >
      <div className="fixed inset-0 odak-modal-overlay" onClick={onClose} />
      <div className="odak-modal-scroll relative w-full max-w-4xl max-h-[calc(100dvh-3.5rem)] sm:max-h-[82vh] overflow-y-auto overscroll-contain bg-[#0B0B0D] text-neutral-100 rounded-t-2xl sm:rounded-2xl rounded-b-none sm:rounded-b-2xl border-t sm:border border-white/10 shadow-2xl p-5 pb-[max(1.75rem,calc(env(safe-area-inset-bottom)+1rem))] sm:p-6 space-y-4">
        <div className="flex items-start justify-between pb-3 border-b border-white/10">
          <div>
            <h2 className="text-base font-bold text-white">
              {t.bulk.title} ({requests.length})
            </h2>
            <p className="text-xs text-neutral-400">{t.bulk.subtitle}</p>
          </div>
          <button onClick={onClose} className="p-1 rounded-lg text-neutral-400 hover:text-white hover:bg-white/10 cursor-pointer" aria-label={t.common.close}>
            <X className="w-5 h-5" />
          </button>
        </div>

        {analyzing && (
          <div className="flex items-center justify-center gap-2 py-6 text-sm text-neutral-300">
            <Loader2 className="w-5 h-5 animate-spin" /> {t.bulk.analyzing}
          </div>
        )}

        {!analyzing && !finished && (
          <>
            {/* Desktop: unchanged wide table */}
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
                  {rows.map((row) => (
                    <tr key={row.request.id}>
                      <td className="px-3 py-2">
                        <p className="font-bold text-white">{row.request.studentName}</p>
                        <p className="text-neutral-400 text-[11px]">{row.request.studentPhone || row.request.studentEmail}</p>
                      </td>
                      <td className="px-3 py-2 text-neutral-300">{row.request.regularGroupId || '—'}</td>
                      <td className="px-3 py-2 text-neutral-300">
                        <span className="block font-semibold text-neutral-100">{missedLabel(row)}</span>
                        <span className="block text-[11px] text-neutral-400 font-mono">{row.request.missedDate}</span>
                      </td>
                      <td className="px-3 py-2">{proposedSelect(row)}</td>
                      <td className="px-3 py-2">{statusBadge(row)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* Mobile: one card per student (no horizontal scrolling) */}
            <div className="md:hidden space-y-3">
              {rows.map((row) => (
                <div key={row.request.id} className="rounded-xl border border-white/10 bg-white/5 p-3 space-y-2.5">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="font-bold text-white text-sm truncate">{row.request.studentName}</p>
                      <p className="text-neutral-400 text-[11px] truncate">
                        {row.request.regularGroupId || '—'} · {row.request.level}
                        {row.request.studentPhone || row.request.studentEmail
                          ? ` · ${row.request.studentPhone || row.request.studentEmail}`
                          : ''}
                      </p>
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
              ))}
            </div>

            {bulkError && (
              <p className="text-[11px] font-semibold text-red-200 bg-red-500/15 border border-red-500/30 rounded-lg px-2.5 py-1.5">{bulkError}</p>
            )}

            <button
              onClick={handleConfirm}
              disabled={confirming}
              className="w-full py-2.5 rounded-lg bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white font-bold text-xs transition cursor-pointer flex items-center justify-center gap-1.5"
            >
              {confirming ? <Loader2 className="w-4 h-4 animate-spin" /> : <CheckCircle className="w-4 h-4" />}
              {t.bulk.confirm}
            </button>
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
                  <button onClick={copyContacts} className="flex-1 py-2 rounded-lg border border-white/10 bg-white/5 hover:bg-white/10 text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer">
                    <Copy className="w-3.5 h-3.5" /> {copied ? t.common.copied : t.common.copy}
                  </button>
                  <button onClick={downloadCsv} className="flex-1 py-2 rounded-lg border border-white/10 bg-white/5 hover:bg-white/10 text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer">
                    <Download className="w-3.5 h-3.5" /> CSV
                  </button>
                </div>
              </div>
            )}
            <button onClick={onClose} className="w-full py-2 rounded-lg bg-white/10 hover:bg-white/15 text-xs font-bold cursor-pointer">
              {t.common.close}
            </button>
          </div>
        )}
      </div>
    </div>
  );

  if (typeof document !== 'undefined') {
    return createPortal(modalContent, document.body);
  }
  return modalContent;
};
