import React, { useEffect, useState } from 'react';
import { X, CheckCircle, AlertTriangle, Loader2, ClipboardList, Copy } from 'lucide-react';
import { AITreatmentDiagnostics, MakeUpRequest, MakeUpSlot } from '../../types';
import { useLanguage } from '../../i18n/LanguageContext';
import { TreatmentClient, RecommendResponse } from '../../services/treatmentClient';
import {
  displayLessonTitle,
  formatGroupWithLevel,
  rawSubmittedDate,
  rawSubmittedGroup,
  rawSubmittedLesson,
} from '../../services/planningManage';
import { ModalShell } from '../layout/ModalShell';

interface TreatmentWorkflowModalProps {
  request: MakeUpRequest;
  onClose: () => void;
  onTreated: (updated: MakeUpRequest, freshSlots?: MakeUpSlot[], opts?: { keepOpen?: boolean }) => void;
}

/**
 * Real individual-treatment workflow (Phase 3):
 * 1. loads the original submission + group verbatim, 2. server resolves the
 * session + Planning candidates, 3. Gemini can read & treat the request
 * directly against validated candidates, 4. candidates are validated + ranked
 * with student-preference priority, 5. admin reviews and confirms, 6. decision persists idempotently.
 */
export const TreatmentWorkflowModal: React.FC<TreatmentWorkflowModalProps> = ({
  request,
  onClose,
  onTreated,
}) => {
  const { language, t } = useLanguage();
  const [data, setData] = useState<RecommendResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<{ kind: 'slot' | 'lesson'; id: string } | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [done, setDone] = useState<MakeUpRequest | null>(null);
  const [copied, setCopied] = useState(false);
  const [treatingAi, setTreatingAi] = useState(false);
  const [aiTreatmentReason, setAiTreatmentReason] = useState<string | null>(null);
  const [aiSelectedLabel, setAiSelectedLabel] = useState<string | null>(null);
  const [aiTreatDiagnostics, setAiTreatDiagnostics] = useState<AITreatmentDiagnostics | null>(null);
  const [suggesting, setSuggesting] = useState(false);
  const [aiMsg, setAiMsg] = useState<string | null>(null);

  // Load the recommendation once; ModalShell owns Escape, focus and the
  // shared background scroll lock (the details modal suspends itself while
  // this workflow is open).
  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    TreatmentClient.recommend(request.id)
      .then((res) => {
        if (!alive) return;
        setData(res);
        const missedIso = (res.missedLesson?.date || res.request.missedDate || '').slice(0, 10);
        const isSameDayCand = (c: { date?: string; isSameDay?: boolean }) =>
          Boolean(c.isSameDay || (missedIso && /^\d{4}-\d{2}-\d{2}$/.test(missedIso) && (c.date || '').slice(0, 10) === missedIso));
        const eligibleSlots = res.candidates.filter((c) => c.eligible && !c.hasGroupConflict && !isSameDayCand(c));
        const eligibleLessons = (res.planningCandidates || [])
          .filter((c) => c.eligible && !c.hasGroupConflict && !isSameDayCand(c))
          .sort((a, b) => Number(Boolean(a.conflictUnverified)) - Number(Boolean(b.conflictUnverified)));
        if (eligibleSlots[0]) setSelected({ kind: 'slot', id: eligibleSlots[0].slotId });
        else if (eligibleLessons[0]) setSelected({ kind: 'lesson', id: eligibleLessons[0].lessonId });
        else setSelected(null);
        if (res.alreadyTreated) setDone(res.request);
      })
      .catch((err: any) => {
        if (!alive) return;
        setError(err.serverMessage || t.treatment.loadFailed);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [request.id]);

  const handleConfirm = async (decision: 'scheduled' | 'rejected') => {
    if (confirming) return;
    if (decision === 'scheduled' && !selected) {
      setConfirmError(t.treatment.chooseSlotFirst);
      return;
    }
    setConfirming(true);
    setConfirmError(null);
    try {
      const slotCand = selected?.kind === 'slot' ? data?.candidates.find((c) => c.slotId === selected.id) : undefined;
      const lessonCand = selected?.kind === 'lesson' ? data?.planningCandidates?.find((c) => c.lessonId === selected.id) : undefined;
      const res = await TreatmentClient.confirm(
        request.id,
        decision,
        decision === 'scheduled' && selected?.kind === 'slot' ? selected.id : undefined,
        decision === 'scheduled' ? slotCand?.date || lessonCand?.date : undefined,
        decision === 'scheduled' && selected?.kind === 'lesson' ? selected.id : undefined
      );
      setDone(res.request);
      onTreated(res.request);
    } catch (err: any) {
      setConfirmError(err.serverMessage || t.treatment.confirmFailed);
    } finally {
      setConfirming(false);
    }
  };

  // Direct AI treatment: treats 1..N missed lessons automatically and preserves partial progress on failures.
  const handleTreatWithAI = async () => {
    if (treatingAi || confirming || done) return;
    setTreatingAi(true);
    setAiMsg(null);
    setConfirmError(null);
    try {
      const { AIClient } = await import('../../services/aiClient');
      const res = await AIClient.treatRequest(request.id, language);
      setAiTreatDiagnostics(res.diagnostics || res.request?.aiTreatmentState?.diagnostics || null);
      if (res.request) {
        setData((prev) =>
          prev
            ? {
                ...prev,
                request: res.request!,
                aiAnalysis: res.analysis || prev.aiAnalysis,
                aiUnavailable: undefined,
                alreadyTreated: Boolean(res.treated || res.alreadyTreated),
              }
            : prev
        );
        onTreated(res.request, res.slots, { keepOpen: true });
      }
      if (res.treated && res.request) {
        setAiTreatmentReason(res.reason);
        setAiSelectedLabel(
          res.confirmedLessons && res.confirmedLessons.length > 0
            ? res.confirmedLessons
                .map((c) => `${c.missedDate}: ${c.dayName} ${c.date} ${c.startTime} (${c.groupName})`)
                .join(' · ')
            : res.selectedCandidate?.label || null
        );
        setDone(res.request);
      } else {
        setAiMsg(res.reason || t.treatment.aiNeedsReviewBanner);
      }
    } catch (err: any) {
      setAiMsg(err.serverMessage || t.treatment.aiUnavailable);
    } finally {
      setTreatingAi(false);
    }
  };

  const handleSuggestGroup = async () => {
    if (suggesting) return;
    setSuggesting(true);
    setAiMsg(null);
    try {
      const { AIClient } = await import('../../services/aiClient');
      const res = await AIClient.suggestGroupMatch(request.id);
      if (res.request) {
        onTreated(res.request, undefined, { keepOpen: true });
        setData((prev) => (prev ? { ...prev, request: res.request! } : prev));
      }
      if (!res.suggestion) setAiMsg(res.detail || t.requests.matchLowConfidence);
    } catch (err: any) {
      setAiMsg(err.serverMessage || t.requests.matchUnavailable);
    } finally {
      setSuggesting(false);
    }
  };

  // No eligible session right now: keep the request NON TRAITÉE (never
  // auto-reject it). It stays in the treatment queue for a later retry;
  // only an explicit status change can reject it.
  const handleMarkImpossible = () => {
    if (confirming) return;
    const updated: MakeUpRequest = {
      ...request,
      status: 'NEW',
      auditLog: [
        {
          id: `aud-${Date.now().toString(36)}`,
          timestamp: new Date().toLocaleString(),
          action: 'TREATMENT_IMPOSSIBLE',
          performedBy: 'coordinateur',
          details: `Aucune séance éligible — marqué impossible à traiter pour l’instant.${data?.noSessionExplanation?.length ? ` Contraintes : ${data.noSessionExplanation.join(' ; ')}` : ''}`.slice(0, 500),
        },
        ...request.auditLog,
      ],
    };
    setDone(updated);
    onTreated(updated);
  };

  const contactLine = (r: MakeUpRequest) => {
    const bits = [r.studentName, r.studentPhone || r.studentEmail || '', r.scheduledDate || '', r.level].filter(Boolean);
    return bits.join(' · ');
  };

  const copyContact = async () => {
    if (!done) return;
    try {
      await navigator.clipboard.writeText(contactLine(done));
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      /* clipboard unavailable */
    }
  };

  return (
    <ModalShell onClose={onClose} ariaLabel={t.treatment.title}>
      <div className="odak-modal-surface max-w-2xl">
        <div className="odak-modal-header">
          <div className="min-w-0">
            <h2 className="text-base font-bold text-white">{t.treatment.title}</h2>
            <p className="text-xs text-neutral-400">
              {request.studentName} · {request.level} · {displayLessonTitle(request.missedLessonTitle, request.missedDate) || request.missedDate}
            </p>
          </div>
          <button onClick={onClose} className="p-1 rounded-lg text-neutral-400 hover:text-white hover:bg-white/10 cursor-pointer" aria-label={t.common.close}>
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="odak-modal-content space-y-4">

        {/* Original submission — verbatim, never rewritten */}
        <div className="bg-white/5 rounded-lg p-3 text-xs space-y-1.5 border border-white/10">
          <div className="flex justify-between gap-3">
            <span className="text-neutral-400">{t.requests.submittedGroup}</span>
            <span className="font-semibold text-neutral-100 text-right">
              {rawSubmittedGroup(request) || t.requests.groupMissing}
            </span>
          </div>
          <div className="flex justify-between gap-3">
            <span className="text-neutral-400">{t.treatment.missedLesson}</span>
            <span className="font-semibold text-neutral-100 text-right">
              {rawSubmittedLesson(request) || '—'}
            </span>
          </div>
          {rawSubmittedDate(request) && (
            <div className="flex justify-between gap-3">
              <span className="text-neutral-400">{t.requests.submittedMissedDate}</span>
              <span className="font-semibold text-neutral-100 text-right">
                {rawSubmittedDate(request)}
              </span>
            </div>
          )}
          {(request.scheduledDate || request.confirmedLesson?.date || request.confirmedLessons?.[0]?.date) && (
            <div className="flex justify-between gap-3">
              <span className="text-neutral-400">{t.requests.plannedDateShort}</span>
              <span className="font-semibold font-mono text-emerald-300 text-right">
                {request.scheduledDate || request.confirmedLesson?.date || request.confirmedLessons?.[0]?.date}
              </span>
            </div>
          )}
          {request.reason && (
            <div className="flex justify-between gap-3">
              <span className="text-neutral-400">{t.requests.absenceReason}</span>
              <span className="italic text-neutral-300 text-right">{request.reason}</span>
            </div>
          )}
        </div>

        {/* Resolved group + missed lesson + regular schedule (real Planning data) */}
        {data && !loading && (
          <div className="bg-white/5 rounded-lg p-3 text-xs space-y-1.5 border border-white/10">
            <div className="flex justify-between gap-3">
              <span className="text-neutral-400">{t.treatment.resolvedGroup}</span>
              <span className="font-semibold text-neutral-100 text-right">
                {data.groupMatch && data.groupMatch.candidates.length > 0
                  ? data.groupMatch.candidates.map((g) => formatGroupWithLevel(g, request.level)).join(', ')
                  : t.treatment.groupUnresolved}
              </span>
            </div>
            {data.missedLesson?.lessons && data.missedLesson.lessons.length > 1 ? (
              <div className="space-y-1">
                <span className="text-neutral-400">{t.treatment.resolvedLesson} ({data.missedLesson.lessons.length} dates)</span>
                <div className="space-y-1 mt-1">
                  {data.missedLesson.lessons.map((ls, idx) => (
                    <div key={idx} className="text-xs bg-white/5 rounded p-2 border border-white/10 flex justify-between gap-2">
                      <span className="font-mono text-neutral-300">{ls.date} ({ls.dayName})</span>
                      <span className="font-semibold text-neutral-100 text-right">{ls.lessonTitle || 'Leçon'} · {ls.groupName}</span>
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              <div className="flex justify-between gap-3">
                <span className="text-neutral-400">{t.treatment.resolvedLesson}</span>
                <span className="font-semibold text-neutral-100 text-right">
                  {data.missedLesson?.found
                    ? `${data.missedLesson.dayName || ''} ${data.missedLesson.date || ''} ${data.missedLesson.startTime || ''}${data.missedLesson.teacherName ? ` · ${data.missedLesson.teacherName}` : ''}${data.missedLesson.lessonTitle ? ` · ${data.missedLesson.lessonTitle}` : ''}`.trim()
                    : data.missedLesson?.invalidDate
                      ? `Date invalide dans le calendrier (${request.missedDateRaw || request.missedDate})`
                      : t.treatment.lessonNotFound}
                </span>
              </div>
            )}
            {data.missedLesson && !data.missedLesson.found && data.missedLesson.searchedDates && data.missedLesson.searchedDates.length > 0 && (
              <p className="text-[11px] text-neutral-400">
                {t.treatment.searchedDates} {data.missedLesson.searchedDates.join(', ')}
              </p>
            )}
            <div className="flex justify-between gap-3">
              <span className="text-neutral-400">{t.requests.regularSchedule}</span>
              <span className="font-semibold text-neutral-100 text-right">
                {data.regularSchedule?.value || t.treatment.scheduleUnknown}
                {data.regularSchedule?.source === 'planning' && (
                  <span className="text-neutral-400 font-medium"> ({t.treatment.fromPlanning})</span>
                )}
              </span>
            </div>
          </div>
        )}

        {loading && (
          <div className="flex items-center justify-center gap-2 py-8 text-sm text-neutral-300">
            <Loader2 className="w-5 h-5 animate-spin" /> {t.treatment.analyzing}
          </div>
        )}

        {error && !loading && (
          <div className="p-3 rounded-lg bg-red-500/15 border border-red-500/30 text-red-200 text-xs font-semibold flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0" /> {error}
            <button onClick={onClose} className="ml-auto underline cursor-pointer">{t.common.close}</button>
          </div>
        )}

        {!loading && data && !done && (
          <>
            {data.alreadyTreated && (
              <p className="text-xs text-emerald-300 font-bold">{t.treatment.alreadyTreated}</p>
            )}
            {/* AI interpretation — advisory, honest about unavailability */}
            {data.aiAnalysis && (
              <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-neutral-200 space-y-1">
                <p className="font-bold text-amber-300 flex items-center gap-1.5">
                  <ClipboardList className="w-3.5 h-3.5" /> {t.treatment.aiInterpretation}
                </p>
                <p className="leading-relaxed">{data.aiAnalysis.summary}</p>
              </div>
            )}
            {data.aiUnavailable && data.aiUnavailable !== 'AI_NOT_REQUESTED' && (
              <p className="text-[11px] text-amber-300 bg-amber-500/10 border border-amber-500/30 rounded-lg px-2.5 py-1.5">
                {t.treatment.aiUnavailable} ({data.aiUnavailable})
              </p>
            )}
            {data.request.confirmedLessons && data.request.confirmedLessons.length > 0 && (
              <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs space-y-2">
                <p className="font-bold text-emerald-200 flex items-center gap-1.5">
                  <CheckCircle className="w-3.5 h-3.5 shrink-0" />
                  {t.treatment.assignedSessionsLabel} ({data.request.confirmedLessons.length})
                </p>
                <div className="space-y-1.5">
                  {data.request.confirmedLessons.map((cl, idx) => {
                    const groupBadge = formatGroupWithLevel(cl.groupName, request.level);
                    return (
                      <div key={idx} className="rounded-lg bg-black/40 border border-emerald-500/25 p-2 text-[11px] space-y-1">
                        <p className="text-neutral-400">
                          <span className="font-mono text-neutral-300">{cl.missedDate}</span>
                          {cl.missedLessonTitle ? ` · ${cl.missedLessonTitle}` : ''}
                        </p>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="inline-flex items-center px-2 py-0.5 rounded bg-emerald-500/20 border border-emerald-500/35 text-emerald-200 font-bold font-mono">
                            {cl.dayName} {cl.date}
                          </span>
                          <span className="font-semibold text-white tabular-nums">
                            {cl.startTime}–{cl.endTime}
                          </span>
                          {groupBadge && (
                            <span className="inline-flex items-center px-1.5 py-0.5 rounded bg-white/15 border border-white/20 text-white font-bold text-[10px] tracking-wide">
                              {groupBadge}
                            </span>
                          )}
                          {cl.teacherName && (
                            <span className="text-neutral-300">· {cl.teacherName}</span>
                          )}
                          {cl.lessonTitle && (
                            <span className="text-neutral-400">· {cl.lessonTitle}</span>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
            {data.request.unresolvedLessons && data.request.unresolvedLessons.length > 0 && (
              <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs space-y-1.5">
                <p className="font-bold text-amber-200">
                  {t.treatment.unresolvedReasonsLabel} ({data.request.unresolvedLessons.length})
                </p>
                {data.request.unresolvedLessons.map((ul, idx) => (
                  <p key={idx} className="text-amber-100/90">
                    <span className="font-mono">{ul.missedDate || ul.missedDateRaw || `#${ul.missedIndex + 1}`}</span> : {ul.reason}
                  </p>
                ))}
              </div>
            )}
            {!data.alreadyTreated && (
              <div className="flex flex-wrap gap-2">
                <button
                  onClick={handleTreatWithAI}
                  disabled={treatingAi || confirming}
                  className="flex-1 min-w-[140px] py-2 px-3 rounded-lg border border-amber-500/30 bg-amber-500/15 hover:bg-amber-500/25 disabled:opacity-50 text-white text-xs font-bold transition cursor-pointer flex items-center justify-center gap-1.5"
                >
                  {treatingAi ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-300 shrink-0" />
                  ) : (
                    <ClipboardList className="w-3.5 h-3.5 text-amber-300 shrink-0" />
                  )}
                  {treatingAi
                    ? t.treatment.treatingWithAi
                    : data.request.aiTreatmentState?.status === 'PARTIALLY_TREATED' || data.request.aiTreatmentState?.status === 'FAILED'
                      ? t.treatment.retryWithAi
                      : t.treatment.treatWithAi}
                </button>
                {data.groupMatch && (data.groupMatch.state === 'ambiguous' || data.groupMatch.state === 'unmatched') && (
                  <button
                    onClick={handleSuggestGroup}
                    disabled={suggesting || treatingAi}
                    className="flex-1 min-w-[140px] py-2 rounded-lg border border-white/10 bg-white/5 hover:bg-white/10 disabled:opacity-50 text-neutral-100 text-xs font-bold transition cursor-pointer"
                  >
                    {suggesting ? t.requests.matchWorking : t.requests.matchSuggestBtn}
                  </button>
                )}
              </div>
            )}
            {aiMsg && (
              <p className="text-[11px] text-amber-300 leading-snug">{aiMsg}</p>
            )}
            {(aiTreatDiagnostics || data.request.aiTreatmentState?.diagnostics) && (
              (() => {
                const diag = aiTreatDiagnostics || data.request.aiTreatmentState?.diagnostics;
                if (!diag || !diag.units.length) return null;
                return (
                  <details className="text-[11px] text-neutral-300 rounded-lg border border-amber-500/25 bg-amber-500/5 px-2.5 py-1.5">
                    <summary className="cursor-pointer font-semibold text-amber-200">{t.treatment.diagnosticTitle} (IA)</summary>
                    <div className="mt-1.5 space-y-1 font-mono text-[10px]">
                      <p>
                        {t.treatment.diagnosticGroups} {diag.resolvedGroups.join(', ') || '—'} ({diag.groupResolutionState}) · {diag.timetableInSession} leçons · {diag.slotsInSession} créneaux
                      </p>
                      {diag.units.map((u, idx) => (
                        <div key={idx} className="border-t border-white/10 pt-1 space-y-0.5">
                          <p className="text-neutral-200">
                            #{u.missedIndex + 1} {u.missedDate || u.missedDateRaw || '—'} · {u.lessonIdentity || u.missedLessonTitle || t.treatment.lessonUnresolved}
                          </p>
                          <p className="text-neutral-400">
                            niv:{u.levelMatched} → fut:{u.dateMatched} → leçon:{u.identityMatched} → élig:{u.eligibleCount}
                            {(u.excludedOwnGroupConflict > 0 || u.excludedTeacherConflict > 0 || u.excludedCapacity > 0 || u.excludedConstraints > 0) &&
                              ` (grp:-${u.excludedOwnGroupConflict}, prof:-${u.excludedTeacherConflict}, cap:-${u.excludedCapacity}, contr:-${u.excludedConstraints})`}
                          </p>
                          {u.topBlockReasons.length > 0 && (
                            <p className="text-amber-200/80">{u.topBlockReasons.join(' ; ')}</p>
                          )}
                        </div>
                      ))}
                    </div>
                  </details>
                );
              })()
            )}
            {data.preferredDate && (
              <p className="text-[11px] text-neutral-300">
                {t.treatment.studentPreference} <span className="font-bold text-white font-mono">{data.preferredDate}</span>
              </p>
            )}
            {data.preferredAfter && (
              <p className="text-[11px] text-neutral-300">
                {t.treatment.studentPreferenceAfter} <span className="font-bold text-white font-mono">{data.preferredAfter}</span>
              </p>
            )}

            {/* Proposed sessions: dedicated slots first, then real Planning lessons */}
            <div className="space-y-2">
              <h3 className="text-xs font-bold uppercase tracking-wider text-neutral-300">{t.treatment.proposedSessions}</h3>
              {data.diagnostics && (
                <details className="text-[11px] text-neutral-400 rounded-lg border border-white/10 bg-white/5 px-2.5 py-1.5">
                  <summary className="cursor-pointer font-semibold text-neutral-300">{t.treatment.diagnosticTitle}</summary>
                  <div className="mt-1.5 space-y-0.5 font-mono">
                    <p>{t.treatment.diagnosticGroups} {data.diagnostics.resolvedGroups.join(', ') || '—'} ({data.diagnostics.groupCandidates})</p>
                    <p>{t.treatment.diagnosticMissed} {data.diagnostics.missedFound || data.diagnostics.missedIdentity ? (data.diagnostics.missedIdentity || '?') : t.treatment.lessonUnresolved}</p>
                    <p>{t.treatment.diagnosticPlanning} {data.diagnostics.planningEligible}/{data.diagnostics.planningPool} ({t.treatment.diagnosticLessons} {data.diagnostics.timetableLessons})</p>
                    <p>{t.treatment.diagnosticStages} {data.diagnostics.levelOk} → {data.diagnostics.dateOk} → {data.diagnostics.identityOk}</p>
                    <p>{t.treatment.diagnosticSlots} {data.diagnostics.slotEligible}/{data.diagnostics.slotPool}</p>
                  </div>
                </details>
              )}
              <p className="text-xs rounded-lg border border-white/10 bg-white/5 px-2.5 py-1.5">
                <span className="text-neutral-400">{t.treatment.recoverLabel} </span>
                {data.missedLesson?.found ? (
                  <span className="font-bold text-white">
                    {data.missedLesson.lessonTitle || t.treatment.lessonNotFound}
                    {typeof data.missedLesson.lessonNumber === 'number' && data.missedLesson.lessonNumber > 0 && (
                      <span className="text-neutral-300"> (n°{data.missedLesson.lessonNumber})</span>
                    )}
                  </span>
                ) : data.missedIdentity ? (
                  <span className="font-bold text-white">
                    {(!request.missedLessonFromDate ? rawSubmittedLesson(request) : '') || data.missedIdentity}
                    {typeof request.missedLessonNumber === 'number' && request.missedLessonNumber > 0 && (
                      <span className="text-neutral-300"> (n°{request.missedLessonNumber})</span>
                    )}
                  </span>
                ) : (
                  <span className="font-bold text-amber-300">{t.treatment.lessonUnresolved}</span>
                )}
              </p>
              {(() => {
                const missedIso = (data.missedLesson?.date || data.request.missedDate || '').slice(0, 10);
                const isSameDayCand = (c: { date?: string; isSameDay?: boolean }) =>
                  Boolean(c.isSameDay || (missedIso && /^\d{4}-\d{2}-\d{2}$/.test(missedIso) && (c.date || '').slice(0, 10) === missedIso));
                const sortedEligibleSlots = data.candidates.filter((c) => c.eligible && !c.hasGroupConflict && !isSameDayCand(c));
                const sortedEligiblePlanning = (data.planningCandidates || [])
                  .filter((c) => c.eligible && !c.hasGroupConflict && !isSameDayCand(c))
                  .sort((a, b) => Number(Boolean(a.conflictUnverified)) - Number(Boolean(b.conflictUnverified)));
                const conflictingSlots = data.candidates.filter((c) => !c.eligible && c.hasGroupConflict && !isSameDayCand(c));
                const conflictingPlanning = (data.planningCandidates || []).filter((c) => !c.eligible && c.hasGroupConflict && !isSameDayCand(c));
                return (
                  <>
                    {sortedEligibleSlots.map((c) => {
                      const sameDay = isSameDayCand(c);
                      return (
                        <label
                          key={`slot-${c.slotId}`}
                          className={`flex items-start gap-3 p-3 rounded-xl border cursor-pointer transition ${
                            selected?.kind === 'slot' && selected.id === c.slotId ? 'border-red-600 bg-red-500/10' : 'border-white/10 bg-white/5 hover:border-white/20'
                          }`}
                        >
                          <input
                            type="radio"
                            name="treat-slot"
                            checked={selected?.kind === 'slot' && selected.id === c.slotId}
                            onChange={() => setSelected({ kind: 'slot', id: c.slotId })}
                            className="mt-1 cursor-pointer"
                          />
                          <div className="text-xs space-y-1 min-w-0">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="inline-flex items-center px-2 py-0.5 rounded bg-amber-500/15 border border-amber-500/35 text-amber-200 font-bold font-mono">
                                {c.dayOfWeek} {c.date}
                              </span>
                              <span className="font-bold text-white tabular-nums">
                                {c.startTime}–{c.endTime}
                              </span>
                              {c.groupLabel && (
                                <span className="inline-flex items-center px-1.5 py-0.5 rounded bg-white/15 border border-white/20 text-white font-bold text-[10px] tracking-wide">
                                  {c.groupLabel}
                                </span>
                              )}
                              {sameDay && (
                                <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-200">(Même jour)</span>
                              )}
                              {!sameDay && c.matchesPreference && (
                                <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-600 text-white">{t.treatment.matchesPreference}</span>
                              )}
                              {!sameDay && !c.matchesPreference && c.satisfiesAfter && (
                                <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-600 text-white">{t.treatment.satisfiesAfter}</span>
                              )}
                            </div>
                            <p className="text-neutral-300">{c.teacherName}</p>
                            <p className="text-neutral-400">{c.explanation}</p>
                          </div>
                        </label>
                      );
                    })}

                    {sortedEligiblePlanning.length > 0 && (
                      <div className="space-y-2 pt-1">
                        <h4 className="text-[11px] font-bold uppercase tracking-wider text-neutral-400">{t.treatment.planningSessions}</h4>
                        {sortedEligiblePlanning.map((c) => {
                          const sameDay = isSameDayCand(c);
                          const groupBadge = formatGroupWithLevel(c.groupName, c.level || request.level);
                          return (
                            <label
                              key={`lesson-${c.lessonId}`}
                              className={`flex items-start gap-3 p-3 rounded-xl border cursor-pointer transition ${
                                selected?.kind === 'lesson' && selected.id === c.lessonId ? 'border-red-600 bg-red-500/10' : 'border-white/10 bg-white/5 hover:border-white/20'
                              }`}
                            >
                              <input
                                type="radio"
                                name="treat-slot"
                                checked={selected?.kind === 'lesson' && selected.id === c.lessonId}
                                onChange={() => setSelected({ kind: 'lesson', id: c.lessonId })}
                                className="mt-1 cursor-pointer"
                              />
                              <div className="text-xs space-y-1 min-w-0">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="inline-flex items-center px-2 py-0.5 rounded bg-amber-500/15 border border-amber-500/35 text-amber-200 font-bold font-mono">
                                    {c.dayName} {c.date}
                                  </span>
                                  <span className="font-bold text-white tabular-nums">
                                    {c.startTime}–{c.endTime}
                                  </span>
                                  {groupBadge && (
                                    <span className="inline-flex items-center px-1.5 py-0.5 rounded bg-white/15 border border-white/20 text-white font-bold text-[10px] tracking-wide">
                                      {groupBadge}
                                    </span>
                                  )}
                                  {sameDay && (
                                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-200">(Même jour)</span>
                                  )}
                                  {!sameDay && c.matchesPreference && (
                                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-600 text-white">{t.treatment.matchesPreference}</span>
                                  )}
                                  {!sameDay && !c.matchesPreference && c.satisfiesAfter && (
                                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-600 text-white">{t.treatment.satisfiesAfter}</span>
                                  )}
                                  {!c.capacityVerified && (
                                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-200">{t.treatment.capacityUnverified}</span>
                                  )}
                                  {c.conflictUnverified && (
                                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-200">{t.treatment.conflictUnverified}</span>
                                  )}
                                </div>
                                <p className="text-neutral-300">
                                  {c.teacherName}
                                  {c.lessonTitle ? <span className="text-neutral-400"> · {c.lessonTitle}</span> : null}
                                </p>
                                <p className="text-neutral-400">{c.explanation}</p>
                              </div>
                            </label>
                          );
                        })}
                      </div>
                    )}

                    {(conflictingSlots.length > 0 || conflictingPlanning.length > 0) && (
                      <div className="space-y-2 pt-2">
                        {conflictingSlots.map((c) => (
                          <div
                            key={`slot-conflict-${c.slotId}`}
                            className="flex items-start gap-3 p-3 rounded-xl border border-red-500/30 bg-red-500/5 opacity-85"
                          >
                            <AlertTriangle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
                            <div className="text-xs space-y-1 min-w-0">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="inline-flex items-center px-2 py-0.5 rounded bg-amber-500/15 border border-amber-500/35 text-amber-200 font-bold font-mono">
                                  {c.dayOfWeek} {c.date}
                                </span>
                                <span className="font-bold text-white tabular-nums">
                                  {c.startTime}–{c.endTime}
                                </span>
                                {c.groupLabel && (
                                  <span className="inline-flex items-center px-1.5 py-0.5 rounded bg-white/15 border border-white/20 text-white font-bold text-[10px] tracking-wide">
                                    {c.groupLabel}
                                  </span>
                                )}
                                <span className="inline-flex items-center px-1.5 py-0.5 rounded bg-red-500/20 border border-red-500/40 text-red-200 font-bold text-[10px]">
                                  ⚠ {t.treatment.hasGroupLessonAtTime}
                                  {c.groupConflictDetail ? ` · ${c.groupConflictDetail}` : ''}
                                </span>
                              </div>
                              <p className="text-neutral-300">{c.teacherName}</p>
                            </div>
                          </div>
                        ))}
                        {conflictingPlanning.map((c) => {
                          const groupBadge = formatGroupWithLevel(c.groupName, c.level || request.level);
                          return (
                            <div
                              key={`lesson-conflict-${c.lessonId}`}
                              className="flex items-start gap-3 p-3 rounded-xl border border-red-500/30 bg-red-500/5 opacity-85"
                            >
                              <AlertTriangle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
                              <div className="text-xs space-y-1 min-w-0">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="inline-flex items-center px-2 py-0.5 rounded bg-amber-500/15 border border-amber-500/35 text-amber-200 font-bold font-mono">
                                    {c.dayName} {c.date}
                                  </span>
                                  <span className="font-bold text-white tabular-nums">
                                    {c.startTime}–{c.endTime}
                                  </span>
                                  {groupBadge && (
                                    <span className="inline-flex items-center px-1.5 py-0.5 rounded bg-white/15 border border-white/20 text-white font-bold text-[10px] tracking-wide">
                                      {groupBadge}
                                    </span>
                                  )}
                                  <span className="inline-flex items-center px-1.5 py-0.5 rounded bg-red-500/20 border border-red-500/40 text-red-200 font-bold text-[10px]">
                                    ⚠ {t.treatment.hasGroupLessonAtTime}
                                    {c.groupConflictDetail ? ` · ${c.groupConflictDetail}` : ''}
                                  </span>
                                </div>
                                <p className="text-neutral-300">
                                  {c.teacherName}
                                  {c.lessonTitle ? <span className="text-neutral-400"> · {c.lessonTitle}</span> : null}
                                </p>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </>
                );
              })()}

              {data.candidates.filter((c) => c.eligible).length === 0 &&
                (data.planningCandidates || []).filter((c) => c.eligible).length === 0 && (
                <div className="p-4 rounded-xl border border-red-500/30 bg-red-500/10 text-red-200 text-xs text-center space-y-1.5">
                  <p className="font-bold">{t.treatment.noSession}</p>
                  {(data.noSessionExplanation || []).map((reason, i) => (
                    <p key={i} className="text-red-200/90">{reason}</p>
                  ))}
                  {request.status === 'NEEDS_REVIEW' ? (
                    <p className="font-bold">{t.treatment.impossibleMarked}</p>
                  ) : (
                    <button
                      onClick={handleMarkImpossible}
                      disabled={confirming}
                      className="mt-1 px-4 py-2 rounded-lg bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white font-bold cursor-pointer"
                    >
                      {t.treatment.markImpossible}
                    </button>
                  )}
                </div>
              )}
            </div>

            {confirmError && (
              <p className="text-[11px] font-semibold text-red-200 bg-red-500/15 border border-red-500/30 rounded-lg px-2.5 py-1.5">{confirmError}</p>
            )}
          </>
        )}

        {done && (
          <div className="space-y-3">
            {done.status === 'NEEDS_REVIEW' && !done.confirmedSlotId ? (
              <div className="p-4 rounded-xl border border-red-500/30 bg-red-500/10 text-red-200 text-xs text-center space-y-1">
                <AlertTriangle className="w-6 h-6 mx-auto" />
                <p className="font-bold text-sm">{t.treatment.impossibleDone}</p>
              </div>
            ) : (
              <div className="p-4 rounded-xl border border-emerald-500/30 bg-emerald-500/10 text-emerald-200 text-xs text-center space-y-1.5">
                <CheckCircle className="w-6 h-6 mx-auto" />
                <p className="font-bold text-sm">{aiTreatmentReason ? t.treatment.aiTreatedBanner : t.treatment.done}</p>
                {aiSelectedLabel && <p className="font-semibold text-white">{aiSelectedLabel}</p>}
                {aiTreatmentReason && <p className="text-emerald-100/90 leading-relaxed">{aiTreatmentReason}</p>}
                {(rawSubmittedDate(done) || done.scheduledDate) && (
                  <p className="font-mono text-emerald-100">
                    {rawSubmittedDate(done) ? `${t.requests.requestedDateShort} ${rawSubmittedDate(done)}` : ''}
                    {rawSubmittedDate(done) && done.scheduledDate ? ' · ' : ''}
                    {done.scheduledDate ? `${t.requests.plannedDateShort} ${done.scheduledDate}` : ''}
                  </p>
                )}
                <p className="font-mono">{contactLine(done)}</p>
              </div>
            )}
            <div className="flex gap-2">
              <button onClick={copyContact} className="flex-1 py-2 rounded-lg border border-white/10 bg-white/5 hover:bg-white/10 text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer">
                <Copy className="w-3.5 h-3.5" /> {copied ? t.common.copied : t.common.copy}
              </button>
              <button onClick={onClose} className="flex-1 py-2 rounded-lg bg-white/10 hover:bg-white/15 text-xs font-bold cursor-pointer">
                {t.common.close}
              </button>
            </div>
          </div>
        )}
        </div>

        {!loading && data && !done && (
          <div className="odak-modal-footer">
            <div className="flex flex-col sm:flex-row gap-2">
              <button
                onClick={() => handleConfirm('scheduled')}
                disabled={confirming || (!data.candidates.some((c) => c.eligible) && !(data.planningCandidates || []).some((c) => c.eligible))}
                className="flex-1 py-2.5 rounded-lg bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white font-bold text-xs transition cursor-pointer flex items-center justify-center gap-1.5"
              >
                {confirming ? <Loader2 className="w-4 h-4 animate-spin" /> : <CheckCircle className="w-4 h-4" />}
                {t.treatment.confirm}
              </button>
              <button
                onClick={() => handleConfirm('rejected')}
                disabled={confirming}
                className="flex-1 py-2.5 rounded-lg border border-white/10 bg-white/5 hover:bg-white/10 disabled:opacity-50 text-neutral-100 font-bold text-xs transition cursor-pointer"
              >
                {t.treatment.reject}
              </button>
            </div>
          </div>
        )}
      </div>
    </ModalShell>
  );
};
