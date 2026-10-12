import React, { useState } from 'react';
import {
  Search,
  Phone,
  Mail,
  MessageCircle,
} from 'lucide-react';
import { MakeUpRequest, SchoolSession, Student } from '../../types';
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
  const [search, setSearch] = useState('');
  const [levelFilter, setLevelFilter] = useState('ALL');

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
      <PageSection className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 bg-white p-4 rounded-xl border border-neutral-200">
        <div>
          <h2 className="text-base font-bold text-neutral-900">
            {t.students.title}
          </h2>
          <p className="text-xs text-neutral-500">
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
              className="w-full pl-8 pr-3 py-1.5 text-xs rounded-lg border border-neutral-300 focus:outline-none focus:ring-1 focus:ring-red-500"
            />
          </div>
          <select
            aria-label="Filter by level"
            value={levelFilter}
            onChange={(e) => setLevelFilter(e.target.value)}
            className="text-xs p-1.5 rounded-lg border border-neutral-300 font-medium cursor-pointer"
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
              className="bg-white rounded-xl border border-neutral-200 p-4 space-y-3 hover:border-neutral-300 transition shadow-2xs text-xs"
            >
              <div className="flex items-start justify-between">
                <div>
                  <h3 className="font-bold text-sm text-neutral-900">{stu.fullName}</h3>
                  <span className="font-mono text-[10px] text-neutral-400">{stu.id}</span>
                </div>
                <span className="px-2 py-0.5 rounded text-[10px] font-extrabold bg-red-100 text-red-800">
                  {stu.level}
                </span>
              </div>

              <div className="space-y-1.5 text-neutral-600 text-[11px] pt-1 border-t border-neutral-100">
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

              <div className="pt-2 border-t border-neutral-100 bg-neutral-50 -mx-4 -mb-4 p-3 rounded-b-xl space-y-1">
                <div className="flex justify-between text-[11px]">
                  <span className="text-neutral-500">{t.students.regularGroupLabel}</span>
                  <span className="font-semibold text-neutral-800">{stu.regularGroupId}</span>
                </div>
                <div className="flex justify-between text-[11px]">
                  <span className="text-neutral-500">{t.students.scheduleLabel}</span>
                  <span className="font-semibold text-neutral-800">{stu.regularSchedule}</span>
                </div>
                <div className="flex justify-between text-[11px] pt-1">
                  <span className="text-neutral-500">{t.students.requestsCountLabel}</span>
                  <span className="font-bold text-neutral-900">{studentReqs.length}</span>
                </div>
              </div>
            </div>
          );
        })}

        {filtered.length === 0 && (
          <div className="col-span-full py-12 text-center text-neutral-400 text-xs bg-white rounded-xl border border-neutral-200">
            {t.students.emptyStudents}
          </div>
        )}
      </PageSection>
    </PageContainer>
  );
};
