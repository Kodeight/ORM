import React, { useState, useEffect } from 'react';
import {
  Search,
  ClipboardList,
  X,
  FileSpreadsheet,
  Edit,
  Loader2,
  CheckCircle2,
  AlertTriangle,
  ChevronDown,
} from 'lucide-react';
import {
  AITreatmentDiagnostics,
  MakeUpRequest,
  MakeUpSlot,
  RequestStatus,
  SchoolSession,
  TimetableSlot,
} from '../../types';
import { TreatmentWorkflowModal } from './TreatmentWorkflowModal';
import { BulkTreatmentModal } from './BulkTreatmentModal';
import { SchedulingRuleConfig } from '../../services/schedulingEngine';
import { useLanguage } from '../../i18n/LanguageContext';
import { getTodayInAlgiers } from '../../services/sessionService';
import { analyzeMissedDateSegments } from '../../services/dateText';
import {
  categorizeRequest,
  displayLessonTitle,
  displaySourceNumber,
  formatGroupWithLevel,
  isAwaitingTreatment,
  matchesLevelFilter,
  partitionBulkStatusResults,
  rawSubmittedDate,
  rawSubmittedGroup,
  rawSubmittedLesson,
  requestMatchesSearchQuery,
  resolveGroupAgainstPlanning,
  sortRequests,
  treatmentRowClass as treatmentRowClassFor,
  type TreatmentCategory,
  type RequestSortKey,
} from '../../services/planningManage';
import {
  clearSessionFilters,
  FILTER_STORAGE_KEYS,
  readSessionFilters,
  useSessionSwitchReset,
  writeSessionFilters,
} from '../../services/sessionFilterStorage';
import { AppState } from '../../services/storage';
import { PageContainer, PageSection } from '../layout/PageMotion';
import { ModalShell } from '../layout/ModalShell';
import { AIClient } from '../../services/aiClient';
import { TreatmentClient } from '../../services/treatmentClient';
import { useModalScrollLock } from '../../hooks/useModalScrollLock';

type DirectStatus = 'UNTREATED' | 'PLANNED_TODAY' | 'PLANNED_OTHER' | 'REJECTED';

const TREATMENT_CATEGORIES: TreatmentCategory[] = [
  'UNTREATED',
  'PLANNED_TODAY',
  'PLANNED_OTHER',
  'REJECTED',
  'NEEDS_REVIEW',
];

const DIRECT_STATUS_ORDER: DirectStatus[] = ['UNTREATED', 'PLANNED_TODAY', 'PLANNED_OTHER', 'REJECTED'];

/** Returns validated calendar ISO dates (system enrichment) without altering or duplicating raw student input. */
function derivedMissedDates(req: MakeUpRequest): string[] {
  if (
    Array.isArray(req.missedDates) &&
    req.missedDates.length > 0 &&
    req.dateValidationStatus !== 'AMBIGUOUS' &&
    req.dateValidationStatus !== 'INVALID'
  ) {
    return req.missedDates;
  }
  const raw = rawSubmittedDate(req);
  if (!raw) return [];
  const segs = analyzeMissedDateSegments(raw, { allowBareDay: true });
  const validDates = segs.filter((s) => s.status === 'VALID').flatMap((s) => s.validatedDates);
  const hasNonValid = segs.some((s) => s.status !== 'VALID');
  if (validDates.length > 0 && !hasNonValid) {
    return validDates;
  }
  return [];
}

interface StatusControlsProps {
  request: MakeUpRequest;
  slots: MakeUpSlot[];
  onApply: (updated: MakeUpRequest, nextSlots?: MakeUpSlot[]) => void;
}

const StatusControls: React.FC<StatusControlsProps> = ({ request, slots, onApply }) => {
  const { t } = useLanguage();
  const cat = categorizeRequest(request, slots, getTodayInAlgiers());
  const currentDirect: DirectStatus = (() => {
    if (cat === 'PLANNED_TODAY') return 'PLANNED_TODAY';
    if (cat === 'PLANNED_OTHER') return 'PLANNED_OTHER';
    if (cat === 'REJECTED') return 'REJECTED';
    return 'UNTREATED';
  })();

  const defaultOtherDate = () =>
    request.scheduledDate && /^\d{4}-\d{2}-\d{2}$/.test(request.scheduledDate)
      ? request.scheduledDate
      : new Date(new Date(`${getTodayInAlgiers()}T12:00:00Z`).getTime() + 86400000).toISOString().slice(0, 10);

  const [pickingOther, setPickingOther] = useState(currentDirect === 'PLANNED_OTHER');
  const [otherDate, setOtherDate] = useState(defaultOtherDate);
  const [saving, setSaving] = useState(false);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    setPickingOther(currentDirect === 'PLANNED_OTHER');
    setOtherDate(defaultOtherDate());
    setSavedMsg(null);
    setErrorMsg(null);
  }, [request.id, request.scheduledDate, currentDirect]);

  const labels: Record<DirectStatus, string> = {
    UNTREATED: t.treatment.statusUntreated,
    PLANNED_TODAY: t.treatment.statusToday,
    PLANNED_OTHER: t.treatment.statusOther,
    REJECTED: t.treatment.statusRejected,
  };

  const applyDirectStatus = async (status: DirectStatus, date?: string) => {
    if (saving) return;
    setSaving(true);
    setSavedMsg(null);
    setErrorMsg(null);
    try {
      const res = await TreatmentClient.setStatus(request.id, status, date);
      onApply(res.request, res.slots);
      setSavedMsg(t.treatment.statusSaved);
    } catch (err: any) {
      if (err?.message === 'UNAUTHORIZED') setErrorMsg(t.requests.matchExpired);
      else setErrorMsg(err?.serverMessage || t.treatment.statusFailed);
    } finally {
      setSaving(false);
    }
  };

  const buttonStyle = (st: DirectStatus, active: boolean) => {
    if (!active) {
      return 'border-white/10 bg-white/5 hover:bg-white/10 text-neutral-300';
    }
    switch (st) {
      case 'PLANNED_TODAY':
        return 'border-emerald-500/40 bg-emerald-500/20 text-emerald-200';
      case 'PLANNED_OTHER':
        return 'border-amber-500/40 bg-amber-500/20 text-amber-200';
      case 'REJECTED':
        return 'border-red-500/40 bg-red-500/20 text-red-200';
      case 'UNTREATED':
      default:
        return 'border-white/30 bg-white/15 text-white';
    }
  };

  return (
    <div className="rounded-xl border border-white/10 bg-white/5 p-3 space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-bold uppercase tracking-wider text-neutral-400">
          {t.treatment.statusTitle}
        </span>
        {saving && (
          <span className="text-[11px] text-neutral-300 flex items-center gap-1">
            <Loader2 className="w-3 h-3 animate-spin" />
            {t.treatment.statusSaving}
          </span>
        )}
        {!saving && savedMsg && (
          <span className="text-[11px] font-semibold text-emerald-300">{savedMsg}</span>
        )}
      </div>

      <div className="grid grid-cols-2 gap-1.5">
        {DIRECT_STATUS_ORDER.map((st) => {
          const active = st === 'PLANNED_OTHER' ? (currentDirect === 'PLANNED_OTHER' || pickingOther) : (currentDirect === st && !pickingOther);
          return (
            <button
              key={st}
              type="button"
              disabled={saving}
              onClick={() => {
                if (st === 'PLANNED_OTHER') {
                  setPickingOther(true);
                  setSavedMsg(null);
                  setErrorMsg(null);
                } else {
                  setPickingOther(false);
                  void applyDirectStatus(st);
                }
              }}
              className={`px-2.5 py-2 rounded-lg border text-xs font-bold transition cursor-pointer disabled:opacity-50 text-left ${buttonStyle(st, active)}`}
            >
              {labels[st]}
            </button>
          );
        })}
      </div>

      {pickingOther && (
        <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-white/10">
          <label htmlFor="req-status-other-date" className="text-[11px] text-neutral-400 whitespace-nowrap">
            {t.treatment.statusOtherDate}
          </label>
          <input
            id="req-status-other-date"
            type="date"
            value={otherDate}
            onChange={(e) => setOtherDate(e.target.value)}
            disabled={saving}
            className="flex-1 min-w-[130px] text-xs px-2.5 py-1.5 rounded-lg border border-white/10 bg-black/60 text-neutral-100 focus:outline-none focus:ring-1 focus:ring-amber-500 min-h-[36px] disabled:opacity-40"
          />
          <button
            type="button"
            disabled={saving || !/^\d{4}-\d{2}-\d{2}$/.test(otherDate)}
            onClick={() => void applyDirectStatus('PLANNED_OTHER', otherDate)}
            className="px-3 py-1.5 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 text-amber-200 text-xs font-bold transition cursor-pointer disabled:opacity-40 min-h-[36px]"
          >
            {t.common.save}
          </button>
        </div>
      )}

      {errorMsg && (
        <p className="text-[11px] font-semibold text-red-200 bg-red-500/15 border border-red-500/30 rounded-lg px-2.5 py-1.5">
          {errorMsg}
        </p>
      )}
    </div>
  );
};



interface RequestsViewProps {
  requests: MakeUpRequest[];
  slots: MakeUpSlot[];
  timetable: TimetableSlot[];
  activeSession: SchoolSession | undefined;
  schedulingConfig: SchedulingRuleConfig;
  onUpdateRequest: (updated: MakeUpRequest) => void;
  onBulkUpdate?: (updated: MakeUpRequest[]) => void;
  onApplyServerTreatment?: (updated: MakeUpRequest, freshSlots: MakeUpSlot[]) => void;
  onSendToExceptions?: (requestId: string, reason: string) => void;
  onNavigateToImports?: () => void;
  initialFilter?: string;
  /** Shareable search text from the URL (?q=), applied on navigation. */
  initialSearchQuery?: string;
  /** Request opened directly (e.g. from Dashboard queue) without intermediate step. */
  initialSelectedRequest?: MakeUpRequest | null;
  onClearInitialSelectedRequest?: () => void;
  /** Non-auth data-load failure: shown honestly, never replaced by fake zeros. */
  loadError?: string | null;
}

export const RequestsView: React.FC<RequestsViewProps> = ({
  requests,
  slots,
  timetable,
  activeSession,
  schedulingConfig: _schedulingConfig,
  onUpdateRequest,
  onBulkUpdate,
  onApplyServerTreatment,
  onSendToExceptions: _onSendToExceptions,
  onNavigateToImports,
  initialFilter,
  initialSearchQuery = '',
  initialSelectedRequest = null,
  onClearInitialSelectedRequest,
  loadError = null,
}) => {
  const { t, language } = useLanguage();
  const treatmentCategoryLabels: Record<TreatmentCategory, string> = {
    UNTREATED: t.treatment.statusUntreated,
    REJECTED: t.treatment.statusRejected,
    PLANNED_TODAY: t.treatment.statusToday,
    PLANNED_OTHER: t.treatment.statusOther,
    NEEDS_REVIEW: t.dashboard.statusReview,
  };
  const sessionId = activeSession?.id;

  interface RequestsStoredFilters extends Record<string, unknown> {
    sessionId?: string;
    searchQuery?: string;
    statusFilter?: string;
    levelFilter?: string;
    sourceStatusFilter?: string;
    treatmentFilter?: 'ALL' | TreatmentCategory;
    sortKey?: RequestSortKey;
  }

  const isTreatmentInitial =
    !!initialFilter && TREATMENT_CATEGORIES.includes(initialFilter as TreatmentCategory);

  const [searchQuery, setSearchQuery] = useState<string>(() => {
    if (initialSearchQuery) return initialSearchQuery;
    const saved = readSessionFilters<RequestsStoredFilters>(FILTER_STORAGE_KEYS.requests, sessionId);
    return typeof saved?.searchQuery === 'string' ? saved.searchQuery : '';
  });

  // Sync search text only when URL search param genuinely changes (e.g. Back/Forward).
  const prevInitialSearchRef = React.useRef(initialSearchQuery);
  useEffect(() => {
    if (prevInitialSearchRef.current !== initialSearchQuery) {
      prevInitialSearchRef.current = initialSearchQuery;
      setSearchQuery(initialSearchQuery);
    }
  }, [initialSearchQuery]);

  const [statusFilter, setStatusFilter] = useState<string>(() => {
    if (initialFilter !== undefined) {
      return !isTreatmentInitial && initialFilter ? initialFilter : 'ALL';
    }
    const saved = readSessionFilters<RequestsStoredFilters>(FILTER_STORAGE_KEYS.requests, sessionId);
    return typeof saved?.statusFilter === 'string' ? saved.statusFilter : 'ALL';
  });
  const [levelFilter, setLevelFilter] = useState<string>(() => {
    if (initialFilter !== undefined) return 'ALL';
    const saved = readSessionFilters<RequestsStoredFilters>(FILTER_STORAGE_KEYS.requests, sessionId);
    return typeof saved?.levelFilter === 'string' ? saved.levelFilter : 'ALL';
  });
  const [sourceStatusFilter, setSourceStatusFilter] = useState<string>(() => {
    if (initialFilter !== undefined) return 'ALL';
    const saved = readSessionFilters<RequestsStoredFilters>(FILTER_STORAGE_KEYS.requests, sessionId);
    return typeof saved?.sourceStatusFilter === 'string' ? saved.sourceStatusFilter : 'ALL';
  });
  const [treatmentFilter, setTreatmentFilter] = useState<'ALL' | TreatmentCategory>(() => {
    if (initialFilter !== undefined) {
      return isTreatmentInitial ? (initialFilter as TreatmentCategory) : 'ALL';
    }
    const saved = readSessionFilters<RequestsStoredFilters>(FILTER_STORAGE_KEYS.requests, sessionId);
    if (saved?.treatmentFilter && (saved.treatmentFilter === 'ALL' || TREATMENT_CATEGORIES.includes(saved.treatmentFilter))) {
      return saved.treatmentFilter;
    }
    return 'ALL';
  });
  const [selectedRequest, setSelectedRequest] = useState<MakeUpRequest | null>(initialSelectedRequest);
  const [sortKey, setSortKey] = useState<RequestSortKey>(() => {
    const saved = readSessionFilters<RequestsStoredFilters>(FILTER_STORAGE_KEYS.requests, sessionId);
    const validSorts: RequestSortKey[] = ['newest', 'oldest', 'name-asc', 'name-desc', 'level', 'status', 'requested-date'];
    return saved?.sortKey && validSorts.includes(saved.sortKey) ? saved.sortKey : 'newest';
  });
  const detailsRef = React.useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (initialSelectedRequest) {
      setSelectedRequest(initialSelectedRequest);
      onClearInitialSelectedRequest?.();
    }
  }, [initialSelectedRequest, onClearInitialSelectedRequest]);

  // Sync filter state when initialFilter explicitly changes (e.g., dashboard card navigation
  // or browser Back/Forward with ?treatment=), without wiping restored filters on normal tab switches.
  const prevInitialFilterRef = React.useRef(initialFilter);
  useEffect(() => {
    if (prevInitialFilterRef.current === initialFilter) return;
    prevInitialFilterRef.current = initialFilter;
    if (initialFilter === undefined) return;
    if (initialFilter === 'ALL') {
      setTreatmentFilter('ALL');
      setStatusFilter('ALL');
      setLevelFilter('ALL');
      setSourceStatusFilter('ALL');
      return;
    }
    const isTreatCat = TREATMENT_CATEGORIES.includes(initialFilter as TreatmentCategory);
    if (isTreatCat) {
      setTreatmentFilter(initialFilter as TreatmentCategory);
      setStatusFilter('ALL');
    } else {
      setStatusFilter(initialFilter);
      setTreatmentFilter('ALL');
    }
  }, [initialFilter]);

  // Persist filters across in-app navigation.
  useEffect(() => {
    writeSessionFilters<RequestsStoredFilters>(FILTER_STORAGE_KEYS.requests, {
      sessionId,
      searchQuery,
      statusFilter,
      levelFilter,
      sourceStatusFilter,
      treatmentFilter,
      sortKey,
    });
  }, [sessionId, searchQuery, statusFilter, levelFilter, sourceStatusFilter, treatmentFilter, sortKey]);

  // Reset filters cleanly on explicit session switch.
  useSessionSwitchReset(sessionId, () => {
    setSearchQuery('');
    setStatusFilter('ALL');
    setLevelFilter('ALL');
    setSourceStatusFilter('ALL');
    setTreatmentFilter('ALL');
    setSortKey('newest');
    clearSessionFilters(FILTER_STORAGE_KEYS.requests);
  });

  const hasActiveFilters =
    searchQuery.trim() !== '' ||
    statusFilter !== 'ALL' ||
    levelFilter !== 'ALL' ||
    sourceStatusFilter !== 'ALL' ||
    treatmentFilter !== 'ALL';

  const resetFilters = () => {
    setSearchQuery('');
    setStatusFilter('ALL');
    setLevelFilter('ALL');
    setSourceStatusFilter('ALL');
    setTreatmentFilter('ALL');
    setSortKey('newest');
    clearSessionFilters(FILTER_STORAGE_KEYS.requests);
  };


  // Centered popup behavior: Escape closes, background page stays fixed
  // while the dialog is open so it scrolls independently to the bottom.
  useEffect(() => {
    if (!selectedRequest) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSelectedRequest(null);
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [selectedRequest?.id]);

  // Direct automatic AI treatment state (per request, inside Details collapsible panel)
  const [aiError, setAiError] = useState<string | null>(null);
  const [aiDiagnostics, setAiDiagnostics] = useState<AITreatmentDiagnostics | null>(null);
  const [treatingAi, setTreatingAi] = useState(false);
  const [aiDrawerOpen, setAiDrawerOpen] = useState(() =>
    Boolean(
      initialSelectedRequest?.aiTreatmentState ||
        (initialSelectedRequest?.confirmedLessons && initialSelectedRequest.confirmedLessons.length > 0) ||
        (initialSelectedRequest?.unresolvedLessons && initialSelectedRequest.unresolvedLessons.length > 0)
    )
  );
  const [matchLoading, setMatchLoading] = useState(false);
  const [matchMsg, setMatchMsg] = useState<string | null>(null);

  // Bulk selection + treatment workflow state. Declared before any memo that
  // reads them (TDZ guard). Selection is scoped to the currently filtered
  // ELIGIBLE rows — never the whole DB — and buffered in sessionStorage so
  // mid-treatment selections/modals survive tab reloads or auth re-sync.
  const REQUESTS_DRAFT_KEY = 'orm_requests_draft_v1';
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => {
    try {
      const raw = sessionStorage.getItem(REQUESTS_DRAFT_KEY);
      const parsed = raw ? JSON.parse(raw) : null;
      if (parsed && (!sessionId || parsed.sessionId === sessionId) && Array.isArray(parsed.selectedIds)) {
        return new Set(parsed.selectedIds.filter((id: unknown) => typeof id === 'string'));
      }
    } catch {}
    return new Set();
  });
  const [treatWorkflow, setTreatWorkflow] = useState<MakeUpRequest | null>(null);
  const [bulkOpen, setBulkOpen] = useState<boolean>(() => {
    try {
      const raw = sessionStorage.getItem(REQUESTS_DRAFT_KEY);
      const parsed = raw ? JSON.parse(raw) : null;
      return Boolean(parsed && (!sessionId || parsed.sessionId === sessionId) && parsed.bulkOpen && Array.isArray(parsed.selectedIds) && parsed.selectedIds.length > 0);
    } catch {
      return false;
    }
  });
  const restoredDraftRef = React.useRef(false);

  // Group correction inline-edit state (pencil icon beside submitted group).
  const [groupEditMode, setGroupEditMode] = useState(false);
  const [groupEditValue, setGroupEditValue] = useState('');
  const [groupEditError, setGroupEditError] = useState<string | null>(null);
  const [groupEditSuccess, setGroupEditSuccess] = useState<string | null>(null);
  const [groupEditBusy, setGroupEditBusy] = useState(false);

  // Bulk STATUS change (distinct from bulk makeup scheduling): an explicit,
  // confirmable action that only writes the canonical persisted status.
  const [bulkStatus, setBulkStatus] = useState<DirectStatus>('UNTREATED');
  const [bulkStatusDate, setBulkStatusDate] = useState(() =>
    new Date(new Date(`${getTodayInAlgiers()}T12:00:00Z`).getTime() + 86400000).toISOString().slice(0, 10)
  );
  const [bulkStatusConfirming, setBulkStatusConfirming] = useState(false);
  const [bulkStatusBusy, setBulkStatusBusy] = useState(false);
  const [bulkStatusMsg, setBulkStatusMsg] = useState<string | null>(null);
  const [bulkStatusError, setBulkStatusError] = useState<string | null>(null);

  // Shared background-scroll lock: active for the details layer only while
  // no treatment/bulk modal has replaced it (stacked modals stay safe).
  useModalScrollLock(!!selectedRequest && !treatWorkflow && !bulkOpen);

  useEffect(() => {
    setAiError(null);
    setAiDiagnostics(null);
    const hasExistingAi = Boolean(
      selectedRequest?.aiTreatmentState ||
        (selectedRequest?.confirmedLessons && selectedRequest.confirmedLessons.length > 0) ||
        (selectedRequest?.unresolvedLessons && selectedRequest.unresolvedLessons.length > 0)
    );
    setAiDrawerOpen(hasExistingAi);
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

  // Save an administrator group correction: validate against real Planning
  // groups, persist the corrected value + resolved group, keep the original
  // submittedGroup verbatim. Only the selected request is touched.
  const handleSaveGroupCorrection = async () => {
    if (!selectedRequest || groupEditBusy) return;
    setGroupEditBusy(true);
    setGroupEditError(null);
    setGroupEditSuccess(null);
    try {
      const corrected = (groupEditValue || '').trim();
      if (!corrected) {
        setGroupEditError(t.requests.groupNotFound);
        return;
      }
      const scoped = timetable.filter(
        (s) => s.schoolSessionId === selectedRequest.schoolSessionId && s.groupName
      );
      const session = activeSession?.id === selectedRequest.schoolSessionId ? activeSession : undefined;
      const match = resolveGroupAgainstPlanning(
        { submittedGroup: corrected, regularGroupId: corrected, level: selectedRequest.level },
        scoped,
        session
      );
      if (match.state === 'missing' || match.state === 'unmatched') {
        setGroupEditError(t.requests.groupNotFound);
        return;
      }
      if (match.state === 'ambiguous') {
        setGroupEditError(t.requests.groupAmbiguous);
        return;
      }
      const resolvedGroup = match.candidates[0];
      const updated: MakeUpRequest = {
        ...selectedRequest,
        groupCorrection: {
          correctedGroup: corrected,
          correctedAt: new Date().toLocaleString(),
          correctedBy: t.common.coordinator,
          resolvedGroup,
        },
        auditLog: [
          {
            id: `aud-${Date.now().toString(36)}${Math.floor(Math.random() * 1296).toString(36).padStart(2, '0')}`,
            timestamp: new Date().toLocaleString(),
            action: 'GROUP_CORRECTION',
            performedBy: t.common.coordinator,
            details: `Groupe corrigé : "${corrected}" → "${resolvedGroup}"`,
          },
          ...selectedRequest.auditLog,
        ],
      };
      onUpdateRequest(updated);
      setSelectedRequest(updated);
      setGroupEditSuccess(t.requests.groupEditSuccess);
      setGroupEditMode(false);
      setGroupEditValue(corrected);
    } catch (err: any) {
      setGroupEditError(err.serverMessage || t.requests.groupEditError);
    } finally {
      setGroupEditBusy(false);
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
    // Level filter — canonical base levels cover their sublevels.
    if (!matchesLevelFilter(req.level, levelFilter)) return false;
    // Source Status filter
    if (sourceStatusFilter !== 'ALL' && req.sourceStatus !== sourceStatusFilter) {
      return false;
    }
    // Treatment category filter (shared interpretation: source colors first)
    if (treatmentFilter !== 'ALL' && categorizeRequest(req, slots, getTodayInAlgiers()) !== treatmentFilter) {
      return false;
    }
    // Exact, deterministic search across lesson numbers/titles, student, phone, level, group, dates
    if (searchQuery.trim() && !requestMatchesSearchQuery(req, searchQuery)) {
      return false;
    }
    return true;
  });


  // Default sort: newest submission first (original Horodateur-derived date).
  const sortedRequests = React.useMemo(
    () => sortRequests(filteredRequests, sortKey),
    [filteredRequests, sortKey]
  );

  // Individual treatment-modal eligibility (unchanged business rule for modal footer).
  const canTreatRequest = (req: MakeUpRequest) =>
    isAwaitingTreatment(req) &&
    !req.confirmedSlotId &&
    req.status !== 'CANCELLED' &&
    req.status !== 'CONFIRMED' &&
    req.status !== 'COMPLETED';

  // Every displayed request row is selectable for bulk actions regardless of
  // its status or source color. Selection remains scoped to the currently
  // filtered rows — never the whole DB.
  const selectableRequests = sortedRequests;
  const selectableIds = React.useMemo(
    () => new Set(selectableRequests.map((r) => r.id)),
    [selectableRequests]
  );
  const selectedVisibleIds = React.useMemo(
    () => [...selectedIds].filter((id) => selectableIds.has(id)),
    [selectedIds, selectableIds]
  );
  // Drop selections that left the visible filtered scope once requests are loaded.
  useEffect(() => {
    if (requests.length === 0) return;
    setSelectedIds((prev) => {
      const next = new Set([...prev].filter((id) => selectableIds.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [selectableIds, requests.length]);

  // Restore open request detail modal from draft once requests load.
  useEffect(() => {
    if (restoredDraftRef.current || requests.length === 0 || initialSelectedRequest || selectedRequest) return;
    restoredDraftRef.current = true;
    try {
      const raw = sessionStorage.getItem(REQUESTS_DRAFT_KEY);
      const parsed = raw ? JSON.parse(raw) : null;
      if (parsed && (!sessionId || parsed.sessionId === sessionId) && typeof parsed.selectedRequestId === 'string') {
        const found = requests.find((r) => r.id === parsed.selectedRequestId);
        if (found) setSelectedRequest(found);
      }
    } catch {}
  }, [requests, sessionId, initialSelectedRequest, selectedRequest]);

  // Persist active mid-treatment selections/modals to sessionStorage so nothing is lost.
  useEffect(() => {
    if (requests.length === 0 && (selectedIds.size > 0 || bulkOpen)) return;
    try {
      if (selectedIds.size === 0 && !selectedRequest && !bulkOpen) {
        sessionStorage.removeItem(REQUESTS_DRAFT_KEY);
      } else {
        sessionStorage.setItem(
          REQUESTS_DRAFT_KEY,
          JSON.stringify({
            sessionId,
            selectedIds: [...selectedIds],
            selectedRequestId: selectedRequest?.id || null,
            bulkOpen,
          })
        );
      }
    } catch {}
  }, [sessionId, selectedIds, selectedRequest?.id, bulkOpen, requests.length]);

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectAll = () => {
    if (selectableRequests.length === 0) return;
    setSelectedIds((prev) => {
      const allSelected = selectableRequests.every((r) => prev.has(r.id));
      if (allSelected) {
        const next = new Set(prev);
        for (const r of selectableRequests) next.delete(r.id);
        return next;
      }
      const next = new Set(prev);
      for (const r of selectableRequests) next.add(r.id);
      return next;
    });
  };

  // Canonical status labels for the bulk-status selector (same source as the
  // per-request StatusControls — no alternative spellings, no new categories).
  const bulkStatusLabels: Record<DirectStatus, string> = {
    UNTREATED: t.treatment.statusUntreated,
    PLANNED_TODAY: t.treatment.statusToday,
    PLANNED_OTHER: t.treatment.statusOther,
    REJECTED: t.treatment.statusRejected,
  };

  /**
   * Bulk status change: explicit, confirmed, applied through the backend.
   * Only backend-confirmed rows are propagated to parent state (successes
   * recolor immediately; failed rows keep their previous state and stay
   * selected). Never schedules a makeup session — that is the separate
   * "Traiter en masse" workflow.
   */
  const applyBulkStatus = async () => {
    if (bulkStatusBusy || selectedVisibleIds.length === 0) return;
    if (bulkStatus === 'PLANNED_OTHER' && !/^\d{4}-\d{2}-\d{2}$/.test(bulkStatusDate)) {
      setBulkStatusError(t.bulk.bulkStatusDateRequired);
      return;
    }
    setBulkStatusBusy(true);
    setBulkStatusError(null);
    setBulkStatusMsg(null);
    try {
      const res = await TreatmentClient.setBulkStatus(
        selectedVisibleIds,
        bulkStatus,
        bulkStatus === 'PLANNED_OTHER' ? bulkStatusDate : undefined
      );
      if (res.requests.length > 0) {
        if (onBulkUpdate) onBulkUpdate(res.requests);
        else res.requests.forEach(onUpdateRequest);
      }
      if (res.failCount === 0) {
        setBulkStatusMsg(t.bulk.bulkStatusSuccess.replace('{count}', res.okCount.toString()));
        setSelectedIds(new Set());
      } else if (res.okCount === 0) {
        setBulkStatusError(t.bulk.bulkStatusAllFailed);
      } else {
        setBulkStatusMsg(
          t.bulk.bulkStatusPartial
            .replace('{ok}', res.okCount.toString())
            .replace('{fail}', res.failCount.toString())
        );
        const { failedIds } = partitionBulkStatusResults(res.results);
        const failed = new Set(failedIds);
        setSelectedIds((prev) => new Set([...prev].filter((id) => failed.has(id))));
      }
    } catch (err: any) {
      if (err?.message === 'UNAUTHORIZED') setBulkStatusError(t.requests.matchExpired);
      else setBulkStatusError(err?.serverMessage || t.bulk.bulkStatusFailed);
    } finally {
      setBulkStatusBusy(false);
      setBulkStatusConfirming(false);
    }
  };

  // Authoritative Planning-aware group resolution for a request's session.
  const resolveRequestGroup = (req: MakeUpRequest) => {
    const scoped = timetable.filter(
      (s) => s.schoolSessionId === req.schoolSessionId && s.groupName
    );
    const session = activeSession?.id === req.schoolSessionId ? activeSession : undefined;
    return resolveGroupAgainstPlanning(req, scoped, session);
  };

  // A pending status change must be re-armed whenever its target or the
  // selection changes: confirmation never applies a stale choice. Editing the
  // date inside the pending row keeps the row open.
  useEffect(() => {
    setBulkStatusConfirming(false);
  }, [bulkStatus, selectedVisibleIds.length]);

  const bulkStatusDateValid =
    bulkStatus !== 'PLANNED_OTHER' || /^\d{4}-\d{2}-\d{2}$/.test(bulkStatusDate);

  // Column order + widths (desktop table), persisted locally. Mobile cards
  // use a fixed sensible order. No availability column: slot assignment
  // lives in the treatment workflow and the request details.
  type ReqColumn = 'select' | 'num' | 'student' | 'submitted' | 'level' | 'group' | 'lesson' | 'treatment' | 'actions';
  const DEFAULT_COL_ORDER: ReqColumn[] = ['select', 'num', 'student', 'submitted', 'level', 'group', 'lesson', 'treatment', 'actions'];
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

  // Smooth column resize: during the drag only the live <th> width is
  // mutated directly (no React state updates, no table re-renders per
  // pixel). The final width commits to state + localStorage on release,
  // so persistence matches exactly what was previewed — no jump.
  const resizeDrag = React.useRef<{ col: ReqColumn; startX: number; baseW: number; th: HTMLElement | null; latest: number } | null>(null);

  const onResizeStart = (e: React.PointerEvent, col: ReqColumn) => {
    e.preventDefault();
    e.stopPropagation();
    const th = (e.target as HTMLElement).closest('th');
    const baseW = Math.round(colWidths[col] || th?.getBoundingClientRect().width || 120);
    if (th) th.style.width = `${baseW}px`;
    resizeDrag.current = { col, startX: e.clientX, baseW, th, latest: baseW };
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'col-resize';
    const move = (ev: PointerEvent) => {
      const r = resizeDrag.current;
      if (!r) return;
      // rAF-throttled: at most one style write per frame, computed from the
      // drag origin (no accumulated rounding drift).
      if ((r as { queued?: boolean }).queued) return;
      (r as { queued?: boolean }).queued = true;
      requestAnimationFrame(() => {
        const live = resizeDrag.current;
        if (live) {
          (live as { queued?: boolean }).queued = false;
          live.latest = Math.max(64, Math.round(live.baseW + (ev.clientX - live.startX)));
          if (live.th) live.th.style.width = `${live.latest}px`;
        }
      });
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      document.body.style.userSelect = '';
      document.body.style.cursor = '';
      const r = resizeDrag.current;
      resizeDrag.current = null;
      if (!r) return;
      const finalW = r.latest;
      setColWidths((prev) => {
        const next = { ...prev, [r.col]: finalW };
        persistLayout(colOrder, next);
        return next;
      });
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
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

  const handleTreatWithAI = async (req: MakeUpRequest) => {
    if (treatingAi) return;
    setAiDrawerOpen(true);
    setTreatingAi(true);
    setAiError(null);
    try {
      const res = await AIClient.treatRequest(req.id, language);
      const nextDiag = res.diagnostics || res.request?.aiTreatmentState?.diagnostics || null;
      setAiDiagnostics(nextDiag);
      if (res.request) {
        if (res.slots && onApplyServerTreatment) {
          onApplyServerTreatment(res.request, res.slots);
        } else {
          onUpdateRequest(res.request);
        }
        setSelectedRequest(res.request);
      }
      if (res.treated || res.partial || res.alreadyTreated) {
        setAiError(null);
      } else {
        setAiError(res.reason || t.treatment.aiNeedsReviewBanner);
      }
    } catch (err: any) {
      setAiError(err.serverMessage || t.treatment.aiUnavailable);
    } finally {
      setTreatingAi(false);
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

  // Human-facing row number (1-based position in the current view).
  // Internal REQ- identifiers stay in the backend and React keys only.

  // Row tint from the canonical persisted treatment status (single source:
  // categorizeRequest — never a second color field, never AI proposals).
  // Untreated + needs-review rows stay uncolored.
  const treatmentRowClass = (req: MakeUpRequest): string =>
    treatmentRowClassFor(categorizeRequest(req, slots, getTodayInAlgiers()));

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
      case 'actions': return t.requests.colAction;
      default: return col;
    }
  };

  // Vercel-style treatment status: plain readable text with a small status
  // dot — no pill background, border, or rounded container. Light mode maps
  // text-white to dark ink via index.css, so both themes stay readable.
  // NEEDS_REVIEW renders as plain text (spec lists no dot for it); genuinely
  // stuck rows keep their red row tint for visibility.
  const renderTreatmentBadge = (req: MakeUpRequest) => {
    const cat = categorizeRequest(req, slots, getTodayInAlgiers());
    const aiState = req.aiTreatmentState;
    if (aiState?.status === 'PARTIALLY_TREATED') {
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-amber-200 whitespace-nowrap">
          <span className="w-1.5 h-1.5 rounded-full shrink-0 bg-amber-400" aria-hidden="true" />
          {t.treatment.partialTreated} ({aiState.assignedCount}/{aiState.totalMissedCount})
        </span>
      );
    }
    if (aiState?.status === 'FAILED' && (cat === 'UNTREATED' || cat === 'NEEDS_REVIEW')) {
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-rose-200 whitespace-nowrap">
          <span className="w-1.5 h-1.5 rounded-full shrink-0 bg-rose-500" aria-hidden="true" />
          {t.treatment.aiFailedRetry}
        </span>
      );
    }
    const dots: Record<TreatmentCategory, string | null> = {
      UNTREATED: null,
      REJECTED: 'bg-red-500',
      PLANNED_TODAY: 'bg-emerald-500',
      PLANNED_OTHER: 'bg-amber-400',
      NEEDS_REVIEW: null,
    };
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-white whitespace-nowrap">
        {dots[cat] && <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${dots[cat]}`} aria-hidden="true" />}
        {treatmentCategoryLabels[cat]}
      </span>
    );
  };

  const renderGroupCell = (req: MakeUpRequest) => {
    const match = resolveRequestGroup(req);
    const displayGroup = rawSubmittedGroup(req);
    const resolvedCand = match.candidates[0] ? formatGroupWithLevel(match.candidates[0], req.level) : '';
    return (
      <div className="min-w-0">
        <div className="text-xs text-neutral-100 truncate" title={displayGroup || t.requests.groupMissing}>
          {displayGroup || <span className="text-neutral-500">{t.requests.groupMissing}</span>}
        </div>
        {match.state === 'exact' || match.state === 'normalized' ? (
          <div className="text-[10px] font-bold text-emerald-300 mt-0.5 truncate" title={resolvedCand}>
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

  const renderCell = (col: string, req: MakeUpRequest, rowIndex: number) => {
    switch (col) {
      case 'select':
        return (
          <input
            type="checkbox"
            checked={selectedIds.has(req.id)}
            onChange={(e) => {
              e.stopPropagation();
              toggleSelect(req.id);
            }}
            onClick={(e) => e.stopPropagation()}
            aria-label={t.bulk.selectRequest.replace('{name}', req.studentName)}
            className="w-4 h-4 accent-red-600 cursor-pointer align-middle"
          />
        );
      case 'num':
        return (
          <span className="font-mono text-[11px] font-bold text-neutral-300">
            {displaySourceNumber(req)}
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
      case 'lesson': {
        const rawLesson = rawSubmittedLesson(req);
        const lessonTitle = rawLesson ? displayLessonTitle(rawLesson, req.missedDate, req.missedDateRaw) : '';
        const rawDate = rawSubmittedDate(req);
        const plannedDate =
          req.scheduledDate || req.confirmedLesson?.date || req.confirmedLessons?.[0]?.date || '';
        return (
          <div className="min-w-0">
            {lessonTitle && (
              <div className="text-xs text-neutral-100 line-clamp-2 break-words" title={rawLesson}>{lessonTitle}</div>
            )}
            <div
              className="text-[11px] text-neutral-400 font-mono break-words"
              title={rawDate}
            >
              {rawDate ? (
                <>
                  <span className="font-sans text-neutral-500">{t.requests.requestedDateShort} </span>
                  <span>{rawDate}</span>
                </>
              ) : (
                '—'
              )}
            </div>
            {plannedDate && (
              <div
                className="text-[11px] text-emerald-300 font-mono break-words"
                title={plannedDate}
              >
                <span className="font-sans text-emerald-400/80">{t.requests.plannedDateShort} </span>
                <span>{plannedDate}</span>
              </div>
            )}
          </div>
        );
      }
      case 'treatment':
        return renderTreatmentBadge(req);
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
      {loadError && (
        <div className="p-3 rounded-xl bg-red-500/15 border border-red-500/30 text-red-200 text-xs font-semibold">
          {loadError}
        </div>
      )}
      {/* Control Bar: Search, Filters, Add Request */}
      <PageSection className="bg-[#0B0B0D] p-4 rounded-xl border border-white/10 shadow-2xs flex flex-col xl:flex-row items-stretch xl:items-end justify-between gap-3">
        {/* Search (takes the freed space on desktop) */}
        <div className="relative flex-1 min-w-0 xl:flex-[1.6]">
          <Search className="w-4 h-4 text-neutral-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder={t.requests.searchPlaceholder}
            className="w-full pl-9 pr-4 py-2 text-xs rounded-lg border border-white/10 bg-black/60 text-neutral-100 placeholder:text-neutral-400 focus:bg-black/60 focus:outline-none focus:ring-2 focus:ring-red-500/20 focus:border-red-500"
          />
        </div>

        {/* Filters — 2-col grid on phones, clean top-labeled controls across desktop & tablet */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 min-w-0 xl:flex xl:flex-wrap xl:items-end xl:shrink-0">
          {/* Status Filter */}
          <div className="flex flex-col items-start gap-1.5 min-w-0 text-xs">
            <label htmlFor="req-filter-status" className="text-neutral-400 text-[11px] font-semibold whitespace-nowrap">
              {t.common.status}
            </label>
            <select
              id="req-filter-status"
              aria-label="Filter by status"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="odak-select w-full xl:w-auto max-w-full max-sm:min-h-[48px] max-sm:px-3.5 max-sm:text-[13px]"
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
          <div className="flex flex-col items-start gap-1.5 min-w-0 text-xs">
            <label htmlFor="req-filter-level" className="text-neutral-400 text-[11px] font-semibold whitespace-nowrap">
              {t.common.level}
            </label>
            <select
              id="req-filter-level"
              aria-label="Filter by level"
              value={levelFilter}
              onChange={(e) => setLevelFilter(e.target.value)}
              className="odak-select w-full xl:w-auto max-w-full max-sm:min-h-[48px] max-sm:px-3.5 max-sm:text-[13px]"
            >
              <option value="ALL">{t.requests.allLevels}</option>
              <option value="A1">A1</option>
              <option value="A2">A2</option>
              <option value="B1">B1</option>
              <option value="B2">B2</option>
            </select>
          </div>

          {/* Source Status Filter */}
          <div className="flex flex-col items-start gap-1.5 min-w-0 text-xs">
            <label htmlFor="req-filter-source" className="text-neutral-400 text-[11px] font-semibold whitespace-nowrap">
              Source
            </label>
            <select
              id="req-filter-source"
              aria-label="Filter by Google Sheet source status"
              value={sourceStatusFilter}
              onChange={(e) => setSourceStatusFilter(e.target.value)}
              className="odak-select w-full xl:w-auto max-w-full max-sm:min-h-[48px] max-sm:px-3.5 max-sm:text-[13px]"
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
          <div className="flex flex-col items-start gap-1.5 min-w-0 text-xs">
            <label htmlFor="req-filter-treatment" className="text-neutral-400 text-[11px] font-semibold whitespace-nowrap">
              {t.requests.treatmentLabel}
            </label>
            <select
              id="req-filter-treatment"
              aria-label="Filter by treatment category"
              value={treatmentFilter}
              onChange={(e) => setTreatmentFilter(e.target.value as 'ALL' | TreatmentCategory)}
              className="odak-select w-full xl:w-auto max-w-full max-sm:min-h-[48px] max-sm:px-3.5 max-sm:text-[13px]"
            >
              <option value="ALL">{t.requests.treatmentAll}</option>
              {TREATMENT_CATEGORIES.map((cat) => (
                <option key={cat} value={cat}>
                  {treatmentCategoryLabels[cat]}
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* Bulk create entry + filter reset */}
        <div className="flex flex-wrap items-center gap-2">
          {hasActiveFilters && (
            <button
              type="button"
              onClick={resetFilters}
              className="inline-flex w-full sm:w-auto items-center justify-center gap-1.5 px-3 py-2 rounded-lg border border-white/10 text-neutral-300 hover:text-white hover:bg-white/5 text-xs font-bold transition cursor-pointer min-h-[40px]"
            >
              <span>{t.slots.resetFilters}</span>
            </button>
          )}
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

      {/* Bulk-treatment bar (Phase 5): operates on the filtered request set */}
      {selectableRequests.length > 0 && (
        <PageSection className="bg-[#0B0B0D] px-4 py-2.5 rounded-xl border border-white/10 flex flex-wrap items-center gap-2.5">
          <label className="inline-flex items-center gap-2 text-xs text-neutral-300 cursor-pointer">
            <input
              type="checkbox"
              checked={selectableRequests.every((r) => selectedIds.has(r.id))}
              onChange={toggleSelectAll}
              className="w-4 h-4 accent-red-600 cursor-pointer"
            />
            <span className="font-semibold">{t.bulk.selectAll} ({selectableRequests.length})</span>
          </label>
          <span className="text-xs text-neutral-400">
            {t.bulk.selectedCount.replace('{count}', selectedVisibleIds.length.toString())}
          </span>

          {/* Bulk-processing toolbar: the status target and the independent
              "Traiter en masse" scheduling workflow sit together, clearly
              apart from the final confirmation row below. */}
          <div className="ml-auto flex w-full flex-wrap items-center gap-2 sm:w-auto">
            <label htmlFor="bulk-status" className="shrink-0 whitespace-nowrap text-[11px] font-medium text-neutral-400">
              {t.bulk.bulkStatusLabel}
            </label>
            <div className="w-full min-w-0 sm:w-[170px]">
              <select
                id="bulk-status"
                value={bulkStatus}
                onChange={(e) => {
                  setBulkStatus(e.target.value as DirectStatus);
                  setBulkStatusMsg(null);
                  setBulkStatusError(null);
                }}
                disabled={selectedVisibleIds.length === 0}
                className="odak-select max-w-full max-sm:min-h-[48px] max-sm:px-3.5 max-sm:text-[13px] disabled:opacity-40 disabled:cursor-not-allowed"
              >
                {DIRECT_STATUS_ORDER.map((value) => (
                  <option key={value} value={value}>
                    {bulkStatusLabels[value]}
                  </option>
                ))}
              </select>
            </div>
            <button
              onClick={() => setBulkStatusConfirming(true)}
              disabled={selectedVisibleIds.length === 0 || bulkStatusBusy}
              className="flex-1 sm:flex-none px-3 py-2 rounded-lg border border-white/15 bg-white/5 hover:bg-white/10 disabled:opacity-40 disabled:cursor-not-allowed text-neutral-200 text-xs font-bold transition cursor-pointer min-h-[40px] whitespace-nowrap"
            >
              {t.bulk.bulkStatusApply}
            </button>
            <button
              onClick={() => setBulkOpen(true)}
              disabled={selectedVisibleIds.length === 0}
              className="flex-1 sm:flex-none px-4 py-2 rounded-lg bg-red-600 hover:bg-red-700 disabled:opacity-40 disabled:cursor-not-allowed text-white text-xs font-bold transition cursor-pointer min-h-[40px] whitespace-nowrap"
            >
              {t.bulk.action} ({selectedVisibleIds.length})
            </button>
          </div>

          {(bulkStatusMsg || bulkStatusError) && (
            <p
              role="status"
              className={`w-full text-[11px] font-semibold rounded-lg px-2.5 py-1.5 ${
                bulkStatusError
                  ? 'text-red-200 bg-red-500/15 border border-red-500/30'
                  : 'text-emerald-300 bg-emerald-500/10 border border-emerald-500/30'
              }`}
            >
              {bulkStatusError || bulkStatusMsg}
            </p>
          )}

          {/* Compact confirmation row: pending target, count and (only when
              required) the session date, with the final red action beside the
              date. No oversized panel pushing the table down. */}
          {bulkStatusConfirming && (
            <div className="w-full flex flex-wrap items-center gap-2 border-t border-white/10 pt-2">
              <p className="min-w-0 text-[11px] text-neutral-300">
                <span className="font-bold text-neutral-100">{bulkStatusLabels[bulkStatus]}</span>
                {' · '}
                {t.bulk.selectedCount.replace('{count}', selectedVisibleIds.length.toString())}
                {bulkStatus === 'REJECTED' && (
                  <span className="text-amber-200 font-semibold"> · {t.bulk.bulkStatusRejectWarning}</span>
                )}
              </p>
              {bulkStatus === 'PLANNED_OTHER' && (
                <div className="flex items-center gap-2">
                  <label htmlFor="bulk-status-date" className="text-[11px] text-neutral-400 whitespace-nowrap">
                    {t.bulk.bulkStatusOtherDateLabel}
                  </label>
                  <input
                    id="bulk-status-date"
                    type="date"
                    value={bulkStatusDate}
                    onChange={(e) => setBulkStatusDate(e.target.value)}
                    disabled={bulkStatusBusy}
                    className="text-xs px-2 py-2 rounded-lg border border-white/10 bg-black/60 text-neutral-100 focus:outline-none focus:ring-1 focus:ring-red-500 min-h-[40px] disabled:opacity-40"
                  />
                </div>
              )}
              <div className="flex items-center gap-2">
                <button
                  onClick={() => setBulkStatusConfirming(false)}
                  disabled={bulkStatusBusy}
                  className="px-3 py-2 rounded-lg border border-white/10 bg-white/5 hover:bg-white/10 text-xs font-bold transition cursor-pointer min-h-[40px]"
                >
                  {t.bulk.bulkStatusCancel}
                </button>
                <button
                  onClick={() => void applyBulkStatus()}
                  disabled={bulkStatusBusy || !bulkStatusDateValid}
                  className="px-3 py-2 rounded-lg bg-red-600 hover:bg-red-700 disabled:opacity-50 disabled:cursor-not-allowed text-white text-xs font-bold transition cursor-pointer min-h-[40px]"
                >
                  {bulkStatusBusy ? t.treatment.statusSaving : t.bulk.bulkStatusConfirmTitle}
                </button>
              </div>
            </div>
          )}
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
            <div className="flex items-center gap-2 min-w-0 w-full sm:w-auto">
              <label
                htmlFor="req-sort"
                className="text-[11px] font-medium shrink-0 whitespace-nowrap"
              >
                {t.requests.sortLabel}
              </label>
              <select
                id="req-sort"
                value={sortKey}
                onChange={(e) => setSortKey(e.target.value as RequestSortKey)}
                className="odak-select flex-1 min-w-0 max-w-full max-sm:min-h-[48px] max-sm:px-3.5 max-sm:text-[13px]"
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
                className="shrink-0 whitespace-nowrap px-2 py-1.5 text-[11px] rounded-lg border border-white/10 text-neutral-400 hover:text-white hover:bg-white/5 transition cursor-pointer"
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
                      title={col === 'select' ? t.bulk.selectAll : t.requests.colDragHint}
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
                      onClick={
                        col === 'select'
                          ? (e) => {
                              const target = e.target as HTMLElement | null;
                              if (target?.closest('[data-col-resize], input[type="checkbox"]')) return;
                              toggleSelectAll();
                            }
                          : undefined
                      }
                      style={colWidths[col] ? { width: colWidths[col] } : undefined}
                      className={`px-4 py-3 relative select-none ${col === 'select' ? 'cursor-pointer' : ''} ${col === 'num' || col === 'actions' ? 'whitespace-nowrap' : ''} ${col === 'actions' ? 'text-right' : ''} focus:outline-none focus:ring-1 focus:ring-inset focus:ring-red-500/40`}
                    >
                      {col === 'select' ? (
                        <input
                          type="checkbox"
                          checked={selectableRequests.length > 0 && selectableRequests.every((r) => selectedIds.has(r.id))}
                          onChange={(e) => {
                            e.stopPropagation();
                            toggleSelectAll();
                          }}
                          onClick={(e) => e.stopPropagation()}
                          aria-label={t.bulk.selectAll}
                          title={t.bulk.selectAll}
                          className="w-4 h-4 accent-red-600 cursor-pointer align-middle"
                        />
                      ) : (
                        <span className="inline-flex items-center gap-1">
                          {colHeaderLabel(col)}
                        </span>
                      )}
                      <span
                        data-col-resize="true"
                        onPointerDown={(e) => onResizeStart(e, col)}
                        onDragStart={(e) => {
                          // Never start a column reorder from the resize grip.
                          e.preventDefault();
                          e.stopPropagation();
                        }}
                        title={t.requests.colResizeHint}
                        className="absolute right-0 top-0 h-full w-2 cursor-col-resize touch-none"
                      />
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-white/10">
                {sortedRequests.map((req, rowIdx) => {
                  const isSelected = selectedRequest?.id === req.id;
                  const rowTint = treatmentRowClass(req);
                  return (
                    <tr
                      key={req.id}
                      onClick={() => setSelectedRequest(req)}
                      className={`hover:bg-white/5 transition cursor-pointer ${rowTint} ${
                        isSelected ? 'bg-red-500/10 font-medium' : ''
                      }`}
                    >
                      {colOrder.map((col) => (
                        <td
                          key={col}
                          data-req-col={col}
                          onClick={
                            col === 'select'
                              ? (e) => {
                                  e.stopPropagation();
                                  if ((e.target as HTMLElement | null)?.closest('input[type="checkbox"]')) return;
                                  toggleSelect(req.id);
                                }
                              : undefined
                          }
                          className={`px-4 py-3 min-w-0 ${col === 'select' ? 'cursor-pointer select-none' : ''} ${col === 'actions' ? 'text-right whitespace-nowrap' : ''} ${col === 'treatment' ? 'whitespace-nowrap' : ''}`}
                        >
                          {renderCell(col, req, rowIdx)}
                        </td>
                      ))}
                    </tr>
                  );
                })}

                {sortedRequests.length === 0 && !loadError && (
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
            {sortedRequests.map((req, rowIdx) => {
              const isSelected = selectedRequest?.id === req.id;
              const match = resolveRequestGroup(req);
              return (
                <div
                  key={req.id}
                  className={`p-4 space-y-2.5 ${treatmentRowClass(req)} ${isSelected ? 'bg-red-500/10' : ''}`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div
                      data-mobile-select-cell="true"
                      onClick={(e) => {
                        e.stopPropagation();
                        if ((e.target as HTMLElement | null)?.closest('input[type="checkbox"]')) return;
                        toggleSelect(req.id);
                      }}
                      className="-ml-3 -my-2 min-w-[44px] min-h-[44px] px-3 py-2 flex items-center justify-center shrink-0 cursor-pointer touch-manipulation select-none rounded-lg"
                    >
                      <input
                        type="checkbox"
                        checked={selectedIds.has(req.id)}
                        onChange={(e) => {
                          e.stopPropagation();
                          toggleSelect(req.id);
                        }}
                        onClick={(e) => e.stopPropagation()}
                        aria-label={t.bulk.selectRequest.replace('{name}', req.studentName)}
                        className="w-4 h-4 accent-red-600 cursor-pointer shrink-0"
                      />
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="font-bold text-white text-sm truncate">{req.studentName}</p>
                      <p className="text-[11px] text-neutral-400 font-mono">
                        <span>#{displaySourceNumber(req)}</span>
                        {' · '}{req.submittedAtRaw || req.submissionDate}
                      </p>
                    </div>
                    <span className="font-bold text-white px-1.5 py-0.5 rounded bg-white/10 text-[11px] shrink-0">
                      {req.level}
                    </span>
                  </div>
                  <p className="text-xs text-neutral-300 leading-snug">
                    {(() => {
                      const rawLesson = rawSubmittedLesson(req);
                      const lessonTitle = rawLesson ? displayLessonTitle(rawLesson, req.missedDate, req.missedDateRaw) : '';
                      const rawDate = rawSubmittedDate(req);
                      return lessonTitle ? (
                        <>
                          {lessonTitle}
                          {rawDate && (
                            <span className="text-neutral-400">
                              {' · '}{t.requests.requestedDateShort} {rawDate}
                            </span>
                          )}
                        </>
                      ) : (
                        <span className="text-neutral-400">
                          {rawDate ? `${t.requests.requestedDateShort} ${rawDate}` : '—'}
                        </span>
                      );
                    })()}
                  </p>
                  <p className="text-xs text-neutral-300 leading-snug">
                    <span className="text-neutral-500">{t.requests.colGroup} : </span>
                    {rawSubmittedGroup(req) || t.requests.groupMissing}
                    {(match.state === 'ambiguous' || match.state === 'unmatched') && (
                      <span className="text-amber-300 font-bold"> · ⚠ {t.requests.groupMatchReview}</span>
                    )}
                  </p>
                  {(() => {
                    const plannedDate =
                      req.scheduledDate || req.confirmedLesson?.date || req.confirmedLessons?.[0]?.date || '';
                    if (!plannedDate) return null;
                    return (
                      <p className="text-xs text-emerald-300 font-mono">
                        <span className="text-neutral-500 font-sans">{t.requests.plannedDateShort} </span>
                        {plannedDate}
                      </p>
                    );
                  })()}
                  <div className="flex flex-wrap items-center gap-1.5">
                    {renderTreatmentBadge(req)}
                    {getSourceStatusBadge(req.sourceStatus)}
                  </div>
                  <button
                    onClick={() => setSelectedRequest(req)}
                    className="w-full py-2 rounded-lg border border-white/10 bg-white/5 text-neutral-100 hover:bg-white/10 text-xs font-bold transition cursor-pointer min-h-[40px]"
                  >
                    {t.common.details}
                  </button>
                </div>
              );
            })}
            {sortedRequests.length === 0 && !loadError && (
              <p className="py-12 text-center text-neutral-400 text-xs">
                {t.requests.emptyRequests}
              </p>
            )}
          </div>
        </div>

        {/* Request details popup — suspended (unmounted, context kept) while
            the treatment workflow or bulk modal owns the screen: exactly one
            active modal layer, no stacked backdrops or Escape handlers. On
            close, the details restore with the persisted request data. */}
        {selectedRequest && !treatWorkflow && !bulkOpen && (
          <ModalShell
            onClose={() => setSelectedRequest(null)}
            ariaLabel={selectedRequest.studentName}
          >
            <div
              ref={detailsRef}
              className="odak-modal-surface max-w-lg"
            >
            {/* Drawer Header (fixed; the body scrolls independently below) */}
            <div className="odak-modal-header">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  {getStatusBadge(selectedRequest.status)}
                </div>
                <h3 className="text-base font-bold text-white mt-1 break-words">
                  {selectedRequest.studentName}
                </h3>
                {/* Contact methods render only when actually provided — no
                    placeholders, no dashes, no inferred Telegram accounts. */}
                {selectedRequest.studentPhone && selectedRequest.studentPhone !== '—' && (
                  <p className="text-xs text-neutral-400 break-words">{selectedRequest.studentPhone}</p>
                )}
                {selectedRequest.studentTelegram && selectedRequest.studentTelegram !== '—' && (
                  <p className="text-xs text-neutral-400 break-words">Telegram : {selectedRequest.studentTelegram}</p>
                )}
                {selectedRequest.studentEmail && (
                  <p className="text-xs text-neutral-400 mt-0.5 break-words">
                    {selectedRequest.studentEmail}
                  </p>
                )}
              </div>
              <button
                onClick={() => setSelectedRequest(null)}
                className="p-1 rounded-lg text-neutral-400 hover:text-white hover:bg-white/10 transition cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Scrollable body — request information first, primary action last. */}
            <div className="odak-noscrollbar odak-modal-scroll odak-modal-content space-y-5">

            {/* Context Card — submitted values only, never derived facts */}
            <div className="bg-white/5 rounded-lg p-3 text-xs space-y-1.5 border border-white/10">
              <div className="flex justify-between gap-3 items-end">
                <span className="text-neutral-400">{t.requests.submittedGroup}</span>
                <div className="flex items-center gap-2 text-right">
                  {groupEditMode ? (
                    <>
                      <input
                        value={groupEditValue}
                        onChange={(e) => setGroupEditValue(e.target.value)}
                        className="text-xs px-2 py-1 rounded-lg border border-white/10 bg-black/60 text-neutral-100 font-semibold min-w-[80px] focus:outline-none focus:ring-1 focus:ring-red-500"
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') void handleSaveGroupCorrection();
                          if (e.key === 'Escape') {
                            setGroupEditMode(false);
                            setGroupEditValue(selectedRequest.submittedGroup || selectedRequest.regularGroupId || '');
                          }
                        }}
                      />
                      <button
                        onClick={() => void handleSaveGroupCorrection()}
                        disabled={groupEditBusy}
                        className="px-2 py-1.5 rounded-lg border border-white/10 bg-white/5 hover:bg-white/10 text-neutral-100 text-[10px] font-bold transition disabled:opacity-50 cursor-pointer"
                      >
                        {t.common.save}
                      </button>
                      <button
                        onClick={() => {
                          setGroupEditMode(false);
                          setGroupEditValue(selectedRequest.submittedGroup || selectedRequest.regularGroupId || '');
                        }}
                        className="px-2 py-1.5 rounded-lg border border-white/10 bg-white/5 hover:bg-white/10 text-neutral-400 text-[10px] font-bold transition cursor-pointer"
                      >
                        {t.common.cancel}
                      </button>
                    </>
                  ) : (
                    <>
                      <span className="font-semibold text-neutral-100">
                        {rawSubmittedGroup(selectedRequest) || t.requests.groupMissing}
                      </span>
                      {(selectedRequest.submittedGroup || selectedRequest.regularGroupId) && (
                        <button
                          onClick={() => {
                            setGroupEditValue(selectedRequest.submittedGroup || selectedRequest.regularGroupId || '');
                            setGroupEditError(null);
                            setGroupEditSuccess(null);
                            setGroupEditMode(true);
                          }}
                          className="p-1 text-neutral-400 hover:text-white hover:bg-white/10 rounded transition cursor-pointer"
                          title={t.requests.groupCorrection}
                          aria-label={t.requests.groupCorrection}
                        >
                          <Edit className="w-3.5 h-3.5" />
                        </button>
                      )}
                      {selectedRequest.groupCorrection && (
                        <span className="text-[10px] text-emerald-300 ml-1" title={t.requests.groupResolvedPlanning}>
                          ✓ {formatGroupWithLevel(selectedRequest.groupCorrection.resolvedGroup, selectedRequest.level)}
                        </span>
                      )}
                    </>
                  )}
                  {groupEditError && (
                    <span className="text-[10px] text-red-300 ml-1">{groupEditError}</span>
                  )}
                  {groupEditSuccess && (
                    <span className="text-[10px] text-emerald-300 ml-1">{groupEditSuccess}</span>
                  )}
                </div>
              </div>
              {(() => {
                const m = resolveRequestGroup(selectedRequest);
                if (m.state === 'exact' || m.state === 'normalized') {
                  const formattedCand = formatGroupWithLevel(m.candidates[0], selectedRequest.level);
                  return (
                    <div className="flex justify-between gap-3">
                      <span className="text-neutral-400">{t.requests.groupMatchLabel}</span>
                      <span className="font-bold text-emerald-300 text-right" title={formattedCand}>
                        ✓ {formattedCand}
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
                        {m.state === 'ambiguous' ? ` (${m.candidates.slice(0, 2).map((c) => formatGroupWithLevel(c, selectedRequest.level)).join(', ')})` : ''}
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
                    <span className="text-emerald-300">{formatGroupWithLevel(selectedRequest.groupMatchSuggestion.candidate, selectedRequest.level)}</span>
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
                (resolveRequestGroup(selectedRequest).state === 'ambiguous' ||
                  resolveRequestGroup(selectedRequest).state === 'unmatched') && (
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
              {(() => {
                const rawLesson = rawSubmittedLesson(selectedRequest);
                const rawDate = rawSubmittedDate(selectedRequest);
                const identified = derivedMissedDates(selectedRequest);
                const identifiedText = identified.join(' · ');
                const showIdentified = Boolean(identifiedText && identifiedText !== rawDate);
                return (
                  <>
                    <div className="flex justify-between gap-3">
                      <span className="text-neutral-400 shrink-0">{t.requests.colLesson}</span>
                      <span className="font-semibold text-neutral-100 text-right break-words min-w-0">
                        {rawLesson || '—'}
                      </span>
                    </div>
                    {rawDate && (
                      <div className="flex justify-between gap-3">
                        <span className="text-neutral-400 shrink-0">{t.requests.submittedMissedDate}</span>
                        <span className="font-semibold text-neutral-100 text-right break-words min-w-0">
                          {rawDate}
                        </span>
                      </div>
                    )}
                    {showIdentified && (
                      <div className="flex justify-between gap-3">
                        <span className="text-neutral-400 shrink-0">{t.requests.identifiedDates}</span>
                        <span className="font-mono font-semibold text-emerald-300 text-right break-words min-w-0">
                          {identifiedText}
                        </span>
                      </div>
                    )}
                  </>
                );
              })()}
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
              {(() => {
                const plannedDate =
                  selectedRequest.scheduledDate ||
                  selectedRequest.confirmedLesson?.date ||
                  selectedRequest.confirmedLessons?.[0]?.date ||
                  '';
                if (!plannedDate) return null;
                return (
                  <div className="flex justify-between gap-3 items-center">
                    <span className="text-neutral-400">Séance planifiée</span>
                    <span className="inline-flex items-center px-2 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/30 text-emerald-200 font-bold font-mono text-xs">
                      {plannedDate}
                    </span>
                  </div>
                );
              })()}
            </div>

            {/* Direct AI Treatment Card: clicking "Traiter avec l'IA" in the dark amber header triggers treatment and expands results immediately */}
            {(() => {
              const aiStatus = selectedRequest.aiTreatmentState?.status;
              const isTreated = aiStatus === 'TREATED';
              const hasAiBody = Boolean(
                treatingAi ||
                  selectedRequest.aiTreatmentState ||
                  (selectedRequest.confirmedLessons && selectedRequest.confirmedLessons.length > 0) ||
                  (selectedRequest.unresolvedLessons && selectedRequest.unresolvedLessons.length > 0) ||
                  aiError ||
                  aiDiagnostics
              );
              const headerLabel = 'Traiter avec l’IA';

              return (
                <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 overflow-hidden" data-ai-collapsible="true">
                  <div className={`flex items-center justify-between bg-amber-500/15 ${aiDrawerOpen && hasAiBody ? 'border-b border-amber-500/20' : ''}`}>
                    <button
                      type="button"
                      disabled={treatingAi}
                      aria-expanded={!(!isTreated && hasAiBody) ? aiDrawerOpen : undefined}
                      onClick={() => {
                        if (isTreated) {
                          setAiDrawerOpen((open) => !open);
                        } else {
                          setAiDrawerOpen(true);
                          void handleTreatWithAI(selectedRequest);
                        }
                      }}
                      className="flex-1 flex items-center justify-between gap-2 px-3.5 py-2.5 text-left hover:bg-amber-500/15 disabled:opacity-70 transition cursor-pointer"
                    >
                      <span className="text-xs font-bold flex items-center gap-1.5 text-white">
                        {treatingAi ? (
                          <Loader2 className="w-4 h-4 shrink-0 text-amber-300 animate-spin" />
                        ) : (
                          <ClipboardList className="w-4 h-4 shrink-0 text-amber-300" />
                        )}
                        {headerLabel}
                      </span>
                      <div className="flex items-center gap-2 shrink-0">
                        {isTreated && selectedRequest.aiTreatmentState && (
                          <span className="text-[10px] font-bold text-emerald-200 bg-emerald-500/20 px-2 py-0.5 rounded">
                            ✓ {selectedRequest.aiTreatmentState.assignedCount}/{selectedRequest.aiTreatmentState.totalMissedCount}
                          </span>
                        )}
                        {aiStatus === 'PARTIALLY_TREATED' && selectedRequest.aiTreatmentState && (
                          <span className="text-[10px] font-bold text-amber-200 bg-amber-500/20 px-2 py-0.5 rounded">
                            {t.treatment.partialTreated} ({selectedRequest.aiTreatmentState.assignedCount}/{selectedRequest.aiTreatmentState.totalMissedCount})
                          </span>
                        )}
                        {aiStatus === 'FAILED' && (
                          <span className="text-[10px] font-bold text-rose-200 bg-rose-500/20 px-2 py-0.5 rounded">
                            {t.treatment.aiFailedRetry}
                          </span>
                        )}
                        {(isTreated || !hasAiBody) && (
                          <ChevronDown
                            className={`w-4 h-4 shrink-0 text-amber-300 transition-transform duration-150 ${
                              aiDrawerOpen ? 'rotate-180' : ''
                            }`}
                          />
                        )}
                      </div>
                    </button>
                    {!isTreated && hasAiBody && (
                      <button
                        type="button"
                        aria-expanded={aiDrawerOpen}
                        aria-label="Traiter avec l’IA"
                        onClick={() => setAiDrawerOpen((open) => !open)}
                        className="px-3.5 py-2.5 flex items-center justify-center hover:bg-amber-500/15 text-amber-300 transition cursor-pointer shrink-0"
                      >
                        <ChevronDown
                          className={`w-4 h-4 transition-transform duration-150 ${
                            aiDrawerOpen ? 'rotate-180' : ''
                          }`}
                        />
                      </button>
                    )}
                  </div>

                  {aiDrawerOpen && hasAiBody && (
                    <div className="px-3.5 pb-3.5 pt-2.5 space-y-3">
                      {treatingAi && (
                        <div
                          data-ai-progress="true"
                          className="flex items-center gap-2 rounded-lg border border-amber-500/25 bg-black/30 px-2.5 py-2 text-xs font-semibold text-amber-200"
                        >
                          <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-300 shrink-0" />
                          <span>Traitement avec l&apos;IA en cours...</span>
                        </div>
                      )}

                      {selectedRequest.aiTreatmentState?.summary && (
                        <p className="text-xs text-neutral-200 leading-relaxed">
                          {selectedRequest.aiTreatmentState.summary}
                        </p>
                      )}

                      {selectedRequest.confirmedLessons && selectedRequest.confirmedLessons.length > 0 && (
                        <div className="space-y-1.5">
                          <p className="text-[11px] font-bold text-emerald-300 flex items-center gap-1">
                            <CheckCircle2 className="w-3.5 h-3.5" />
                            {t.treatment.assignedSessionsLabel} ({selectedRequest.confirmedLessons.length})
                          </p>
                          <div className="space-y-1.5">
                            {selectedRequest.confirmedLessons.map((cl, idx) => {
                              const groupBadge = formatGroupWithLevel(cl.groupName, selectedRequest.level);
                              return (
                                <div key={idx} className="rounded-lg bg-black/40 border border-emerald-500/25 p-2.5 text-[11px] space-y-1">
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

                      {selectedRequest.unresolvedLessons && selectedRequest.unresolvedLessons.length > 0 && (
                        <div className="space-y-1.5">
                          <p className="text-[11px] font-bold text-amber-300 flex items-center gap-1">
                            <AlertTriangle className="w-3.5 h-3.5" />
                            {t.treatment.unresolvedReasonsLabel} ({selectedRequest.unresolvedLessons.length})
                          </p>
                          <div className="space-y-1.5">
                            {selectedRequest.unresolvedLessons.map((ul, idx) => (
                              <div key={idx} className="rounded-lg bg-black/40 border border-amber-500/25 p-2 text-[11px] space-y-0.5">
                                <p className="font-semibold text-neutral-100">
                                  {ul.missedDate || ul.missedDateRaw || `#${ul.missedIndex + 1}`}
                                  {ul.missedLessonTitle ? ` · ${ul.missedLessonTitle}` : ''}
                                </p>
                                <p className="text-amber-200/90 leading-snug">{ul.reason}</p>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}

                      {(() => {
                        const activeDiag = aiDiagnostics || selectedRequest.aiTreatmentState?.diagnostics;
                        const showDiag =
                          activeDiag &&
                          (selectedRequest.aiTreatmentState?.status === 'FAILED' ||
                            selectedRequest.aiTreatmentState?.status === 'PARTIALLY_TREATED' ||
                            Boolean(selectedRequest.unresolvedLessons && selectedRequest.unresolvedLessons.length > 0));
                        if (!showDiag || !activeDiag) return null;
                        return (
                          <details className="text-[11px] text-neutral-300 rounded-lg border border-amber-500/25 bg-white/5 px-2.5 py-1.5">
                            <summary className="cursor-pointer font-semibold text-amber-200">{t.treatment.diagnosticTitle}</summary>
                            <div className="mt-1.5 space-y-1 font-mono text-[10px]">
                              <p>
                                {t.treatment.diagnosticGroups} {activeDiag.resolvedGroups.join(', ') || '—'} ({activeDiag.groupResolutionState}) · Session: {activeDiag.sessionShortCode || activeDiag.sessionId || 'ALL'}
                              </p>
                              <p>
                                {t.treatment.diagnosticLessons}: {activeDiag.timetableInSession} · {t.treatment.diagnosticSlots}: {activeDiag.slotsInSession}
                              </p>
                              {activeDiag.units.map((u, idx) => (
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
                      })()}

                      {aiError && (
                        <p className="text-[11px] font-semibold text-red-200 bg-red-500/15 border border-red-500/30 rounded-lg px-2.5 py-1.5">
                          {aiError}
                        </p>
                      )}

                      {!treatingAi && (aiStatus === 'PARTIALLY_TREATED' || aiStatus === 'FAILED') && (
                        <div className="pt-1 flex justify-end">
                          <button
                            type="button"
                            onClick={() => void handleTreatWithAI(selectedRequest)}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/35 text-amber-200 text-xs font-bold transition cursor-pointer"
                          >
                            {t.treatment.retryWithAi}
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })()}

            {/* Manual planning status controls ("Same Day" / "Another Day" / "Rejected" / "Untreated") */}
            <StatusControls
              request={selectedRequest}
              slots={slots}
              onApply={(updated, freshSlots) => {
                if (freshSlots && onApplyServerTreatment) {
                  onApplyServerTreatment(updated, freshSlots);
                } else {
                  onUpdateRequest(updated);
                }
                setSelectedRequest(updated);
              }}
            />
            </div>

            {/* Sticky footer: the primary treatment action stays reachable at
                the bottom of the modal while the content above scrolls. It is
                a flex sibling (never an overlay), so it cannot cover the last
                fields, and it respects the mobile safe area. */}
            {(canTreatRequest(selectedRequest) ||
              selectedRequest.confirmedSlotId ||
              selectedRequest.confirmedLesson ||
              Boolean(selectedRequest.confirmedLessons?.length) ||
              selectedRequest.sourceStatus === 'planned_today' ||
              selectedRequest.sourceStatus === 'planned_other_day' ||
              selectedRequest.sourceStatus === 'needs_review' ||
              selectedRequest.status === 'CANCELLED') && (
              <div className="odak-modal-footer">
                <button
                  onClick={() => setTreatWorkflow(selectedRequest)}
                  className="w-full py-2.5 rounded-lg bg-red-600 hover:bg-red-700 text-white font-bold text-sm transition cursor-pointer min-h-[44px]"
                >
                  {t.treatment.action}
                </button>
              </div>
            )}
          </div>
          </ModalShell>
        )}
      </PageSection>
      {treatWorkflow && (
        <TreatmentWorkflowModal
          request={treatWorkflow}
          onClose={() => setTreatWorkflow(null)}
          onTreated={(updated, freshSlots, opts) => {
            if (freshSlots && onApplyServerTreatment) {
              onApplyServerTreatment(updated, freshSlots);
            } else {
              onUpdateRequest(updated);
            }
            setSelectedRequest(updated);
            if (!opts?.keepOpen) {
              setTreatWorkflow(null);
            }
          }}
        />
      )}
      {bulkOpen && (
        <BulkTreatmentModal
          requests={selectableRequests.filter((r) => selectedIds.has(r.id))}
          onClose={() => {
            try {
              sessionStorage.removeItem('orm_bulk_draft_v1');
            } catch {}
            setBulkOpen(false);
          }}
          onComplete={(updated) => {
            try {
              sessionStorage.removeItem('orm_bulk_draft_v1');
            } catch {}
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
