import React, { useState } from 'react';
import {
  Clock,
  Send,
  AlertTriangle,
  ChevronRight,
  TrendingUp,
  ShieldCheck,
  Info,
  CheckCircle2,
  FileSpreadsheet,
  PlusCircle,
  Calendar,
  Inbox,
  Sparkles,
  RefreshCw,
  UserCheck,
} from 'lucide-react';
import {
  ResponsiveContainer,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  Tooltip,
} from 'recharts';
import { motion, useReducedMotion } from 'motion/react';
import { ExceptionItem, MakeUpRequest, MakeUpSlot, SchoolSession } from '../../types';
import { NavSection } from '../layout/Sidebar';
import { useLanguage } from '../../i18n/LanguageContext';
import { calculateSessionStatus, getSessionStatusLabel } from '../../services/sessionService';
import { computeIntelligenceCounts } from '../../services/aiAnalysisUtils';
import { AIClient } from '../../services/aiClient';

interface DashboardViewProps {
  requests: MakeUpRequest[];
  exceptions: ExceptionItem[];
  slots: MakeUpSlot[];
  activeSession: SchoolSession | undefined;
  onNavigate: (section: NavSection, filter?: string) => void;
  onOpenRequest: (request: MakeUpRequest) => void;
}

export const DashboardView: React.FC<DashboardViewProps> = ({
  requests,
  exceptions,
  slots,
  activeSession,
  onNavigate,
  onOpenRequest,
}) => {
  const { t } = useLanguage();
  const shouldReduceMotion = useReducedMotion();

  // Strict School-Session Isolation: filter for active session
  const sessionRequests = requests.filter(
    (r) => !activeSession || r.schoolSessionId === activeSession.id
  );
  const sessionExceptions = exceptions.filter(
    (e) => !activeSession || e.schoolSessionId === activeSession.id
  );

  // Real data metrics
  const newRequestsCount = sessionRequests.filter((r) => r.status === 'NEW').length;
  const readyForReviewCount = sessionRequests.filter(
    (r) => r.status === 'READY_FOR_REVIEW'
  ).length;
  const awaitingStudentCount = sessionRequests.filter(
    (r) => r.status === 'AWAITING_STUDENT'
  ).length;
  const confirmedCount = sessionRequests.filter(
    (r) => r.status === 'APPROVED' || r.status === 'CONFIRMED'
  ).length;
  const unresolvedExceptionsCount = sessionExceptions.filter((e) => !e.resolved).length;

  // Request intelligence counts — strictly from persisted records.
  const intel = computeIntelligenceCounts(sessionRequests);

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
  const priorityQueue = sessionRequests
    .filter((r) => r.status === 'READY_FOR_REVIEW' || r.status === 'NEW' || r.priority === 'HIGH')
    .slice(0, 5);

  // Chart data: real level distribution
  const levelCounts: Record<string, number> = {};
  sessionRequests.forEach((r) => {
    levelCounts[r.level] = (levelCounts[r.level] || 0) + 1;
  });

  const chartLevelData = Object.entries(levelCounts)
    .filter(([_, count]) => count > 0)
    .map(([level, count]) => ({ level, count }));

  const hasRequests = sessionRequests.length > 0;

  // Animation variants
  const containerVariants = {
    hidden: { opacity: 0 },
    visible: {
      opacity: 1,
      transition: {
        staggerChildren: shouldReduceMotion ? 0 : 0.08,
      },
    },
  };

  const itemVariants = {
    hidden: { opacity: 0, y: shouldReduceMotion ? 0 : 12 },
    visible: { opacity: 1, y: 0, transition: { duration: 0.3 } },
  };

  return (
    <motion.div
      initial="hidden"
      animate="visible"
      variants={containerVariants}
      className="space-y-6 max-w-7xl mx-auto"
    >
      {/* Session Context Banner */}
      <motion.div
        variants={itemVariants}
        className="bg-neutral-900 border border-neutral-800 rounded-xl p-4 text-neutral-200 flex flex-col md:flex-row items-start md:items-center justify-between gap-3 shadow-sm"
      >
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-lg bg-red-600/20 border border-red-500/30 flex items-center justify-center text-red-400 shrink-0">
            <Calendar className="w-5 h-5" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <span className="text-sm font-bold text-white">
                {activeSession
                  ? `${t.common.session} : ${activeSession.name} (${activeSession.shortCode})`
                  : 'Toutes les sessions scolaires'}
              </span>
              <span className="text-[10px] font-extrabold px-2.5 py-0.5 rounded bg-emerald-500/20 text-emerald-400 border border-emerald-500/30 whitespace-nowrap shrink-0 min-w-[86px] text-center">
                {activeSession
                  ? getSessionStatusLabel(calculateSessionStatus(activeSession.startDate, activeSession.endDate), 'fr')
                  : 'ISOLATION ACTIVE'}
              </span>
            </div>
            <p className="text-xs text-neutral-400 mt-0.5">
              {t.dashboard.isolationDesc}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button
            onClick={() => onNavigate('requests')}
            className="text-xs font-semibold bg-red-600 hover:bg-red-700 text-white px-3.5 py-2 rounded-lg transition cursor-pointer flex items-center gap-1.5"
          >
            <span>{t.dashboard.viewRequests}</span>
            <ChevronRight className="w-3.5 h-3.5" />
          </button>
        </div>
      </motion.div>

      {/* Interactive KPI Cards (Derived strictly from real records) */}
      <motion.div variants={itemVariants} className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
        {/* Card 1: Prêt pour arbitrage */}
        <button
          onClick={() => onNavigate('requests', 'READY_FOR_REVIEW')}
          className="bg-white p-4 rounded-xl border border-neutral-200 hover:border-amber-400 hover:shadow-md transition text-left cursor-pointer group flex flex-col justify-between"
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-neutral-600 group-hover:text-amber-600 transition">
              {t.dashboard.kpiReady}
            </span>
            <div className="w-7 h-7 rounded-lg bg-amber-50 text-amber-600 flex items-center justify-center">
              <Clock className="w-4 h-4" />
            </div>
          </div>
          <div className="mt-3">
            <span className="text-2xl sm:text-3xl font-extrabold text-neutral-900 tabular-nums">
              {readyForReviewCount + newRequestsCount}
            </span>
            <span className="text-[11px] text-neutral-500 block mt-0.5">
              {t.dashboard.kpiReadySub
                .replace('{ready}', readyForReviewCount.toString())
                .replace('{newCount}', newRequestsCount.toString())}
            </span>
          </div>
        </button>

        {/* Card 2: En attente réponse élève */}
        <button
          onClick={() => onNavigate('requests', 'AWAITING_STUDENT')}
          className="bg-white p-4 rounded-xl border border-neutral-200 hover:border-orange-400 hover:shadow-md transition text-left cursor-pointer group flex flex-col justify-between"
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-neutral-600 group-hover:text-orange-600 transition">
              {t.dashboard.kpiAwaiting}
            </span>
            <div className="w-7 h-7 rounded-lg bg-orange-50 text-orange-600 flex items-center justify-center">
              <Send className="w-4 h-4" />
            </div>
          </div>
          <div className="mt-3">
            <span className="text-2xl sm:text-3xl font-extrabold text-neutral-900 tabular-nums">
              {awaitingStudentCount}
            </span>
            <span className="text-[11px] text-neutral-500 block mt-0.5">
              {t.dashboard.kpiAwaitingSub}
            </span>
          </div>
        </button>

        {/* Card 3: Rattrapages confirmés */}
        <button
          onClick={() => onNavigate('requests', 'APPROVED')}
          className="bg-white p-4 rounded-xl border border-neutral-200 hover:border-emerald-400 hover:shadow-md transition text-left cursor-pointer group flex flex-col justify-between"
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-neutral-600 group-hover:text-emerald-600 transition">
              Rattrapages confirmés
            </span>
            <div className="w-7 h-7 rounded-lg bg-emerald-50 text-emerald-600 flex items-center justify-center">
              <CheckCircle2 className="w-4 h-4" />
            </div>
          </div>
          <div className="mt-3">
            <span className="text-2xl sm:text-3xl font-extrabold text-neutral-900 tabular-nums">
              {confirmedCount}
            </span>
            <span className="text-[11px] text-neutral-500 block mt-0.5">
              Attributions validées
            </span>
          </div>
        </button>

        {/* Card 4: Exceptions non résolues */}
        <button
          onClick={() => onNavigate('exceptions')}
          className="bg-white p-4 rounded-xl border border-neutral-200 hover:border-red-400 hover:shadow-md transition text-left cursor-pointer group flex flex-col justify-between"
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-neutral-600 group-hover:text-red-600 transition">
              {t.dashboard.kpiExceptions}
            </span>
            <div className="w-7 h-7 rounded-lg bg-red-50 text-red-600 flex items-center justify-center">
              <AlertTriangle className="w-4 h-4" />
            </div>
          </div>
          <div className="mt-3">
            <span className="text-2xl sm:text-3xl font-extrabold text-neutral-900 tabular-nums">
              {unresolvedExceptionsCount}
            </span>
            <span className="text-[11px] text-neutral-500 block mt-0.5">
              {t.dashboard.kpiExceptionsSub}
            </span>
          </div>
        </button>
      </motion.div>

      {/* Request intelligence panel — DB counts + optional AI wording */}
      <motion.div variants={itemVariants} className="bg-white rounded-xl border border-neutral-200 shadow-2xs p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-bold text-neutral-900 flex items-center gap-1.5">
              <Sparkles className="w-4 h-4 text-violet-600" />
              Synthèse du travail restant
            </h2>
            <p className="text-xs text-neutral-500">
              Compteurs issus des données enregistrées — l’IA ne fait que formuler le résumé.
            </p>
          </div>
          <button
            onClick={handleGenerateSummary}
            disabled={aiLoading || !activeSession}
            title={!activeSession ? 'Sélectionnez une session scolaire' : 'Générer un résumé du travail restant'}
            className="flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-neutral-900 hover:bg-neutral-800 disabled:opacity-50 text-white font-bold text-xs transition cursor-pointer shrink-0"
          >
            {aiLoading ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
            <span>{aiLoading ? 'Génération…' : 'Résumer avec IA'}</span>
          </button>
        </div>

        <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 text-center">
          <button onClick={() => onNavigate('requests', 'READY_FOR_REVIEW')} className="p-3 rounded-xl bg-amber-50 border border-amber-200 hover:bg-amber-100 transition cursor-pointer">
            <span className="text-xl font-extrabold text-amber-800 tabular-nums">{intel.needsReviewCount}</span>
            <span className="text-[11px] text-amber-700 block font-semibold">À vérifier</span>
          </button>
          <button onClick={() => onNavigate('requests')} className="p-3 rounded-xl bg-orange-50 border border-orange-200 hover:bg-orange-100 transition cursor-pointer">
            <span className="text-xl font-extrabold text-orange-800 tabular-nums">{intel.missingInfoCount}</span>
            <span className="text-[11px] text-orange-700 block font-semibold">Infos manquantes</span>
          </button>
          <button onClick={() => onNavigate('requests', 'APPROVED')} className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 hover:bg-emerald-100 transition cursor-pointer">
            <span className="text-xl font-extrabold text-emerald-800 tabular-nums">{intel.withProposalsCount}</span>
            <span className="text-[11px] text-emerald-700 block font-semibold">Propositions validées</span>
          </button>
          <button onClick={() => onNavigate('requests')} className="p-3 rounded-xl bg-blue-50 border border-blue-200 hover:bg-blue-100 transition cursor-pointer">
            <span className="text-xl font-extrabold text-blue-800 tabular-nums">{intel.awaitingContactCount}</span>
            <span className="text-[11px] text-blue-700 block font-semibold">À contacter</span>
          </button>
        </div>

        {aiError && (
          <p className="text-[11px] font-semibold text-red-700 bg-red-50 border border-red-200 rounded-lg px-2.5 py-2">
            {aiError}
          </p>
        )}

        {aiSummary && (
          <div className="rounded-xl border border-violet-200 bg-violet-50/60 p-3.5 space-y-2 text-xs">
            <p className="font-bold text-violet-800">
              {aiSummary.aiGenerated ? 'Résumé IA' : 'Résumé local (IA indisponible)'} :
            </p>
            <p className="text-neutral-700 leading-relaxed">{aiSummary.text}</p>
            <ul className="list-disc list-inside text-neutral-700 space-y-0.5">
              {aiSummary.bullets.map((b, i) => (
                <li key={i}>{b}</li>
              ))}
            </ul>
          </div>
        )}
      </motion.div>

      {/* Main Grid: Action Queue & Distribution Charts */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Left Column (2 cols): Actionable Review Queue */}
        <div className="lg:col-span-2 space-y-6">
          {/* Quick Review Queue */}
          <div className="bg-white rounded-xl border border-neutral-200 overflow-hidden shadow-2xs">
            <div className="px-5 py-4 border-b border-neutral-100 flex items-center justify-between">
              <div>
                <h2 className="text-sm font-bold text-neutral-900">
                  {t.dashboard.actionQueueTitle}
                </h2>
                <p className="text-xs text-neutral-500">
                  {t.dashboard.actionQueueSub}
                </p>
              </div>
              <button
                onClick={() => onNavigate('requests')}
                className="text-xs font-semibold text-red-600 hover:text-red-700 flex items-center gap-1 cursor-pointer"
              >
                <span>{t.dashboard.viewAll}</span>
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </div>

            <div className="divide-y divide-neutral-100">
              {priorityQueue.map((req) => (
                <div
                  key={req.id}
                  onClick={() => onOpenRequest(req)}
                  className="p-4 hover:bg-neutral-50/80 transition flex items-center justify-between gap-3 cursor-pointer"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-mono font-bold text-neutral-900">
                        {req.id}
                      </span>
                      <span className="text-xs font-semibold text-neutral-800">
                        {req.studentName}
                      </span>
                      <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-neutral-100 text-neutral-600 font-mono">
                        {req.level}
                      </span>
                    </div>
                    <p className="text-xs text-neutral-600 truncate">
                      {req.missedLessonTitle} · {t.common.date}: {req.missedDate}
                    </p>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <span
                      className={`text-[11px] font-bold px-2 py-1 rounded-md ${
                        req.status === 'READY_FOR_REVIEW'
                          ? 'bg-amber-100 text-amber-800'
                          : req.status === 'TREATED'
                          ? 'bg-purple-100 text-purple-800'
                          : req.status === 'AWAITING_STUDENT'
                          ? 'bg-orange-100 text-orange-800'
                          : req.status === 'APPROVED'
                          ? 'bg-purple-100 text-purple-800'
                          : req.status === 'CONFIRMED'
                          ? 'bg-emerald-100 text-emerald-800'
                          : 'bg-neutral-100 text-neutral-700'
                      }`}
                    >
                      {t.statuses[req.status] || req.status}
                    </span>
                    <ChevronRight className="w-4 h-4 text-neutral-400" />
                  </div>
                </div>
              ))}

              {priorityQueue.length === 0 && (
                <div className="p-8 text-center space-y-2">
                  <Inbox className="w-8 h-8 text-neutral-300 mx-auto" />
                  <p className="text-xs font-semibold text-neutral-700">
                    File d’actions prioritaires vide
                  </p>
                  <p className="text-[11px] text-neutral-500 max-w-sm mx-auto">
                    {hasRequests
                      ? 'Toutes les demandes de la session ont été traitées ou sont en attente d’élève.'
                      : 'Aucune demande enregistrée pour cette session. Les demandes importées apparaîtront ici.'}
                  </p>
                  {!hasRequests && (
                    <div className="pt-2 flex justify-center gap-2">
                      <button
                        onClick={() => onNavigate('imports')}
                        className="px-3 py-1.5 bg-neutral-900 hover:bg-neutral-800 text-white text-xs font-bold rounded-lg cursor-pointer flex items-center gap-1.5"
                      >
                        <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-400" />
                        <span>Importer des demandes</span>
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* Level Distribution Bar Chart */}
          <div className="bg-white rounded-xl border border-neutral-200 p-5 shadow-2xs">
            <div className="flex items-center justify-between mb-4">
              <div>
                <h3 className="text-sm font-bold text-neutral-900">
                  {t.dashboard.levelVolumeTitle}
                </h3>
                <p className="text-xs text-neutral-500">
                  {t.dashboard.levelVolumeSub}
                </p>
              </div>
              <div className="flex items-center gap-1 text-xs text-neutral-500">
                <TrendingUp className="w-3.5 h-3.5 text-red-600" />
                <span className="font-semibold text-neutral-700">
                  {t.dashboard.totalCount.replace('{count}', sessionRequests.length.toString())}
                </span>
              </div>
            </div>

            {hasRequests && chartLevelData.length > 0 ? (
              <div className="h-52 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={chartLevelData} margin={{ top: 10, right: 10, left: -20, bottom: 0 }}>
                    <XAxis dataKey="level" tick={{ fontSize: 11 }} />
                    <YAxis allowDecimals={false} tick={{ fontSize: 11 }} />
                    <Tooltip
                      contentStyle={{
                        backgroundColor: '#111111',
                        border: 'none',
                        borderRadius: '8px',
                        color: '#ffffff',
                        fontSize: '12px',
                      }}
                    />
                    <Bar dataKey="count" fill="#DC2626" radius={[4, 4, 0, 0]} name={t.nav.requests} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            ) : (
              <div className="h-44 border border-dashed border-neutral-200 rounded-lg flex flex-col items-center justify-center p-4 text-center">
                <TrendingUp className="w-6 h-6 text-neutral-300 mb-1" />
                <p className="text-xs font-semibold text-neutral-600">
                  Statistiques en attente de données
                </p>
                <p className="text-[11px] text-neutral-400 max-w-xs mt-0.5">
                  La répartition par niveau (A1, A2, B1, B2) s’affichera dès l’enregistrement des premières demandes.
                </p>
              </div>
            )}
          </div>
        </div>

        {/* Right Column: Make-Up Slots Operational Capacity & Rules */}
        <div className="space-y-6">
          {/* Active Make-Up Slots Capacity & Availability */}
          <div className="bg-white rounded-xl border border-neutral-200 p-5 shadow-2xs">
            <div className="flex items-center justify-between pb-3 border-b border-neutral-100 mb-3">
              <div className="flex items-center gap-2">
                <Clock className="w-4 h-4 text-red-600" />
                <h3 className="text-sm font-bold text-neutral-900">Créneaux de rattrapage</h3>
              </div>
              <button
                onClick={() => onNavigate('slots')}
                className="text-[11px] font-semibold text-red-600 hover:text-red-700 flex items-center gap-0.5 cursor-pointer"
              >
                <span>Gérer</span>
                <ChevronRight className="w-3 h-3" />
              </button>
            </div>

            <div className="space-y-3">
              {slots.length === 0 ? (
                <div className="py-6 text-center text-xs text-neutral-500">
                  <CheckCircle2 className="w-8 h-8 text-emerald-500 mx-auto mb-2 opacity-80" />
                  Aucun créneau ouvert pour cette session
                </div>
              ) : (
                slots.slice(0, 4).map((slot) => {
                  const available = (slot.maxCapacity ?? 3) - (slot.bookedCount ?? 0);
                  const isFull = available <= 0;
                  return (
                    <div
                      key={slot.id}
                      onClick={() => onNavigate('slots')}
                      className="p-3 rounded-lg border border-neutral-200 hover:border-neutral-300 hover:bg-neutral-50/70 transition cursor-pointer text-xs space-y-1.5"
                    >
                      <div className="flex items-center justify-between">
                        <span className="font-bold text-neutral-900 font-mono text-[11px] truncate max-w-[140px]">
                          {slot.level} · {slot.lessonTitle || slot.lessonId}
                        </span>
                        <span
                          className={`text-[10px] font-bold px-1.5 py-0.5 rounded ${
                            isFull
                              ? 'bg-red-50 text-red-700'
                              : available <= 1
                              ? 'bg-amber-50 text-amber-700'
                              : 'bg-emerald-50 text-emerald-700'
                          }`}
                        >
                          {isFull ? 'Complet' : `${available} place(s) dispo`}
                        </span>
                      </div>
                      <p className="text-neutral-600 truncate text-[11px] font-medium">
                        {slot.dayOfWeek} {slot.date} · {slot.startTime} - {slot.endTime}
                      </p>
                      <div className="flex items-center justify-between pt-1 text-[11px] text-neutral-500">
                        <span>{t.common.teacher} : {slot.teacherName}</span>
                        <span className="font-semibold text-neutral-800">
                          {slot.bookedCount ?? 0}/{slot.maxCapacity ?? 3}
                        </span>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>

          {/* Core Scheduling Rules Invariants Card */}
          <div className="bg-neutral-50 rounded-xl border border-neutral-200 p-4 text-xs space-y-2.5">
            <div className="flex items-center gap-1.5 font-bold text-neutral-900">
              <ShieldCheck className="w-4 h-4 text-emerald-600" />
              <span>{t.dashboard.rulesTitle}</span>
            </div>
            <ul className="space-y-1.5 text-neutral-600 text-[11px] leading-relaxed">
              <li className="flex items-start gap-1.5">
                <span className="text-red-600 font-bold">•</span>
                <span><strong>{t.dashboard.rule1Title}</strong> {t.dashboard.rule1Desc}</span>
              </li>
              <li className="flex items-start gap-1.5">
                <span className="text-red-600 font-bold">•</span>
                <span><strong>{t.dashboard.rule2Title}</strong> {t.dashboard.rule2Desc}</span>
              </li>
              <li className="flex items-start gap-1.5">
                <span className="text-red-600 font-bold">•</span>
                <span><strong>{t.dashboard.rule3Title}</strong> {t.dashboard.rule3Desc}</span>
              </li>
              <li className="flex items-start gap-1.5">
                <span className="text-red-600 font-bold">•</span>
                <span><strong>{t.dashboard.rule4Title}</strong> {t.dashboard.rule4Desc}</span>
              </li>
            </ul>
          </div>
        </div>
      </div>
    </motion.div>
  );
};
