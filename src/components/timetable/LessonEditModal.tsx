import React, { useState, useEffect } from 'react';
import { AlertTriangle, CheckCircle2, RefreshCw, X } from 'lucide-react';
import { TimetableSlot } from '../../types';
import { validateLessonPatch, type LessonPatch } from '../../services/planningManage';
import { AIClient } from '../../services/aiClient';
import { useModalScrollLock } from '../../hooks/useModalScrollLock';

interface LessonEditModalProps {
  lesson: TimetableSlot;
  onClose: () => void;
  /** Called with the authoritative server-saved lesson. */
  onSaved: (updated: TimetableSlot) => void;
  /** Reload authoritative state (used after a stale-conflict). */
  onReloadRequest?: () => void;
}

/**
 * Lesson editor: prepopulated, validated, duplicate-submit guarded.
 * Only date/times/teacher/title/category are editable — identity, session,
 * level, and group assignment are immutable for planning integrity.
 */
export const LessonEditModal: React.FC<LessonEditModalProps> = ({
  lesson,
  onClose,
  onSaved,
  onReloadRequest,
}) => {
  const [date, setDate] = useState(lesson.date || '');
  const [startTime, setStartTime] = useState(lesson.startTime || '');
  const [endTime, setEndTime] = useState(lesson.endTime || '');
  const [teacherName, setTeacherName] = useState(lesson.teacherName || '');
  const [lessonTitle, setLessonTitle] = useState(lesson.lessonTitle || '');
  const [category, setCategory] = useState(lesson.category || 'Lesson');
  const [errors, setErrors] = useState<string[]>([]);
  const [serverError, setServerError] = useState<string | null>(null);
  const [staleConflict, setStaleConflict] = useState(false);
  const [isSaving, setIsSaving] = useState(false);

  const lastHistory = (lesson.history || [])[0];

  useModalScrollLock(true);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSaving) return;

    const patch: LessonPatch = {};
    if (date !== (lesson.date || '')) patch.date = date;
    if (startTime !== (lesson.startTime || '')) patch.startTime = startTime;
    if (endTime !== (lesson.endTime || '')) patch.endTime = endTime;
    if (teacherName.trim() !== (lesson.teacherName || '')) patch.teacherName = teacherName;
    if (lessonTitle.trim() !== (lesson.lessonTitle || '')) patch.lessonTitle = lessonTitle;
    if (category.trim() !== (lesson.category || 'Lesson')) patch.category = category;

    // Client-side validation mirrors the server contract.
    const { errors: localErrors } = validateLessonPatch(patch);
    setErrors(localErrors);
    setServerError(null);
    if (localErrors.length > 0) return;

    setIsSaving(true);
    try {
      const res = await AIClient.updateLesson(
        lesson.id,
        lesson.schoolSessionId,
        patch as Record<string, string>,
        lesson.updatedAt
      );
      onSaved(res.lesson);
      onClose();
    } catch (err: any) {
      if (err.message === 'UNAUTHORIZED') {
        setServerError('Session expirée. Reconnectez-vous puis réessayez.');
      } else if (err.message === 'STALE_CONFLICT') {
        // Another change landed first: never overwrite it silently.
        setStaleConflict(true);
        setServerError(
          'Cette leçon a été modifiée entre-temps (par vous ou un import). Rechargez ses valeurs actuelles.'
        );
      } else {
        setServerError(err.serverMessage || 'Échec de l’enregistrement. Aucune modification validée.');
      }
    } finally {
      setIsSaving(false);
    }
  };

  const inputClass =
    'w-full p-2 bg-black/60 border border-white/10 text-neutral-100 rounded-lg text-xs [color-scheme:dark] focus:outline-none focus:ring-1 focus:ring-red-500 disabled:opacity-60 placeholder:text-neutral-400';

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-6 pt-[max(1rem,env(safe-area-inset-top))] pb-0 sm:pb-6 overflow-hidden" role="dialog" aria-modal="true">
      <div className="fixed inset-0 odak-modal-overlay" onClick={onClose} />
      <div className="odak-modal-scroll relative w-full max-w-lg max-h-[calc(100dvh-3.5rem)] sm:max-h-[82vh] overflow-y-auto bg-[#0B0B0D] border-t sm:border border-white/10 rounded-t-2xl sm:rounded-2xl rounded-b-none sm:rounded-b-2xl shadow-2xl p-5 pb-[max(1.75rem,calc(env(safe-area-inset-bottom)+1rem))] sm:p-6 text-white">
        <div className="flex items-center justify-between pb-3 border-b border-white/10">
          <div className="min-w-0">
            <h3 className="text-sm font-bold text-white">Modifier la séance</h3>
            <p className="text-[11px] text-neutral-400 truncate">
              {lesson.groupName} · {lesson.level}
            </p>
          </div>
          <button
            onClick={onClose}
            disabled={isSaving}
            className="text-neutral-400 hover:text-white p-1 rounded-lg disabled:opacity-50"
            aria-label="Fermer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="mt-4 space-y-3 text-xs">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            <div>
              <label className="block font-semibold text-neutral-300 mb-1">Date *</label>
              <input type="date" value={date} onChange={(e) => setDate(e.target.value)} className={inputClass} disabled={isSaving} />
            </div>
            <div>
              <label className="block font-semibold text-neutral-300 mb-1">Début *</label>
              <input type="time" value={startTime} onChange={(e) => setStartTime(e.target.value)} className={inputClass} disabled={isSaving} />
            </div>
            <div>
              <label className="block font-semibold text-neutral-300 mb-1">Fin *</label>
              <input type="time" value={endTime} onChange={(e) => setEndTime(e.target.value)} className={inputClass} disabled={isSaving} />
            </div>
          </div>

          <div>
            <label className="block font-semibold text-neutral-300 mb-1">Enseignant *</label>
            <input
              type="text"
              value={teacherName}
              onChange={(e) => setTeacherName(e.target.value)}
              className={inputClass}
              disabled={isSaving}
            />
          </div>

          <div>
            <label className="block font-semibold text-neutral-300 mb-1">Intitulé *</label>
            <input
              type="text"
              value={lessonTitle}
              onChange={(e) => setLessonTitle(e.target.value)}
              className={inputClass}
              disabled={isSaving}
            />
          </div>

          <div>
            <label className="block font-semibold text-neutral-300 mb-1">Catégorie</label>
            <input
              type="text"
              value={category}
              onChange={(e) => setCategory(e.target.value)}
              placeholder="Lesson, Revision, Final Test…"
              className={inputClass}
              disabled={isSaving}
            />
          </div>

          <p className="text-[11px] text-neutral-400 leading-relaxed">
            Identifiant, session, niveau et groupe ne sont pas modifiables. La fin est recalculée
            automatiquement si vous changez le début sans préciser la fin.
          </p>

          {lastHistory && (
            <p className="text-[11px] text-neutral-400 leading-relaxed bg-white/5 border border-white/10 rounded-lg px-2.5 py-2">
              Dernière modification : {lastHistory.timestamp} par {lastHistory.performedBy} — {lastHistory.details}
            </p>
          )}

          {errors.length > 0 && (
            <div className="p-3 bg-red-500/15 border border-red-500/30 rounded-xl space-y-0.5">
              {errors.map((msg, i) => (
                <p key={i} className="text-[11px] font-semibold text-red-300 flex items-start gap-1.5">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-px" /> {msg}
                </p>
              ))}
            </div>
          )}

          {serverError && (
            <p className="text-[11px] font-semibold text-red-300 bg-red-500/15 border border-red-500/30 rounded-lg px-2.5 py-2">
              {serverError}
            </p>
          )}

          <div className="pt-2 border-t border-white/10 flex items-center justify-end gap-2 sticky bottom-0 bg-[#0B0B0D] pb-1">
            {staleConflict && onReloadRequest && (
              <button
                type="button"
                onClick={onReloadRequest}
                className="flex items-center gap-1.5 px-3.5 py-2 border border-white/10 rounded-lg text-neutral-100 hover:bg-white/5 font-bold text-xs cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>Recharger</span>
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              disabled={isSaving}
              className="px-4 py-2 border border-white/10 rounded-lg text-neutral-400 hover:bg-white/5 cursor-pointer disabled:opacity-50"
            >
              Annuler
            </button>
            <button
              type="submit"
              disabled={isSaving}
              className="flex items-center gap-1.5 px-4 py-2 bg-red-600 text-white font-bold rounded-lg hover:bg-red-700 cursor-pointer disabled:opacity-50 shadow-xs"
            >
              {isSaving ? (
                <RefreshCw className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <CheckCircle2 className="w-3.5 h-3.5" />
              )}
              <span>{isSaving ? 'Enregistrement…' : 'Enregistrer'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
