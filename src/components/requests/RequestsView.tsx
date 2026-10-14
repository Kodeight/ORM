import React, { useState, useEffect } from 'react';
import {
  Search,
  ClipboardList,
  Video,
  X,
  MessageSquare,
  History,
  UserCheck,
  FileSpreadsheet,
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
import { TreatmentWorkflowModal } from './TreatmentWorkflowModal';
import { BulkTreatmentModal } from './BulkTreatmentModal';
import { SchedulingRuleConfig } from '../../services/schedulingEngine';
import { useLanguage } from '../../i18n/LanguageContext';
import { getTodayInAlgiers } from '../../services/sessionService';
import { categorizeRequest, distinctGroups, isAwaitingTreatment, matchSubmittedGroup, sortRequests, TREATMENT_CATEGORY_LABELS, type TreatmentCategory, type RequestSortKey } from '../../services/planningManage';
import { AppState } from '../../services/storage';
import { PageContainer, PageSection } from '../layout/PageMotion';
import { AIClient } from '../../services/aiClient';

interface RequestsViewProps {
  requests: MakeUpRequest[];
  slots: MakeUpSlot[];
  timetable: TimetableSlot[];
  activeSession: SchoolSession | undefined;
  schedulingConfig: SchedulingRuleConfig;
  onUpdateRequest: (updated: MakeUpRequest) => void;
  onBulkUpdate?: (updated: MakeUpRequest[]) => void;
  onNavigateToImports?: () => void;
  initialFilter?: string;
}

export const RequestsView: React.FC<RequestsViewProps> = ({
  requests,
  slots,
  timetable,
  activeSession,
  schedulingConfig,
  onUpdateRequest,
  onBulkUpdate,
  onNavigateToImports,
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
  const [sortKey, setSortKey] = useState<RequestSortKey>('newest');
  const detailsRef = React.useRef<HTMLDivElement | null>(null);

  // Sync filter state when initialFilter changes (e.g., dashboard card navigation)
  useEffect(() => {
    if (!initialFilter || initialFilter === 'ALL') {
      setTreatmentFilter('ALL');
      setStatusFilter('ALL');
      return;
    }
    const isTreatCat = (Object.keys(TREATMENT_CATEGORY_LABELS) as TreatmentCategory[]).includes(
      initialFilter as TreatmentCategory
    );
    if (isTreatCat) {
      setTreatmentFilter(initialFilter as TreatmentCategory);
      setStatusFilter('ALL');
    } else {
      setStatusFilter(initialFilter);
      setTreatmentFilter('ALL');
    }
  }, [initialFilter]);


  // Centered popup behavior: Escape closes, background page stays fixed
  // while the dialog is open so it scrolls independently to the bottom.
  useEffect(() => {
    if (!selectedRequest) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSelectedRequest(null);
    };
    window.addEventListener('keydown', onKey);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = prevOverflow;
    };
  }, [selectedRequest?.id]);

  // AI analysis state (per selected request — no auto-fetch on render)
  const [aiLoading, setAiLoading] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);
  const [matchLoading, setMatchLoading] = useState(false);
  const [matchMsg, setMatchMsg] = useState<string | null>(null);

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
    setMatchMsg(null);
  }, [selectedRequest?.id]);

  // Advisory group-match suggestion: deterministic or AI-backed, stored
  // separately. Never rewrites the submitted group, never decides anything.
  const handleSuggestGroup = async () => {
    if (!selectedRequest || matchLoading) return;
    setMatchLoading(true);
    setMatchMsg(null);
    try {
      const res = await AIClient.suggestGroupMatch(selectedRequest.id);
      if (res.request) {
        onUpdateRequest(res.request);
        setSelectedRequest(res.request);
      }
      if (!res.suggestion) {
        setMatchMsg(res.detail || t.requests.matchLowConfidence);
      }
    } catch (err: any) {
      if (err.message === 'UNAUTHORIZED') {
        setMatchMsg(t.requests.matchExpired);
      } else {
        setMatchMsg(err.serverMessage || t.requests.matchUnavailable);
      }
    } finally {
      setMatchLoading(false);
    }
  };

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
    // Level filter — prefix match: "A1" matches "A1", "A1.1", "A1.2", etc.
    if (levelFilter !== 'ALL') {
      const reqLevel = req.level || '';
      // Exact match first; then prefix match for compound levels like A1.1
      const matches = reqLevel === levelFilter || reqLevel.startsWith(levelFilter + '.');
      if (!matches) return false;
    }
    // Source Status filter
    if (sourceStatusFilter !== 'ALL' && req.sourceStatus !== sourceStatusFilter) {
      return false;
    }
    // Treatment category filter (shared interpretation: source colors first)
    if (treatmentFilter !== 'ALL' && categorizeRequest(req, slots, getTodayInAlgiers()) !== treatmentFilter) {
      return false;
    }
    // Search query — broad: id, name, phone, lesson, teacher, level, group, submittedGroup
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase();
      const match =
        req.id.toLowerCase().includes(q) ||
        req.studentName.toLowerCase().includes(q) ||
        req.studentPhone.toLowerCase().includes(q) ||
        req.missedLessonTitle.toLowerCase().includes(q) ||
        req.regularTeacherName.toLowerCase().includes(q) ||
        (req.level || '').toLowerCase().includes(q) ||
        (req.regularGroupId || '').toLowerCase().includes(q) ||
        (req.submittedGroup || '').toLowerCase().includes(q);
      if (!match) return false;
    }
    return true;
  });


  // Default sort: newest submission first (original Horodateur-derived date).
  const sortedRequests = React.useMemo(
    () => sortRequests(filteredRequests, sortKey),
    [filteredRequests, sortKey]
  );

  // Eligible rows for (bulk) treatment: untreated source state within the
  // current filter scope. Group-match failures never block eligibility —
  // matching is advisory (Phase 4). Already-decided rows are excluded.
  const eligibleRequests = React.useMemo(
    () => sortedRequests.filter((r) => isAwaitingTreatment(r) && !r.confirmedSlotId && r.status !== 'CANCELLED' && r.status !== 'CONFIRMED' && r.status !== 'COMPLETED'),
    [sortedRequests]
  );
  const eligibleIds = React.useMemo(() => new Set(eligibleRequests.map((r) => r.id)), [eligibleRequests]);
  const selectedEligible = React.useMemo(
    () => [...selectedIds].filter((id) => eligibleIds.has(id)),
    [selectedIds, eligibleIds]
  );
  // Drop selections that left the eligible scope (filter change / treated).
  useEffect(() => {
    setSelectedIds((prev) => {
      const next = new Set([...prev].filter((id) => eligibleIds.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [eligibleIds]);

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectAllEligible = () => {
    setSelectedIds((prev) => {
      const allSelected = eligibleRequests.every((r) => prev.has(r.id));
      if (allSelected) {
        const next = new Set(prev);
        for (const r of eligibleRequests) next.delete(r.id);
        return next;
      }
      const next = new Set(prev);
      for (const r of eligibleRequests) next.add(r.id);
      return next;
    });
  };

  const isEligible = (req: MakeUpRequest) => eligibleIds.has(req.id);

  // All Planning groups in the request's session, ordered by start date,
  // with no level or naming-pattern limitations: group names differ every
  // session and must never be filtered by assumed conventions.
  const groupsForRequest = (req: MakeUpRequest): string[] => {
    const scoped = timetable.filter(
      (s) => s.schoolSessionId === req.schoolSessionId && s.groupName
    );
    return distinctGroups(scoped);
  };

  const slotById = React.useCallback(
    (id?: string) => (id ? slots.find((s) => s.id === id) : undefined),
    [slots]
  );

  // Bulk selection + treatment workflow state (Phases 3 & 5). Selection is
  // scoped to the currently filtered ELIGIBLE rows — never the whole DB.
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [treatWorkflow, setTreatWorkflow] = useState<MakeUpRequest | null>(null);
  const [bulkOpen, setBulkOpen] = useState(false);

  // Column order + widths (desktop table), persisted locally. Mobile cards
  // use a fixed sensible order.
  type ReqColumn = 'select' | 'num' | 'student' | 'submitted' | 'level' | 'group' | 'lesson' | 'treatment' | 'availability' | 'actions';
  const DEFAULT_COL_ORDER: ReqColumn[] = ['select', 'num', 'student', 'submitted', 'level', 'group', 'lesson', 'treatment', 'availability', 'actions'];
  const [colOrder, setColOrder] = useState<ReqColumn[]>(() => {
    try {
      const saved = AppState.getRequestsTableLayout()?.order || [];
      const valid = saved.filter((c): c is ReqColumn => (DEFAULT_COL_ORDER as string[]).includes(c));
      const merged = [...valid];
      for (const c of DEFAULT_COL_ORDER) if (!merged.includes(c)) merged.push(c);
      // Selection checkboxes always lead for bulk treatment.
      const withoutSelect = merged.filter((c) => c !== 'select');
      return ['select', ...withoutSelect];
    } catch {
      return DEFAULT_COL_ORDER;
    }
  });
  const [colWidths, setColWidths] = useState<Record<string, number>>(() => {
    try {
      return AppState.getRequestsTableLayout()?.widths || {};
    } catch {
      return {};
    }
  });

  const persistLayout = (order: ReqColumn[], widths: Record<string, number>) => {
    try {
      AppState.saveRequestsTableLayout({ order, widths });
    } catch {
      /* preferences are best-effort */
    }
  };

  const moveColumn = (col: ReqColumn, dir: -1 | 1) => {
    const idx = colOrder.indexOf(col);
    const next = idx + dir;
    if (idx < 0 || next < 0 || next >= colOrder.length) return;
    const order = [...colOrder];
    const [removed] = order.splice(idx, 1);
    order.splice(next, 0, removed);
    setColOrder(order);
    persistLayout(order, colWidths);
  };

  const resetLayout = () => {
    setColOrder(DEFAULT_COL_ORDER);
    setColWidths({});
    persistLayout(DEFAULT_COL_ORDER, {});
  };

  const onResizeStart = (e: React.PointerEvent, col: ReqColumn) => {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startW = colWidths[col] || 0;
    const el = (e.target as HTMLElement).closest('th');
    const baseW = startW || el?.getBoundingClientRect().width || 120;
    const move = (ev: PointerEvent) => {
      const w = Math.max(64, Math.round(baseW + (ev.clientX - startX)));
      setColWidths((prev) => {
        const next = { ...prev, [col]: w };
        return next;
      });
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      setColWidths((prev) => {
        persistLayout(colOrder, prev);
        return prev;
      });
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  const onColumnDrop = (e: React.DragEvent, target: ReqColumn) => {
    e.preventDefault();
    const source = e.dataTransfer.getData('text/req-col') as ReqColumn;
    if (!source || source === target) return;
    const order = colOrder.filter((c) => c !== source);
    order.splice(order.indexOf(target), 0, source);
    setColOrder(order);
    persistLayout(order, colWidths);
  };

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
        return <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-amber-500/15 text-amber-200" title={t.requests.sourceOther}>Programmée un autre jour</span>;
      case 'planned_today':
        return <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-500/15 text-emerald-200" title={t.requests.sourceToday}>Programmée le même jour</span>;
      case 'rejected':
        return <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-red-500/15 text-red-200" title={t.requests.sourceRejected}>Refusée</span>;
      case 'needs_review':
        return <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-rose-500/15 text-rose-200" title={t.requests.sourceReview}>À vérifier</span>;
      case 'untreated':
      default:
        return <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-white/10 text-neutral-400" title={t.requests.sourceUntreated}>Non traitée</span>;
    }
  };

  const compactRequestNumber = (id: string) => {
    const parts = (id || '').split('-').filter(Boolean);
    return parts.length > 0 ? parts[parts.length - 1] : id;
  };

  const colHeaderLabel = (col: string) => {
    switch (col) {
      case 'select': return '';
      case 'num': return t.requests.colNumber;
      case 'student': return t.requests.colStudent;
      case 'submitted': return t.requests.colSubmitted;
      case 'level': return t.requests.colLevel;
      case 'group': return t.requests.colGroup;
      case 'lesson': return t.requests.colLesson;
      case 'treatment': return t.requests.colTreatment;
      case 'availability': return t.requests.colAvailability;
      case 'actions': return t.requests.colAction;
      default: return col;
    }
  };

  const renderTreatmentBadge = (req: MakeUpRequest) => {
    const cat = categorizeRequest(req, slots, getTodayInAlgiers());
    const dots: Record<TreatmentCategory, string> = {
      UNTREATED: 'bg-neutral-300',
      REJECTED: 'bg-red-400',
      PLANNED_TODAY: 'bg-emerald-300',
      PLANNED_OTHER: 'bg-amber-300',
      NEEDS_REVIEW: 'bg-rose-300',
    };
    return (
      <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded text-[10px] font-bold bg-white/5 border border-white/10 text-neutral-100">
        <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${dots[cat]}`} />
        {TREATMENT_CATEGORY_LABELS[cat]}
      </span>
    );
  };

  const renderGroupCell = (req: MakeUpRequest) => {
    const match = matchSubmittedGroup(req.regularGroupId, groupsForRequest(req));
    return (
      <div className="min-w-0">
        <div className="text-xs text-neutral-100 truncate" title={req.regularGroupId || t.requests.groupMissing}>
          {req.regularGroupId || <span className="text-neutral-500">{t.requests.groupMissing}</span>}
        </div>
        {match.state === 'exact' || match.state === 'normalized' ? (
          <div className="text-[10px] font-bold text-emerald-300 mt-0.5 truncate" title={match.candidates[0]}>
            ✓ {t.requests.groupMatchOk}
          </div>
        ) : match.state === 'ambiguous' || match.state === 'unmatched' ? (
          <div className="text-[10px] font-bold text-amber-300 mt-0.5 truncate">
            ⚠ {t.requests.groupMatchReview}
          </div>
        ) : null}
      </div>
    );
  };

  const renderAvailabilityCell = (req: MakeUpRequest) => {
    const confirmed = slotById(req.confirmedSlotId);
    if (confirmed) {
      return (
        <div className="text-[11px] leading-snug">
          <span className="font-bold text-emerald-300 block">{t.requests.availConfirmed}</span>
          <span className="text-neutral-300 font-mono">{confirmed.dayOfWeek} {confirmed.date} · {confirmed.startTime}</span>
        </div>
      );
    }
    const proposed = slotById(req.proposedSlotId);
    if (proposed) {
      return (
        <div className="text-[11px] leading-snug">
          <span className="font-bold text-amber-300 block">{t.requests.availProposed}</span>
          <span className="text-neutral-300 font-mono">{proposed.dayOfWeek} {proposed.date} · {proposed.startTime}</span>
        </div>
      );
    }
    return (
      <div className="text-[11px] leading-snug">
        <span className="text-neutral-400 block">
          {t.availability[req.availabilityStatus] || req.availabilityStatus}
        </span>
        {(req.status === 'NEW' || req.status === 'READY_FOR_REVIEW') && (
          <span className="text-neutral-500">{t.requests.availWaiting}</span>
        )}
      </div>
    );
  };

  const renderCell = (col: string, req: MakeUpRequest) => {
    switch (col) {
      case 'select':
        return isEligible(req) ? (
          <input
            type="checkbox"
            checked={selectedIds.has(req.id)}
            onChange={(e) => {
              e.stopPropagation();
              toggleSelect(req.id);
            }}
            onClick={(e) => e.stopPropagation()}
            aria-label={t.bulk.selectRequest.replace('{name}', req.studentName)}
            className="w-4 h-4 accent-red-600 cursor-pointer"
          />
        ) : (
          <span className="inline-block w-4" aria-hidden="true" />
        );
      case 'num':
        return (
          <span className="font-mono text-[11px] font-bold text-neutral-300" title={req.id}>
            {compactRequestNumber(req.id)}
          </span>
        );
      case 'student':
        return (
          <div className="min-w-0">
            <div className="font-bold text-white text-xs truncate">{req.studentName}</div>
            <div className="text-[11px] text-neutral-400 truncate">{req.studentPhone}</div>
          </div>
        );
      case 'submitted':
        return (
          <span className="text-[11px] text-neutral-300 font-mono whitespace-nowrap" title={req.submittedAtRaw || req.submissionDate}>
            {req.submittedAtRaw || req.submissionDate}
          </span>
        );
      case 'level':
        return (
          <span className="font-bold text-white px-1.5 py-0.5 rounded bg-white/10 text-[11px] whitespace-nowrap">
            {req.level}
          </span>
        );
      case 'group':
        return renderGroupCell(req);
      case 'lesson':
        return (
          <div className="min-w-0">
            <div className="text-xs text-neutral-100 truncate" title={req.missedLessonTitle}>{req.missedLessonTitle}</div>
            <div className="text-[11px] text-neutral-400 font-mono">{req.missedDate}</div>
          </div>
        );
      case 'treatment':
        return renderTreatmentBadge(req);
      case 'availability':
        return renderAvailabilityCell(req);
      case 'actions':
        return (
          <button
            onClick={(e) => {
              e.stopPropagation();
              setSelectedRequest(req);
            }}
            className="px-2.5 py-1 text-xs rounded border border-white/10 hover:border-white/20 bg-white/5 text-neutral-300 hover:text-white hover:bg-white/10 transition cursor-pointer"
          >
            {t.common.details}
          </button>
        );
      default:
        return null;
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

        {/* Filters — 2-col grid on phones, balanced row on larger screens */}
        <div className="grid grid-cols-2 gap-2 min-w-0 sm:flex sm:flex-wrap sm:items-center">
          {/* Status Filter */}
          <div className="flex flex-col gap-1 min-w-0 sm:flex-row sm:items-center sm:gap-1.5 text-xs">
            <span className="text-neutral-400 text-[11px] font-medium truncate">{t.common.status} :</span>
            <select
              aria-label="Filter by status"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="w-full sm:w-auto text-xs px-2.5 py-2 max-w-full rounded-lg border border-white/10 bg-black/60 font-medium text-neutral-100 focus:outline-none focus:ring-2 focus:ring-red-500/20 cursor-pointer"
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
          <div className="flex flex-col gap-1 min-w-0 sm:flex-row sm:items-center sm:gap-1.5 text-xs">
            <span className="text-neutral-400 text-[11px] font-medium truncate">{t.common.level} :</span>
            <select
              aria-label="Filter by level"
              value={levelFilter}
              onChange={(e) => setLevelFilter(e.target.value)}
              className="w-full sm:w-auto text-xs px-2.5 py-2 max-w-full rounded-lg border border-white/10 bg-black/60 font-medium text-neutral-100 focus:outline-none focus:ring-2 focus:ring-red-500/20 cursor-pointer"
            >
              <option value="ALL">{t.requests.allLevels}</option>
              <option value="A1">A1 (A1.1 + A1.2)</option>
              <option value="A1.1">A1.1</option>
              <option value="A1.2">A1.2</option>
              <option value="A2">A2 (A2.1 + A2.2)</option>
              <option value="A2.1">A2.1</option>
              <option value="A2.2">A2.2</option>
              <option value="B1">B1 (B1.1 + B1.2)</option>
              <option value="B1.1">B1.1</option>
              <option value="B1.2">B1.2</option>
            </select>
          </div>


          {/* Source Status Filter */}
          <div className="flex flex-col gap-1 min-w-0 sm:flex-row sm:items-center sm:gap-1.5 text-xs">
            <span className="text-neutral-400 text-[11px] font-medium truncate">Source :</span>
            <select
              aria-label="Filter by Google Sheet source status"
              value={sourceStatusFilter}
              onChange={(e) => setSourceStatusFilter(e.target.value)}
              className="w-full sm:w-auto text-xs px-2.5 py-2 max-w-full rounded-lg border border-white/10 bg-black/60 font-medium text-neutral-100 focus:outline-none focus:ring-2 focus:ring-red-500/20 cursor-pointer"
            >
              <option value="ALL">{t.requests.sourceAll}</option>
              <option value="planned_today">{t.requests.sourceToday}</option>
              <option value="planned_other_day">{t.requests.sourceOther}</option>
              <option value="rejected">{t.requests.sourceRejected}</option>
              <option value="untreated">{t.requests.sourceUntreated}</option>
              <option value="needs_review">{t.requests.sourceReview}</option>
            </select>
          </div>

          {/* Treatment Category Filter (shared business interpretation) */}
          <div className="flex flex-col gap-1 min-w-0 sm:flex-row sm:items-center sm:gap-1.5 text-xs">
            <span className="text-neutral-400 text-[11px] font-medium truncate">{t.requests.treatmentLabel}</span>
            <select
              aria-label="Filter by treatment category"
              value={treatmentFilter}
              onChange={(e) => setTreatmentFilter(e.target.value as 'ALL' | TreatmentCategory)}
              className="w-full sm:w-auto text-xs px-2.5 py-2 max-w-full rounded-lg border border-white/10 bg-black/60 font-medium text-neutral-100 focus:outline-none focus:ring-2 focus:ring-red-500/20 cursor-pointer"
            >
              <option value="ALL">{t.requests.treatmentAll}</option>
              {(Object.keys(TREATMENT_CATEGORY_LABELS) as TreatmentCategory[]).map((cat) => (
                <option key={cat} value={cat}>
                  {TREATMENT_CATEGORY_LABELS[cat]}
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* Bulk create entry */}
        <div className="sm:flex sm:items-center">
          {onNavigateToImports && (
            <button
              onClick={onNavigateToImports}
              className="inline-flex w-full sm:w-auto items-center justify-center gap-1.5 px-3.5 py-2 rounded-lg bg-white/5 hover:bg-white/10 active:scale-95 border border-white/10 text-neutral-100 text-xs font-bold transition cursor-pointer min-h-[40px]"
            >
              <FileSpreadsheet className="w-4 h-4 text-red-400" />
              <span>{t.requests.bulkCreateBtn}</span>
            </button>
          )}
        </div>
      </PageSection>

      {/* Bulk-treatment bar (Phase 5): operates on the filtered eligible set */}
      {eligibleRequests.length > 0 && (
        <PageSection className="bg-[#0B0B0D] px-4 py-2.5 rounded-xl border border-white/10 flex flex-wrap items-center gap-2.5">
          <label className="inline-flex items-center gap-2 text-xs text-neutral-300 cursor-pointer">
            <input
              type="checkbox"
              checked={eligibleRequests.every((r) => selectedIds.has(r.id))}
              onChange={toggleSelectAllEligible}
              className="w-4 h-4 accent-red-600 cursor-pointer"
            />
            <span className="font-semibold">{t.bulk.selectAll} ({eligibleRequests.length})</span>
          </label>
          <span className="text-xs text-neutral-400">
            {t.bulk.selectedCount.replace('{count}', selectedEligible.length.toString())}
          </span>
          <button
            onClick={() => setBulkOpen(true)}
            disabled={selectedEligible.length === 0}
            className="ml-auto px-4 py-2 rounded-lg bg-red-600 hover:bg-red-700 disabled:opacity-40 disabled:cursor-not-allowed text-white text-xs font-bold transition cursor-pointer min-h-[40px]"
          >
            {t.bulk.action} ({selectedEligible.length})
          </button>
        </PageSection>
      )}

      {/* Main Content: request table (full width) + details popup */}
      <PageSection>
        {/* Request table — always full width; details open as a popup */}
        <div className="min-w-0 bg-[#0B0B0D] rounded-xl border border-white/10 shadow-2xs overflow-hidden transition-all">
          <div className="px-5 py-3 border-b border-white/10 flex flex-wrap items-center justify-between gap-2 text-xs text-neutral-400">
            <span className="font-semibold text-neutral-100">
              {t.requests.displayedCount.replace('{count}', filteredRequests.length.toString())}
            </span>
            <div className="flex items-center gap-2">
              <label htmlFor="req-sort" className="text-[11px] font-medium">{t.requests.sortLabel}</label>
              <select
                id="req-sort"
                value={sortKey}
                onChange={(e) => setSortKey(e.target.value as RequestSortKey)}
                className="text-xs px-2 py-1.5 max-w-full rounded-lg border border-white/10 bg-black/60 font-medium text-neutral-100 focus:outline-none focus:ring-2 focus:ring-red-500/20 cursor-pointer"
              >
                <option value="newest">{t.requests.sortNewest}</option>
                <option value="oldest">{t.requests.sortOldest}</option>
                <option value="name-asc">{t.requests.sortNameAsc}</option>
                <option value="name-desc">{t.requests.sortNameDesc}</option>
                <option value="level">{t.requests.sortLevel}</option>
                <option value="status">{t.requests.sortStatus}</option>
                <option value="requested-date">{t.requests.sortRequestedDate}</option>
              </select>
              <button
                onClick={resetLayout}
                title={t.requests.resetLayout}
                className="px-2 py-1.5 text-[11px] rounded-lg border border-white/10 text-neutral-400 hover:text-white hover:bg-white/5 transition cursor-pointer"
              >
                {t.requests.resetLayout}
              </button>
            </div>
          </div>

          <div className="overflow-x-auto hidden md:block">
            <table className="w-full text-left text-xs" style={{ tableLayout: 'fixed' }}>
              <thead className="bg-white/5 border-b border-white/10 text-neutral-400 font-semibold uppercase text-[10px] tracking-wider">
                <tr>
                  {colOrder.map((col) => (
                    <th
                      key={col}
                      draggable
                      tabIndex={0}
                      title={t.requests.colDragHint}
                      onDragStart={(e) => {
                        e.dataTransfer.setData('text/req-col', col);
                        e.dataTransfer.effectAllowed = 'move';
                      }}
                      onDragOver={(e) => e.preventDefault()}
                      onDrop={(e) => onColumnDrop(e, col)}
                      onKeyDown={(e) => {
                        if (e.key === 'ArrowLeft') moveColumn(col, -1);
                        if (e.key === 'ArrowRight') moveColumn(col, 1);
                      }}
                      style={colWidths[col] ? { width: colWidths[col] } : undefined}
                      className={`px-4 py-3 relative select-none ${col === 'num' || col === 'actions' ? 'whitespace-nowrap' : ''} ${col === 'actions' ? 'text-right' : ''} focus:outline-none focus:ring-1 focus:ring-inset focus:ring-red-500/40`}
                    >
                      {col === 'select' ? (
                        <input
                          type="checkbox"
                          checked={eligibleRequests.length > 0 && eligibleRequests.every((r) => selectedIds.has(r.id))}
                          onChange={toggleSelectAllEligible}
                          aria-label={t.bulk.selectAll}
                          title={t.bulk.selectAll}
                          className="w-4 h-4 accent-red-600 cursor-pointer"
                        />
                      ) : (
                        <span className="inline-flex items-center gap-1">
                          {colHeaderLabel(col)}
                        </span>
                      )}
                      <span
                        onPointerDown={(e) => onResizeStart(e, col)}
                        title={t.requests.colResizeHint}
                        className="absolute right-0 top-0 h-full w-2 cursor-col-resize touch-none"
                      />
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-white/10">
                {sortedRequests.map((req) => {
                  const isSelected = selectedRequest?.id === req.id;
                  return (
                    <tr
                      key={req.id}
                      onClick={() => setSelectedRequest(req)}
                      className={`hover:bg-white/5 transition cursor-pointer ${
                        isSelected ? 'bg-red-500/10 font-medium' : ''
                      }`}
                    >
                      {colOrder.map((col) => (
                        <td
                          key={col}
                          className={`px-4 py-3 min-w-0 ${col === 'actions' ? 'text-right whitespace-nowrap' : ''} ${col === 'treatment' || col === 'availability' ? 'whitespace-nowrap' : ''}`}
                        >
                          {renderCell(col, req)}
                        </td>
                      ))}
                    </tr>
                  );
                })}

                {sortedRequests.length === 0 && (
                  <tr>
                    <td colSpan={colOrder.length} className="py-12 text-center text-neutral-400 text-xs">
                      {t.requests.emptyRequests}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          {/* Mobile request cards — no horizontal scrolling */}
          <div className="md:hidden divide-y divide-white/10">
            {sortedRequests.map((req) => {
              const isSelected = selectedRequest?.id === req.id;
              const match = matchSubmittedGroup(req.regularGroupId, groupsForRequest(req));
              return (
                <div
                  key={req.id}
                  className={`p-4 space-y-2.5 ${isSelected ? 'bg-red-500/10' : ''}`}
                >
                  <div className="flex items-start justify-between gap-2">
                    {isEligible(req) && (
                      <input
                        type="checkbox"
                        checked={selectedIds.has(req.id)}
                        onChange={() => toggleSelect(req.id)}
                        aria-label={t.bulk.selectRequest.replace('{name}', req.studentName)}
                        className="w-5 h-5 mt-0.5 accent-red-600 cursor-pointer shrink-0"
                      />
                    )}
                    <div className="min-w-0">
                      <p className="font-bold text-white text-sm truncate">{req.studentName}</p>
                      <p className="text-[11px] text-neutral-400 font-mono">
                        <span title={req.id}>#{compactRequestNumber(req.id)}</span>
                        {' · '}{req.submittedAtRaw || req.submissionDate}
                      </p>
                    </div>
                    <span className="font-bold text-white px-1.5 py-0.5 rounded bg-white/10 text-[11px] shrink-0">
                      {req.level}
                    </span>
                  </div>
                  <p className="text-xs text-neutral-300 leading-snug">
                    {req.missedLessonTitle}
                    <span className="text-neutral-400"> · {req.missedDate}</span>
                  </p>
                  <p className="text-xs text-neutral-300 leading-snug">
                    <span className="text-neutral-500">{t.requests.colGroup} : </span>
                    {req.regularGroupId || t.requests.groupMissing}
                    {(match.state === 'ambiguous' || match.state === 'unmatched') && (
                      <span className="text-amber-300 font-bold"> · ⚠ {t.requests.groupMatchReview}</span>
                    )}
                  </p>
                  {req.scheduledDate && (
                    <p className="text-xs text-neutral-300 font-mono">
                      <span className="text-neutral-500 font-sans">{t.requests.colSession} : </span>
                      {req.scheduledDate}
                    </p>
                  )}
                  <div className="flex flex-wrap items-center gap-1.5">
                    {renderTreatmentBadge(req)}
                    {getSourceStatusBadge(req.sourceStatus)}
                  </div>
                  <div>{renderAvailabilityCell(req)}</div>
                  <button
                    onClick={() => setSelectedRequest(req)}
                    className="w-full py-2 rounded-lg border border-white/10 bg-white/5 text-neutral-100 hover:bg-white/10 text-xs font-bold transition cursor-pointer min-h-[40px]"
                  >
                    {t.common.details}
                  </button>
                </div>
              );
            })}
            {sortedRequests.length === 0 && (
              <p className="py-12 text-center text-neutral-400 text-xs">
                {t.requests.emptyRequests}
              </p>
            )}
          </div>
        </div>

        {/* Request details popup — centered, equal margins, scrolls to bottom */}
        {selectedRequest && (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6"
            role="dialog"
            aria-modal="true"
            aria-label={selectedRequest.studentName}
          >
            <div
              className="absolute inset-0 bg-black/70"
              onClick={() => setSelectedRequest(null)}
            />
            <div
              ref={detailsRef}
              className="odak-noscrollbar relative w-full max-w-lg max-h-[90dvh] overflow-y-auto min-w-0 bg-[#0B0B0D] text-neutral-100 rounded-2xl border border-white/10 shadow-2xl p-5 space-y-5"
            >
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
                <p className="text-xs text-neutral-400 mt-0.5">
                  {selectedRequest.studentEmail || t.requests.emailMissing}
                </p>
              </div>
              <button
                onClick={() => setSelectedRequest(null)}
                className="p-1 rounded-lg text-neutral-400 hover:text-white hover:bg-white/10 transition cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Primary treatment action (Phase 3): real workflow, not a dialog */}
            {isEligible(selectedRequest) || selectedRequest.confirmedSlotId || selectedRequest.status === 'CANCELLED' ? (
              <button
                onClick={() => setTreatWorkflow(selectedRequest)}
                className="w-full py-2.5 rounded-lg bg-red-600 hover:bg-red-700 text-white font-bold text-sm transition cursor-pointer min-h-[44px]"
              >
                {t.treatment.action}
              </button>
            ) : null}

            {/* Context Card — submitted values only, never derived facts */}
            <div className="bg-white/5 rounded-lg p-3 text-xs space-y-1.5 border border-white/10">
              <div className="flex justify-between gap-3">
                <span className="text-neutral-400">{t.requests.submittedGroup}</span>
                <span className="font-semibold text-neutral-100 text-right">{selectedRequest.regularGroupId ? `${selectedRequest.regularGroupId} (${selectedRequest.level})` : `${selectedRequest.level} · ${t.requests.groupMissing}`}</span>
              </div>
              {(() => {
                const m = matchSubmittedGroup(selectedRequest.regularGroupId, groupsForRequest(selectedRequest));
                if (m.state === 'exact' || m.state === 'normalized') {
                  return (
                    <div className="flex justify-between gap-3">
                      <span className="text-neutral-400">{t.requests.groupMatchLabel}</span>
                      <span className="font-bold text-emerald-300 text-right" title={m.candidates[0]}>
                        ✓ {m.candidates[0]}
                      </span>
                    </div>
                  );
                }
                if (m.state === 'ambiguous' || m.state === 'unmatched' || m.state === 'missing') {
                  return (
                    <div className="flex justify-between gap-3">
                      <span className="text-neutral-400">{t.requests.groupMatchLabel}</span>
                      <span className="font-bold text-amber-300 text-right">
                        ⚠ {t.requests.groupMatchReview}
                        {m.state === 'ambiguous' ? ` (${m.candidates.slice(0, 2).join(', ')})` : ''}
                      </span>
                    </div>
                  );
                }
                return null;
              })()}
              {selectedRequest.groupMatchSuggestion && (
                <div className="rounded-lg bg-white/5 border border-white/10 p-2.5 space-y-1">
                  <p className="text-[11px] font-bold text-neutral-100">
                    {t.requests.matchSuggestion}{' '}
                    <span className="text-emerald-300">{selectedRequest.groupMatchSuggestion.candidate}</span>
                    <span className="text-neutral-400 font-medium">
                      {' '}({Math.round(selectedRequest.groupMatchSuggestion.confidence * 100)} %)
                    </span>
                  </p>
                  <p className="text-[11px] text-neutral-400 leading-snug">
                    {selectedRequest.groupMatchSuggestion.explanation}
                  </p>
                  <p className="text-[10px] text-neutral-500">
                    {selectedRequest.groupMatchSuggestion.source === 'ai'
                      ? t.requests.matchAiNote
                      : t.requests.matchDetNote}
                  </p>
                </div>
              )}
              {(selectedRequest.groupMatchSuggestion === undefined ||
                selectedRequest.groupMatchSuggestion === null) &&
                (matchSubmittedGroup(selectedRequest.regularGroupId, groupsForRequest(selectedRequest)).state === 'ambiguous' ||
                  matchSubmittedGroup(selectedRequest.regularGroupId, groupsForRequest(selectedRequest)).state === 'unmatched') && (
                <div className="pt-0.5">
                  <button
                    onClick={handleSuggestGroup}
                    disabled={matchLoading}
                    className="w-full py-1.5 rounded-lg border border-white/10 bg-white/5 hover:bg-white/10 active:scale-[0.99] disabled:opacity-50 text-neutral-100 text-[11px] font-bold transition cursor-pointer min-h-[36px]"
                  >
                    {matchLoading ? t.requests.matchWorking : t.requests.matchSuggestBtn}
                  </button>
                  {matchMsg && (
                    <p className="text-[11px] text-amber-300 mt-1.5 leading-snug">{matchMsg}</p>
                  )}
                </div>
              )}
              {selectedRequest.regularSchedule && (
                <div className="flex justify-between gap-3">
                  <span className="text-neutral-400">{t.requests.regularSchedule}</span>
                  <span className="font-semibold text-neutral-100 text-right">{selectedRequest.regularSchedule}</span>
                </div>
              )}
              <div className="flex justify-between gap-3">
                <span className="text-neutral-400">{t.requests.absenceReason}</span>
                <span className="italic text-neutral-300 text-right">{selectedRequest.reason || t.requests.reasonMissing}</span>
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

            {/* AI Analysis Card — advisory interpretation, never authoritative */}
            <div className="rounded-xl border border-violet-500/30 bg-violet-500/15 p-3.5 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-bold flex items-center gap-1.5 text-violet-200">
                  <ClipboardList className="w-4 h-4" /> {t.requests.aiTitle}
                </span>
                {selectedRequest.aiAnalysis?.status === 'AVAILABLE' && (
                  <span className="text-[10px] text-neutral-400 font-mono shrink-0">
                    {t.requests.aiAnalyzedOn.replace('{date}', selectedRequest.aiAnalysis.analyzedAt.slice(0, 10))}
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
                  <ClipboardList className="w-4 h-4" /> {t.requests.engineBoxTitle}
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
                <ClipboardList className="w-3.5 h-3.5" />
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
        </div>
        )}
      </PageSection>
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
      {treatWorkflow && (
        <TreatmentWorkflowModal
          request={treatWorkflow}
          onClose={() => setTreatWorkflow(null)}
          onTreated={(updated) => {
            onUpdateRequest(updated);
            setSelectedRequest(updated);
            setTreatWorkflow(null);
          }}
        />
      )}
      {bulkOpen && (
        <BulkTreatmentModal
          requests={eligibleRequests.filter((r) => selectedIds.has(r.id))}
          onClose={() => setBulkOpen(false)}
          onComplete={(updated) => {
            if (onBulkUpdate) onBulkUpdate(updated);
            else updated.forEach(onUpdateRequest);
            setSelectedIds(new Set());
            setBulkOpen(false);
          }}
        />
      )}

    </PageContainer>
  );
};
