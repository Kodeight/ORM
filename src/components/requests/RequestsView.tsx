import React, { useState } from 'react';
import {
  Search,
  Plus,
  Sparkles,
  Video,
  X,
  Copy,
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
import { TelegramTemplate } from '../../services/storage';
import { useLanguage } from '../../i18n/LanguageContext';

interface RequestsViewProps {
  requests: MakeUpRequest[];
  slots: MakeUpSlot[];
  timetable: TimetableSlot[];
  activeSession: SchoolSession | undefined;
  schedulingConfig: SchedulingRuleConfig;
  telegramTemplates: TelegramTemplate[];
  onUpdateRequest: (updated: MakeUpRequest) => void;
  initialFilter?: string;
}

export const RequestsView: React.FC<RequestsViewProps> = ({
  requests,
  slots,
  timetable,
  activeSession,
  schedulingConfig,
  telegramTemplates,
  onUpdateRequest,
  initialFilter,
}) => {
  const { t } = useLanguage();
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<string>(initialFilter || 'ALL');
  const [levelFilter, setLevelFilter] = useState<string>('ALL');
  const [sourceStatusFilter, setSourceStatusFilter] = useState<string>('ALL');
  const [selectedRequest, setSelectedRequest] = useState<MakeUpRequest | null>(null);
  const [isRecommendationModalOpen, setIsRecommendationModalOpen] = useState(false);
  const [copiedTemplateId, setCopiedTemplateId] = useState<string | null>(null);

  // New Request Quick Form Modal State
  const [isNewRequestModalOpen, setIsNewRequestModalOpen] = useState(false);
  const [newStudentName, setNewStudentName] = useState('');
  const [newStudentPhone, setNewStudentPhone] = useState('');
  const [newLevel, setNewLevel] = useState('A1.2');
  const [newLessonTitle, setNewLessonTitle] = useState('');
  const [newReason, setNewReason] = useState('Absence');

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

  // Quick Create New Request
  const handleCreateNewRequest = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newStudentName.trim()) return;

    const newReq: MakeUpRequest = {
      id: `REQ-${Date.now().toString().slice(-4)}`,
      schoolSessionId: activeSession ? activeSession.id : 'sess-sept-2026',
      studentId: `stu-custom-${Date.now()}`,
      studentName: newStudentName,
      studentPhone: newStudentPhone || '+33 6 00 00 00 00',
      studentTelegram: `@${newStudentName.toLowerCase().replace(/\s+/g, '_')}`,
      level: newLevel,
      regularGroupId: `GRP-${newLevel}-SOIR`,
      regularSchedule: 'Mardi & Jeudi 18:00 - 20:00',
      regularTeacherId: 't-weber',
      regularTeacherName: 'Herr Lukas Weber',
      missedLessonNumber: 5,
      missedLessonTitle: newLessonTitle || `${newLevel}`,
      missedDate: new Date().toISOString().split('T')[0],
      reason: newReason,
      submissionDate: new Date().toISOString().split('T')[0],
      status: 'NEW',
      priority: 'NORMAL',
      availabilityStatus: 'NOT_CHECKED',
      zoomStatus: 'MISSING',
      auditLog: [
        {
          id: 'aud-' + Date.now(),
          timestamp: new Date().toLocaleString(),
          action: 'MANUAL_ENTRY',
          performedBy: t.common.coordinator,
          details: 'Creation',
        },
      ],
    };

    onUpdateRequest(newReq);
    setIsNewRequestModalOpen(false);
    setNewStudentName('');
    setNewLessonTitle('');
    setSelectedRequest(newReq);
  };

  // Helper to copy Telegram template to clipboard
  const handleCopyTelegramText = (template: TelegramTemplate, req: MakeUpRequest) => {
    const proposedSlot = slots.find((s) => s.id === req.proposedSlotId || s.id === req.confirmedSlotId);
    let rendered = template.content
      .replace(/{nom_etudiant}/g, req.studentName)
      .replace(/{lecon_manquee}/g, req.missedLessonTitle)
      .replace(/{jour_date}/g, proposedSlot ? `${proposedSlot.dayOfWeek} ${proposedSlot.date}` : 'TBD')
      .replace(/{horaire}/g, proposedSlot ? `${proposedSlot.startTime} - ${proposedSlot.endTime}` : '18:00')
      .replace(/{nom_professeur}/g, proposedSlot ? proposedSlot.teacherName : req.regularTeacherName)
      .replace(/{lien_zoom}/g, req.zoomLink || 'https://odak.zoom.us/j/...');

    navigator.clipboard.writeText(rendered);
    setCopiedTemplateId(template.id);
    setTimeout(() => setCopiedTemplateId(null), 2500);
  };

  const getStatusBadge = (status: RequestStatus) => {
    const label = t.statuses[status] || status;
    switch (status) {
      case 'NEW':
        return <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-blue-100 text-blue-800">{label}</span>;
      case 'READY_FOR_REVIEW':
        return <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-amber-100 text-amber-800">{label}</span>;
      case 'AWAITING_STUDENT':
        return <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-orange-100 text-orange-800">{label}</span>;
      case 'APPROVED':
        return <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-purple-100 text-purple-800">{label}</span>;
      case 'CONFIRMED':
        return <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-100 text-emerald-800">{label}</span>;
      case 'COMPLETED':
        return <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-neutral-200 text-neutral-800">{label}</span>;
      case 'CANCELLED':
        return <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-red-100 text-red-800">{label}</span>;
      case 'NEEDS_REVIEW':
        return <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-rose-100 text-rose-800">{label}</span>;
      case 'TREATED':
        return <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-purple-100 text-purple-800">{label}</span>;
      default:
        return <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-neutral-100 text-neutral-700">{label}</span>;
    }
  };

  const getSourceStatusBadge = (sourceStatus?: string) => {
    switch (sourceStatus) {
      case 'planned_other_day':
        return <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-amber-100 text-amber-800" title="Planifié pour un autre jour (Jaune)">Planifié autre jour</span>;
      case 'planned_today':
        return <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-100 text-emerald-800" title="Planifié pour aujourd'hui (Vert)">Planifié aujourd'hui</span>;
      case 'rejected':
        return <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-red-100 text-red-800" title="Refusé (Rouge)">Refusé</span>;
      case 'needs_review':
        return <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-rose-100 text-rose-800" title="Formatage ambigu ou mixte">À vérifier</span>;
      case 'untreated':
      default:
        return <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-neutral-100 text-neutral-600" title="Non traité / Non coloré">Non traité</span>;
    }
  };

  return (
    <div className="space-y-4 max-w-7xl mx-auto">
      {/* Control Bar: Search, Filters, Add Request */}
      <div className="bg-white p-4 rounded-xl border border-neutral-200 shadow-2xs flex flex-col md:flex-row items-stretch md:items-center justify-between gap-3">
        {/* Search */}
        <div className="relative flex-1 min-w-[240px]">
          <Search className="w-4 h-4 text-neutral-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder={t.requests.searchPlaceholder}
            className="w-full pl-9 pr-4 py-2 text-xs rounded-lg border border-neutral-200 bg-neutral-50/70 focus:bg-white focus:outline-none focus:ring-2 focus:ring-red-500/20 focus:border-red-500"
          />
        </div>

        {/* Filters */}
        <div className="flex flex-wrap items-center gap-2">
          {/* Status Filter */}
          <div className="flex items-center gap-1.5 text-xs">
            <span className="text-neutral-500 text-[11px] font-medium hidden sm:inline">{t.common.status}:</span>
            <select
              aria-label="Filter by status"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="text-xs px-2.5 py-2 rounded-lg border border-neutral-200 bg-neutral-50 font-medium text-neutral-800 focus:outline-none focus:ring-2 focus:ring-red-500/20 cursor-pointer"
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
            <span className="text-neutral-500 text-[11px] font-medium hidden sm:inline">{t.common.level}:</span>
            <select
              aria-label="Filter by level"
              value={levelFilter}
              onChange={(e) => setLevelFilter(e.target.value)}
              className="text-xs px-2.5 py-2 rounded-lg border border-neutral-200 bg-neutral-50 font-medium text-neutral-800 focus:outline-none focus:ring-2 focus:ring-red-500/20 cursor-pointer"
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
            <span className="text-neutral-500 text-[11px] font-medium hidden sm:inline">Source Sheet:</span>
            <select
              aria-label="Filter by Google Sheet source status"
              value={sourceStatusFilter}
              onChange={(e) => setSourceStatusFilter(e.target.value)}
              className="text-xs px-2.5 py-2 rounded-lg border border-neutral-200 bg-neutral-50 font-medium text-neutral-800 focus:outline-none focus:ring-2 focus:ring-red-500/20 cursor-pointer"
            >
              <option value="ALL">Tous statuts source</option>
              <option value="planned_today">Planifié aujourd'hui (Vert)</option>
              <option value="planned_other_day">Planifié autre jour (Jaune)</option>
              <option value="rejected">Refusé (Rouge)</option>
              <option value="untreated">Non traité (Défaut)</option>
              <option value="needs_review">À vérifier (Ambigu)</option>
            </select>
          </div>

          {/* Manual Request Creator */}
          <button
            onClick={() => setIsNewRequestModalOpen(true)}
            className="flex items-center gap-1.5 bg-red-600 hover:bg-red-700 text-white text-xs font-semibold px-3 py-2 rounded-lg transition shadow-2xs whitespace-nowrap cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>{t.requests.newRequestBtn}</span>
          </button>
        </div>
      </div>

      {/* Main Content Layout: Table/List and Selected Request Drawer */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
        {/* Left Side: Requests Table */}
        <div className={`${selectedRequest ? 'lg:col-span-7' : 'lg:col-span-12'} bg-white rounded-xl border border-neutral-200 shadow-2xs overflow-hidden transition-all`}>
          <div className="px-5 py-3 border-b border-neutral-100 flex items-center justify-between text-xs text-neutral-500">
            <span className="font-semibold text-neutral-800">
              {t.requests.displayedCount.replace('{count}', filteredRequests.length.toString())}
            </span>
            <span>{t.requests.sortBySubmission}</span>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-neutral-50 border-b border-neutral-200 text-neutral-500 font-semibold uppercase text-[10px] tracking-wider">
                <tr>
                  <th className="px-4 py-3">{t.requests.colRefStudent}</th>
                  <th className="px-4 py-3">{t.requests.colLevelCourse}</th>
                  <th className="px-4 py-3">{t.requests.colStatus}</th>
                  <th className="px-4 py-3">Source Sheet</th>
                  <th className="px-4 py-3">{t.requests.colAvailability}</th>
                  <th className="px-4 py-3 text-right">{t.requests.colAction}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-neutral-100">
                {filteredRequests.map((req) => {
                  const isSelected = selectedRequest?.id === req.id;
                  return (
                    <tr
                      key={req.id}
                      onClick={() => setSelectedRequest(req)}
                      className={`hover:bg-neutral-50/80 transition cursor-pointer ${
                        isSelected ? 'bg-red-50/40 font-medium' : ''
                      }`}
                    >
                      <td className="px-4 py-3">
                        <div className="font-mono text-[11px] font-bold text-neutral-900">{req.id}</div>
                        <div className="font-bold text-neutral-900 text-xs">{req.studentName}</div>
                        <div className="text-[11px] text-neutral-500">{req.studentPhone}</div>
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-1.5">
                          <span className="font-bold text-neutral-900 px-1.5 py-0.2 rounded bg-neutral-100 text-[11px]">
                            {req.level}
                          </span>
                          <span className="text-neutral-700 truncate max-w-[160px]">{req.missedLessonTitle}</span>
                        </div>
                        <div className="text-[11px] text-neutral-500 mt-0.5">
                          {t.common.teacher}: {req.regularTeacherName}
                        </div>
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        {getStatusBadge(req.status)}
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        {getSourceStatusBadge(req.sourceStatus)}
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        <span className="text-[11px] text-neutral-600 block">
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
                          className="px-2.5 py-1 text-xs rounded border border-neutral-300 hover:border-neutral-400 bg-white text-neutral-700 hover:bg-neutral-50 transition cursor-pointer"
                        >
                          {t.common.details}
                        </button>
                      </td>
                    </tr>
                  );
                })}

                {filteredRequests.length === 0 && (
                  <tr>
                    <td colSpan={5} className="py-12 text-center text-neutral-400 text-xs">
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
          <div className="lg:col-span-5 bg-white rounded-xl border border-neutral-200 shadow-lg p-5 space-y-5 sticky top-20">
            {/* Drawer Header */}
            <div className="flex items-start justify-between pb-3 border-b border-neutral-100">
              <div>
                <div className="flex items-center gap-2">
                  <span className="font-mono text-xs font-bold text-neutral-900">
                    {selectedRequest.id}
                  </span>
                  {getStatusBadge(selectedRequest.status)}
                </div>
                <h3 className="text-base font-bold text-neutral-900 mt-1">
                  {selectedRequest.studentName}
                </h3>
                <p className="text-xs text-neutral-500">
                  {selectedRequest.studentPhone} · Telegram: {selectedRequest.studentTelegram || 'N/A'}
                </p>
              </div>
              <button
                onClick={() => setSelectedRequest(null)}
                className="p-1 rounded-lg text-neutral-400 hover:text-neutral-700 hover:bg-neutral-100 transition cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Context Card */}
            <div className="bg-neutral-50 rounded-lg p-3 text-xs space-y-1.5 border border-neutral-200/80">
              <div className="flex justify-between">
                <span className="text-neutral-500">{t.requests.regularGroup}</span>
                <span className="font-semibold text-neutral-800">{selectedRequest.regularGroupId} ({selectedRequest.level})</span>
              </div>
              <div className="flex justify-between">
                <span className="text-neutral-500">{t.requests.regularSchedule}</span>
                <span className="font-semibold text-neutral-800">{selectedRequest.regularSchedule}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-neutral-500">{t.requests.regularTeacher}</span>
                <span className="font-semibold text-neutral-800">{selectedRequest.regularTeacherName}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-neutral-500">{t.requests.absenceReason}</span>
                <span className="italic text-neutral-700">{selectedRequest.reason}</span>
              </div>
            </div>

            {/* Engine Recommendation Trigger */}
            <div className="p-3.5 rounded-xl bg-gradient-to-br from-neutral-900 to-neutral-800 text-white space-y-2">
              <div className="flex items-center justify-between">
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
            <div className="space-y-2 pt-2 border-t border-neutral-100">
              <label className="text-xs font-bold text-neutral-800 flex items-center gap-1">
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
                className="w-full text-xs p-2 rounded-lg border border-neutral-300 bg-white font-medium text-neutral-800 focus:outline-none focus:ring-2 focus:ring-red-500/20 cursor-pointer"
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
                <span className="text-[11px] text-neutral-500 block mb-1">{t.requests.telegramNotesLabel}</span>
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
                  className="w-full text-xs p-2 rounded-lg border border-neutral-200 bg-neutral-50 focus:bg-white focus:outline-none focus:ring-1 focus:ring-red-500 text-neutral-800"
                />
              </div>
            </div>

            {/* Telegram Copy-Paste Message Generator */}
            <div className="p-3 bg-neutral-50 rounded-xl border border-neutral-200 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold text-neutral-900 flex items-center gap-1.5">
                  <MessageSquare className="w-3.5 h-3.5 text-blue-600" />
                  <span>{t.requests.telegramTemplatesTitle}</span>
                </span>
                <span className="text-[10px] text-neutral-500">{t.requests.telegramCopyNotice}</span>
              </div>
              <p className="text-[11px] text-neutral-500">
                {t.requests.telegramCopyDesc}
              </p>
              <div className="space-y-1.5">
                {telegramTemplates.map((tmpl) => (
                  <button
                    key={tmpl.id}
                    onClick={() => handleCopyTelegramText(tmpl, selectedRequest)}
                    className="w-full flex items-center justify-between px-2.5 py-1.5 rounded-lg border border-neutral-200 bg-white hover:bg-neutral-100 text-neutral-700 text-xs transition text-left cursor-pointer"
                  >
                    <span className="font-medium truncate">{tmpl.name}</span>
                    <span className="text-[10px] text-red-600 font-bold flex items-center gap-1 shrink-0 ml-2">
                      {copiedTemplateId === tmpl.id ? (
                        <span className="text-emerald-600 font-bold">{t.common.copied}</span>
                      ) : (
                        <>
                          <Copy className="w-3 h-3" /> {t.common.copy}
                        </>
                      )}
                    </span>
                  </button>
                ))}
              </div>
            </div>

            {/* Zoom Link Follow-up Section */}
            <div className="space-y-2 pt-2 border-t border-neutral-100">
              <div className="flex items-center justify-between">
                <label className="text-xs font-bold text-neutral-800 flex items-center gap-1.5">
                  <Video className="w-3.5 h-3.5 text-red-600" />
                  <span>{t.requests.zoomSectionTitle}</span>
                </label>
                <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-neutral-100 text-neutral-600">
                  {selectedRequest.zoomStatus}
                </span>
              </div>

              <div className="flex gap-2">
                <input
                  type="url"
                  value={selectedRequest.zoomLink || ''}
                  onChange={(e) =>
                    handleUpdateZoom(
                      selectedRequest,
                      e.target.value,
                      selectedRequest.zoomStatus
                    )
                  }
                  placeholder={t.requests.zoomInputPlaceholder}
                  className="flex-1 text-xs p-2 rounded-lg border border-neutral-300 bg-white text-neutral-900 focus:outline-none focus:ring-1 focus:ring-red-500"
                />
              </div>

              <div className="flex gap-2 pt-1">
                <button
                  onClick={() =>
                    handleUpdateZoom(
                      selectedRequest,
                      selectedRequest.zoomLink || '',
                      'READY_TO_SEND'
                    )
                  }
                  className={`flex-1 text-[11px] font-semibold py-1.5 rounded-lg border transition cursor-pointer ${
                    selectedRequest.zoomStatus === 'READY_TO_SEND'
                      ? 'bg-blue-600 text-white border-blue-600'
                      : 'bg-white text-neutral-700 border-neutral-300 hover:bg-neutral-50'
                  }`}
                >
                  {t.requests.markReadyToSend}
                </button>
                <button
                  onClick={() =>
                    handleUpdateZoom(
                      selectedRequest,
                      selectedRequest.zoomLink || '',
                      'SENT'
                    )
                  }
                  className={`flex-1 text-[11px] font-semibold py-1.5 rounded-lg border transition cursor-pointer ${
                    selectedRequest.zoomStatus === 'SENT'
                      ? 'bg-emerald-600 text-white border-emerald-600'
                      : 'bg-white text-neutral-700 border-neutral-300 hover:bg-neutral-50'
                  }`}
                >
                  {t.requests.markSent}
                </button>
              </div>
            </div>

            {/* Audit Log Trail */}
            <div className="pt-2 border-t border-neutral-100">
              <span className="text-xs font-bold text-neutral-700 flex items-center gap-1.5 mb-2">
                <History className="w-3.5 h-3.5 text-neutral-400" />
                <span>{t.requests.auditTitle.replace('{count}', selectedRequest.auditLog.length.toString())}</span>
              </span>
              <div className="space-y-1.5 max-h-32 overflow-y-auto text-[11px]">
                {selectedRequest.auditLog.map((log) => (
                  <div key={log.id} className="p-2 bg-neutral-50 rounded border border-neutral-100 text-neutral-600">
                    <div className="flex justify-between font-semibold text-neutral-800">
                      <span>{log.action}</span>
                      <span className="text-neutral-400">{log.timestamp}</span>
                    </div>
                    <p className="mt-0.5">{log.details}</p>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>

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

      {/* Manual Request Creator Modal */}
      {isNewRequestModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs">
          <div className="w-full max-w-md bg-white rounded-2xl p-5 shadow-2xl border border-neutral-200">
            <div className="flex items-center justify-between pb-3 border-b border-neutral-100">
              <h3 className="text-sm font-bold text-neutral-900">{t.requests.modalNewTitle}</h3>
              <button
                onClick={() => setIsNewRequestModalOpen(false)}
                className="text-neutral-400 hover:text-neutral-600 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={handleCreateNewRequest} className="mt-4 space-y-3 text-xs">
              <div>
                <label className="block font-semibold text-neutral-700 mb-1">{t.requests.studentFullName}</label>
                <input
                  type="text"
                  required
                  value={newStudentName}
                  onChange={(e) => setNewStudentName(e.target.value)}
                  placeholder="Ex: Karim Trabelsi"
                  className="w-full p-2 border border-neutral-300 rounded-lg focus:outline-none focus:ring-1 focus:ring-red-500"
                />
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block font-semibold text-neutral-700 mb-1">{t.common.level} *</label>
                  <select
                    value={newLevel}
                    onChange={(e) => setNewLevel(e.target.value)}
                    className="w-full p-2 border border-neutral-300 rounded-lg"
                  >
                    <option value="A1.1">A1.1</option>
                    <option value="A1.2">A1.2</option>
                    <option value="A2.1">A2.1</option>
                    <option value="A2.2">A2.2</option>
                    <option value="B1.1">B1.1</option>
                    <option value="B1.2">B1.2</option>
                  </select>
                </div>
                <div>
                  <label className="block font-semibold text-neutral-700 mb-1">{t.requests.studentPhone}</label>
                  <input
                    type="text"
                    value={newStudentPhone}
                    onChange={(e) => setNewStudentPhone(e.target.value)}
                    placeholder="+33 6 ..."
                    className="w-full p-2 border border-neutral-300 rounded-lg"
                  />
                </div>
              </div>
              <div>
                <label className="block font-semibold text-neutral-700 mb-1">{t.requests.missedCourseTitle}</label>
                <input
                  type="text"
                  value={newLessonTitle}
                  onChange={(e) => setNewLessonTitle(e.target.value)}
                  placeholder="Ex: Leçon 6 : Dativ et prépositions"
                  className="w-full p-2 border border-neutral-300 rounded-lg"
                />
              </div>
              <div>
                <label className="block font-semibold text-neutral-700 mb-1">{t.requests.reasonLabel}</label>
                <input
                  type="text"
                  value={newReason}
                  onChange={(e) => setNewReason(e.target.value)}
                  placeholder="Ex: Raison médicale ou professionnelle"
                  className="w-full p-2 border border-neutral-300 rounded-lg"
                />
              </div>
              <div className="pt-2 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setIsNewRequestModalOpen(false)}
                  className="px-4 py-2 border rounded-lg text-neutral-600 hover:bg-neutral-50 cursor-pointer"
                >
                  {t.common.cancel}
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 bg-red-600 text-white font-bold rounded-lg hover:bg-red-700 cursor-pointer"
                >
                  {t.requests.createRequestSubmit}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
