import React, { useState, useEffect } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ArrowRight,
  X,
} from 'lucide-react';
import { useModalScrollLock } from '../../hooks/useModalScrollLock';
import {
  ExceptionItem,
  MakeUpRequest,
  SchoolSession,
  Student,
} from '../../types';
import { isManualQueueCase } from '../../services/planningManage';
import {
  clearSessionFilters,
  FILTER_STORAGE_KEYS,
  readSessionFilters,
  useSessionSwitchReset,
  writeSessionFilters,
} from '../../services/sessionFilterStorage';
import { useLanguage } from '../../i18n/LanguageContext';
import { PageContainer, PageSection } from '../layout/PageMotion';
import { ModalShell } from '../layout/ModalShell';

interface ExceptionQueueViewProps {
  exceptions: ExceptionItem[];
  requests: MakeUpRequest[];
  students: Student[];
  schoolSessions: SchoolSession[];
  activeSession: SchoolSession | undefined;
  onResolveException: (exceptionId: string, resolutionAction: string) => void;
  onNavigateToRequest: (requestId: string) => void;
}

export const ExceptionQueueView: React.FC<ExceptionQueueViewProps> = ({
  exceptions,
  requests,
  students,
  schoolSessions,
  activeSession,
  onResolveException,
  onNavigateToRequest,
}) => {
  const { t } = useLanguage();
  const sessionId = activeSession?.id;
  const [filterType, setFilterType] = useState<string>(() => {
    const saved = readSessionFilters<{ filterType?: string }>(FILTER_STORAGE_KEYS.exceptions, sessionId);
    return typeof saved?.filterType === 'string' ? saved.filterType : 'ALL';
  });
  const [selectedException, setSelectedException] = useState<ExceptionItem | null>(null);

  useEffect(() => {
    writeSessionFilters(FILTER_STORAGE_KEYS.exceptions, { sessionId, filterType });
  }, [sessionId, filterType]);

  useSessionSwitchReset(sessionId, () => {
    setFilterType('ALL');
    clearSessionFilters(FILTER_STORAGE_KEYS.exceptions);
  });

  useModalScrollLock(!!selectedException);
  useEffect(() => {
    if (!selectedException) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSelectedException(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selectedException]);

  // Resolution modal state
  const [resolutionNote, setResolutionNote] = useState('');
  const [selectedStudentForLink, setSelectedStudentForLink] = useState('');
  const [selectedLessonForDisambiguation, setSelectedLessonForDisambiguation] = useState(
    'Leçon 5 : Perfekt des verbes réguliers'
  );

  /** Returns a human-readable session label for the given session ID. */
  const sessionLabel = (id: string): string => {
    const sess = schoolSessions.find((s) => s.id === id);
    return sess ? (sess.name || sess.shortCode || id) : id;
  };

  // Manual-only queue: system diagnostics (manual !== true, incl. legacy
  // records) stay in the backend but are never displayed as manual cases.
  const manualExceptions = exceptions.filter(isManualQueueCase);

  // Filter exceptions
  const filteredExceptions = manualExceptions.filter((item) => {
    if (activeSession && item.schoolSessionId !== activeSession.id) {
      return false;
    }
    if (filterType === 'UNRESOLVED' && item.resolved) return false;
    if (filterType === 'RESOLVED' && !item.resolved) return false;
    if (filterType !== 'ALL' && filterType !== 'UNRESOLVED' && filterType !== 'RESOLVED' && item.type !== filterType) {
      return false;
    }
    return true;
  });

  const unresolvedCount = manualExceptions.filter(
    (e) => (!activeSession || e.schoolSessionId === activeSession.id) && !e.resolved
  ).length;

  const handleApplyResolution = (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedException) return;

    let actionText = resolutionNote || 'Arbitrated manually by coordinator';
    if (selectedException.type === 'UNMATCHED_STUDENT' && selectedStudentForLink) {
      const stu = students.find((s) => s.id === selectedStudentForLink);
      actionText = `Linked to: ${stu ? stu.fullName : selectedStudentForLink}. Note: ${resolutionNote}`;
    } else if (selectedException.type === 'AMBIGUOUS_LESSON') {
      actionText = `Assigned lesson: ${selectedLessonForDisambiguation}. Note: ${resolutionNote}`;
    }

    onResolveException(selectedException.id, actionText);
    setSelectedException(null);
    setResolutionNote('');
  };

  const getSeverityBadge = (severity: 'CRITICAL' | 'WARNING' | 'INFO') => {
    switch (severity) {
      case 'CRITICAL':
        return (
          <span className="px-2 py-0.5 rounded text-[10px] font-extrabold bg-red-500/15 text-red-200 border border-red-500/30">
            {t.exceptions.badgeCritical}
          </span>
        );
      case 'WARNING':
        return (
          <span className="px-2 py-0.5 rounded text-[10px] font-extrabold bg-amber-500/15 text-amber-200 border border-amber-500/30">
            {t.exceptions.badgeWarning}
          </span>
        );
      case 'INFO':
        return (
          <span className="px-2 py-0.5 rounded text-[10px] font-extrabold bg-blue-500/15 text-blue-200 border border-blue-500/30">
            {t.exceptions.badgeInfo}
          </span>
        );
    }
  };

  return (
    <PageContainer className="space-y-5 max-w-7xl mx-auto">
      {/* Overview Banner */}
      <PageSection className="bg-[#0B0B0D] p-5 rounded-xl border border-white/10 shadow-2xs flex flex-col md:flex-row items-start md:items-center justify-between gap-4">
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-xl bg-amber-500/10 border border-amber-500/30 flex items-center justify-center text-amber-300 shrink-0">
            <AlertTriangle className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-base font-bold text-white">
              {t.exceptions.title}
            </h2>
            <p className="text-xs text-neutral-400 mt-0.5">
              {t.exceptions.subtitle}
            </p>
            <p className="text-[11px] text-neutral-500 mt-0.5">
              {t.exceptions.manualOnlyNote}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <span className="px-3 py-1.5 rounded-lg bg-white/10 text-xs font-bold text-neutral-300">
            {t.exceptions.pendingCount.replace('{count}', unresolvedCount.toString())}
          </span>
          <select
            aria-label="Filter exception type"
            value={filterType}
            onChange={(e) => setFilterType(e.target.value)}
            className="odak-select w-auto"
          >
            <option value="ALL">{t.exceptions.filterAll}</option>
            <option value="UNRESOLVED">{t.exceptions.filterUnresolved}</option>
            <option value="RESOLVED">{t.exceptions.filterResolved}</option>
            <option value="MANUAL_REVIEW">{t.exceptions.filterManual}</option>
            <option value="UNMATCHED_STUDENT">{t.exceptions.filterUnmatchedStudent}</option>
            <option value="AMBIGUOUS_LESSON">{t.exceptions.filterAmbiguousLesson}</option>
            <option value="TIMETABLE_CONFLICT">{t.exceptions.filterConflict}</option>
            <option value="NO_SLOTS_AVAILABLE">{t.exceptions.filterCapacity}</option>
            <option value="SOURCE_CONFLICT">{t.exceptions.filterSourceConflict}</option>
          </select>
        </div>
      </PageSection>

      {/* Exception Cards Grid */}
      <PageSection className="space-y-3">
        {filteredExceptions.map((item) => (
          <div
            key={item.id}
            className={`p-5 rounded-xl border transition-all ${
              item.resolved
                ? 'bg-white/5 border-white/10 opacity-60'
                : item.severity === 'CRITICAL'
                ? 'bg-[#0B0B0D] border-red-500/30 shadow-xs'
                : 'bg-[#0B0B0D] border-amber-500/30 shadow-xs'
            }`}
          >
            <div className="flex flex-col md:flex-row items-start md:items-center justify-between gap-3 pb-3 border-b border-white/10">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-bold text-sm text-white">{item.studentName}</span>
                {(item.sentBy || item.sentAt) && (
                  <span className="text-[11px] text-neutral-400">
                    {t.exceptions.sentByLabel} {item.sentBy || '—'}{item.sentAt ? ` · ${item.sentAt}` : ''}
                  </span>
                )}
                {getSeverityBadge(item.severity)}
                <span className="text-[11px] font-semibold text-neutral-400 bg-white/10 px-2 py-0.5 rounded">
                  {item.type.replace(/_/g, ' ')}
                </span>
                {/* Show human-readable session name */}
                <span className="text-[11px] text-neutral-400">
                  {t.common.session} : {sessionLabel(item.schoolSessionId)}
                </span>
              </div>


              <div className="flex items-center gap-2 shrink-0">
                {item.resolved ? (
                  <span className="flex items-center gap-1 text-xs font-bold text-emerald-300 bg-emerald-500/15 px-2.5 py-1 rounded-md border border-emerald-500/30">
                    <CheckCircle2 className="w-3.5 h-3.5" /> {t.exceptions.resolvedBadge}
                  </span>
                ) : (
                  <button
                    onClick={() => {
                      setSelectedException(item);
                      setResolutionNote('');
                      setSelectedStudentForLink(students[0]?.id || '');
                    }}
                    className="flex items-center gap-1 px-3 py-1.5 rounded-lg bg-white/10 border border-white/10 hover:bg-white/15 text-white text-xs font-bold transition cursor-pointer"
                  >
                    <span>{t.exceptions.btnArbitrate}</span>
                    <ArrowRight className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            </div>

            {/* Explanation & Data Comparison */}
            <div className="mt-3 grid grid-cols-1 md:grid-cols-12 gap-4 text-xs">
              {/* Explanation Column */}
              <div className="md:col-span-7 space-y-2">
                {item.title && (
                  <p className="text-[11px] font-mono text-neutral-400 truncate" title={item.title}>
                    {item.title}
                  </p>
                )}
                <p className="text-neutral-100 font-medium leading-relaxed">
                  <strong>{t.exceptions.diagnosticLabel}</strong> {item.explanation}
                </p>
                <div className="p-2.5 bg-white/5 rounded-lg border border-white/10 text-neutral-300">
                  <span className="font-bold block text-white mb-0.5">{t.exceptions.recommendedAction}</span>
                  {item.suggestedAction}
                </div>
              </div>


              {/* Submitted Raw Data Column */}
              <div className="md:col-span-5 bg-white/5 p-3 rounded-lg border border-white/10 space-y-1 text-[11px]">
                <span className="font-bold text-neutral-300 block uppercase tracking-wider text-[10px]">
                  {t.exceptions.rawFormData}
                </span>
                <div className="flex justify-between">
                  <span className="text-neutral-400">{t.exceptions.rawName}</span>
                  <span className="font-semibold text-neutral-100">{item.submittedInfo.rawStudentName}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-neutral-400">{t.exceptions.rawLesson}</span>
                  <span className="font-semibold text-neutral-100">{item.submittedInfo.rawLesson}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-neutral-400">{t.exceptions.rawDate}</span>
                  <span className="font-semibold text-neutral-100">{item.submittedInfo.rawDate}</span>
                </div>
                {item.submittedInfo.rawPhone && (
                  <div className="flex justify-between">
                    <span className="text-neutral-400">{t.exceptions.rawPhone}</span>
                    <span className="font-semibold text-neutral-100">{item.submittedInfo.rawPhone}</span>
                  </div>
                )}
              </div>
            </div>

            {/* Resolved Info if already done */}
            {item.resolved && item.resolvedAction && (
              <div className="mt-3 p-2 bg-emerald-500/15 border border-emerald-500/30 rounded text-xs text-emerald-200">
                <strong>{item.resolvedAt} :</strong> {item.resolvedAction}
              </div>
            )}
          </div>
        ))}

        {filteredExceptions.length === 0 && (
          <div className="bg-[#0B0B0D] p-12 text-center rounded-xl border border-white/10 text-neutral-400 text-xs">
            <CheckCircle2 className="w-10 h-10 text-emerald-500 mx-auto mb-2 opacity-80" />
            {t.exceptions.emptyExceptions}
          </div>
        )}
      </PageSection>

      {/* Resolution Action Modal */}
      {selectedException && (
        <ModalShell onClose={() => setSelectedException(null)} ariaLabel={t.exceptions.modalTitle.replace('{id}', selectedException.requestId)}>
          <div className="odak-modal-surface max-w-lg">
            <form onSubmit={handleApplyResolution} className="flex min-h-0 flex-1 flex-col text-xs">
              <div className="odak-modal-header">
                <div className="flex items-center gap-2">
                  <AlertTriangle className="w-5 h-5 text-amber-500" />
                  <h3 className="text-sm font-bold text-white">
                    {t.exceptions.modalTitle.replace('{id}', selectedException.requestId)}
                  </h3>
                </div>
                <button
                  type="button"
                  onClick={() => setSelectedException(null)}
                  className="text-neutral-400 hover:text-white cursor-pointer"
                  aria-label={t.common.close}
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <div className="odak-modal-content space-y-4">
              <div className="p-3 bg-white/5 rounded-lg border border-white/10">
                <p className="font-bold text-neutral-100">{selectedException.explanation}</p>
                <p className="text-neutral-400 text-[11px] mt-1">{selectedException.suggestedAction}</p>
              </div>

              {/* Conditional Input 1: Student Matcher */}
              {selectedException.type === 'UNMATCHED_STUDENT' && (
                <div>
                  <label className="block font-bold text-neutral-100 mb-1">
                    {t.exceptions.selectVerifiedStudent}
                  </label>
                  <select
                    value={selectedStudentForLink}
                    onChange={(e) => setSelectedStudentForLink(e.target.value)}
                    className="odak-select w-full"
                  >
                    {students.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.fullName} ({s.level} · {s.phone})
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {/* Conditional Input 2: Disambiguate Lesson */}
              {selectedException.type === 'AMBIGUOUS_LESSON' && (
                <div>
                  <label className="block font-bold text-neutral-100 mb-1">
                    {t.exceptions.assignOfficialLesson}
                  </label>
                  <select
                    value={selectedLessonForDisambiguation}
                    onChange={(e) => setSelectedLessonForDisambiguation(e.target.value)}
                    className="odak-select w-full"
                  >
                    <option value="Leçon 4 : Perfekt & Dativ">Leçon 4 : Perfekt & Dativ</option>
                    <option value="Leçon 5 : Perfekt des verbes réguliers">Leçon 5 : Perfekt des verbes réguliers</option>
                    <option value="Leçon 6 : Prépositions avec accusatif/datif">Leçon 6 : Prépositions avec accusatif/datif</option>
                    <option value="Leçon 8 : Proposition subordonnée conditionnelle (wenn)">Leçon 8 : Proposition subordonnée conditionnelle (wenn)</option>
                  </select>
                </div>
              )}

              {/* Arbitrator Note */}
              <div>
                <label className="block font-bold text-neutral-100 mb-1">
                  {t.exceptions.arbitratorNoteLabel}
                </label>
                <textarea
                  value={resolutionNote}
                  onChange={(e) => setResolutionNote(e.target.value)}
                  placeholder={t.exceptions.arbitratorNotePlaceholder}
                  rows={3}
                  className="w-full p-2 bg-black/60 border border-white/10 rounded-lg focus:outline-none focus:ring-1 focus:ring-red-500 text-neutral-100"
                />
              </div>

              </div>

              <div className="odak-modal-footer">
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setSelectedException(null)}
                    className="px-4 py-2 border border-white/10 rounded-lg text-neutral-400 hover:bg-white/5 cursor-pointer"
                  >
                    {t.common.cancel}
                  </button>
                  <button
                    type="submit"
                    className="px-4 py-2 bg-red-600 text-white font-bold rounded-lg hover:bg-red-700 shadow-sm cursor-pointer"
                  >
                    {t.exceptions.submitArbitration}
                  </button>
                </div>
              </div>
            </form>
          </div>
        </ModalShell>
      )}
    </PageContainer>
  );
};
