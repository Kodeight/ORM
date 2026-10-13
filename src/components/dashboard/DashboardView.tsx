import React, { useMemo, useState } from 'react';
import {
  Clock,
  Send,
  AlertTriangle,
  ChevronRight,
  TrendingUp,
  ShieldCheck,
  CheckCircle2,
  FileSpreadsheet,
  Inbox,
  Sparkles,
  RefreshCw,
  CalendarDays,
  LayoutGrid,
  RotateCcw,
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

function initialsOf(name: string): string {
  const parts = (name || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'OP';
  return (parts[0][0] + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase();
}

const STATUS_META: Record<string, { label: string; dot: string }> = {
  NEW: { label: 'Nouvelles', dot: 'bg-blue-400' },
  READY_FOR_REVIEW: { label: 'À vérifier', dot: 'bg-amber-400' },
  NEEDS_REVIEW: { label: 'Revue requise', dot: 'bg-rose-400' },
  AWAITING_STUDENT: { label: 'En attente élève', dot: 'bg-orange-400' },
  APPROVED: { label: 'Approuvées', dot: 'bg-violet-400' },
  CONFIRMED: { label: 'Confirmées', dot: 'bg-emerald-400' },
  COMPLETED: { label: 'Terminées', dot: 'bg-neutral-400' },
  CANCELLED: { label: 'Annulées', dot: 'bg-red-400' },
};

export const DashboardView: React.FC<DashboardViewProps> = ({
  requests,
  exceptions,
  slots,
  timetable = [],
  activeSession,
  schoolSessions = [],
  currentUser = null,
  dataError = null,
  onNavigate,
  onOpenRequest,
  onSelectSession,
  onRetryLoad,
}) => {
  const { t } = useLanguage();

  // Dashboard-local filters (session comes from the global selection).
  const [levelFilter, setLevelFilter] = useState<string>('ALL');
  const [teacherFilter, setTeacherFilter] = useState<string>('ALL');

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
  const series = useMemo(
    () => buildRequestSeries(filteredRequests, todayISO, 21),
    [filteredRequests, todayISO]
  );
  const seriesTotal = series.reduce((n, b) => n + b.count, 0);
  const maxBucket = Math.max(1, ...series.map((b) => b.count));

  // Request intelligence counts — strictly from persisted records.
  const intel = useMemo(
    () => computeIntelligenceCounts(filteredRequests),
    [filteredRequests]
  );

  // AI workload summary (server-computed data, AI only words it)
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

  // Priority queue items: requests needing immediate human attention
  const priorityQueue = filteredRequests
    .filter((r) => r.status === 'READY_FOR_REVIEW' || r.status === 'NEW' || r.priority === 'HIGH')
    .slice(0, 5);

  const sessionSlots = useMemo(
    () => slots.filter((s) => !sessionId || s.schoolSessionId === sessionId),
    [slots, sessionId]
  );

  const resetFilters = () => {
    setLevelFilter('ALL');
    setTeacherFilter('ALL');
  };

  // Uniform stat-card system: one red icon treatment, no per-card rainbow.
  const statCards: Array<{
    key: string;
    label: string;
    value: number;
    sub: string;
    icon: React.ReactNode;
    onClick: () => void;
  }> = [
    {
      key: 'total',
      label: 'Demandes totales',
      value: stats.total,
      sub: 'Session sélectionnée',
      icon: <LayoutGrid className="w-4 h-4" />,
      onClick: () => onNavigate('requests'),
    },
    {
      key: 'pending',
      label: 'À traiter',
      value: stats.pending,
      sub: 'Nouvelles + à vérifier',
      icon: <Clock className="w-4 h-4" />,
      onClick: () => onNavigate('requests', 'READY_FOR_REVIEW'),
    },
    {
      key: 'awaiting',
      label: 'En attente élève',
      value: stats.awaitingStudent,
      sub: 'Réponse attendue',
      icon: <Send className="w-4 h-4" />,
      onClick: () => onNavigate('requests', 'AWAITING_STUDENT'),
    },
    {
      key: 'confirmed',
      label: 'Confirmées',
      value: stats.confirmed,
      sub: 'Approuvées et closes',
      icon: <CheckCircle2 className="w-4 h-4" />,
      onClick: () => onNavigate('requests', 'APPROVED'),
    },
    {
      key: 'exceptions',
      label: 'Exceptions',
      value: stats.exceptions,
      sub: 'Non résolues',
      icon: <AlertTriangle className="w-4 h-4" />,
      onClick: () => onNavigate('exceptions'),
    },
    {
      key: 'slots',
      label: 'Créneaux actifs',
      value: stats.activeSlots,
      sub: 'Session sélectionnée',
      icon: <CalendarDays className="w-4 h-4" />,
      onClick: () => onNavigate('slots'),
    },
  ];

  return (
    <PageContainer className="max-w-7xl mx-auto rounded-2xl bg-[#131315] border border-white/10 text-neutral-200 p-4 sm:p-5 space-y-4">
      {/* Load failure banner: failed API must never look like empty data */}
      {dataError && (
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 rounded-xl bg-red-500/10 border border-red-500/30 px-4 py-3">
          <p className="text-xs font-semibold text-red-200">
            Échec du chargement des données : {dataError}. Les chiffres ci-dessous peuvent être incomplets.
          </p>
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

      {/* Compact welcome header */}
      <PageSection className="flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-lg font-bold tracking-tight text-white truncate">
            Bienvenue, {(currentUser?.name || 'ODAK Pedago').split(' ')[0]}
          </h1>
          <div className="flex flex-wrap items-center gap-2 mt-1">
            <span className="text-xs text-neutral-400 truncate">
              {activeSession ? `${activeSession.name}` : 'Aucune session sélectionnée'}
            </span>
            {activeSession && (
              <>
                <span className="px-2 py-0.5 rounded-full bg-amber-500/10 text-amber-300 border border-amber-500/25 text-[10px] font-bold whitespace-nowrap font-mono">
                  {activeSession.shortCode}
                </span>
                <span className="px-2 py-0.5 rounded-full bg-emerald-500/10 text-emerald-300 border border-emerald-500/25 text-[10px] font-bold whitespace-nowrap">
                  {getSessionStatusLabel(calculateSessionStatus(activeSession.startDate, activeSession.endDate), 'fr')}
                </span>
              </>
            )}
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {schoolSessions.length > 0 && onSelectSession && (
            <select
              value={sessionId || ''}
              onChange={(e) => onSelectSession(e.target.value)}
              aria-label="Session scolaire"
              className="bg-white/5 text-neutral-200 border border-white/10 rounded-lg px-2.5 py-2 text-xs font-medium focus:outline-none focus:ring-1 focus:ring-red-500 max-w-[180px] cursor-pointer"
            >
              {schoolSessions.map((s) => (
                <option key={s.id} value={s.id} className="text-neutral-900">
                  {s.shortCode} — {s.name}
                </option>
              ))}
            </select>
          )}
          <div
            className="w-9 h-9 rounded-full bg-red-600/20 border border-red-500/30 flex items-center justify-center text-xs font-bold text-red-300 shrink-0"
            title={currentUser?.email || ''}
          >
            {initialsOf(currentUser?.name || 'ODAK Pedago')}
          </div>
        </div>
      </PageSection>

      {/* Filter row: level + teacher (from planning), reset */}
      <PageSection className="flex flex-wrap items-center gap-2">
        <select
          value={levelFilter}
          onChange={(e) => setLevelFilter(e.target.value)}
          aria-label="Filtrer par niveau"
          className="bg-white/5 text-neutral-200 border border-white/10 rounded-lg px-2.5 py-1.5 text-xs font-medium focus:outline-none focus:ring-1 focus:ring-red-500 cursor-pointer"
        >
          <option value="ALL" className="text-neutral-900">Tous niveaux</option>
          {SUPPORTED_DASHBOARD_LEVELS.map((lvl) => (
            <option key={lvl} value={lvl} className="text-neutral-900">
              Niveau {lvl}
            </option>
          ))}
        </select>
        <select
          value={teacherFilter}
          onChange={(e) => setTeacherFilter(e.target.value)}
          aria-label="Filtrer par enseignant"
          className="bg-white/5 text-neutral-200 border border-white/10 rounded-lg px-2.5 py-1.5 text-xs font-medium focus:outline-none focus:ring-1 focus:ring-red-500 max-w-[190px] cursor-pointer"
        >
          <option value="ALL" className="text-neutral-900">
            Tous enseignants{teacherOptions.length > 0 ? ` (${teacherOptions.length})` : ''}
          </option>
          {teacherOptions.map((name) => (
            <option key={name} value={name} className="text-neutral-900">
              {name}
            </option>
          ))}
        </select>
        {(levelFilter !== 'ALL' || teacherFilter !== 'ALL') && (
          <button
            onClick={resetFilters}
            className="px-2.5 py-1.5 text-xs font-bold rounded-lg text-neutral-400 hover:text-white hover:bg-white/5 transition cursor-pointer"
          >
            Réinitialiser
          </button>
        )}
        <span className="text-[11px] text-neutral-500 ml-auto tabular-nums">
          {filteredRequests.length} demande{filteredRequests.length > 1 ? 's' : ''} dans le périmètre
        </span>
      </PageSection>

      {/* Uniform statistic cards (one red icon system, real records only) */}
      <PageSection className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3">
        {statCards.map((card) => (
          <button
            key={card.key}
            onClick={card.onClick}
            className="bg-white/[0.04] border border-white/10 hover:border-red-500/40 rounded-xl p-3.5 text-left transition cursor-pointer flex flex-col justify-between gap-2 min-h-[100px]"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-semibold text-neutral-400 leading-tight">{card.label}</span>
              <span className="w-7 h-7 rounded-lg bg-red-500/10 border border-red-500/20 text-red-400 flex items-center justify-center shrink-0">
                {card.icon}
              </span>
            </div>
            <div>
              <span className="text-2xl font-extrabold text-white tabular-nums">{card.value}</span>
              <span className="text-[10px] text-neutral-500 block mt-0.5">{card.sub}</span>
            </div>
          </button>
        ))}
      </PageSection>

      {/* Operations grid: queue + slots */}
      <PageSection className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <div className="lg:col-span-2 bg-white/[0.03] border border-white/10 rounded-xl overflow-hidden">
          <div className="px-4 py-3 border-b border-white/10 flex items-center justify-between">
            <div>
              <h2 className="text-sm font-bold text-white">{t.dashboard.actionQueueTitle}</h2>
              <p className="text-[11px] text-neutral-500">{t.dashboard.actionQueueSub}</p>
            </div>
            <button
              onClick={() => onNavigate('requests')}
              className="text-xs font-semibold text-red-400 hover:text-red-300 flex items-center gap-1 cursor-pointer shrink-0"
            >
              <span>{t.dashboard.viewAll}</span>
              <ChevronRight className="w-3.5 h-3.5" />
            </button>
          </div>
          <div className="divide-y divide-white/5">
            {priorityQueue.map((req) => (
              <div
                key={req.id}
                onClick={() => onOpenRequest(req)}
                className="p-3.5 hover:bg-white/[0.04] transition flex items-center justify-between gap-3 cursor-pointer"
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="text-xs font-semibold text-white truncate">{req.studentName}</span>
                    <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-white/10 text-neutral-300 font-mono shrink-0">
                      {req.level}
                    </span>
                  </div>
                  <p className="text-[11px] text-neutral-500 truncate">
                    {req.missedLessonTitle} · {req.missedDate}
                  </p>
                </div>
                <ChevronRight className="w-4 h-4 text-neutral-600 shrink-0" />
              </div>
            ))}
            {priorityQueue.length === 0 && (
              <div className="p-8 text-center space-y-2">
                <Inbox className="w-8 h-8 text-neutral-700 mx-auto" />
                <p className="text-xs font-semibold text-neutral-300">File d’actions prioritaires vide</p>
                <p className="text-[11px] text-neutral-500 max-w-sm mx-auto">
                  {filteredRequests.length > 0
                    ? 'Toutes les demandes du périmètre ont été traitées ou sont en attente d’élève.'
                    : 'Aucune demande enregistrée pour ce périmètre. Les demandes importées apparaîtront ici.'}
                </p>
                {filteredRequests.length === 0 && !dataError && (
                  <div className="pt-2">
                    <button
                      onClick={() => onNavigate('imports')}
                      className="px-3 py-1.5 bg-red-600 hover:bg-red-500 text-white text-xs font-bold rounded-lg cursor-pointer inline-flex items-center gap-1.5"
                    >
                      <FileSpreadsheet className="w-3.5 h-3.5" />
                      <span>Importer des demandes</span>
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>

        <div className="bg-white/[0.03] border border-white/10 rounded-xl p-4">
          <div className="flex items-center justify-between pb-3 border-b border-white/10 mb-3">
            <h3 className="text-sm font-bold text-white">Créneaux de rattrapage</h3>
            <button
              onClick={() => onNavigate('slots')}
              className="text-[11px] font-semibold text-red-400 hover:text-red-300 flex items-center gap-0.5 cursor-pointer"
            >
              <span>Gérer</span>
              <ChevronRight className="w-3 h-3" />
            </button>
          </div>
          <div className="space-y-2.5">
            {sessionSlots.length === 0 ? (
              <div className="py-6 text-center text-xs text-neutral-500">
                <CheckCircle2 className="w-8 h-8 text-emerald-500 mx-auto mb-2 opacity-80" />
                Aucun créneau ouvert pour cette session
              </div>
            ) : (
              sessionSlots.slice(0, 4).map((slot) => {
                const available = (slot.maxCapacity ?? 3) - (slot.bookedCount ?? 0);
                const isFull = available <= 0;
                return (
                  <div
                    key={slot.id}
                    onClick={() => onNavigate('slots')}
                    className="p-3 rounded-lg border border-white/10 hover:border-white/20 hover:bg-white/[0.04] transition cursor-pointer text-xs space-y-1.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-bold text-white font-mono text-[11px] truncate">
                        {slot.level} · {slot.lessonTitle || slot.lessonId}
                      </span>
                      <span
                        className={`text-[10px] font-bold px-1.5 py-0.5 rounded shrink-0 ${
                          isFull
                            ? 'bg-red-500/15 text-red-300'
                            : available <= 1
                            ? 'bg-amber-500/15 text-amber-300'
                            : 'bg-emerald-500/15 text-emerald-300'
                        }`}
                      >
                        {isFull ? 'Complet' : `${available} place(s)`}
                      </span>
                    </div>
                    <p className="text-neutral-400 truncate text-[11px] font-medium tabular-nums">
                      {slot.dayOfWeek} {slot.date} · {slot.startTime} - {slot.endTime}
                    </p>
                  </div>
                );
              })
            )}
          </div>
        </div>
      </PageSection>

      {/* AI summary panel (dark, optional layer) */}
      <PageSection className="bg-white/[0.03] border border-white/10 rounded-xl p-4 sm:p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-bold text-white flex items-center gap-1.5">
              <Sparkles className="w-4 h-4 text-red-400" />
              Synthèse du travail restant
            </h2>
            <p className="text-[11px] text-neutral-500">
              Compteurs issus des données enregistrées — l’IA ne fait que formuler le résumé.
            </p>
          </div>
          <button
            onClick={handleGenerateSummary}
            disabled={aiLoading || !activeSession}
            className="flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-red-600 hover:bg-red-500 disabled:opacity-50 text-white font-bold text-xs transition cursor-pointer shrink-0"
          >
            {aiLoading ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
            <span>{aiLoading ? 'Génération…' : 'Résumer avec IA'}</span>
          </button>
        </div>

        <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 text-center">
          {[
            { label: 'À vérifier', value: intel.needsReviewCount, onClick: () => onNavigate('requests', 'READY_FOR_REVIEW') },
            { label: 'Infos manquantes', value: intel.missingInfoCount, onClick: () => onNavigate('requests') },
            { label: 'Propositions validées', value: intel.withProposalsCount, onClick: () => onNavigate('requests', 'APPROVED') },
            { label: 'À contacter', value: intel.awaitingContactCount, onClick: () => onNavigate('requests') },
          ].map((item) => (
            <button
              key={item.label}
              onClick={item.onClick}
              className="p-3 rounded-xl bg-white/[0.04] border border-white/10 hover:border-red-500/40 transition cursor-pointer"
            >
              <span className="text-xl font-extrabold text-white tabular-nums">{item.value}</span>
              <span className="text-[11px] text-neutral-400 block font-semibold">{item.label}</span>
            </button>
          ))}
        </div>

        {aiError && (
          <p className="text-[11px] font-semibold text-red-300 bg-red-500/10 border border-red-500/25 rounded-lg px-2.5 py-2">
            {aiError}
          </p>
        )}

        {aiSummary && (
          <div className="rounded-xl border border-white/10 bg-white/[0.03] p-3.5 space-y-2 text-xs">
            <p className="font-bold text-neutral-200">
              {aiSummary.aiGenerated ? 'Résumé IA' : 'Résumé local (IA indisponible)'} :
            </p>
            <p className="text-neutral-400 leading-relaxed">{aiSummary.text}</p>
            <ul className="list-disc list-inside text-neutral-400 space-y-0.5">
              {aiSummary.bullets.map((b, i) => (
                <li key={i}>{b}</li>
              ))}
            </ul>
          </div>
        )}
      </PageSection>

      {/* Analytics grid: distribution + prominent bottom-right time chart */}
      <PageSection className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <div className="bg-white/[0.03] border border-white/10 rounded-xl p-4 space-y-4">
          <h3 className="text-sm font-bold text-white">Répartition par statut</h3>
          {stats.total === 0 ? (
            <p className="text-[11px] text-neutral-500">Aucune demande dans ce périmètre.</p>
          ) : (
            <div className="space-y-2">
              {Object.entries(stats.byStatus)
                .sort((a, b) => b[1] - a[1])
                .map(([status, count]) => {
                  const meta = STATUS_META[status] || { label: status, dot: 'bg-neutral-500' };
                  return (
                    <div key={status} className="flex items-center gap-2 text-[11px]">
                      <span className={`w-2 h-2 rounded-full shrink-0 ${meta.dot}`} />
                      <span className="text-neutral-300 truncate flex-1">{meta.label}</span>
                      <div className="w-20 h-1.5 rounded-full bg-white/10 overflow-hidden shrink-0">
                        <div
                          className="h-full rounded-full bg-red-500"
                          style={{ width: `${Math.round((count / Math.max(1, stats.total)) * 100)}%` }}
                        />
                      </div>
                      <span className="font-bold text-white tabular-nums w-6 text-right">{count}</span>
                    </div>
                  );
                })}
            </div>
          )}
          <div className="pt-3 border-t border-white/10">
            <h4 className="text-[11px] font-bold text-neutral-500 uppercase tracking-wide mb-2">Par niveau</h4>
            {stats.byLevel.length === 0 ? (
              <p className="text-[11px] text-neutral-500">Aucune donnée.</p>
            ) : (
              <div className="flex flex-wrap gap-1.5">
                {stats.byLevel.map((entry) => (
                  <button
                    key={entry.level}
                    onClick={() => {
                      setLevelFilter(entry.level);
                    }}
                    className="px-2 py-1 rounded-lg bg-white/5 border border-white/10 text-[11px] font-bold text-neutral-200 hover:border-red-500/40 tabular-nums transition cursor-pointer"
                  >
                    {entry.level} · {entry.count}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>

        <div className="lg:col-span-2 bg-white/[0.03] border border-white/10 rounded-xl p-4 sm:p-5">
          <div className="flex items-center justify-between mb-3">
            <div>
              <h3 className="text-sm font-bold text-white flex items-center gap-1.5">
                <TrendingUp className="w-4 h-4 text-red-400" />
                Demandes reçues par jour
              </h3>
              <p className="text-[11px] text-neutral-500">21 derniers jours · session et filtres appliqués</p>
            </div>
            <span className="text-[11px] font-bold text-neutral-300 tabular-nums">
              Total période : {seriesTotal}
            </span>
          </div>
          {seriesTotal === 0 ? (
            <div className="h-56 border border-dashed border-white/10 rounded-lg flex flex-col items-center justify-center p-4 text-center">
              <TrendingUp className="w-6 h-6 text-neutral-700 mb-1" />
              <p className="text-xs font-semibold text-neutral-400">Aucune demande sur la période</p>
              <p className="text-[11px] text-neutral-600 max-w-xs mt-0.5">
                Les demandes importées apparaîtront ici jour par jour.
              </p>
            </div>
          ) : (
            <div className="h-56 sm:h-64 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={series} margin={{ top: 10, right: 10, left: -18, bottom: 0 }}>
                  <defs>
                    <linearGradient id="odakRequestsArea" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="#EF4444" stopOpacity={0.45} />
                      <stop offset="100%" stopColor="#EF4444" stopOpacity={0.04} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid stroke="rgba(255,255,255,0.06)" vertical={false} />
                  <XAxis dataKey="label" tick={{ fontSize: 10, fill: '#8a8a93' }} tickLine={false} axisLine={false} interval={2} />
                  <YAxis allowDecimals={false} tick={{ fontSize: 10, fill: '#8a8a93' }} tickLine={false} axisLine={false} domain={[0, maxBucket]} />
                  <Tooltip
                    contentStyle={{
                      backgroundColor: '#1c1822',
                      border: '1px solid rgba(255,255,255,0.12)',
                      borderRadius: '8px',
                      color: '#ffffff',
                      fontSize: '12px',
                    }}
                    labelFormatter={(label: string, payload: any[]) => {
                      const point = payload?.[0]?.payload;
                      return point?.date || label;
                    }}
                  />
                  <Area
                    type="monotone"
                    dataKey="count"
                    name="Demandes"
                    stroke="#EF4444"
                    strokeWidth={2}
                    fill="url(#odakRequestsArea)"
                  />
                </AreaChart>
              </ResponsiveContainer>
            </div>
          )}
        </div>
      </PageSection>

      {/* Scheduling invariants reference */}
      <PageSection className="bg-white/[0.02] rounded-xl border border-white/10 p-4 text-xs space-y-2">
        <div className="flex items-center gap-1.5 font-bold text-neutral-200">
          <ShieldCheck className="w-4 h-4 text-emerald-400" />
          <span>{t.dashboard.rulesTitle}</span>
        </div>
        <ul className="grid sm:grid-cols-2 gap-x-6 gap-y-1.5 text-neutral-500 text-[11px] leading-relaxed">
          <li className="flex items-start gap-1.5">
            <span className="text-red-500 font-bold">•</span>
            <span><strong className="text-neutral-300">{t.dashboard.rule1Title}</strong> {t.dashboard.rule1Desc}</span>
          </li>
          <li className="flex items-start gap-1.5">
            <span className="text-red-500 font-bold">•</span>
            <span><strong className="text-neutral-300">{t.dashboard.rule2Title}</strong> {t.dashboard.rule2Desc}</span>
          </li>
          <li className="flex items-start gap-1.5">
            <span className="text-red-500 font-bold">•</span>
            <span><strong className="text-neutral-300">{t.dashboard.rule3Title}</strong> {t.dashboard.rule3Desc}</span>
          </li>
          <li className="flex items-start gap-1.5">
            <span className="text-red-500 font-bold">•</span>
            <span><strong className="text-neutral-300">{t.dashboard.rule4Title}</strong> {t.dashboard.rule4Desc}</span>
          </li>
        </ul>
      </PageSection>
    </PageContainer>
  );
};
