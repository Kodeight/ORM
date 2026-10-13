import React, { useState, useEffect } from 'react';
import {
  Search,
  Plus,
  Sparkles,
  Video,
  X,
  MessageSquare,
  History,
  UserCheck,
} from 'lucide-react';
import {
  AvailabilityStatus,
  MakeUpRequest,
  MakeUpSlot,
  RequestStatus,
  SchoolSession,
  TimetableSlot,
  ZoomLinkStatus,
} from '../../types';
import { SlotRecommendationModal } from './SlotRecommendationModal';
import { SchedulingRuleConfig } from '../../services/schedulingEngine';
import { useLanguage } from '../../i18n/LanguageContext';
import { getTodayInAlgiers } from '../../services/sessionService';
import { categorizeRequest, TREATMENT_CATEGORY_LABELS, type TreatmentCategory } from '../../services/planningManage';
import { PageContainer, PageSection } from '../layout/PageMotion';
import { AIClient } from '../../services/aiClient';

interface RequestsViewProps {
  requests: MakeUpRequest[];
  slots: MakeUpSlot[];
  timetable: TimetableSlot[];
  activeSession: SchoolSession | undefined;
  schedulingConfig: SchedulingRuleConfig;
  onUpdateRequest: (updated: MakeUpRequest) => void;
  initialFilter?: string;
}

export const RequestsView: React.FC<RequestsViewProps> = ({
  requests,
  slots,
  timetable,
  activeSession,
  schedulingConfig,
  onUpdateRequest,
  initialFilter,
}) => {
  const { t } = useLanguage();
  const [searchQuery, setSearchQuery] = useState('');
  const isTreatmentInitial =
    !!initialFilter &&
    (Object.keys(TREATMENT_CATEGORY_LABELS) as TreatmentCategory[]).includes(
      initialFilter as TreatmentCategory
    );
  const [statusFilter, setStatusFilter] = useState<string>(!isTreatmentInitial && initialFilter ? initialFilter : 'ALL');
  const [levelFilter, setLevelFilter] = useState<string>('ALL');
  const [sourceStatusFilter, setSourceStatusFilter] = useState<string>('ALL');
  const [treatmentFilter, setTreatmentFilter] = useState<'ALL' | TreatmentCategory>(
    isTreatmentInitial ? (initialFilter as TreatmentCategory) : 'ALL'
  );
  const [selectedRequest, setSelectedRequest] = useState<MakeUpRequest | null>(null);
  const [isRecommendationModalOpen, setIsRecommendationModalOpen] = useState(false);

  // AI analysis state (per selected request — no auto-fetch on render)
  const [aiLoading, setAiLoading] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);

  // Treatment decision state (reset when switching requests)
  const [treatMode, setTreatMode] = useState<'rejected' | 'today' | 'other' | null>(null);
  const [treatDate, setTreatDate] = useState('');
  const [treatError, setTreatError] = useState<string | null>(null);
  const [isTreating, setIsTreating] = useState(false);

  useEffect(() => {
    setTreatMode(null);
    setTreatDate('');
    setTreatError(null);
    setAiError(null);
  }, [selectedRequest?.id]);

  // Filter requests by active school session, status, level and search text
  const filteredRequests = requests.filter((req) => {
    // School Session isolation
    if (activeSession && req.schoolSessionId !== activeSession.id) {
      return false;
    }
    // Status filter
    if (statusFilter !== 'ALL' && req.status !== statusFilter) {
      return false;
    }
    // Level filter
    if (levelFilter !== 'ALL' && req.level !== levelFilter) {
      return false;
    }
    // Source Status filter
    if (sourceStatusFilter !== 'ALL' && req.sourceStatus !== sourceStatusFilter) {
      return false;
    }
    // Treatment category filter (shared interpretation: source colors first)
    if (treatmentFilter !== 'ALL' && categorizeRequest(req, slots, getTodayInAlgiers()) !== treatmentFilter) {
      return false;
    }
    // Search query
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase();
      const match =
        req.id.toLowerCase().includes(q) ||
        req.studentName.toLowerCase().includes(q) ||
        req.studentPhone.toLowerCase().includes(q) ||
        req.missedLessonTitle.toLowerCase().includes(q) ||
        req.regularTeacherName.toLowerCase().includes(q);
      if (!match) return false;
    }
    return true;
  });

  // Action: Save Availability Change
  const handleAvailabilityChange = (
    req: MakeUpRequest,
    newAvail: AvailabilityStatus,
    notes?: string
  ) => {
    let nextStatus: RequestStatus = req.status;
    if (newAvail === 'CONTACT_ATTEMPTED' && req.status === 'NEW') {
      nextStatus = 'AWAITING_STUDENT';
    } else if (newAvail === 'AVAILABILITY_CONFIRMED' && (req.status === 'AWAITING_STUDENT' || req.status === 'READY_FOR_REVIEW')) {
      nextStatus = 'APPROVED';
    } else if (newAvail === 'BOOKING_CONFIRMED') {
      nextStatus = 'CONFIRMED';
    } else if (newAvail === 'CANCELLED_BY_STUDENT') {
      nextStatus = 'CANCELLED';
    }

    const updated: MakeUpRequest = {
      ...req,
      availabilityStatus: newAvail,
      availabilityNotes: notes !== undefined ? notes : req.availabilityNotes,
      status: nextStatus,
      auditLog: [
        {
          id: 'aud-' + Date.now(),
          timestamp: new Date().toLocaleString(),
          action: 'AVAILABILITY_UPDATE',
          performedBy: t.common.coordinator,
          details: `${newAvail}${notes ? ` (Notes: ${notes})` : ''}`,
        },
        ...req.auditLog,
      ],
    };
    onUpdateRequest(updated);
    if (selectedRequest && selectedRequest.id === req.id) {
      setSelectedRequest(updated);
    }
  };

  // Action: Approve Proposed Slot from Engine
  const handleApproveSlot = (slotId: string) => {
    if (!selectedRequest) return;
    const targetSlot = slots.find((s) => s.id === slotId);
    if (!targetSlot) return;

    const updated: MakeUpRequest = {
      ...selectedRequest,
      proposedSlotId: slotId,
      confirmedSlotId: slotId,
      status: 'APPROVED',
      availabilityStatus: 'BOOKING_APPROVED',
      auditLog: [
        {
          id: 'aud-' + Date.now(),
          timestamp: new Date().toLocaleString(),
          action: 'SLOT_APPROVED',
          performedBy: t.common.coordinator,
          details: `${targetSlot.dayOfWeek} ${targetSlot.date} ${targetSlot.startTime} (${targetSlot.teacherName})`,
        },
        ...selectedRequest.auditLog,
      ],
    };
    onUpdateRequest(updated);
    setSelectedRequest(updated);
    setIsRecommendationModalOpen(false);
  };

  // Action: Update Zoom Link & Status
  const handleUpdateZoom = (
    req: MakeUpRequest,
    zoomLink: string,
    zoomStatus: ZoomLinkStatus
  ) => {
    const updated: MakeUpRequest = {
      ...req,
      zoomLink,
      zoomStatus,
      zoomSentAt: zoomStatus === 'SENT' ? new Date().toLocaleString() : req.zoomSentAt,
      status: zoomStatus === 'SENT' ? 'CONFIRMED' : req.status,
      auditLog: [
        {
          id: 'aud-' + Date.now(),
          timestamp: new Date().toLocaleString(),
          action: 'ZOOM_UPDATE',
          performedBy: t.common.coordinator,
          details: `${zoomStatus} : ${zoomLink}`,
        },
        ...req.auditLog,
      ],
    };
    onUpdateRequest(updated);
    if (selectedRequest && selectedRequest.id === req.id) {
      setSelectedRequest(updated);
    }
  };

  // Action: AI analysis (explicit click only — never on render/refresh)
  const handleAnalyze = async (req: MakeUpRequest, retry = false) => {
    if (aiLoading) return;
    setAiLoading(true);
    setAiError(null);
    try {
      const res = retry
        ? await AIClient.retryAnalysis(req.id)
        : await AIClient.analyzeRequest(req.id);
      if (res.request) {
        onUpdateRequest(res.request);
        setSelectedRequest(res.request);
      }
    } catch (err: any) {
      if (err.message === 'UNAUTHORIZED') {
        setAiError('Session expirée. Reconnectez-vous.');
      } else if (err.analysis) {
        // Server retained the request and marked analysis FAILED.
        onUpdateRequest({ ...req, aiAnalysis: err.analysis });
        setSelectedRequest({ ...req, aiAnalysis: err.analysis });
        setAiError(err.serverMessage || 'Analyse IA impossible pour le moment.');
      } else {
        setAiError(err.serverMessage || 'Analyse IA indisponible. Demande conservée.');
      }
    } finally {
      setAiLoading(false);
    }
  };

  // Action: Record an explicit treatment decision (reject / schedule today /
  // schedule another day). Writes sourceStatus + workflow status + assignment
  // together with an audit entry. Never invents a session: slot confirmation
  // uses the engine-validated proposal, date decisions stay inside the
  // request's school-session range.
  const handleTreatDecision = async () => {
    if (!selectedRequest || !treatMode || isTreating) return;
    setTreatError(null);
    const req = selectedRequest;
    const today = getTodayInAlgiers();

    if (treatMode === 'rejected') {
      if (req.status === 'CANCELLED' && req.sourceStatus === 'rejected') return;
      setIsTreating(true);
      try {
        const updated: MakeUpRequest = {
          ...req,
          status: 'CANCELLED',
          sourceStatus: 'rejected',
          auditLog: [
            {
              id: 'aud-' + Date.now(),
              timestamp: new Date().toLocaleString(),
              action: 'TREATMENT_DECISION',
              performedBy: t.common.coordinator,
              details: 'Demande rejetée par décision manuelle.',
            },
            ...req.auditLog,
          ],
        };
        onUpdateRequest(updated);
        setSelectedRequest(updated);
        setTreatMode(null);
      } finally {
        setIsTreating(false);
      }
      return;
    }

    // Scheduling decision: resolve and validate the target date first.
    let targetDate = today;
    if (treatMode === 'other') {
      const raw = treatDate.trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
        setTreatError('Choisissez une date valide (AAAA-MM-JJ) pour planifier un autre jour.');
        return;
      }
      targetDate = raw;
    }
    if (activeSession?.startDate && targetDate < activeSession.startDate) {
      setTreatError(`La date ${targetDate} précède le début de la session (${activeSession.startDate}).`);
      return;
    }
    if (activeSession?.endDate && targetDate > activeSession.endDate) {
      setTreatError(`La date ${targetDate} dépasse la fin de la session (${activeSession.endDate}).`);
      return;
    }

    setIsTreating(true);
    try {
      const slot = req.proposedSlotId ? slots.find((s) => s.id === req.proposedSlotId) : undefined;
      const plannedToday = treatMode === 'today';
      const updated: MakeUpRequest = {
        ...req,
        status: 'APPROVED',
        sourceStatus: plannedToday ? 'planned_today' : 'planned_other_day',
        scheduledDate: targetDate,
        ...(slot
          ? {
              confirmedSlotId: slot.id,
              availabilityStatus: 'BOOKING_APPROVED' as AvailabilityStatus,
            }
          : {}),
        auditLog: [
          {
            id: 'aud-' + Date.now(),
            timestamp: new Date().toLocaleString(),
            action: 'TREATMENT_DECISION',
            performedBy: t.common.coordinator,
            details: plannedToday
              ? `Planifiée pour aujourd’hui (${targetDate})${slot ? ` — créneau ${slot.dayOfWeek} ${slot.date} ${slot.startTime} (${slot.teacherName})` : ' — sans créneau assigné, à vérifier'}.`
              : `Planifiée pour le ${targetDate}${slot ? ` — créneau ${slot.dayOfWeek} ${slot.date} ${slot.startTime} (${slot.teacherName})` : ' — sans créneau assigné, à vérifier'}.`,
          },
          ...req.auditLog,
        ],
      };
      onUpdateRequest(updated);
      setSelectedRequest(updated);
      setTreatMode(null);
    } finally {
      setIsTreating(false);
    }
  };

  const getStatusBadge = (status: RequestStatus) => {
    const label = t.statuses[status] || status;
    switch (status) {
      case 'NEW':
        return <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-blue-500/15 text-blue-200">{label}</span>;
      case 'READY_FOR_REVIEW':
        return <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-amber-500/15 text-amber-200">{label}</span>;
      case 'AWAITING_STUDENT':
        return <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-orange-500/15 text-orange-200">{label}</span>;
      case 'APPROVED':
        return <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-purple-500/15 text-purple-200">{label}</span>;
      case 'CONFIRMED':
        return <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-500/15 text-emerald-200">{label}</span>;
      case 'COMPLETED':
        return <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-white/10 text-neutral-100">{label}</span>;
      case 'CANCELLED':
        return <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-red-500/15 text-red-200">{label}</span>;
      case 'NEEDS_REVIEW':
        return <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-rose-500/15 text-rose-200">{label}</span>;
      case 'TREATED':
        return <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-purple-500/15 text-purple-200">{label}</span>;
      default:
        return <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-white/10 text-neutral-300">{label}</span>;
    }
  };

  const getSourceStatusBadge = (sourceStatus?: string) => {
    switch (sourceStatus) {
      case 'planned_other_day':
        return <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-amber-500/15 text-amber-200" title="Planifié pour un autre jour (Jaune)">Planifié autre jour</span>;
      case 'planned_today':
        return <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-500/15 text-emerald-200" title="Planifié pour aujourd'hui (Vert)">Planifié aujourd'hui</span>;
      case 'rejected':
        return <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-red-500/15 text-red-200" title="Refusé (Rouge)">Refusé</span>;
      case 'needs_review':
        return <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-rose-500/15 text-rose-200" title="Formatage ambigu ou mixte">À vérifier</span>;
      case 'untreated':
      default:
        return <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-white/10 text-neutral-400" title="Non traité / Non coloré">Non traité</span>;
    }
  };

  return (
    <PageContainer className="space-y-4 max-w-7xl mx-auto">
      {/* Control Bar: Search, Filters, Add Request */}
      <PageSection className="bg-[#0B0B0D] p-4 rounded-xl border border-white/10 shadow-2xs flex flex-col xl:flex-row items-stretch xl:items-center justify-between gap-3">
        {/* Search */}
        <div className="relative flex-1 min-w-0">
          <Search className="w-4 h-4 text-neutral-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder={t.requests.searchPlaceholder}
            className="w-full pl-9 pr-4 py-2 text-xs rounded-lg border border-white/10 bg-black/60 text-neutral-100 placeholder:text-neutral-400 focus:bg-black/60 focus:outline-none focus:ring-2 focus:ring-red-500/20 focus:border-red-500"
          />
        </div>

        {/* Filters */}
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          {/* Status Filter */}
          <div className="flex items-center gap-1.5 text-xs">
            <span className="text-neutral-400 text-[11px] font-medium hidden sm:inline">{t.common.status}:</span>
            <select
              aria-label="Filter by status"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="text-xs px-2.5 py-2 max-w-full rounded-lg border border-white/10 bg-black/60 font-medium text-neutral-100 focus:outline-none focus:ring-2 focus:ring-red-500/20 cursor-pointer"
            >
              <option value="ALL">{t.requests.allStatuses}</option>
              <option value="NEW">{t.statuses.NEW}</option>
              <option value="READY_FOR_REVIEW">{t.statuses.READY_FOR_REVIEW}</option>
              <option value="AWAITING_STUDENT">{t.statuses.AWAITING_STUDENT}</option>
              <option value="APPROVED">{t.statuses.APPROVED}</option>
              <option value="CONFIRMED">{t.statuses.CONFIRMED}</option>
              <option value="CANCELLED">{t.statuses.CANCELLED}</option>
            </select>
          </div>

          {/* Level Filter */}
          <div className="flex items-center gap-1.5 text-xs">
            <span className="text-neutral-400 text-[11px] font-medium hidden sm:inline">{t.common.level}:</span>
            <select
              aria-label="Filter by level"
              value={levelFilter}
              onChange={(e) => setLevelFilter(e.target.value)}
              className="text-xs px-2.5 py-2 max-w-full rounded-lg border border-white/10 bg-black/60 font-medium text-neutral-100 focus:outline-none focus:ring-2 focus:ring-red-500/20 cursor-pointer"
            >
              <option value="ALL">{t.requests.allLevels}</option>
              <option value="A1.1">A1.1</option>
              <option value="A1.2">A1.2</option>
              <option value="A2.1">A2.1</option>
              <option value="A2.2">A2.2</option>
              <option value="B1.1">B1.1</option>
              <option value="B1.2">B1.2</option>
            </select>
          </div>

          {/* Source Status Filter */}
          <div className="flex items-center gap-1.5 text-xs">
            <span className="text-neutral-400 text-[11px] font-medium hidden sm:inline">Source Sheet:</span>
            <select
              aria-label="Filter by Google Sheet source status"
              value={sourceStatusFilter}
              onChange={(e) => setSourceStatusFilter(e.target.value)}
              className="text-xs px-2.5 py-2 max-w-full rounded-lg border border-white/10 bg-black/60 font-medium text-neutral-100 focus:outline-none focus:ring-2 focus:ring-red-500/20 cursor-pointer"
            >
              <option value="ALL">Tous statuts source</option>
              <option value="planned_today">Planifié aujourd'hui (Vert)</option>
              <option value="planned_other_day">Planifié autre jour (Jaune)</option>
              <option value="rejected">Refusé (Rouge)</option>
              <option value="untreated">Non traité (Défaut)</option>
              <option value="needs_review">À vérifier (Ambigu)</option>
            </select>
          </div>

          {/* Treatment Category Filter (shared business interpretation) */}
          <div className="flex items-center gap-1.5 text-xs">
            <span className="text-neutral-400 text-[11px] font-medium hidden sm:inline">Traitement :</span>
            <select
              aria-label="Filter by treatment category"
              value={treatmentFilter}
              onChange={(e) => setTreatmentFilter(e.target.value as 'ALL' | TreatmentCategory)}
              className="text-xs px-2.5 py-2 max-w-full rounded-lg border border-white/10 bg-black/60 font-medium text-neutral-100 focus:outline-none focus:ring-2 focus:ring-red-500/20 cursor-pointer"
            >
              <option value="ALL">Tous traitements</option>
              {(Object.keys(TREATMENT_CATEGORY_LABELS) as TreatmentCategory[]).map((cat) => (
                <option key={cat} value={cat}>
                  {TREATMENT_CATEGORY_LABELS[cat]}
                </option>
              ))}
            </select>
          </div>
        </div>
      </PageSection>

      {/* Main Content Layout: Table/List and Selected Request Drawer */}
      <PageSection className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
        {/* Left Side: Requests Table */}
        <div className={`${selectedRequest ? 'lg:col-span-7' : 'lg:col-span-12'} min-w-0 bg-[#0B0B0D] rounded-xl border border-white/10 shadow-2xs overflow-hidden transition-all`}>
          <div className="px-5 py-3 border-b border-white/10 flex items-center justify-between text-xs text-neutral-400">
            <span className="font-semibold text-neutral-100">
              {t.requests.displayedCount.replace('{count}', filteredRequests.length.toString())}
            </span>
            <span>{t.requests.sortBySubmission}</span>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-white/5 border-b border-white/10 text-neutral-400 font-semibold uppercase text-[10px] tracking-wider">
                <tr>
                  <th className="px-4 py-3">{t.requests.colRefStudent}</th>
                  <th className="px-4 py-3">{t.requests.colLevelCourse}</th>
                  <th className="px-4 py-3">{t.requests.colStatus}</th>
                  <th className="px-4 py-3">Source Sheet</th>
                  <th className="px-4 py-3">{t.requests.colAvailability}</th>
                  <th className="px-4 py-3 text-right">{t.requests.colAction}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/10">
                {filteredRequests.map((req) => {
                  const isSelected = selectedRequest?.id === req.id;
                  return (
                    <tr
                      key={req.id}
                      onClick={() => setSelectedRequest(req)}
                      className={`hover:bg-white/5 transition cursor-pointer ${
                        isSelected ? 'bg-red-500/10 font-medium' : ''
                      }`}
                    >
                      <td className="px-4 py-3">
                        <div className="font-bold text-white text-xs">{req.studentName}</div>
                        <div className="text-[11px] text-neutral-400">{req.studentPhone}</div>
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-1.5">
                          <span className="font-bold text-white px-1.5 py-0.2 rounded bg-white/10 text-[11px]">
                            {req.level}
                          </span>
                          <span className="text-neutral-300 truncate max-w-[160px]">{req.missedLessonTitle}</span>
                        </div>
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        {getStatusBadge(req.status)}
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        {getSourceStatusBadge(req.sourceStatus)}
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        <span className="text-[11px] text-neutral-400 block">
                          {t.availability[req.availabilityStatus] || req.availabilityStatus}
                        </span>
                        {req.zoomStatus === 'SENT' ? (
                          <span className="text-[10px] font-bold text-emerald-600 flex items-center gap-1 mt-0.5">
                            <Video className="w-3 h-3" /> Zoom OK
                          </span>
                        ) : req.zoomStatus === 'READY_TO_SEND' ? (
                          <span className="text-[10px] font-bold text-blue-600 flex items-center gap-1 mt-0.5">
                            <Video className="w-3 h-3" /> Zoom Ready
                          </span>
                        ) : null}
                      </td>
                      <td className="px-4 py-3 text-right">
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            setSelectedRequest(req);
                          }}
                          className="px-2.5 py-1 text-xs rounded border border-white/10 hover:border-white/20 bg-white/5 text-neutral-300 hover:text-white hover:bg-white/10 transition cursor-pointer"
                        >
                          {t.common.details}
                        </button>
                      </td>
                    </tr>
                  );
                })}

                {filteredRequests.length === 0 && (
                  <tr>
                    <td colSpan={6} className="py-12 text-center text-neutral-400 text-xs">
                      {t.requests.emptyRequests}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>

        {/* Right Side: Detailed Request Inspector Drawer */}
        {selectedRequest && (
          <div className="lg:col-span-5 min-w-0 bg-[#0B0B0D] text-neutral-100 rounded-xl border border-white/10 shadow-lg p-5 space-y-5 lg:sticky lg:top-20">
            {/* Drawer Header */}
            <div className="flex items-start justify-between pb-3 border-b border-white/10">
              <div>
                <div className="flex items-center gap-2">
                  {getStatusBadge(selectedRequest.status)}
                </div>
                <h3 className="text-base font-bold text-white mt-1">
                  {selectedRequest.studentName}
                </h3>
                <p className="text-xs text-neutral-400">
                  {selectedRequest.studentPhone} · Telegram: {selectedRequest.studentTelegram || 'N/A'}
                </p>
              </div>
              <button
                onClick={() => setSelectedRequest(null)}
                className="p-1 rounded-lg text-neutral-400 hover:text-white hover:bg-white/10 transition cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Context Card */}
            <div className="bg-white/5 rounded-lg p-3 text-xs space-y-1.5 border border-white/10">
              <div className="flex justify-between gap-3">
                <span className="text-neutral-400">{t.requests.regularGroup}</span>
                <span className="font-semibold text-neutral-100 text-right">{selectedRequest.regularGroupId ? `${selectedRequest.regularGroupId} (${selectedRequest.level})` : `${selectedRequest.level} · groupe non vérifié`}</span>
              </div>
              <div className="flex justify-between gap-3">
                <span className="text-neutral-400">{t.requests.regularSchedule}</span>
                <span className="font-semibold text-neutral-100 text-right">{selectedRequest.regularSchedule || 'Horaire non vérifié'}</span>
              </div>
              <div className="flex justify-between gap-3">
                <span className="text-neutral-400">{t.requests.absenceReason}</span>
                <span className="italic text-neutral-300">{selectedRequest.reason}</span>
              </div>
              <div className="flex justify-between gap-3">
                <span className="text-neutral-400">Soumis le</span>
                <span className="font-semibold text-neutral-100" title="Horodateur original du formulaire">
                  {selectedRequest.submittedAtRaw || selectedRequest.submissionDate}
                </span>
              </div>
              {selectedRequest.scheduledDate && (
                <div className="flex justify-between gap-3">
                  <span className="text-neutral-400">Séance planifiée</span>
                  <span className="font-semibold text-neutral-100 font-mono">{selectedRequest.scheduledDate}</span>
                </div>
              )}
            </div>

            {/* AI Analysis Card — interpretation, clearly labeled, never authoritative */}
            <div className="rounded-xl border border-violet-500/30 bg-violet-500/15 p-3.5 space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold flex items-center gap-1.5 text-violet-200">
                  <Sparkles className="w-4 h-4" /> Analyse IA — interprétation à vérifier
                </span>
                {selectedRequest.aiAnalysis?.status === 'AVAILABLE' && (
                  <span className="text-[10px] text-violet-600 font-mono">
                    {selectedRequest.aiAnalysis.model} · {selectedRequest.aiAnalysis.analyzedAt.slice(0, 10)}
                  </span>
                )}
              </div>

              {selectedRequest.aiAnalysis?.status === 'AVAILABLE' ? (
                <div className="space-y-2 text-xs text-neutral-300">
                  <p className="leading-relaxed">{selectedRequest.aiAnalysis.summary}</p>
                  {selectedRequest.aiAnalysis.missingInformation.length > 0 && (
                    <div>
                      <p className="font-bold text-amber-200">Informations manquantes :</p>
                      <ul className="list-disc list-inside text-amber-200">
                        {selectedRequest.aiAnalysis.missingInformation.map((m, i) => (
                          <li key={i}>{m}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {selectedRequest.aiAnalysis.ambiguities.length > 0 && (
                    <div>
                      <p className="font-bold text-neutral-100">Points à vérifier :</p>
                      <ul className="list-disc list-inside">
                        {selectedRequest.aiAnalysis.ambiguities.map((m, i) => (
                          <li key={i}>{m}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {selectedRequest.aiAnalysis.suggestedQuestions.length > 0 && (
                    <div>
                      <p className="font-bold text-neutral-100">Questions à trancher :</p>
                      <ul className="list-disc list-inside">
                        {selectedRequest.aiAnalysis.suggestedQuestions.map((m, i) => (
                          <li key={i}>{m}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {selectedRequest.aiAnalysis.needsManualContact && (
                    <p className="font-bold text-orange-200">
                      Contact manuel recommandé{selectedRequest.aiAnalysis.contactReason ? ` : ${selectedRequest.aiAnalysis.contactReason}` : '.'}
                    </p>
                  )}
                  <button
                    onClick={() => handleAnalyze(selectedRequest, true)}
                    disabled={aiLoading}
                    className="text-[11px] font-bold text-violet-300 hover:text-violet-200 underline disabled:opacity-50 cursor-pointer"
                  >
                    {aiLoading ? 'Analyse en cours…' : selectedRequest.aiAnalysis.sourceHash !== undefined && aiError ? 'Réessayer l’analyse' : 'Réanalyser (la source a changé ou sur demande)'}
                  </button>
                </div>
              ) : selectedRequest.aiAnalysis?.status === 'FAILED' || selectedRequest.aiAnalysis?.status === 'UNAVAILABLE' || selectedRequest.aiAnalysis?.status === 'STALE' ? (
                <div className="space-y-2 text-xs">
                  <p className="text-neutral-400">
                    {selectedRequest.aiAnalysis.status === 'STALE'
                      ? 'La demande a été modifiée depuis la dernière analyse.'
                      : selectedRequest.aiAnalysis.status === 'UNAVAILABLE'
                        ? 'Analyse IA non configurée côté serveur.'
                        : 'La dernière analyse a échoué. La demande d’origine est conservée.'}
                  </p>
                  <button
                    onClick={() => handleAnalyze(selectedRequest, true)}
                    disabled={aiLoading}
                    className="px-3 py-1.5 rounded-lg bg-violet-700 hover:bg-violet-800 disabled:opacity-50 text-white font-bold text-[11px] transition cursor-pointer"
                  >
                    {aiLoading ? 'Analyse en cours…' : 'Réessayer l’analyse'}
                  </button>
                </div>
              ) : (
                <div className="space-y-2 text-xs">
                  <p className="text-neutral-400 leading-relaxed">
                    Aucune analyse pour l’instant. L’analyse résume la demande et détecte les informations manquantes pour l’arbitrage interne — sans jamais modifier les données source.
                  </p>
                  <button
                    onClick={() => handleAnalyze(selectedRequest)}
                    disabled={aiLoading}
                    className="px-3 py-1.5 rounded-lg bg-violet-700 hover:bg-violet-800 disabled:opacity-50 text-white font-bold text-[11px] transition cursor-pointer"
                  >
                    {aiLoading ? 'Analyse en cours…' : 'Analyser cette demande'}
                  </button>
                </div>
              )}
              {aiError && (
                <p className="text-[11px] font-semibold text-red-200 bg-red-500/15 border border-red-500/30 rounded-lg px-2.5 py-1.5">
                  {aiError}
                </p>
              )}
            </div>

            {/* Treatment decision: internal only — sets status, never contacts */}
            <div className="rounded-xl border border-white/10 p-3.5 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-bold text-neutral-100">
                  Décision de traitement
                </span>
                {getSourceStatusBadge(selectedRequest.sourceStatus)}
              </div>
              {selectedRequest.scheduledDate && (
                <p className="text-[11px] text-neutral-400">
                  Séance planifiée : <span className="font-bold text-white font-mono">{selectedRequest.scheduledDate}</span>
                </p>
              )}
              <div className="grid grid-cols-3 gap-1.5">
                {(
                  [
                    ['rejected', 'Rejeter'],
                    ['today', "Aujourd'hui"],
                    ['other', 'Autre jour'],
                  ] as const
                ).map(([mode, label]) => (
                  <button
                    key={mode}
                    onClick={() => {
                      setTreatMode(mode);
                      setTreatError(null);
                      if (mode === 'other' && !treatDate) {
                        const t = new Date(getTodayInAlgiers() + 'T12:00:00Z');
                        setTreatDate(new Date(t.getTime() + 86400000).toISOString().slice(0, 10));
                      }
                    }}
                    aria-pressed={treatMode === mode}
                    className={`px-2 py-1.5 rounded-lg text-[11px] font-bold border transition cursor-pointer ${
                      treatMode === mode
                        ? mode === 'rejected'
                          ? 'bg-red-600 text-white border-red-600'
                          : mode === 'today'
                            ? 'bg-emerald-600 text-white border-emerald-600'
                            : 'bg-amber-500 text-white border-amber-500'
                        : 'bg-white/5 text-neutral-300 border-white/10 hover:border-white/20'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
              {treatMode === 'other' && (
                <div>
                  <label className="block text-[11px] font-semibold text-neutral-400 mb-1">
                    Date de la séance (dans la session en cours)
                  </label>
                  <input
                    type="date"
                    value={treatDate}
                    min={activeSession?.startDate}
                    max={activeSession?.endDate}
                    onChange={(e) => setTreatDate(e.target.value)}
                    className="w-full text-xs p-2 rounded-lg border border-white/10 bg-black/60 text-neutral-100 focus:outline-none focus:ring-1 focus:ring-red-500"
                  />
                </div>
              )}
              {treatError && (
                <p className="text-[11px] font-semibold text-red-200 bg-red-500/15 border border-red-500/30 rounded-lg px-2.5 py-1.5">
                  {treatError}
                </p>
              )}
              {treatMode && (
                <button
                  onClick={handleTreatDecision}
                  disabled={isTreating}
                  className="w-full py-2 px-3 rounded-lg bg-white/10 border border-white/10 hover:bg-white/15 disabled:opacity-50 text-white font-bold text-xs transition cursor-pointer"
                >
                  {isTreating ? 'Enregistrement…' : 'Appliquer la décision'}
                </button>
              )}
            </div>

            <div className="p-3.5 rounded-xl bg-gradient-to-br from-neutral-900 to-neutral-800 text-white space-y-2">              <div className="flex items-center justify-between">
                <span className="text-xs font-bold flex items-center gap-1.5 text-amber-400">
                  <Sparkles className="w-4 h-4" /> {t.requests.engineBoxTitle}
                </span>
                <span className="text-[10px] bg-white/10 px-2 py-0.5 rounded text-neutral-300">
                  {t.requests.engineBoxBadge}
                </span>
              </div>
              <p className="text-[11px] text-neutral-300 leading-relaxed">
                {t.requests.engineBoxDesc}
              </p>
              <button
                onClick={() => setIsRecommendationModalOpen(true)}
                className="w-full mt-2 bg-red-600 hover:bg-red-700 text-white font-bold text-xs py-2 px-3 rounded-lg flex items-center justify-center gap-1.5 transition shadow-sm cursor-pointer"
              >
                <Sparkles className="w-3.5 h-3.5" />
                <span>{t.requests.consultRecommendationsBtn}</span>
              </button>
            </div>

            {/* Manual Availability Status Tracker */}
            <div className="space-y-2 pt-2 border-t border-white/10">
              <label className="text-xs font-bold text-neutral-100 flex items-center gap-1">
                <UserCheck className="w-3.5 h-3.5 text-red-600" />
                <span>{t.requests.availabilityTrackerTitle}</span>
              </label>
              <select
                aria-label="Availability Status"
                value={selectedRequest.availabilityStatus}
                onChange={(e) =>
                  handleAvailabilityChange(
                    selectedRequest,
                    e.target.value as AvailabilityStatus
                  )
                }
                className="w-full text-xs p-2 rounded-lg border border-white/10 bg-black/60 font-medium text-neutral-100 focus:outline-none focus:ring-2 focus:ring-red-500/20 cursor-pointer"
              >
                <option value="NOT_CHECKED">{t.availability.NOT_CHECKED}</option>
                <option value="CONTACT_ATTEMPTED">{t.availability.CONTACT_ATTEMPTED}</option>
                <option value="AVAILABILITY_CONFIRMED">{t.availability.AVAILABILITY_CONFIRMED}</option>
                <option value="ALTERNATIVE_REQUESTED">{t.availability.ALTERNATIVE_REQUESTED}</option>
                <option value="BOOKING_APPROVED">{t.availability.BOOKING_APPROVED}</option>
                <option value="BOOKING_CONFIRMED">{t.availability.BOOKING_CONFIRMED}</option>
                <option value="CANCELLED_BY_STUDENT">{t.availability.CANCELLED_BY_STUDENT}</option>
              </select>

              {/* Notes textarea */}
              <div className="pt-1">
                <span className="text-[11px] text-neutral-400 block mb-1">{t.requests.telegramNotesLabel}</span>
                <textarea
                  value={selectedRequest.availabilityNotes || ''}
                  onChange={(e) =>
                    handleAvailabilityChange(
                      selectedRequest,
                      selectedRequest.availabilityStatus,
                      e.target.value
                    )
                  }
                  placeholder={t.requests.telegramNotesPlaceholder}
                  rows={2}
                  className="w-full text-xs p-2 rounded-lg border border-white/10 bg-black/60 focus:bg-black/60 focus:outline-none focus:ring-1 focus:ring-red-500 text-neutral-100"
                />
              </div>
            </div>

            {/* Audit Log Trail */}
            <div className="pt-2 border-t border-white/10">
              <span className="text-xs font-bold text-neutral-300 flex items-center gap-1.5 mb-2">
                <History className="w-3.5 h-3.5 text-neutral-400" />
                <span>{t.requests.auditTitle.replace('{count}', selectedRequest.auditLog.length.toString())}</span>
              </span>
              <div className="space-y-1.5 max-h-36 overflow-y-auto text-[11px]">
                {selectedRequest.auditLog.map((log) => (
                  <div key={log.id} className="p-2 bg-white/5 rounded border border-white/10 text-neutral-400">
                    <div className="flex justify-between font-semibold text-neutral-100">
                      <span>{log.action}</span>
                      <span className="text-neutral-400 font-mono text-[10px]">{log.timestamp}</span>
                    </div>
                    <p className="mt-0.5">{log.details}</p>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </PageSection>

      {/* Engine Modal Component */}
      {isRecommendationModalOpen && selectedRequest && (
        <SlotRecommendationModal
          request={selectedRequest}
          allSlots={slots}
          timetable={timetable}
          allRequests={requests}
          schedulingConfig={schedulingConfig}
          onClose={() => setIsRecommendationModalOpen(false)}
          onApproveSlot={handleApproveSlot}
        />
      )}
    </PageContainer>
  );
};
