import React, { useMemo, useState } from 'react';
import {
  Clock,
  AlertTriangle,
  ChevronRight,
  TrendingUp,
  ShieldCheck,
  FileSpreadsheet,
  Inbox,
  RotateCcw,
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
import { LiquidGlass } from 'quick-liquid/react';
import { motion, useReducedMotion } from 'motion/react';
import { ExceptionItem, MakeUpRequest, MakeUpSlot, SchoolSession, TimetableSlot } from '../../types';
import { NavSection } from '../layout/Sidebar';
import { useLanguage } from '../../i18n/LanguageContext';
import { calculateSessionStatus, getSessionStatusLabel, getTodayInAlgiers } from '../../services/sessionService';
import {
  SUPPORTED_DASHBOARD_LEVELS,
  buildRequestSeries,
  computeDashboardStats,
  filterDashboardRequests,
  teacherOptionsForLevel,
} from '../../services/dashboardStats';
import {
  categorizeRequest,
  displayLessonTitle,
  explainNeedsReview,
  isAwaitingTreatment,
  type TreatmentCategory,
} from '../../services/planningManage';
import {
  clearSessionFilters,
  FILTER_STORAGE_KEYS,
  readSessionFilters,
  useSessionSwitchReset,
  writeSessionFilters,
} from '../../services/sessionFilterStorage';
import { isStandaloneOrIOS, PageContainer, PageSection } from '../layout/PageMotion';

/**
 * Count-up number: animates from the previous value to the new one on first
 * load and on genuine data changes. Respects prefers-reduced-motion (jumps
 * straight to the value). Integers only — all dashboard counts are whole.
 */
const CountUp: React.FC<{ value: number; className?: string }> = ({ value, className }) => {
  const reduce = useReducedMotion();
  const [display, setDisplay] = useState(0);
  const prevRef = React.useRef(0);
  const firstRef = React.useRef(true);
  React.useEffect(() => {
    // Entrance always counts from 0 to the exact number; later updates
    // animate from the previous value instead of restarting from zero.
    const from = firstRef.current ? 0 : prevRef.current;
    firstRef.current = false;
    prevRef.current = value;
    if (reduce || from === value) {
      setDisplay(value);
      return;
    }
    let raf = 0;
    const start = performance.now();
    const duration = 600;
    const tick = (t: number) => {
      const p = Math.min(1, (t - start) / duration);
      setDisplay(Math.round(from + (value - from) * (1 - Math.pow(1 - p, 3))));
      if (p < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [value, reduce]);
  return <span className={className}>{display}</span>;
};

/** Skeleton card matching the stat-card layout (no fake zeros). */
const StatCardSkeleton: React.FC = () => (
  <div className="odak-glass rounded-xl p-4 min-h-[105px] animate-pulse motion-reduce:animate-none space-y-3" aria-hidden="true">
    <div className="h-3 w-2/3 rounded bg-white/10" />
    <div className="h-7 w-1/2 rounded bg-white/10" />
  </div>
);

interface DashboardViewProps {
  requests: MakeUpRequest[];
  exceptions: ExceptionItem[];
  slots: MakeUpSlot[];
  timetable?: TimetableSlot[];
  activeSession: SchoolSession | undefined;
  schoolSessions?: SchoolSession[];
  currentUser?: unknown;
  /** Non-auth load failure: dashboard must show an error, never fake zeros. */
  dataError?: string | null;
  /** True only before the first data load settles — skeletons show instead of zeros. */
  isLoading?: boolean;
  onNavigate: (section: NavSection, filter?: string) => void;
  onOpenRequest: (request: MakeUpRequest) => void;
  onSelectSession?: (sessionId: string) => void;
  onRetryLoad?: () => void;
}

/** Status pills: translucent tinted backgrounds for contrast on dark glass. */
const STATUS_META: Record<string, { labelKey: string; dot: string; pill: string }> = {
  NEW: { labelKey: 'statusNew', dot: 'bg-red-400', pill: 'bg-red-500/15 text-red-200' },
  READY_FOR_REVIEW: { labelKey: 'statusReview', dot: 'bg-amber-300', pill: 'bg-amber-500/15 text-amber-100' },
  NEEDS_REVIEW: { labelKey: 'statusNeeds', dot: 'bg-amber-300', pill: 'bg-amber-500/15 text-amber-100' },
  AWAITING_STUDENT: { labelKey: 'statusAwaiting', dot: 'bg-neutral-300', pill: 'bg-white/10 text-neutral-200' },
  APPROVED: { labelKey: 'statusApproved', dot: 'bg-emerald-300', pill: 'bg-emerald-500/15 text-emerald-100' },
  CONFIRMED: { labelKey: 'statusConfirmed', dot: 'bg-emerald-300', pill: 'bg-emerald-500/15 text-emerald-100' },
  TREATED: { labelKey: 'statusTreated', dot: 'bg-emerald-300', pill: 'bg-emerald-500/15 text-emerald-100' },
  COMPLETED: { labelKey: 'statusDone', dot: 'bg-neutral-400', pill: 'bg-white/10 text-neutral-300' },
  CANCELLED: { labelKey: 'statusCancelled', dot: 'bg-neutral-500', pill: 'bg-white/5 text-neutral-400' },
};

const TREATMENT_DOT_CLASSES: Record<TreatmentCategory, string> = {
  UNTREATED: 'bg-neutral-300',
  REJECTED: 'bg-red-400',
  PLANNED_TODAY: 'bg-emerald-300',
  PLANNED_OTHER: 'bg-amber-300',
  NEEDS_REVIEW: 'bg-rose-300',
};

export const DashboardView: React.FC<DashboardViewProps> = ({
  requests,
  exceptions,
  slots,
  timetable = [],
  activeSession,
  dataError = null,
  isLoading = false,
  onNavigate,
  onOpenRequest,
  onRetryLoad,
}) => {
  const { t, language } = useLanguage();
  const d = t.dashboard;
  const treatmentCategoryLabels: Record<TreatmentCategory, string> = {
    UNTREATED: t.treatment.statusUntreated,
    REJECTED: t.treatment.statusRejected,
    PLANNED_TODAY: t.treatment.statusToday,
    PLANNED_OTHER: t.treatment.statusOther,
    NEEDS_REVIEW: d.statusReview,
  };
  const reduceMotion = useReducedMotion();
  const standaloneOrIOS = useMemo(() => isStandaloneOrIOS(), []);

  const sessionId = activeSession?.id;

  // Dashboard-local filters (persisted per browser session; session comes exclusively from the global header).
  const [levelFilter, setLevelFilter] = useState<string>(() => {
    const saved = readSessionFilters<{ levelFilter?: string }>(FILTER_STORAGE_KEYS.dashboard, sessionId);
    return typeof saved?.levelFilter === 'string' ? saved.levelFilter : 'ALL';
  });
  const [teacherFilter, setTeacherFilter] = useState<string>(() => {
    const saved = readSessionFilters<{ teacherFilter?: string }>(FILTER_STORAGE_KEYS.dashboard, sessionId);
    return typeof saved?.teacherFilter === 'string' ? saved.teacherFilter : 'ALL';
  });
  const [chartDays, setChartDays] = useState<number>(() => {
    const saved = readSessionFilters<{ chartDays?: number }>(FILTER_STORAGE_KEYS.dashboard, sessionId);
    return typeof saved?.chartDays === 'number' && [7, 21, 30].includes(saved.chartDays) ? saved.chartDays : 21;
  });

  React.useEffect(() => {
    writeSessionFilters(FILTER_STORAGE_KEYS.dashboard, {
      sessionId,
      levelFilter,
      teacherFilter,
      chartDays,
    });
  }, [sessionId, levelFilter, teacherFilter, chartDays]);

  useSessionSwitchReset(sessionId, () => {
    setLevelFilter('ALL');
    setTeacherFilter('ALL');
    setChartDays(21);
    clearSessionFilters(FILTER_STORAGE_KEYS.dashboard);
  });

  const teacherOptions = useMemo(
    () => teacherOptionsForLevel(timetable, sessionId, levelFilter),
    [timetable, sessionId, levelFilter]
  );

  // Reset teacher when it no longer belongs to the level selection (only once timetable loads).
  React.useEffect(() => {
    if (timetable.length === 0) return;
    if (teacherFilter !== 'ALL' && !teacherOptions.includes(teacherFilter)) {
      setTeacherFilter('ALL');
    }
  }, [timetable.length, teacherOptions, teacherFilter]);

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
  // - Programmées le même jour / un autre jour: green / yellow source rows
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
      counts[categorizeRequest(r, slots as any, todayISO)]++;
    }
    return counts;
  }, [filteredRequests, slots, todayISO]);

  const reviewCauses = useMemo(() => {
    const causes = { 'ambiguous-source': 0, 'overdue-assignment': 0, 'review-status': 0 };
    for (const r of filteredRequests) {
      const cause = explainNeedsReview(r, slots as any, todayISO);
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

  // Priority queue: genuinely actionable requests only — new/untreated rows
  // (uncolored source) plus review flags. Correctly scheduled requests and
  // teacher names never appear here.
  const priorityQueue = useMemo(() => {
    return filteredRequests
      .filter((r) => (r.status === 'READY_FOR_REVIEW' || r.status === 'NEW' || r.status === 'NEEDS_REVIEW' || r.status === 'AWAITING_STUDENT') && isAwaitingTreatment(r))
      .slice(0, 6);
  }, [filteredRequests]);

  const resetFilters = () => {
    setLevelFilter('ALL');
    setTeacherFilter('ALL');
    clearSessionFilters(FILTER_STORAGE_KEYS.dashboard);
  };

  const hasActiveFilters = levelFilter !== 'ALL' || teacherFilter !== 'ALL';

  const statCards: Array<{
    key: string;
    title: string;
    sub: string;
    value: number;
    dot: string;
    valueClass: string;
    cardClass: string;
    target: string;
  }> = [
    {
      key: 'total',
      title: d.cardTotal,
      sub: d.cardTotalSub,
      value: stats.total,
      dot: 'bg-amber-300',
      valueClass: 'text-amber-200',
      cardClass: 'hover:border-amber-400/50',
      target: 'ALL',
    },
    {
      key: 'untreated',
      title: d.cardUntreated,
      sub: d.cardUntreatedSub,
      value: catCounts.UNTREATED,
      dot: 'bg-red-400',
      valueClass: 'text-red-300',
      cardClass: 'border-l-2 border-l-red-500 hover:border-red-400/70',
      target: 'UNTREATED',
    },
    {
      key: 'rejected',
      title: d.cardRejected,
      sub: d.cardRejectedSub,
      value: catCounts.REJECTED,
      dot: 'bg-red-400',
      valueClass: 'text-white',
      cardClass: 'hover:border-red-400/40',
      target: 'REJECTED',
    },
    {
      key: 'today',
      title: d.cardToday,
      sub: d.cardTodaySub,
      value: catCounts.PLANNED_TODAY,
      dot: 'bg-emerald-300',
      valueClass: 'text-white',
      cardClass: 'hover:border-emerald-300/40',
      target: 'PLANNED_TODAY',
    },
    {
      key: 'other',
      title: d.cardOther,
      sub: d.cardOtherSub,
      value: catCounts.PLANNED_OTHER,
      dot: 'bg-amber-300',
      valueClass: 'text-white',
      cardClass: 'hover:border-amber-300/40',
      target: 'PLANNED_OTHER',
    },
    {
      key: 'review',
      title: d.cardReview,
      sub: d.cardReviewCauses
        .replace('{a}', String(reviewCauses['ambiguous-source']))
        .replace('{b}', String(reviewCauses['overdue-assignment']))
        .replace('{c}', String(reviewCauses['review-status'])),
      value: catCounts.NEEDS_REVIEW,
      dot: 'bg-rose-300',
      valueClass: 'text-white',
      cardClass: 'hover:border-rose-300/40',
      target: 'NEEDS_REVIEW',
    },
  ];

  return (
    <PageContainer className="odak-stage min-h-full w-full px-4 py-4 sm:px-6 lg:px-8 space-y-4">
      <div className="odak-stage-glow" aria-hidden="true" />

      {/* Load error banner with retry */}
      {dataError && (
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-xl bg-red-950/60 border border-red-800/80 px-4 py-3 text-red-200">
          <div className="flex items-center gap-2.5">
            <AlertTriangle className="w-4 h-4 text-red-400 shrink-0" />
            <p className="text-xs font-semibold">
              {d.loadError.replace('{error}', dataError)}
            </p>
          </div>
          {onRetryLoad && (
            <button
              onClick={onRetryLoad}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-red-600 hover:bg-red-500 active:scale-95 text-white text-xs font-bold transition cursor-pointer shrink-0"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>{d.retry}</span>
            </button>
          )}
        </div>
      )}

      {/* 1. COMPACT CONTEXT ROW — global header owns the page title; no duplicate h1 here */}
      <PageSection className="flex flex-col md:flex-row md:items-center justify-between gap-2.5 pb-3 border-b border-white/10">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
          {activeSession ? (
            <span className="inline-flex items-center gap-1.5 text-[11px] font-bold px-2 py-0.5 rounded-md bg-amber-500/10 text-amber-200 border border-amber-500/30">
              {activeSession.shortCode} · {activeSession.name}
            </span>
          ) : (
            <span className="text-xs text-amber-300">{d.noSession}</span>
          )}
          {activeSession && (
            <span className="text-xs text-emerald-300 font-medium">
              {getSessionStatusLabel(calculateSessionStatus(activeSession.startDate, activeSession.endDate), language)}
            </span>
          )}
        </div>

      </PageSection>

      {/* 2. FILTER BAR — selective liquid glass over the dark stage */}
      <PageSection>
        <LiquidGlass
          active={!standaloneOrIOS}
          config={{ material: 'regular', borderRadius: 12, appearance: 'dark', refractionMode: 'css' }}
          className="odak-liquid-host"
        >
          {/* Mobile compact two-column filter layout: Level (left) + Teacher (right) */}
          <div className="sm:hidden p-2.5 space-y-2">
            <div className="grid grid-cols-[minmax(0,1.48fr)_minmax(0,1fr)] min-[410px]:grid-cols-[minmax(0,1.36fr)_minmax(0,1fr)] gap-2 min-[410px]:gap-3 items-end">
              {/* Left column — Level selector */}
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 mb-1.5 pl-0.5 min-h-[18px]">
                  <Filter className="w-3 h-3 text-neutral-400 shrink-0" />
                  <span className="text-[11px] font-semibold text-neutral-300 leading-none truncate">
                    {d.levelFilter.replace(/\s*:\s*$/, '')}
                  </span>
                </div>
                <div className="odak-level-track grid grid-cols-[1.28fr_repeat(4,1fr)] items-center gap-0.5 bg-black/40 border border-white/10 rounded-xl p-[3px] min-[410px]:p-1 h-[44px] w-full">
                  <button
                    type="button"
                    onClick={() => setLevelFilter('ALL')}
                    className={`h-full rounded-[9px] text-[11px] min-[410px]:text-xs font-medium whitespace-nowrap flex items-center justify-center transition cursor-pointer active:scale-95 ${
                      levelFilter === 'ALL'
                        ? 'bg-white/12 text-white font-semibold shadow-xs odak-level-all-active'
                        : 'text-neutral-400 hover:text-white hover:bg-white/5 odak-segmented-idle'
                    }`}
                  >
                    {d.allLevels}
                  </button>
                  {SUPPORTED_DASHBOARD_LEVELS.map((lvl) => (
                    <button
                      type="button"
                      key={lvl}
                      onClick={() => setLevelFilter(lvl)}
                      className={`h-full rounded-[9px] text-[11px] min-[410px]:text-xs font-medium whitespace-nowrap flex items-center justify-center transition cursor-pointer active:scale-95 ${
                        levelFilter === lvl
                          ? 'bg-red-600 text-white font-semibold shadow-xs'
                          : 'text-neutral-400 hover:text-white hover:bg-white/5 odak-segmented-idle'
                      }`}
                    >
                      {lvl}
                    </button>
                  ))}
                </div>
              </div>

              {/* Right column — Teacher dropdown */}
              <div className="min-w-0">
                <div className="flex items-center justify-between gap-1 mb-1.5 px-0.5 min-h-[18px]">
                  <span className="text-[11px] font-semibold text-neutral-300 leading-none truncate">
                    {t.common.teacher}
                  </span>
                  {hasActiveFilters && (
                    <button
                      type="button"
                      onClick={resetFilters}
                      title={d.resetFilters}
                      aria-label={d.resetFilters}
                      className="text-[10px] font-semibold text-red-400 hover:text-red-300 transition cursor-pointer inline-flex items-center gap-1 shrink-0 leading-none active:scale-95"
                    >
                      <RotateCcw className="w-3 h-3" />
                      <span className="max-[409px]:hidden">{d.resetFilters}</span>
                    </button>
                  )}
                </div>
                <select
                  value={teacherFilter}
                  onChange={(e) => setTeacherFilter(e.target.value)}
                  aria-label={d.allTeachers}
                  className="odak-select odak-select-compact-mobile w-full min-w-0 max-w-full h-[44px] text-[11.5px] min-[410px]:text-xs font-medium rounded-xl truncate"
                >
                  <option value="ALL">
                    {teacherOptions.length > 0 ? d.allTeachersCount.replace('{count}', String(teacherOptions.length)) : d.allTeachers}
                  </option>
                  {teacherOptions.map((name) => (
                    <option key={name} value={name}>
                      {name}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {requests.length === 0 && (
              <div className="text-[11px] px-0.5">
                <span className="text-amber-300">{d.noImportedData}</span>
              </div>
            )}
          </div>

          {/* Desktop / tablet filter layout (unchanged) */}
          <div className="hidden sm:flex flex-wrap items-center justify-between gap-3 p-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-semibold text-neutral-300 flex items-center gap-1.5 pl-1.5 mr-1">
                <Filter className="w-3.5 h-3.5 text-neutral-400" />
                {d.levelFilter}
              </span>
              <div className="odak-level-track flex items-center gap-1">
                <button
                  onClick={() => setLevelFilter('ALL')}
                  className={`px-3 py-1.5 rounded-lg text-xs font-medium transition cursor-pointer active:scale-95 ${
                    levelFilter === 'ALL'
                      ? 'bg-white/10 text-white font-semibold shadow-xs odak-level-all-active'
                      : 'text-neutral-400 hover:text-white hover:bg-white/5 odak-segmented-idle'
                  }`}
                >
                  {d.allLevels}
                </button>
                {SUPPORTED_DASHBOARD_LEVELS.map((lvl) => (
                  <button
                    key={lvl}
                    onClick={() => setLevelFilter(lvl)}
                    className={`px-3 py-1.5 rounded-lg text-xs font-medium transition cursor-pointer active:scale-95 ${
                      levelFilter === lvl
                        ? 'bg-red-600 text-white font-semibold shadow-xs'
                        : 'text-neutral-400 hover:text-white hover:bg-white/5 odak-segmented-idle'
                    }`}
                  >
                    {lvl}
                  </button>
                ))}
              </div>

              <div className="h-4 w-px bg-white/10 mx-1 hidden sm:block" aria-hidden="true" />

              {/* Teacher selector from planning */}
              <div className="flex items-center gap-1.5">
                <select
                  value={teacherFilter}
                  onChange={(e) => setTeacherFilter(e.target.value)}
                  aria-label={d.allTeachers}
                  className="odak-select max-w-[200px] max-sm:max-w-full"
                >
                  <option value="ALL">
                    {teacherOptions.length > 0 ? d.allTeachersCount.replace('{count}', String(teacherOptions.length)) : d.allTeachers}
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
                  className="px-2.5 py-1.5 text-xs font-semibold text-neutral-400 hover:text-white transition cursor-pointer flex items-center gap-1 active:scale-95"
                >
                  <span>{d.resetFilters}</span>
                </button>
              )}
            </div>

            {/* The header context row already shows the filtered count —
                no duplicate total here, only the genuine empty state. */}
            {requests.length === 0 && (
              <div className="text-[11px] pr-1">
                <span className="text-amber-300">{d.noImportedData}</span>
              </div>
            )}
          </div>
        </LiquidGlass>
      </PageSection>

      {/* 3. STATISTICS — frosted glass, black/gold/red hierarchy */}
      {isLoading ? (
        <PageSection className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3" aria-busy="true" aria-label={d.chartTitle}>
          {Array.from({ length: 6 }).map((_, i) => (
            <StatCardSkeleton key={i} />
          ))}
        </PageSection>
      ) : (
        <PageSection className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3">
          {statCards.map((card) => (
            <button
              key={card.key}
              onClick={() => onNavigate('requests', card.target)}
              className={`odak-glass rounded-xl p-4 text-left transition cursor-pointer flex flex-col justify-between gap-3 min-h-[105px] group hover:-translate-y-0.5 hover:shadow-lg hover:shadow-black/50 active:scale-[0.99] active:translate-y-0 ${card.cardClass}`}
            >
              <div className="flex items-center gap-2">
                <span className="text-xs font-semibold text-neutral-300 min-w-0">{card.title}</span>
                <span className={`w-2 h-2 rounded-full shrink-0 ${card.dot}`} aria-hidden="true" />
              </div>
              <div>
                <CountUp value={card.value} className={`text-2xl font-bold tabular-nums tracking-tight ${card.valueClass}`} />
                <span className="text-[11px] text-neutral-400 block mt-0.5 leading-snug">{card.sub}</span>
              </div>
            </button>
          ))}
        </PageSection>
      )}

      {/* Treatment-status summary (adds the review-cause split — its reason to exist beside the cards) */}
      {isLoading ? (
        <PageSection className="odak-glass rounded-xl px-4 py-3" aria-busy="true" aria-hidden="true">
          <div className="h-4 w-3/4 rounded bg-white/10 animate-pulse motion-reduce:animate-none" />
        </PageSection>
      ) : (
        <PageSection className="odak-glass rounded-xl px-4 py-3 flex flex-wrap items-center gap-x-5 gap-y-2">
          <span className="text-[11px] font-bold text-neutral-400 uppercase tracking-wide">{d.stripTitle}</span>
          {(Object.keys(treatmentCategoryLabels) as TreatmentCategory[]).map((cat) => (
            <button
              key={cat}
              onClick={() => onNavigate('requests', cat)}
              title={d.stripViewTooltip}
              className="flex items-center gap-1.5 text-xs cursor-pointer group active:scale-95 transition"
            >
              <span className={`w-2 h-2 rounded-full ${TREATMENT_DOT_CLASSES[cat]}`} />
              <span className="text-neutral-300 group-hover:text-white transition">{treatmentCategoryLabels[cat]}</span>
              <CountUp value={catCounts[cat]} className="font-bold text-white tabular-nums" />
            </button>
          ))}
        </PageSection>
      )}

      {/* 4. TWO-COLUMN OPERATIONS */}
      <PageSection className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* Left column: queue + quick access/rules, stretched to the right column height on desktop */}
        <div className="lg:col-span-7 space-y-4 flex flex-col">
          {/* Priority Action Queue */}
          <div className="odak-glass rounded-2xl overflow-hidden">
            <div className="px-5 py-4 border-b border-white/10 flex items-center justify-between">
              <div>
                <h2 className="text-sm font-bold text-white flex items-center gap-2 tracking-tight">
                  <Clock className="w-4 h-4 text-red-500" />
                  {d.queueTitle}
                </h2>
                <p className="text-xs text-neutral-400 mt-0.5">{d.queueSub}</p>
              </div>
              <button
                onClick={() => onNavigate('requests')}
                className="text-xs font-semibold text-red-500 hover:text-red-400 flex items-center gap-1 cursor-pointer transition active:scale-95 shrink-0"
              >
                <span>{d.viewAll}</span>
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </div>

            <div className="divide-y divide-white/10">
              {isLoading &&
                Array.from({ length: 3 }).map((_, i) => (
                  <div key={i} className="p-4 space-y-2 animate-pulse motion-reduce:animate-none" aria-hidden="true">
                    <div className="h-3.5 w-1/2 rounded bg-white/10" />
                    <div className="h-3 w-3/4 rounded bg-white/10" />
                  </div>
                ))}
              {!isLoading &&
                priorityQueue.map((req) => {
                const meta = STATUS_META[req.status] || { labelKey: req.status, dot: 'bg-neutral-500', pill: 'bg-white/5 text-neutral-300' };
                return (
                  <div
                    key={req.id}
                    onClick={() => onOpenRequest(req)}
                    className="p-4 hover:bg-white/5 active:bg-white/10 transition flex items-center justify-between gap-4 cursor-pointer group"
                  >
                    <div className="min-w-0 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-xs font-semibold text-white group-hover:text-red-300 transition-colors truncate">
                          {req.studentName}
                        </span>
                        <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-white/10 text-neutral-200 font-mono shrink-0">
                          {req.level}
                        </span>
                        <span className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[11px] font-semibold shrink-0 ${meta.pill}`}>
                          <span className={`w-1.5 h-1.5 rounded-full ${meta.dot}`} />
                          {(d as Record<string, string>)[meta.labelKey] || req.status}
                        </span>
                      </div>
                      <p className="text-xs text-neutral-400 truncate">
                        {displayLessonTitle(req.missedLessonTitle, req.missedDate) || d.defaultCourse} · {d.missedOn.replace('{date}', req.missedDate)}
                      </p>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <ChevronRight className="w-4 h-4 text-neutral-600 group-hover:text-neutral-300 transition-colors" />
                    </div>
                  </div>
                );
              })}

              {!isLoading && priorityQueue.length === 0 && (
                <div className="p-8 text-center space-y-3">
                  <Inbox className="w-8 h-8 text-neutral-600 mx-auto" />
                  <div>
                    <p className="text-xs font-bold text-neutral-200">{d.queueEmptyTitle}</p>
                    <p className="text-xs text-neutral-400 max-w-sm mx-auto mt-1">
                      {filteredRequests.length > 0 ? d.queueEmptyFiltered : d.queueEmptyNone}
                    </p>
                  </div>
                  {filteredRequests.length === 0 && !dataError && (
                    <div className="pt-2">
                      <button
                        onClick={() => onNavigate('imports')}
                        className="px-3.5 py-2 bg-red-600 hover:bg-red-500 active:scale-95 text-white text-xs font-bold rounded-lg cursor-pointer inline-flex items-center gap-2 transition"
                      >
                        <FileSpreadsheet className="w-4 h-4" />
                        <span>{d.importCta}</span>
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* Quick operational actions & Scheduling rules */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 flex-1">
            {/* Quick Actions Panel */}
            <div className="odak-glass rounded-2xl p-4 h-full flex flex-col">
              <h3 className="text-xs font-bold text-neutral-200 uppercase tracking-wider">{d.quickTitle}</h3>
              <div className="flex flex-1 flex-col justify-evenly gap-2 pt-3">
                <button
                  onClick={() => onNavigate('imports')}
                  className="w-full text-left p-2.5 rounded-lg bg-white/5 hover:bg-white/10 active:scale-[0.99] border border-white/10 text-xs text-neutral-100 font-medium flex items-center justify-between transition cursor-pointer"
                >
                  <span className="flex items-center gap-2">
                    <FileSpreadsheet className="w-3.5 h-3.5 text-red-400" />
                    {d.quickSheets}
                  </span>
                  <ChevronRight className="w-3.5 h-3.5 text-neutral-500" />
                </button>
                <button
                  onClick={() => onNavigate('timetable')}
                  className="w-full text-left p-2.5 rounded-lg bg-white/5 hover:bg-white/10 active:scale-[0.99] border border-white/10 text-xs text-neutral-100 font-medium flex items-center justify-between transition cursor-pointer"
                >
                  <span className="flex items-center gap-2">
                    <CalendarDays className="w-3.5 h-3.5 text-neutral-300" />
                    {d.quickPlanning}
                  </span>
                  <ChevronRight className="w-3.5 h-3.5 text-neutral-500" />
                </button>
                <button
                  onClick={() => onNavigate('exceptions')}
                  className="w-full text-left p-2.5 rounded-lg bg-white/5 hover:bg-white/10 active:scale-[0.99] border border-white/10 text-xs text-neutral-100 font-medium flex items-center justify-between transition cursor-pointer"
                >
                  <span className="flex items-center gap-2">
                    <AlertTriangle className="w-3.5 h-3.5 text-amber-300" />
                    {d.quickExceptions}
                  </span>
                  <ChevronRight className="w-3.5 h-3.5 text-neutral-500" />
                </button>
              </div>
            </div>

            {/* Invariants Summary */}
            <div className="odak-glass rounded-2xl p-4 h-full flex flex-col">
              <div className="flex items-center gap-1.5 font-bold text-xs text-neutral-200">
                <ShieldCheck className="w-4 h-4 text-emerald-300" />
                <span>{d.rulesTitle}</span>
              </div>
              <ul className="flex flex-1 flex-col justify-evenly gap-1.5 pt-2 text-[11px] text-neutral-400 leading-relaxed">
                <li className="flex items-start gap-1.5">
                  <span className="text-red-400 font-bold">•</span>
                  <span>{d.ruleSession.replace('{code}', activeSession?.shortCode || 'SEPT-26')}</span>
                </li>
                <li className="flex items-start gap-1.5">
                  <span className="text-red-400 font-bold">•</span>
                  <span>{d.ruleLevel}</span>
                </li>
                <li className="flex items-start gap-1.5">
                  <span className="text-red-400 font-bold">•</span>
                  <span>{d.ruleCapacity}</span>
                </li>
              </ul>
            </div>
          </div>
        </div>

        {/* Right column: level distribution + compact activity chart */}
        <div className="lg:col-span-5 space-y-4 flex flex-col">
          {/* Level Distribution Card */}
          <div className="odak-glass rounded-2xl p-5 space-y-3.5">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-bold text-neutral-200 uppercase tracking-wider">
                {d.levelTitle}
              </h3>
              <span className="text-xs text-neutral-400 tabular-nums">
                {d.levelTotal.replace('{total}', String(stats.total))}
              </span>
            </div>
            {stats.byLevel.length === 0 ? (
              <p className="text-xs text-neutral-400 py-2">{d.levelEmpty}</p>
            ) : (
              <div className="space-y-2.5">
                {stats.byLevel.map((entry, idx) => {
                  const pct = Math.round((entry.count / Math.max(1, stats.total)) * 100);
                  return (
                    <div key={entry.level} className="space-y-1">
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-semibold text-neutral-100">{d.levelName.replace('{level}', entry.level)}</span>
                        <span className="text-neutral-400 tabular-nums font-mono text-[11px]">{entry.count} ({pct}%)</span>
                      </div>
                      <div className="h-1.5 rounded-full bg-white/10 overflow-hidden">
                        <motion.div
                          className="h-full bg-red-600 rounded-full"
                          initial={reduceMotion ? { width: `${pct}%` } : { width: '0%' }}
                          whileInView={{ width: `${pct}%` }}
                          viewport={{ once: true, margin: '-40px' }}
                          transition={{ duration: 0.5, delay: reduceMotion ? 0 : idx * 0.08, ease: 'easeOut' }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Compact activity chart */}
          <div className="odak-glass rounded-2xl p-5 space-y-3 flex-1 flex flex-col min-h-0">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-bold text-white flex items-center gap-2 tracking-tight">
                  <TrendingUp className="w-4 h-4 text-red-400" />
                  {d.chartTitle}
                </h3>
                <p className="text-xs text-neutral-400 mt-0.5">{d.chartSub}</p>
              </div>

              {/* Time window selector tabs */}
              <div className="odak-segmented-track flex items-center gap-1 bg-black/50 p-1 rounded-lg border border-white/10 self-start sm:self-auto">
                {[7, 14, 21, 30].map((days) => (
                  <button
                    key={days}
                    onClick={() => setChartDays(days)}
                    className={`px-2 py-1 text-[11px] font-semibold rounded transition cursor-pointer active:scale-95 ${
                      chartDays === days
                        ? 'bg-white/10 text-white odak-segmented-active'
                        : 'text-neutral-400 hover:text-white odak-segmented-idle'
                    }`}
                  >
                    {days}{d.chartDaysSuffix}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex items-baseline gap-4 text-xs text-neutral-400">
              <span>{d.chartReceived} <strong className="text-white font-bold">{seriesTotal}</strong></span>
              <span>{d.chartPeak} <strong className="text-white font-bold">{maxBucket}</strong></span>
            </div>

            {seriesTotal === 0 ? (
              <div className="flex-1 min-h-[11rem] border border-dashed border-white/15 rounded-xl flex flex-col items-center justify-center p-4 text-center">
                <TrendingUp className="w-6 h-6 text-neutral-600 mb-2" />
                <p className="text-xs font-semibold text-neutral-300">{d.chartEmpty.replace('{days}', String(chartDays))}</p>
                <p className="text-[11px] text-neutral-500 max-w-xs mt-1">
                  {d.chartEmptySub}
                </p>
              </div>
            ) : (
              <div className="flex-1 min-h-[11rem] w-full pt-2">
                <ResponsiveContainer width="100%" height="100%">
                  <AreaChart data={series} margin={{ top: 10, right: 10, left: -20, bottom: 0 }}>
                    <defs>
                      <linearGradient id="odakChartArea" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0%" stopColor="#DC2626" stopOpacity={0.4} />
                        <stop offset="100%" stopColor="#DC2626" stopOpacity={0.0} />
                      </linearGradient>
                    </defs>
                    <CartesianGrid stroke="var(--chart-grid)" vertical={false} />
                    <XAxis dataKey="label" tick={{ fontSize: 10, fill: 'var(--chart-tick)' }} tickLine={false} axisLine={false} interval={Math.floor(chartDays / 6)} />
                    <YAxis allowDecimals={false} tick={{ fontSize: 10, fill: 'var(--chart-tick)' }} tickLine={false} axisLine={false} domain={[0, maxBucket + 1]} />
                    <Tooltip
                      contentStyle={{
                        backgroundColor: 'var(--chart-tip-bg)',
                        border: '1px solid var(--chart-tip-border)',
                        borderRadius: '10px',
                        color: 'var(--chart-tip-text)',
                        fontSize: '12px',
                        boxShadow: 'var(--chart-tip-shadow)',
                      }}
                      labelFormatter={(label, payload) => {
                        const point = payload?.[0]?.payload as { date?: string } | undefined;
                        return point?.date || String(label ?? '');
                      }}
                    />
                    <Area
                      type="monotone"
                      dataKey="count"
                      name={d.chartTitle}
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
    </PageContainer>
  );
};
