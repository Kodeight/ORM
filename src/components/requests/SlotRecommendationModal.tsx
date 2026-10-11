import React, { useState } from 'react';
import {
  X,
  CheckCircle,
  AlertCircle,
  Clock,
  User,
  Users,
  Sparkles,
  Info,
} from 'lucide-react';
import { MakeUpRequest, MakeUpSlot, SlotRecommendation, TimetableSlot } from '../../types';
import { evaluateCandidateSlots, SchedulingRuleConfig } from '../../services/schedulingEngine';
import { useLanguage } from '../../i18n/LanguageContext';

interface SlotRecommendationModalProps {
  request: MakeUpRequest;
  allSlots: MakeUpSlot[];
  timetable: TimetableSlot[];
  allRequests: MakeUpRequest[];
  schedulingConfig: SchedulingRuleConfig;
  onClose: () => void;
  onApproveSlot: (slotId: string) => void;
}

export const SlotRecommendationModal: React.FC<SlotRecommendationModalProps> = ({
  request,
  allSlots,
  timetable,
  allRequests,
  schedulingConfig,
  onClose,
  onApproveSlot,
}) => {
  const { t } = useLanguage();

  const recommendations: SlotRecommendation[] = evaluateCandidateSlots(
    request,
    allSlots,
    timetable,
    allRequests.filter((r) => r.status === 'CONFIRMED' || r.status === 'APPROVED'),
    schedulingConfig
  );

  const eligibleCandidates = recommendations.filter((r) => r.isEligible);
  const rejectedCandidates = recommendations.filter((r) => !r.isEligible);

  const [selectedSlotId, setSelectedSlotId] = useState<string>(
    eligibleCandidates.length > 0 ? eligibleCandidates[0].slot.id : ''
  );

  const handleConfirmApproval = () => {
    if (!selectedSlotId) return;
    onApproveSlot(selectedSlotId);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-3 sm:p-5 backdrop-blur-xs overflow-y-auto">
      <div className="w-full max-w-3xl rounded-2xl bg-white shadow-2xl border border-neutral-200 overflow-hidden flex flex-col max-h-[90vh]">
        {/* Modal Header */}
        <div className="px-5 py-4 bg-neutral-900 text-white flex items-center justify-between border-b border-neutral-800">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-red-600/30 border border-red-500/50 flex items-center justify-center text-red-400">
              <Sparkles className="w-4 h-4" />
            </div>
            <div>
              <h2 className="text-sm font-bold tracking-tight">
                {t.recommendations.title}
              </h2>
              <p className="text-[11px] text-neutral-400">
                {request.id} · {request.studentName} ({request.level})
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-1 rounded-lg text-neutral-400 hover:text-white hover:bg-neutral-800 transition cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Student Context Summary Bar */}
        <div className="px-5 py-3 bg-neutral-50 border-b border-neutral-200 text-xs grid grid-cols-2 sm:grid-cols-4 gap-2">
          <div>
            <span className="text-neutral-500 block text-[10px] uppercase font-bold">{t.requests.regularSchedule}</span>
            <span className="font-semibold text-neutral-800">{request.regularSchedule}</span>
          </div>
          <div>
            <span className="text-neutral-500 block text-[10px] uppercase font-bold">{t.requests.regularTeacher}</span>
            <span className="font-semibold text-neutral-800">{request.regularTeacherName}</span>
          </div>
          <div>
            <span className="text-neutral-500 block text-[10px] uppercase font-bold">{t.requests.missedCourseTitle}</span>
            <span className="font-semibold text-neutral-800 truncate block">{request.missedLessonTitle}</span>
          </div>
          <div>
            <span className="text-neutral-500 block text-[10px] uppercase font-bold">{t.common.session}</span>
            <span className="font-bold text-red-600">{request.schoolSessionId}</span>
          </div>
        </div>

        {/* Modal Body: Recommendations List */}
        <div className="p-5 overflow-y-auto space-y-5 flex-1">
          {/* Eligible Candidates Section */}
          <div>
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-xs font-bold uppercase tracking-wider text-neutral-700 flex items-center gap-1.5">
                <CheckCircle className="w-4 h-4 text-emerald-600" />
                <span>{t.recommendations.eligibleTitle.replace('{count}', eligibleCandidates.length.toString())}</span>
              </h3>
              <span className="text-[11px] text-neutral-500">
                {t.recommendations.eligibleSubtitle}
              </span>
            </div>

            {eligibleCandidates.length === 0 ? (
              <div className="p-6 rounded-xl border border-amber-200 bg-amber-50 text-amber-800 text-xs text-center space-y-1">
                <AlertCircle className="w-6 h-6 mx-auto text-amber-600 mb-1" />
                <p className="font-bold">{t.recommendations.noEligible}</p>
                <p className="text-amber-700">{t.recommendations.noEligibleHelp}</p>
              </div>
            ) : (
              <div className="space-y-3">
                {eligibleCandidates.map((cand, index) => {
                  const isSelected = selectedSlotId === cand.slot.id;
                  const isBestMatch = index === 0;
                  const spotsLeft = cand.slot.maxCapacity - cand.slot.bookedCount;
                  return (
                    <div
                      key={cand.slot.id}
                      onClick={() => setSelectedSlotId(cand.slot.id)}
                      className={`p-4 rounded-xl border transition cursor-pointer relative ${
                        isSelected
                          ? 'border-red-600 bg-red-50/30 ring-1 ring-red-600'
                          : 'border-neutral-200 hover:border-neutral-300 bg-white'
                      }`}
                    >
                      {/* Top Rank Badge */}
                      {isBestMatch && (
                        <span className="absolute top-3 right-3 text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-emerald-600 text-white flex items-center gap-1 shadow-2xs">
                          <Sparkles className="w-2.5 h-2.5" /> {t.recommendations.topRanked}
                        </span>
                      )}

                      <div className="flex items-start gap-3">
                        <input
                          type="radio"
                          name="candidate_slot"
                          checked={isSelected}
                          onChange={() => setSelectedSlotId(cand.slot.id)}
                          className="mt-1 text-red-600 focus:ring-red-500 cursor-pointer"
                        />
                        <div className="flex-1 space-y-1.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-sm font-bold text-neutral-900">
                              {cand.slot.dayOfWeek} {cand.slot.date}
                            </span>
                            <span className="text-xs font-semibold px-2 py-0.5 rounded bg-neutral-100 text-neutral-800 flex items-center gap-1">
                              <Clock className="w-3 h-3 text-neutral-500" />
                              {cand.slot.startTime} - {cand.slot.endTime}
                            </span>
                            <span className="text-xs font-semibold px-2 py-0.5 rounded bg-neutral-100 text-neutral-800 flex items-center gap-1">
                              <User className="w-3 h-3 text-neutral-500" />
                              {cand.slot.teacherName}
                            </span>
                            <span className="text-xs font-semibold px-2 py-0.5 rounded bg-neutral-100 text-neutral-800 flex items-center gap-1">
                              <Users className="w-3 h-3 text-neutral-500" />
                              {t.recommendations.placesLeft.replace('{count}', spotsLeft.toString())}
                            </span>
                          </div>

                          {/* Explainability Breakdown */}
                          <div className="text-xs text-neutral-600 flex items-start gap-1 bg-white/80 p-2 rounded-lg border border-neutral-100">
                            <Info className="w-3.5 h-3.5 text-neutral-400 shrink-0 mt-0.5" />
                            <span><strong>{t.recommendations.engineJustification}</strong> {cand.explanation}</span>
                          </div>

                          {/* Score Metric */}
                          <div className="flex items-center gap-3 text-[11px] text-neutral-500 pt-1">
                            <span>{t.recommendations.fitScore} <strong className="text-neutral-900">{cand.score} pts</strong></span>
                            <span>·</span>
                            <span>{t.recommendations.sameTeacher} {cand.reasons.teacherMatch ? `${t.recommendations.yes} (+40)` : t.recommendations.no}</span>
                            <span>·</span>
                            <span>{t.recommendations.timeGap} {cand.reasons.timeProximityHours}h</span>
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Rejected Candidates Section (Full Transparency) */}
          {rejectedCandidates.length > 0 && (
            <div className="pt-2 border-t border-neutral-200">
              <h3 className="text-xs font-bold uppercase tracking-wider text-neutral-500 mb-2.5 flex items-center gap-1.5">
                <AlertCircle className="w-4 h-4 text-neutral-400" />
                <span>{t.recommendations.rejectedTitle.replace('{count}', rejectedCandidates.length.toString())}</span>
              </h3>
              <div className="space-y-2">
                {rejectedCandidates.map((cand) => (
                  <div
                    key={cand.slot.id}
                    className="p-3 rounded-lg border border-neutral-200 bg-neutral-50 text-xs opacity-75 space-y-1"
                  >
                    <div className="flex items-center justify-between text-neutral-800 font-semibold">
                      <span>{cand.slot.dayOfWeek} {cand.slot.date} · {cand.slot.startTime} · {cand.slot.teacherName}</span>
                      <span className="text-[10px] text-red-600 font-bold">{t.recommendations.rejectedLabel}</span>
                    </div>
                    <p className="text-[11px] text-red-700">
                      <strong>{t.recommendations.rejectedReason}</strong> {cand.explanation}
                    </p>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Modal Footer: Human Approval Controls */}
        <div className="px-5 py-3.5 bg-neutral-100 border-t border-neutral-200 flex flex-col sm:flex-row items-center justify-between gap-3">
          <p className="text-xs text-neutral-500 text-center sm:text-left">
            {t.recommendations.modalDisclaimer}
          </p>
          <div className="flex items-center gap-2 w-full sm:w-auto">
            <button
              onClick={onClose}
              className="flex-1 sm:flex-initial px-4 py-2 rounded-lg border border-neutral-300 bg-white text-xs font-semibold text-neutral-700 hover:bg-neutral-50 transition cursor-pointer"
            >
              {t.common.cancel}
            </button>
            <button
              onClick={handleConfirmApproval}
              disabled={!selectedSlotId}
              className="flex-1 sm:flex-initial px-4 py-2 rounded-lg bg-red-600 text-xs font-semibold text-white hover:bg-red-700 disabled:opacity-50 disabled:cursor-not-allowed shadow-sm transition cursor-pointer"
            >
              {t.recommendations.approveBtn}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
