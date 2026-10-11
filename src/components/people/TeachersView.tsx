import React, { useState } from 'react';
import {
  Video,
  Copy,
  Check,
} from 'lucide-react';
import { Teacher } from '../../types';
import { useLanguage } from '../../i18n/LanguageContext';

interface TeachersViewProps {
  teachers: Teacher[];
  onUpdateTeacherZoom: (teacherId: string, zoomLink: string) => void;
}

export const TeachersView: React.FC<TeachersViewProps> = ({
  teachers,
  onUpdateTeacherZoom,
}) => {
  const { t } = useLanguage();
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [tempZoom, setTempZoom] = useState('');

  const handleCopy = (link: string, id: string) => {
    navigator.clipboard.writeText(link);
    setCopiedId(id);
    setTimeout(() => setCopiedId(null), 2000);
  };

  const handleSaveZoom = (id: string) => {
    onUpdateTeacherZoom(id, tempZoom);
    setEditingId(null);
  };

  return (
    <div className="space-y-5 max-w-7xl mx-auto">
      {/* Header */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 bg-white p-4 rounded-xl border border-neutral-200">
        <div>
          <h2 className="text-base font-bold text-neutral-900">
            {t.teachers.title}
          </h2>
          <p className="text-xs text-neutral-500">
            {t.teachers.subtitle}
          </p>
        </div>
      </div>

      {/* Grid of Teacher Cards */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {teachers.map((teacher) => {
          const isEditing = editingId === teacher.id;
          return (
            <div
              key={teacher.id}
              className="bg-white rounded-xl border border-neutral-200 p-5 space-y-4 hover:border-neutral-300 transition shadow-2xs text-xs"
            >
              <div className="flex items-start justify-between">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-full bg-red-600/10 border border-red-500/20 flex items-center justify-center text-red-600 font-black text-sm">
                    {teacher.fullName.charAt(0)}
                  </div>
                  <div>
                    <h3 className="font-bold text-sm text-neutral-900">{teacher.fullName}</h3>
                    <p className="text-neutral-500 text-[11px] font-mono">{teacher.email}</p>
                  </div>
                </div>
                <div className="flex flex-wrap gap-1">
                  {teacher.levels.map((lvl) => (
                    <span
                      key={lvl}
                      className="px-2 py-0.5 rounded text-[10px] font-extrabold bg-neutral-100 text-neutral-800"
                    >
                      {lvl}
                    </span>
                  ))}
                </div>
              </div>

              {/* Zoom Room Configuration */}
              <div className="p-3 bg-neutral-50 rounded-xl border border-neutral-200 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="font-bold text-neutral-800 text-[11px] flex items-center gap-1.5">
                    <Video className="w-3.5 h-3.5 text-red-600" />
                    <span>{t.teachers.zoomRoomLabel}</span>
                  </span>
                  {!isEditing && (
                    <button
                      onClick={() => {
                        setEditingId(teacher.id);
                        setTempZoom(teacher.defaultZoomLink || '');
                      }}
                      className="text-neutral-400 hover:text-neutral-700 text-[10px] font-medium cursor-pointer"
                    >
                      {t.teachers.editBtn}
                    </button>
                  )}
                </div>

                {isEditing ? (
                  <div className="flex gap-2">
                    <input
                      type="url"
                      value={tempZoom}
                      onChange={(e) => setTempZoom(e.target.value)}
                      placeholder="https://odak.zoom.us/j/..."
                      className="flex-1 p-1.5 text-xs border border-neutral-300 rounded bg-white"
                    />
                    <button
                      onClick={() => handleSaveZoom(teacher.id)}
                      className="px-2 py-1 bg-red-600 text-white font-bold rounded text-xs cursor-pointer"
                    >
                      {t.teachers.saveBtn}
                    </button>
                  </div>
                ) : (
                  <div className="flex items-center justify-between bg-white p-2 rounded-lg border border-neutral-200">
                    <span className="font-mono text-[11px] text-neutral-700 truncate mr-2">
                      {teacher.defaultZoomLink || t.teachers.linkMissing}
                    </span>
                    {teacher.defaultZoomLink && (
                      <button
                        onClick={() => handleCopy(teacher.defaultZoomLink!, teacher.id)}
                        className="flex items-center gap-1 text-[10px] font-bold text-red-600 hover:text-red-700 shrink-0 cursor-pointer"
                      >
                        {copiedId === teacher.id ? (
                          <span className="text-emerald-600 flex items-center gap-0.5">
                            <Check className="w-3 h-3" /> {t.common.copied}
                          </span>
                        ) : (
                          <>
                            <Copy className="w-3 h-3" /> {t.common.copy}
                          </>
                        )}
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>
          );
        })}

        {teachers.length === 0 && (
          <div className="col-span-full py-12 text-center text-neutral-400 text-xs bg-white rounded-xl border border-neutral-200 p-8 space-y-2">
            <p className="font-semibold text-neutral-700">Aucun enseignant enregistré</p>
            <p className="text-neutral-500 text-[11px]">
              Les professeurs et leurs liens Zoom apparaîtront ici lors de la configuration des classes ou de l’importation.
            </p>
          </div>
        )}
      </div>
    </div>
  );
};
