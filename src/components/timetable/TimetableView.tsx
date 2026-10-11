import React, { useState } from 'react';
import {
  Clock,
} from 'lucide-react';
import { SchoolSession, TimetableSlot } from '../../types';
import { useLanguage } from '../../i18n/LanguageContext';

interface TimetableViewProps {
  timetable: TimetableSlot[];
  teachers?: any[];
  activeSession: SchoolSession | undefined;
}

export const TimetableView: React.FC<TimetableViewProps> = ({
  timetable,
  activeSession,
}) => {
  const { language, t } = useLanguage();
  const [levelFilter, setLevelFilter] = useState('ALL');

  const sessionTimetable = timetable.filter(
    (t) => !activeSession || t.schoolSessionId === activeSession.id
  );

  const filtered = sessionTimetable.filter((t) => {
    if (levelFilter !== 'ALL' && t.level !== levelFilter) return false;
    return true;
  });

  const daysOfWeek = language === 'fr'
    ? ['Lundi', 'Mardi', 'Mercredi', 'Jeudi', 'Vendredi', 'Samedi']
    : ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

  return (
    <div className="space-y-5 max-w-7xl mx-auto">
      {/* Header */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 bg-white p-4 rounded-xl border border-neutral-200">
        <div>
          <h2 className="text-base font-bold text-neutral-900">
            {t.timetable.title}
          </h2>
          <p className="text-xs text-neutral-500">
            {t.timetable.subtitle}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <span className="text-xs text-neutral-500">{t.timetable.filterByLevel}</span>
          <select
            value={levelFilter}
            onChange={(e) => setLevelFilter(e.target.value)}
            className="text-xs p-1.5 rounded-lg border border-neutral-300 font-medium cursor-pointer"
          >
            <option value="ALL">{t.requests.allLevels}</option>
            <option value="A1.1">A1.1</option>
            <option value="A1.2">A1.2</option>
            <option value="A2.1">A2.1</option>
            <option value="B1.1">B1.1</option>
          </select>
        </div>
      </div>

      {/* Weekday Grid */}
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
        {daysOfWeek.map((day, idx) => {
          // Normalize day matching (index 0 = Lundi/Monday, 1 = Mardi/Tuesday, etc.)
          const frenchDays = ['Lundi', 'Mardi', 'Mercredi', 'Jeudi', 'Vendredi', 'Samedi'];
          const matchDay = frenchDays[idx];
          const daySlots = filtered.filter((t) => t.dayName.toLowerCase() === matchDay.toLowerCase());

          return (
            <div
              key={day}
              className="bg-white rounded-xl border border-neutral-200 overflow-hidden shadow-2xs"
            >
              <div className="px-4 py-3 bg-neutral-900 text-white flex items-center justify-between">
                <span className="text-xs font-bold tracking-wide uppercase">{day}</span>
                <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-white/20 text-white">
                  {t.timetable.classesCount.replace('{count}', daySlots.length.toString())}
                </span>
              </div>

              <div className="p-3 space-y-2.5 min-h-[120px]">
                {daySlots.length === 0 ? (
                  <div className="py-6 text-center text-xs text-neutral-400">
                    {t.timetable.emptyDay}
                  </div>
                ) : (
                  daySlots.map((slot) => (
                    <div
                      key={slot.id}
                      className="p-3 rounded-lg border border-neutral-200 bg-neutral-50/60 hover:bg-neutral-50 transition space-y-1.5 text-xs"
                    >
                      <div className="flex items-center justify-between">
                        <span className="font-bold text-neutral-900">{slot.groupName}</span>
                        <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-neutral-200 text-neutral-800">
                          {slot.level}
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5 text-neutral-600 text-[11px]">
                        <Clock className="w-3.5 h-3.5 text-red-600" />
                        <span className="font-semibold text-neutral-800">
                          {slot.startTime} - {slot.endTime}
                        </span>
                      </div>
                      <div className="flex items-center justify-between text-[11px] text-neutral-500 pt-1 border-t border-neutral-200/60">
                        <span>{slot.teacherName}</span>
                        <span>
                          {t.timetable.studentsCount
                            .replace('{curr}', slot.currentCapacity.toString())
                            .replace('{max}', slot.maxCapacity.toString())}
                        </span>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};
