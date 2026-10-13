import React, { useMemo, useState } from 'react';
import {
  Clock,
  AlertTriangle,
  ChevronRight,
  TrendingUp,
  ShieldCheck,
  CheckCircle2,
  FileSpreadsheet,
  Inbox,
  Sparkles,
  RefreshCw,
  RotateCcw,
  Users,
  CalendarDays,
  Filter,
} from 'lucide-react';
import {
  ResponsiveContainer,
  AreaChart,
  Area,
  XAxis,
  YAxis,
  Tooltip,
  CartesianGrid,
} from 'recharts';
import { ExceptionItem, MakeUpRequest, MakeUpSlot, SchoolSession, TimetableSlot } from '../../types';
import { NavSection } from '../layout/Sidebar';
import { useLanguage } from '../../i18n/LanguageContext';
import { calculateSessionStatus, getSessionStatusLabel, getTodayInAlgiers } from '../../services/sessionService';
import { computeIntelligenceCounts } from '../../services/aiAnalysisUtils';
import { AIClient } from '../../services/aiClient';
import {
  SUPPORTED_DASHBOARD_LEVELS,
  buildRequestSeries,
  computeDashboardStats,
  filterDashboardRequests,
  teacherOptionsForLevel,
} from '../../services/dashboardStats';
import {
  categorizeRequest,
  explainNeedsReview,
  isAwaitingTreatment,
  TREATMENT_CATEGORY_LABELS,
  type TreatmentCategory,
} from '../../services/planningManage';
import { PageContainer, PageSection } from '../layout/PageMotion';
import type { AuthenticatedUser } from '../../server/auth';

interface DashboardViewProps {
  requests: MakeUpRequest[];
  exceptions: ExceptionItem[];
  slots: MakeUpSlot[];
  timetable?: TimetableSlot[];
  activeSession: SchoolSession | undefined;
  schoolSessions?: SchoolSession[];
  currentUser?: AuthenticatedUser | null;
  /** Non-auth load failure: dashboard must show an error, never fake zeros. */
  dataError?: string | null;
  onNavigate: (section: NavSection, filter?: string) => void;
  onOpenRequest: (request: MakeUpRequest) => void;
  onSelectSession?: (sessionId: string) => void;
  onRetryLoad?: () => void;
}

const STATUS_META: Record<string, { label: string; dot: string; text: string }> = {
  NEW: { label: 'Nouvelle', dot: 'bg-red-500', text: 'text-red-400' },
  READY_FOR_REVIEW: { label: 'À vérifier', dot: 'bg-amber-400', text: 'text-amber-400' },
  NEEDS_REVIEW: { label: 'Revue requise', dot: 'bg-amber-500', text: 'text-amber-300' },
  AWAITING_STUDENT: { label: 'Attente élève', dot: 'bg-neutral-400', text: 'text-neutral-300' },
  APPROVED: { label: 'Approuvée', dot: 'bg-emerald-400', text: 'text-emerald-400' },
  CONFIRMED: { label: 'Confirmée', dot: 'bg-emerald-500', text: 'text-emerald-400' },
  TREATED: { label: 'Traitée', dot: 'bg-emerald-500', text: 'text-emerald-400' },
  COMPLETED: { label: 'Terminée', dot: 'bg-neutral-500', text: 'text-neutral-400' },
  CANCELLED: { label: 'Annulée', dot: 'bg-neutral-600', text: 'text-neutral-500' },
};

const TREATMENT_DOT_CLASSES: Record<TreatmentCategory, string> = {
  UNTREATED: 'bg-neutral-400',
  REJECTED: 'bg-red-500',
  PLANNED_TODAY: 'bg-emerald-400',
  PLANNED_OTHER: 'bg-amber-400',
  NEEDS_REVIEW: 'bg-rose-400',
};

export const DashboardView: React.FC<DashboardViewProps> = ({
  requests,
  exceptions,
  slots,
  timetable = [],
  activeSession,
  currentUser = null,
  dataError = null,
  onNavigate,
  onOpenRequest,
  onRetryLoad,
}) => {
  const { t } = useLanguage();

  // Dashboard-local filters (session comes exclusively from the global header selector).
  const [levelFilter, setLevelFilter] = useState<string>('ALL');
  const [teacherFilter, setTeacherFilter] = useState<string>('ALL');
  const [chartDays, setChartDays] = useState<number>(21);

  const sessionId = activeSession?.id;
  const teacherOptions = useMemo(
    () => teacherOptionsForLevel(timetable, sessionId, levelFilter),
    [timetable, sessionId, levelFilter]
  );

  // Reset teacher when it no longer belongs to the level selection.
  React.useEffect(() => {
    if (teacherFilter !== 'ALL' && !teacherOptions.includes(teacherFilter)) {
      setTeacherFilter('ALL');
    }
  }, [teacherOptions, teacherFilter]);

  const filteredRequests = useMemo(
    () => filterDashboardRequests(requests, { sessionId, level: levelFilter, teacher: teacherFilter }),
    [requests, sessionId, levelFilter, teacherFilter]
  );

  const stats = useMemo(
    () => computeDashboardStats(filteredRequests, exceptions, slots, sessionId),
    [filteredRequests, exceptions, slots, sessionId]
  );

  const todayISO = getTodayInAlgiers();

  // Source-truthful category counts (shared business interpretation).
  // Metric definitions — every card traces to these, no status-only proxies:
  // - Total: all imported requests in scope.
  // - Non traitées: uncolored source rows without assignment.
  // - Rejetées: red source rows (or cancelled workflow).
  // - Planifiées aujourd'hui / autre jour: green / yellow source rows
  //   (or dated assignments resolving to that scope).
  // - À vérifier: ambiguous source colors, overdue assignments, or
  //   review workflow flags — cause split shown inline, never hidden.
  const catCounts = useMemo(() => {
    const counts: Record<TreatmentCategory, number> = {
      UNTREATED: 0,
      REJECTED: 0,
      PLANNED_TODAY: 0,
      PLANNED_OTHER: 0,
      NEEDS_REVIEW: 0,
    };
    for (const r of filteredRequests) {
      counts[categorizeRequest(r, slots, todayISO)]++;
    }
    return counts;
  }, [filteredRequests, slots, todayISO]);

  const reviewCauses = useMemo(() => {
    const causes = { 'ambiguous-source': 0, 'overdue-assignment': 0, 'review-status': 0 };
    for (const r of filteredRequests) {
      const cause = explainNeedsReview(r, slots, todayISO);
      if (cause) causes[cause]++;
    }
    return causes;
  }, [filteredRequests, slots, todayISO]);
  const series = useMemo(
    () => buildRequestSeries(filteredRequests, todayISO, chartDays),
    [filteredRequests, todayISO, chartDays]
  );
  const seriesTotal = series.reduce((n, b) => n + b.count, 0);
  const maxBucket = Math.max(1, ...series.map((b) => b.count));

  // Request intelligence counts — strictly from persisted records.
  const intel = useMemo(
    () => computeIntelligenceCounts(filteredRequests),
    [filteredRequests]
  );

  // AI workload summary (server-computed data)
  const [aiSummary, setAiSummary] = useState<{ text: string; bullets: string[]; aiGenerated: boolean } | null>(null);
  const [aiLoading, setAiLoading] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);

  const handleGenerateSummary = async () => {
    if (!activeSession || aiLoading) return;
    setAiLoading(true);
    setAiError(null);
    try {
      const res = await AIClient.summarize(activeSession.id);
      setAiSummary({ text: res.summary, bullets: res.bullets, aiGenerated: res.aiGenerated });
    } catch (err: any) {
      setAiError(err.message === 'UNAUTHORIZED' ? 'Session expirée.' : 'Résumé indisponible pour le moment.');
    } finally {
      setAiLoading(false);
    }
  };

  const priorityQueue = useMemo(() => {
    return filteredRequests
      .filter((r) => (r.status === 'READY_FOR_REVIEW' || r.status === 'NEW' || r.status === 'NEEDS_REVIEW' || r.status === 'AWAITING_STUDENT') && isAwaitingTreatment(r))
      .slice(0, 6);
  }, [filteredRequests]);

  const sessionSlots = useMemo(() => {
    return sessionId ? slots.filter((s) => s.schoolSessionId === sessionId && s.isActive !== false) : slots;
  }, [slots, sessionId]);

  const resetFilters = () => {
    setLevelFilter('ALL');
    setTeacherFilter('ALL');
  };

  const hasActiveFilters = levelFilter !== 'ALL' || teacherFilter !== 'ALL';

  return (
    <PageContainer className="p-4 sm:p-6 lg:p-8 space-y-6 max-w-7xl mx-auto">
      {/* Load error banner with retry */}
      {dataError && (
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-xl bg-red-950/60 border border-red-800/80 px-4 py-3 text-red-200">
          <div className="flex items-center gap-2.5">
            <AlertTriangle className="w-4 h-4 text-red-400 shrink-0" />
            <p className="text-xs font-semibold">
              Erreur de chargement des données : {dataError}. Les indicateurs peuvent être incomplets.
            </p>
          </div>
          {onRetryLoad && (
            <button
              onClick={onRetryLoad}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-red-600 hover:bg-red-500 text-white text-xs font-bold transition cursor-pointer shrink-0"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>Réessayer</span>
            </button>
          )}
        </div>
      )}

      {/* 1. COMPACT HEADER — title + session, no decorative welcome panel */}
      <PageSection className="flex flex-col md:flex-row md:items-center justify-between gap-3 pb-3 border-b border-white/10">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <h1 className="text-xl font-bold tracking-tight text-white">
            Tableau de bord
          </h1>
          {activeSession ? (
            <span className="inline-flex items-center gap-1.5 text-[11px] font-bold px-2 py-0.5 rounded-md bg-amber-500/10 text-amber-300 border border-amber-500/30">
              {activeSession.shortCode} · {activeSession.name}
            </span>
          ) : (
            <span className="text-xs text-amber-400">Aucune session sélectionnée</span>
          )}
          {activeSession && (
            <span className="text-xs text-emerald-400 font-medium">
              {getSessionStatusLabel(calculateSessionStatus(activeSession.startDate, activeSession.endDate), 'fr')}
            </span>
          )}
        </div>

        {/* Global overview counter */}
        <div className="flex items-center gap-3 text-xs text-neutral-400 shrink-0">
          <span className="flex items-center gap-1.5">
            <Users className="w-3.5 h-3.5 text-neutral-500" />
            <strong className="text-white font-semibold">{filteredRequests.length}</strong> demande{filteredRequests.length > 1 ? 's' : ''} filtrée{filteredRequests.length > 1 ? 's' : ''}
          </span>
          <span className="text-neutral-700">|</span>
          <span className="flex items-center gap-1.5">
            <CalendarDays className="w-3.5 h-3.5 text-neutral-500" />
            <strong className="text-white font-semibold">{sessionSlots.length}</strong> créneau{sessionSlots.length > 1 ? 'x' : ''}
          </span>
        </div>
      </PageSection>

      {/* 2. COMPACT FILTER BAR (Level tabs & teacher dropdown derived from planning) */}
      <PageSection className="flex flex-wrap items-center justify-between gap-3 bg-black border border-white/10 p-2.5 rounded-xl">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-semibold text-neutral-400 flex items-center gap-1.5 pl-1.5 mr-1">
            <Filter className="w-3.5 h-3.5 text-neutral-500" />
            Niveau :
          </span>
          <div className="flex items-center gap-1">
            <button
              onClick={() => setLevelFilter('ALL')}
              className={`px-3 py-1.5 rounded-lg text-xs font-medium transition cursor-pointer ${
                levelFilter === 'ALL'
                  ? 'bg-neutral-800 text-white font-semibold shadow-xs'
                  : 'text-neutral-400 hover:text-white hover:bg-neutral-800/50'
              }`}
            >
              Tous
            </button>
            {SUPPORTED_DASHBOARD_LEVELS.map((lvl) => (
              <button
                key={lvl}
                onClick={() => setLevelFilter(lvl)}
                className={`px-3 py-1.5 rounded-lg text-xs font-medium transition cursor-pointer ${
                  levelFilter === lvl
                    ? 'bg-red-600 text-white font-semibold shadow-xs'
                    : 'text-neutral-400 hover:text-white hover:bg-neutral-800/50'
                }`}
              >
                {lvl}
              </button>
            ))}
          </div>

          <div className="h-4 w-px bg-neutral-800 mx-1 hidden sm:block" />

          {/* Teacher selector from planning */}
          <div className="flex items-center gap-1.5">
            <select
              value={teacherFilter}
              onChange={(e) => setTeacherFilter(e.target.value)}
              aria-label="Filtrer par enseignant"
              className="bg-neutral-950 text-neutral-200 border border-neutral-800 rounded-lg px-2.5 py-1.5 text-xs font-medium focus:outline-none focus:ring-1 focus:ring-red-500 max-w-[200px] cursor-pointer"
            >
              <option value="ALL">
                Tous enseignants{teacherOptions.length > 0 ? ` (${teacherOptions.length})` : ''}
              </option>
              {teacherOptions.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </div>

          {hasActiveFilters && (
            <button
              onClick={resetFilters}
              className="px-2.5 py-1.5 text-xs font-semibold text-neutral-400 hover:text-white transition cursor-pointer flex items-center gap-1"
            >
              <span>Réinitialiser</span>
            </button>
          )}
        </div>

        <div className="text-[11px] text-neutral-500 pr-1">
          {requests.length === 0 ? (
            <span className="text-amber-400">Aucune donnée importée</span>
          ) : (
            <span>Périmètre : {filteredRequests.length} sur {requests.length} demandes</span>
          )}
        </div>
      </PageSection>

      {/* 3. STATISTICS — source-truthful treatment metrics, black/gold/red hierarchy.
          Definitions (see catCounts memo): Total = imported in scope;
          Non traitées = uncolored rows; Rejetées = red rows; Planifiées =
          green/yellow rows (or resolving assignments); À vérifier = ambiguous
          colors, overdue assignments, or review flags (cause split inline). */}
      <PageSection className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3">
        {/* Total Requests */}
        <button
          onClick={() => onNavigate('requests', 'ALL')}
          className="bg-black border border-white/10 hover:border-amber-500/50 rounded-xl p-4 text-left transition cursor-pointer flex flex-col justify-between gap-3 min-h-[105px] group"
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-neutral-400">Total</span>
            <span className="w-2 h-2 rounded-full bg-amber-400" />
          </div>
          <div>
            <span className="text-2xl font-bold text-amber-300 tabular-nums tracking-tight">{stats.total}</span>
            <span className="text-[11px] text-neutral-500 block mt-0.5">Demandes importées</span>
          </div>
        </button>

        {/* Untreated — primary action metric */}
        <button
          onClick={() => onNavigate('requests', 'UNTREATED')}
          className="bg-black border border-white/10 border-l-2 border-l-red-600 hover:border-red-500/60 rounded-xl p-4 text-left transition cursor-pointer flex flex-col justify-between gap-3 min-h-[105px] group"
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-bold text-white">Non traitées</span>
            <span className="w-2 h-2 rounded-full bg-red-500" />
          </div>
          <div>
            <span className="text-2xl font-bold text-red-400 tabular-nums tracking-tight">{catCounts.UNTREATED}</span>
            <span className="text-[11px] text-neutral-500 block mt-0.5">Sans couleur source</span>
          </div>
        </button>

        {/* Rejected */}
        <button
          onClick={() => onNavigate('requests', 'REJECTED')}
          className="bg-black border border-white/10 hover:border-red-500/40 rounded-xl p-4 text-left transition cursor-pointer flex flex-col justify-between gap-3 min-h-[105px] group"
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-neutral-400">Rejetées</span>
            <span className="w-2 h-2 rounded-full bg-red-500" />
          </div>
          <div>
            <span className="text-2xl font-bold text-white tabular-nums tracking-tight">{catCounts.REJECTED}</span>
            <span className="text-[11px] text-neutral-500 block mt-0.5">Lignes rouges</span>
          </div>
        </button>

        {/* Planned today */}
        <button
          onClick={() => onNavigate('requests', 'PLANNED_TODAY')}
          className="bg-black border border-white/10 hover:border-emerald-500/40 rounded-xl p-4 text-left transition cursor-pointer flex flex-col justify-between gap-3 min-h-[105px] group"
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-neutral-400">Planifiées aujourd’hui</span>
            <span className="w-2 h-2 rounded-full bg-emerald-400" />
          </div>
          <div>
            <span className="text-2xl font-bold text-white tabular-nums tracking-tight">{catCounts.PLANNED_TODAY}</span>
            <span className="text-[11px] text-neutral-500 block mt-0.5">Lignes vertes</span>
          </div>
        </button>

        {/* Planned other day */}
        <button
          onClick={() => onNavigate('requests', 'PLANNED_OTHER')}
          className="bg-black border border-white/10 hover:border-amber-500/40 rounded-xl p-4 text-left transition cursor-pointer flex flex-col justify-between gap-3 min-h-[105px] group"
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-neutral-400">Planifiées autre jour</span>
            <span className="w-2 h-2 rounded-full bg-amber-400" />
          </div>
          <div>
            <span className="text-2xl font-bold text-white tabular-nums tracking-tight">{catCounts.PLANNED_OTHER}</span>
            <span className="text-[11px] text-neutral-500 block mt-0.5">Lignes jaunes</span>
          </div>
        </button>

        {/* Needs review — with honest cause split */}
        <button
          onClick={() => onNavigate('requests', 'NEEDS_REVIEW')}
          className="bg-black border border-white/10 hover:border-rose-500/40 rounded-xl p-4 text-left transition cursor-pointer flex flex-col justify-between gap-2 min-h-[105px] group"
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-neutral-400">À vérifier</span>
            <span className="w-2 h-2 rounded-full bg-rose-400" />
          </div>
          <div>
            <span className="text-2xl font-bold text-white tabular-nums tracking-tight">{catCounts.NEEDS_REVIEW}</span>
            <span className="text-[10px] text-neutral-500 block mt-0.5 leading-snug">
              {reviewCauses['ambiguous-source']} couleur ambiguë · {reviewCauses['overdue-assignment']} dépassées · {reviewCauses['review-status']} statut
            </span>
          </div>
        </button>
      </PageSection>

      {/* Treatment categories (shared business interpretation of source colors) */}
      <PageSection className="bg-black border border-white/10 rounded-xl px-4 py-3 flex flex-wrap items-center gap-x-5 gap-y-2">
        <span className="text-[11px] font-bold text-neutral-500 uppercase tracking-wide">État de traitement</span>
        {(Object.keys(TREATMENT_CATEGORY_LABELS) as TreatmentCategory[]).map((cat) => {
          const count = catCounts[cat];
          return (
            <button
              key={cat}
              onClick={() => onNavigate('requests', cat)}
              title="Voir les demandes"
              className="flex items-center gap-1.5 text-xs cursor-pointer group"
            >
              <span className={`w-2 h-2 rounded-full ${TREATMENT_DOT_CLASSES[cat]}`} />
              <span className="text-neutral-400 group-hover:text-neutral-200 transition">{TREATMENT_CATEGORY_LABELS[cat]}</span>
              <span className="font-bold text-white tabular-nums">{count}</span>
            </button>
          );
        })}
      </PageSection>

      {/* 4. MAIN OPERATIONAL PANELS & PROMINENT ANALYTICS CHART (Reference B Balanced Columns) */}
      <PageSection className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        {/* Left Column: Wider Operational Queue (7 cols on desktop) */}
        <div className="lg:col-span-7 space-y-5">
          {/* Priority Action Queue */}
          <div className="bg-black border border-white/10 rounded-2xl overflow-hidden">
            <div className="px-5 py-4 border-b border-white/10 flex items-center justify-between">
              <div>
                <h2 className="text-sm font-bold text-white flex items-center gap-2">
                  <Clock className="w-4 h-4 text-red-500" />
                  File d’actions prioritaires
                </h2>
                <p className="text-xs text-neutral-400 mt-0.5">Demandes nécessitant une attribution ou un suivi</p>
              </div>
              <button
                onClick={() => onNavigate('requests')}
                className="text-xs font-semibold text-red-400 hover:text-red-300 flex items-center gap-1 cursor-pointer transition"
              >
                <span>Voir tout</span>
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </div>

            <div className="divide-y divide-white/10">
              {priorityQueue.map((req) => {
                const meta = STATUS_META[req.status] || { label: req.status, dot: 'bg-neutral-500', text: 'text-neutral-300' };
                return (
                  <div
                    key={req.id}
                    onClick={() => onOpenRequest(req)}
                    className="p-4 hover:bg-white/5 transition flex items-center justify-between gap-4 cursor-pointer group"
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex items-center gap-2.5">
                        <span className="text-xs font-semibold text-white group-hover:text-red-400 transition-colors truncate">
                          {req.studentName}
                        </span>
                        <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-white/10 text-neutral-300 font-mono shrink-0">
                          {req.level}
                        </span>
                        <span className={`inline-flex items-center gap-1 text-[11px] font-medium ${meta.text}`}>
                          <span className={`w-1.5 h-1.5 rounded-full ${meta.dot}`} />
                          {meta.label}
                        </span>
                      </div>
                      <p className="text-xs text-neutral-400 truncate">
                        {req.missedLessonTitle || 'Cours à rattraper'} · Date ratée : {req.missedDate}
                      </p>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <ChevronRight className="w-4 h-4 text-neutral-600 group-hover:text-neutral-300 transition-colors" />
                    </div>
                  </div>
                );
              })}

              {priorityQueue.length === 0 && (
                <div className="p-8 text-center space-y-3">
                  <Inbox className="w-8 h-8 text-neutral-700 mx-auto" />
                  <div>
                    <p className="text-xs font-bold text-neutral-300">File d’actions prioritaires vide</p>
                    <p className="text-xs text-neutral-500 max-w-sm mx-auto mt-1">
                      {filteredRequests.length > 0
                        ? 'Toutes les demandes filtrées ont été traitées ou confirmées.'
                        : 'Aucune demande enregistrée dans ce périmètre.'}
                    </p>
                  </div>
                  {filteredRequests.length === 0 && !dataError && (
                    <div className="pt-2">
                      <button
                        onClick={() => onNavigate('imports')}
                        className="px-3.5 py-2 bg-red-600 hover:bg-red-500 text-white text-xs font-bold rounded-lg cursor-pointer inline-flex items-center gap-2 transition"
                      >
                        <FileSpreadsheet className="w-4 h-4" />
                        <span>Importer depuis Google Sheets</span>
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* Quick operational actions & Scheduling rules */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            {/* Quick Actions Panel */}
            <div className="bg-black border border-white/10 rounded-2xl p-4 space-y-3">
              <h3 className="text-xs font-bold text-neutral-300 uppercase tracking-wider">Accès rapide</h3>
              <div className="space-y-2">
                <button
                  onClick={() => onNavigate('imports')}
                  className="w-full text-left p-2.5 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-xs text-neutral-200 font-medium flex items-center justify-between transition cursor-pointer"
                >
                  <span className="flex items-center gap-2">
                    <FileSpreadsheet className="w-3.5 h-3.5 text-red-500" />
                    Synchronisation Google Sheets
                  </span>
                  <ChevronRight className="w-3.5 h-3.5 text-neutral-600" />
                </button>
                <button
                  onClick={() => onNavigate('timetable')}
                  className="w-full text-left p-2.5 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-xs text-neutral-200 font-medium flex items-center justify-between transition cursor-pointer"
                >
                  <span className="flex items-center gap-2">
                    <CalendarDays className="w-3.5 h-3.5 text-neutral-400" />
                    Planning & Calendrier
                  </span>
                  <ChevronRight className="w-3.5 h-3.5 text-neutral-600" />
                </button>
                <button
                  onClick={() => onNavigate('exceptions')}
                  className="w-full text-left p-2.5 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-xs text-neutral-200 font-medium flex items-center justify-between transition cursor-pointer"
                >
                  <span className="flex items-center gap-2">
                    <AlertTriangle className="w-3.5 h-3.5 text-amber-500" />
                    Gestion des exceptions
                  </span>
                  <ChevronRight className="w-3.5 h-3.5 text-neutral-600" />
                </button>
              </div>
            </div>

            {/* Invariants Summary */}
            <div className="bg-black border border-white/10 rounded-2xl p-4 space-y-2.5">
              <div className="flex items-center gap-1.5 font-bold text-xs text-neutral-300">
                <ShieldCheck className="w-4 h-4 text-emerald-400" />
                <span>Règles d'attribution ORM</span>
              </div>
              <ul className="text-[11px] text-neutral-400 space-y-1.5 leading-relaxed">
                <li className="flex items-start gap-1.5">
                  <span className="text-red-500 font-bold">•</span>
                  <span>Isolation stricte par session scolaire ({activeSession?.shortCode || 'SEPT-26'}).</span>
                </li>
                <li className="flex items-start gap-1.5">
                  <span className="text-red-500 font-bold">•</span>
                  <span>Attribution selon le niveau exact (A1, A2, B1, B2).</span>
                </li>
                <li className="flex items-start gap-1.5">
                  <span className="text-red-500 font-bold">•</span>
                  <span>Capacité maximale respectée par créneau.</span>
                </li>
              </ul>
            </div>
          </div>
        </div>

        {/* Right Column: Supporting Info + Prominent Bottom-Right Analytics Chart (5 cols on desktop) */}
        <div className="lg:col-span-5 space-y-5">
          {/* Level Distribution Card */}
          <div className="bg-black border border-white/10 rounded-2xl p-5 space-y-3.5">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-bold text-neutral-300 uppercase tracking-wider">
                Répartition par niveau
              </h3>
              <span className="text-xs text-neutral-500 tabular-nums">
                {stats.total} total
              </span>
            </div>
            {stats.byLevel.length === 0 ? (
              <p className="text-xs text-neutral-500 py-2">Aucune donnée disponible.</p>
            ) : (
              <div className="space-y-2.5">
                {stats.byLevel.map((entry) => {
                  const pct = Math.round((entry.count / Math.max(1, stats.total)) * 100);
                  return (
                    <div key={entry.level} className="space-y-1">
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-semibold text-neutral-200">Niveau {entry.level}</span>
                        <span className="text-neutral-400 tabular-nums font-mono text-[11px]">{entry.count} ({pct}%)</span>
                      </div>
                      <div className="h-1.5 rounded-full bg-white/10 overflow-hidden">
                        <div
                          className="h-full bg-red-600 rounded-full transition-all duration-300"
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* PROMINENT ANALYTICS CHART — BOTTOM-RIGHT DESKTOP POSITION (Reference B style) */}
          <div className="bg-black border border-white/10 rounded-2xl p-5 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-1">
              <div>
                <h3 className="text-sm font-bold text-white flex items-center gap-2">
                  <TrendingUp className="w-4 h-4 text-red-500" />
                  Activité des demandes
                </h3>
                <p className="text-xs text-neutral-400 mt-0.5">Volume chronologique réel</p>
              </div>

              {/* Time window selector tabs */}
              <div className="flex items-center gap-1 bg-black p-1 rounded-lg border border-white/10 self-start sm:self-auto">
                {[7, 14, 21, 30].map((days) => (
                  <button
                    key={days}
                    onClick={() => setChartDays(days)}
                    className={`px-2 py-1 text-[11px] font-semibold rounded transition cursor-pointer ${
                      chartDays === days
                        ? 'bg-neutral-800 text-white'
                        : 'text-neutral-400 hover:text-white'
                    }`}
                  >
                    {days}J
                  </button>
                ))}
              </div>
            </div>

            <div className="flex items-baseline gap-4 text-xs text-neutral-400 pb-1">
              <span>Demandes reçues : <strong className="text-white font-bold">{seriesTotal}</strong></span>
              <span>Pic journalier : <strong className="text-white font-bold">{maxBucket}</strong></span>
            </div>

            {seriesTotal === 0 ? (
              <div className="h-48 border border-dashed border-neutral-800 rounded-xl flex flex-col items-center justify-center p-4 text-center">
                <TrendingUp className="w-6 h-6 text-neutral-700 mb-2" />
                <p className="text-xs font-semibold text-neutral-400">Aucune demande sur les {chartDays} derniers jours</p>
                <p className="text-[11px] text-neutral-600 max-w-xs mt-1">
                  Les demandes enregistrées avec date de soumission s’afficheront ici.
                </p>
              </div>
            ) : (
              <div className="h-52 w-full pt-2">
                <ResponsiveContainer width="100%" height="100%">
                  <AreaChart data={series} margin={{ top: 10, right: 10, left: -20, bottom: 0 }}>
                    <defs>
                      <linearGradient id="odakChartArea" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0%" stopColor="#DC2626" stopOpacity={0.4} />
                        <stop offset="100%" stopColor="#DC2626" stopOpacity={0.0} />
                      </linearGradient>
                    </defs>
                    <CartesianGrid stroke="rgba(255,255,255,0.05)" vertical={false} />
                    <XAxis dataKey="label" tick={{ fontSize: 10, fill: '#71717a' }} tickLine={false} axisLine={false} interval={Math.floor(chartDays / 6)} />
                    <YAxis allowDecimals={false} tick={{ fontSize: 10, fill: '#71717a' }} tickLine={false} axisLine={false} domain={[0, maxBucket + 1]} />
                    <Tooltip
                      contentStyle={{
                        backgroundColor: '#09090b',
                        border: '1px solid #27272a',
                        borderRadius: '10px',
                        color: '#ffffff',
                        fontSize: '12px',
                        boxShadow: '0 10px 25px rgba(0,0,0,0.5)',
                      }}
                      labelFormatter={(label, payload) => {
                        const point = payload?.[0]?.payload;
                        return point?.date || String(label ?? '');
                      }}
                    />
                    <Area
                      type="monotone"
                      dataKey="count"
                      name="Demandes"
                      stroke="#EF4444"
                      strokeWidth={2}
                      fill="url(#odakChartArea)"
                    />
                  </AreaChart>
                </ResponsiveContainer>
              </div>
            )}
          </div>
        </div>
      </PageSection>

      {/* 5. OPTIONAL AI WORKLOAD SYNTHESIS */}
      <PageSection className="bg-black border border-white/10 rounded-2xl p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-bold text-white flex items-center gap-2">
              <Sparkles className="w-4 h-4 text-red-500" />
              Synthèse intelligente de charge de travail
            </h2>
            <p className="text-xs text-neutral-400 mt-0.5">
              Analyse automatique basée sur les demandes réelles de la session
            </p>
          </div>
          <button
            onClick={handleGenerateSummary}
            disabled={aiLoading || !activeSession}
            className="flex items-center gap-2 px-3.5 py-2 rounded-lg bg-neutral-800 hover:bg-neutral-700 disabled:opacity-50 text-white font-semibold text-xs transition cursor-pointer shrink-0"
          >
            {aiLoading ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
            <span>{aiLoading ? 'Génération…' : 'Générer le rapport'}</span>
          </button>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 text-center">
          {[
            { label: 'À vérifier', value: intel.needsReviewCount, onClick: () => onNavigate('requests', 'READY_FOR_REVIEW') },
            { label: 'Infos incomplètes', value: intel.missingInfoCount, onClick: () => onNavigate('requests') },
            { label: 'Propositions validées', value: intel.withProposalsCount, onClick: () => onNavigate('requests', 'APPROVED') },
          ].map((item) => (
            <button
              key={item.label}
              onClick={item.onClick}
              className="p-3 rounded-xl bg-white/5 border border-white/10 hover:border-white/20 transition cursor-pointer"
            >
              <span className="text-xl font-bold text-white tabular-nums">{item.value}</span>
              <span className="text-xs text-neutral-400 block mt-0.5 font-medium">{item.label}</span>
            </button>
          ))}
        </div>

        {aiError && (
          <p className="text-xs text-red-300 bg-red-950/50 border border-red-800/80 rounded-lg px-3 py-2">
            {aiError}
          </p>
        )}

        {aiSummary && (
          <div className="rounded-xl border border-white/10 bg-black p-4 space-y-2 text-xs">
            <p className="font-semibold text-neutral-200">
              {aiSummary.aiGenerated ? 'Synthèse générée' : 'Synthèse locale'} :
            </p>
            <p className="text-neutral-400 leading-relaxed">{aiSummary.text}</p>
            {aiSummary.bullets && aiSummary.bullets.length > 0 && (
              <ul className="list-disc list-inside text-neutral-400 space-y-1 pt-1">
                {aiSummary.bullets.map((b, i) => (
                  <li key={i}>{b}</li>
                ))}
              </ul>
            )}
          </div>
        )}
      </PageSection>
    </PageContainer>
  );
};
