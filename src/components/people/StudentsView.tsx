import React, { useState } from 'react';
import {
  Search,
  Phone,
  Mail,
  MessageCircle,
} from 'lucide-react';
import { MakeUpRequest, SchoolSession, Student } from '../../types';
import { formatGroupWithLevel } from '../../services/planningManage';
import {
  clearSessionFilters,
  FILTER_STORAGE_KEYS,
  readSessionFilters,
  useSessionSwitchReset,
  writeSessionFilters,
} from '../../services/sessionFilterStorage';
import { useLanguage } from '../../i18n/LanguageContext';
import { PageContainer, PageSection } from '../layout/PageMotion';

interface StudentsViewProps {
  students: Student[];
  requests?: MakeUpRequest[];
  activeSession: SchoolSession | undefined;
}

export const StudentsView: React.FC<StudentsViewProps> = ({
  students,
  requests = [],
  activeSession,
}) => {
  const { t } = useLanguage();
  const sessionId = activeSession?.id;
  const [search, setSearch] = useState<string>(() => {
    const saved = readSessionFilters<{ search?: string }>(FILTER_STORAGE_KEYS.students, sessionId);
    return typeof saved?.search === 'string' ? saved.search : '';
  });
  const [levelFilter, setLevelFilter] = useState<string>(() => {
    const saved = readSessionFilters<{ levelFilter?: string }>(FILTER_STORAGE_KEYS.students, sessionId);
    return typeof saved?.levelFilter === 'string' ? saved.levelFilter : 'ALL';
  });

  React.useEffect(() => {
    writeSessionFilters(FILTER_STORAGE_KEYS.students, { sessionId, search, levelFilter });
  }, [sessionId, search, levelFilter]);

  useSessionSwitchReset(sessionId, () => {
    setSearch('');
    setLevelFilter('ALL');
    clearSessionFilters(FILTER_STORAGE_KEYS.students);
  });

  const sessionStudents = students.filter(
    (s) => !activeSession || s.schoolSessionId === activeSession.id
  );

  const filtered = sessionStudents.filter((s) => {
    if (levelFilter !== 'ALL' && s.level !== levelFilter) return false;
    if (search.trim()) {
      const q = search.toLowerCase();
      const match =
        s.fullName.toLowerCase().includes(q) ||
        s.email.toLowerCase().includes(q) ||
        s.phone.includes(q) ||
        (s.telegramUsername && s.telegramUsername.toLowerCase().includes(q));
      if (!match) return false;
    }
    return true;
  });

  return (
    <PageContainer className="space-y-5 max-w-7xl mx-auto">
      {/* Header */}
      <PageSection className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 bg-[#0B0B0D] p-4 rounded-xl border border-white/10">
        <div>
          <h2 className="text-base font-bold text-white">
            {t.students.title}
          </h2>
          <p className="text-xs text-neutral-400">
            {t.students.subtitle}
          </p>
        </div>

        <div className="flex items-center gap-2 w-full sm:w-auto">
          <div className="relative flex-1 sm:w-64">
            <Search className="w-3.5 h-3.5 text-neutral-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t.students.searchPlaceholder}
              className="w-full pl-8 pr-3 py-1.5 text-xs rounded-lg bg-black/60 border border-white/10 text-neutral-100 focus:outline-none focus:ring-1 focus:ring-red-500"
            />
          </div>
          <select
            aria-label="Filter by level"
            value={levelFilter}
            onChange={(e) => setLevelFilter(e.target.value)}
            className="odak-select w-auto"
          >
            <option value="ALL">{t.requests.allLevels}</option>
            <option value="A1.1">A1.1</option>
            <option value="A1.2">A1.2</option>
            <option value="A2.1">A2.1</option>
            <option value="A2.2">A2.2</option>
            <option value="B1.1">B1.1</option>
          </select>
        </div>
      </PageSection>

      {/* Grid of Student Cards */}
      <PageSection className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
        {filtered.map((stu) => {
          const studentReqs = requests.filter((r) => r.studentId === stu.id);
          return (
            <div
              key={stu.id}
              className="bg-[#0B0B0D] rounded-xl border border-white/10 p-4 space-y-3 hover:border-white/25 transition shadow-2xs text-xs"
            >
              <div className="flex items-start justify-between">
                <div>
                  <h3 className="font-bold text-sm text-white">{stu.fullName}</h3>
                  <span className="font-mono text-[10px] text-neutral-400">{stu.id}</span>
                </div>
                <span className="px-2 py-0.5 rounded text-[10px] font-extrabold bg-red-500/15 text-red-200">
                  {stu.level}
                </span>
              </div>

              <div className="space-y-1.5 text-neutral-400 text-[11px] pt-1 border-t border-white/10">
                <div className="flex items-center gap-2">
                  <Phone className="w-3.5 h-3.5 text-neutral-400" />
                  <span>{stu.phone}</span>
                </div>
                <div className="flex items-center gap-2">
                  <Mail className="w-3.5 h-3.5 text-neutral-400" />
                  <span className="truncate">{stu.email}</span>
                </div>
                <div className="flex items-center gap-2">
                  <MessageCircle className="w-3.5 h-3.5 text-blue-500" />
                  <span>{t.students.telegramLabel.replace('{username}', stu.telegramUsername || 'N/A')}</span>
                </div>
              </div>

              <div className="pt-2 border-t border-white/10 bg-white/5 -mx-4 -mb-4 p-3 rounded-b-xl space-y-1">
                <div className="flex justify-between text-[11px]">
                  <span className="text-neutral-400">{t.students.regularGroupLabel}</span>
                  <span className="font-semibold text-neutral-100">
                    {stu.regularGroupId ? formatGroupWithLevel(stu.regularGroupId, stu.level) : '—'}
                  </span>
                </div>
                <div className="flex justify-between text-[11px]">
                  <span className="text-neutral-400">{t.students.scheduleLabel}</span>
                  <span className="font-semibold text-neutral-100">{stu.regularSchedule}</span>
                </div>
                <div className="flex justify-between text-[11px] pt-1">
                  <span className="text-neutral-400">{t.students.requestsCountLabel}</span>
                  <span className="font-bold text-white">{studentReqs.length}</span>
                </div>
              </div>
            </div>
          );
        })}

        {filtered.length === 0 && (
          <div className="col-span-full py-12 text-center text-neutral-400 text-xs bg-[#0B0B0D] rounded-xl border border-white/10">
            {t.students.emptyStudents}
          </div>
        )}
      </PageSection>
    </PageContainer>
  );
};
