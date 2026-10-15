import React, { useState } from 'react';
import {
  Clock,
  Plus,
  X,
} from 'lucide-react';
import { MakeUpSlot, SchoolSession } from '../../types';
import type { ResolvedTeacher } from '../../services/planningManage';
import { useLanguage } from '../../i18n/LanguageContext';
import { PageContainer, PageSection } from '../layout/PageMotion';

interface MakeUpSlotsViewProps {
  slots: MakeUpSlot[];
  teachers: ResolvedTeacher[];
  activeSession: SchoolSession | undefined;
  onAddSlot: (newSlot: MakeUpSlot) => void;
  onToggleSlotActive: (slotId: string) => void;
}

export const MakeUpSlotsView: React.FC<MakeUpSlotsViewProps> = ({
  slots,
  teachers,
  activeSession,
  onAddSlot,
  onToggleSlotActive,
}) => {
  const { t } = useLanguage();
  const [isAddModalOpen, setIsAddModalOpen] = useState(false);
  const [levelFilter, setLevelFilter] = useState('ALL');

  // Form State
  const [lessonTitle, setLessonTitle] = useState('');
  const [level, setLevel] = useState('A1.2');
  const [teacherId, setTeacherId] = useState(teachers[0]?.id || '');
  const [date, setDate] = useState('2026-10-18');
  const [dayOfWeek, setDayOfWeek] = useState('Dimanche');
  const [startTime, setStartTime] = useState('18:00');
  const [endTime, setEndTime] = useState('19:30');
  const [maxCapacity, setMaxCapacity] = useState(3);

  const sessionSlots = slots.filter(
    (s) => !activeSession || s.schoolSessionId === activeSession.id
  );

  const filteredSlots = sessionSlots.filter((s) => {
    if (levelFilter !== 'ALL' && s.level !== levelFilter) return false;
    return true;
  });

  const [slotFormError, setSlotFormError] = useState<string | null>(null);

  const handleCreateSlot = (e: React.FormEvent) => {
    e.preventDefault();
    // The lesson title is mandatory and must name the actual lesson — never
    // a level-derived placeholder (a level is not a lesson).
    const title = lessonTitle.trim();
    if (!title) {
      setSlotFormError(t.slots.courseTitleRequired);
      return;
    }
    setSlotFormError(null);
    const teacher = teachers.find((t) => t.id === teacherId);

    const newSlot: MakeUpSlot = {
      id: `slot-${Date.now().toString().slice(-4)}`,
      schoolSessionId: activeSession ? activeSession.id : 'sess-sept-2026',
      lessonId: `les-${level.toLowerCase()}-${Date.now().toString().slice(-2)}`,
      lessonTitle: title,
      level,
      teacherId,
      teacherName: teacher ? teacher.fullName : 'Non assigné',
      date,
      dayOfWeek,
      startTime,
      endTime,
      maxCapacity,
      bookedCount: 0,
      isActive: true,
      notes: 'Créneau ouvert par coordination pédagogique',
    };

    onAddSlot(newSlot);
    setIsAddModalOpen(false);
    setLessonTitle('');
  };

  return (
    <PageContainer className="space-y-5 max-w-7xl mx-auto">
      {/* Header Bar */}
      <PageSection className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 bg-[#0B0B0D] p-4 rounded-xl border border-white/10">
        <div>
          <h2 className="text-base font-bold text-white">
            {t.slots.title}
          </h2>
          <p className="text-xs text-neutral-400">
            {t.slots.subtitle}
          </p>
        </div>

        <div className="flex items-center gap-2">
          <select
            value={levelFilter}
            onChange={(e) => setLevelFilter(e.target.value)}
            className="text-xs p-2 rounded-lg border border-white/10 bg-black/60 text-neutral-100 font-medium cursor-pointer"
          >
            <option value="ALL">{t.requests.allLevels}</option>
            <option value="A1.1">A1.1</option>
            <option value="A1.2">A1.2</option>
            <option value="A2.1">A2.1</option>
            <option value="B1.1">B1.1</option>
            <option value="B1.2">B1.2</option>
          </select>
          <button
            onClick={() => setIsAddModalOpen(true)}
            className="flex items-center gap-1.5 px-3 py-2 rounded-lg bg-red-600 hover:bg-red-700 text-white font-bold text-xs transition cursor-pointer"
          >
            <Plus className="w-4 h-4" />
            <span>{t.slots.openSlotBtn}</span>
          </button>
        </div>
      </PageSection>

      {/* Slots Table */}
      <PageSection className="bg-[#0B0B0D] rounded-xl border border-white/10 overflow-hidden shadow-2xs">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-white/5 border-b border-white/10 text-neutral-400 font-semibold uppercase text-[10px] tracking-wider">
              <tr>
                <th className="px-4 py-3">{t.slots.colSlotDate}</th>
                <th className="px-4 py-3">{t.slots.colCourse}</th>
                <th className="px-4 py-3">{t.slots.colTeacher}</th>
                <th className="px-4 py-3">{t.slots.colCapacity}</th>
                <th className="px-4 py-3">{t.slots.colStatus}</th>
                <th className="px-4 py-3 text-right">{t.slots.colAction}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/10">
              {filteredSlots.map((slot) => {
                const remaining = slot.maxCapacity - slot.bookedCount;
                return (
                  <tr key={slot.id} className="hover:bg-white/5 transition">
                    <td className="px-4 py-3 whitespace-nowrap">
                      <div className="font-bold text-white">
                        {slot.dayOfWeek} {slot.date}
                      </div>
                      <div className="flex items-center gap-1 text-[11px] text-neutral-400 mt-0.5">
                        <Clock className="w-3 h-3 text-red-600" />
                        <span>{slot.startTime} - {slot.endTime}</span>
                      </div>
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-1.5">
                        <span className="font-bold text-white px-1.5 py-0.2 rounded bg-white/10 text-[10px]">
                          {slot.level}
                        </span>
                        <span className="font-medium text-neutral-100">{slot.lessonTitle}</span>
                      </div>
                    </td>
                    <td className="px-4 py-3 whitespace-nowrap text-neutral-300">
                      <div className="font-medium">{slot.teacherName}</div>
                    </td>
                    <td className="px-4 py-3 whitespace-nowrap">
                      <div className="flex items-center gap-2">
                        <span className={`font-bold tabular-nums ${remaining === 0 ? 'text-red-600' : 'text-emerald-300'}`}>
                          {slot.bookedCount} / {slot.maxCapacity} {t.common.student.toLowerCase()}s
                        </span>
                        {remaining === 0 && (
                          <span className="text-[9px] font-bold px-1.5 py-0.2 bg-red-500/15 text-red-300 rounded">
                            {t.common.full}
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="px-4 py-3 whitespace-nowrap">
                      {slot.isActive ? (
                        <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-500/15 text-emerald-200">
                          {t.common.active}
                        </span>
                      ) : (
                        <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-white/10 text-neutral-300">
                          {t.common.inactive}
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-right whitespace-nowrap">
                      <button
                        onClick={() => onToggleSlotActive(slot.id)}
                        className="text-xs px-2.5 py-1 rounded border border-white/10 hover:bg-white/5 text-neutral-300 font-medium transition cursor-pointer"
                      >
                        {slot.isActive ? t.slots.deactivateBtn : t.slots.activateBtn}
                      </button>
                    </td>
                  </tr>
                );
              })}

              {filteredSlots.length === 0 && (
                <tr>
                  <td colSpan={6} className="py-10 text-center text-neutral-400 text-xs">
                    {t.slots.emptySlots}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </PageSection>

      {/* Add Slot Modal */}
      {isAddModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs">
          <div className="w-full max-w-md bg-[#0B0B0D] rounded-2xl p-5 shadow-2xl border border-white/10">
            <div className="flex items-center justify-between pb-3 border-b border-white/10">
              <h3 className="text-sm font-bold text-white">{t.slots.modalTitle}</h3>
              <button
                onClick={() => setIsAddModalOpen(false)}
                className="text-neutral-400 hover:text-white cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={handleCreateSlot} className="mt-4 space-y-3 text-xs">
              <div>
                <label className="block font-semibold text-neutral-300 mb-1">{t.slots.courseTitleLabel}</label>
                <input
                  type="text"
                  required
                  value={lessonTitle}
                  onChange={(e) => setLessonTitle(e.target.value)}
                  placeholder={t.slots.courseTitlePlaceholder}
                  className="w-full p-2 bg-black/60 border border-white/10 text-neutral-100 rounded-lg [color-scheme:dark] placeholder:text-neutral-400"
                />
                {slotFormError && (
                  <p className="text-[11px] font-semibold text-red-200 mt-1" role="alert">
                    {slotFormError}
                  </p>
                )}
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block font-semibold text-neutral-300 mb-1">{t.common.level} *</label>
                  <select
                    value={level}
                    onChange={(e) => setLevel(e.target.value)}
                    className="w-full p-2 bg-black/60 border border-white/10 text-neutral-100 rounded-lg [color-scheme:dark] cursor-pointer"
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
                  <label className="block font-semibold text-neutral-300 mb-1">{t.common.teacher} *</label>
                  <select
                    value={teacherId}
                    onChange={(e) => setTeacherId(e.target.value)}
                    className="w-full p-2 bg-black/60 border border-white/10 text-neutral-100 rounded-lg [color-scheme:dark] cursor-pointer"
                  >
                    {teachers.length === 0 && (
                      <option value="">Aucun enseignant — importez un planning</option>
                    )}
                    {teachers.map((t) => (
                      <option key={t.id} value={t.id}>{t.fullName}{t.fromPlanning ? ' (Planning)' : ''}</option>
                    ))}
                  </select>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block font-semibold text-neutral-300 mb-1">{t.slots.dateLabel}</label>
                  <input
                    type="date"
                    value={date}
                    onChange={(e) => setDate(e.target.value)}
                    className="w-full p-2 bg-black/60 border border-white/10 text-neutral-100 rounded-lg [color-scheme:dark] placeholder:text-neutral-400"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-neutral-300 mb-1">{t.slots.dayLabel}</label>
                  <input
                    type="text"
                    value={dayOfWeek}
                    onChange={(e) => setDayOfWeek(e.target.value)}
                    placeholder="Mercredi"
                    className="w-full p-2 bg-black/60 border border-white/10 text-neutral-100 rounded-lg [color-scheme:dark] placeholder:text-neutral-400"
                  />
                </div>
              </div>
              <div className="grid grid-cols-3 gap-2">
                <div>
                  <label className="block font-semibold text-neutral-300 mb-1">{t.slots.startLabel}</label>
                  <input
                    type="text"
                    value={startTime}
                    onChange={(e) => setStartTime(e.target.value)}
                    className="w-full p-2 bg-black/60 border border-white/10 text-neutral-100 rounded-lg [color-scheme:dark] placeholder:text-neutral-400"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-neutral-300 mb-1">{t.slots.endLabel}</label>
                  <input
                    type="text"
                    value={endTime}
                    onChange={(e) => setEndTime(e.target.value)}
                    className="w-full p-2 bg-black/60 border border-white/10 text-neutral-100 rounded-lg [color-scheme:dark] placeholder:text-neutral-400"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-neutral-300 mb-1">{t.slots.maxCapLabel}</label>
                  <input
                    type="number"
                    min="1"
                    max="10"
                    value={maxCapacity}
                    onChange={(e) => setMaxCapacity(parseInt(e.target.value, 10))}
                    className="w-full p-2 bg-black/60 border border-white/10 text-neutral-100 rounded-lg [color-scheme:dark] placeholder:text-neutral-400"
                  />
                </div>
              </div>
              <div className="pt-2 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setIsAddModalOpen(false)}
                  className="px-4 py-2 border border-white/10 rounded-lg text-neutral-400 hover:bg-white/5 cursor-pointer"
                >
                  {t.common.cancel}
                </button>
                <button
                  type="submit"
                  disabled={!teacherId}
                  className="px-4 py-2 bg-red-600 text-white font-bold rounded-lg hover:bg-red-700 disabled:opacity-50 cursor-pointer"
                >
                  {t.slots.createSlotSubmit}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </PageContainer>
  );
};
