import React, { useState } from 'react';
import { X, Plus, AlertTriangle } from 'lucide-react';
import type { MakeUpRequest, SchoolSession } from '../../types';
import { findLikelyDuplicate, validateManualRequest } from '../../services/planningManage';
import { getTodayInAlgiers } from '../../services/sessionService';
import { useLanguage } from '../../i18n/LanguageContext';

interface CreateRequestModalProps {
  requests: MakeUpRequest[];
  activeSession: SchoolSession | undefined;
  validSessionIds: string[];
  onClose: () => void;
  onCreate: (created: MakeUpRequest) => void;
}

const LEVELS = ['A1.1', 'A1.2', 'A2.1', 'A2.2', 'B1.1', 'B1.2', 'B2.1', 'B2.2'];

/**
 * Authorized manual creation of an INTERNAL operational record.
 * Never claims Google Forms origin: no Horodateur is set, the audit trail
 * records MANUAL_CREATE, and submissionDate is the creation date.
 */
export const CreateRequestModal: React.FC<CreateRequestModalProps> = ({
  requests,
  activeSession,
  validSessionIds,
  onClose,
  onCreate,
}) => {
  const { t } = useLanguage();
  const [studentName, setStudentName] = useState('');
  const [studentPhone, setStudentPhone] = useState('');
  const [level, setLevel] = useState('A1.2');
  const [groupId, setGroupId] = useState('');
  const [missedLessonTitle, setMissedLessonTitle] = useState('');
  const [missedDate, setMissedDate] = useState('');
  const [reason, setReason] = useState('');
  const [errors, setErrors] = useState<string[]>([]);
  const [duplicateId, setDuplicateId] = useState<string | null>(null);
  const [confirmDuplicate, setConfirmDuplicate] = useState(false);

  const inputClass =
    'w-full text-xs p-2.5 rounded-lg border border-white/10 bg-black/60 text-neutral-100 placeholder:text-neutral-500 focus:outline-none focus:ring-2 focus:ring-red-500/20 focus:border-red-500';
  const labelClass = 'block text-[11px] font-bold text-neutral-300 mb-1';

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const sessionId = activeSession ? activeSession.id : '';
    const errs = validateManualRequest(
      {
        studentName,
        studentPhone: studentPhone || undefined,
        level,
        missedLessonTitle,
        missedDate,
        reason: reason || undefined,
        groupId: groupId || undefined,
        schoolSessionId: sessionId,
      },
      validSessionIds
    );
    setErrors(errs);
    if (errs.length > 0) return;

    const dup = findLikelyDuplicate(requests, {
      studentName,
      level,
      missedDate,
      schoolSessionId: sessionId,
    });
    if (dup && !confirmDuplicate) {
      setDuplicateId(dup.id);
      return;
    }

    const stamp = Date.now().toString(36).toUpperCase();
    const shortCode = activeSession?.shortCode || 'SESS';
    const created: MakeUpRequest = {
      id: `REQ-${shortCode}-M${stamp}`,
      schoolSessionId: sessionId,
      studentId: `stu-man-${stamp}`,
      studentName: studentName.trim(),
      studentPhone: studentPhone.trim() || '—',
      level: level.trim().toUpperCase(),
      regularGroupId: groupId.trim(),
      regularSchedule: '',
      regularTeacherId: '',
      regularTeacherName: '',
      missedLessonNumber: 0,
      missedLessonTitle: missedLessonTitle.trim(),
      missedDate: missedDate.trim(),
      reason: reason.trim(),
      submissionDate: getTodayInAlgiers(),
      submittedAtRaw: '',
      status: 'NEW',
      priority: 'NORMAL',
      availabilityStatus: 'NOT_CHECKED',
      zoomStatus: 'MISSING',
      sourceStatus: 'untreated',
      auditLog: [
        {
          id: `aud-${Date.now()}`,
          timestamp: new Date().toLocaleString(),
          action: 'MANUAL_CREATE',
          performedBy: t.common.coordinator,
          details: t.requests.manualCreateAudit,
        },
      ],
    };
    onCreate(created);
    onClose();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 overflow-y-auto">
      <div className="bg-[#0B0B0D] border border-white/10 rounded-2xl w-full max-w-lg max-h-[90vh] overflow-y-auto shadow-2xl text-neutral-100">
        <div className="flex items-start justify-between p-5 pb-3 border-b border-white/10 sticky top-0 bg-[#0B0B0D] rounded-t-2xl">
          <div>
            <h3 className="text-base font-bold text-white">{t.requests.modalNewTitle}</h3>
            <p className="text-xs text-neutral-400 mt-0.5">
              {activeSession
                ? `${t.requests.createSession} : ${activeSession.shortCode}`
                : t.requests.createNoSession}
            </p>
          </div>
          <button
            onClick={onClose}
            aria-label={t.requests.createCancel}
            className="p-1.5 rounded-lg text-neutral-400 hover:text-white hover:bg-white/10 transition cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-5 space-y-3.5">
          <div>
            <label className={labelClass}>{t.requests.studentFullName}</label>
            <input
              value={studentName}
              onChange={(e) => setStudentName(e.target.value)}
              className={inputClass}
              autoComplete="off"
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className={labelClass}>{t.requests.studentPhone}</label>
              <input
                value={studentPhone}
                onChange={(e) => setStudentPhone(e.target.value)}
                className={inputClass}
                autoComplete="off"
              />
            </div>
            <div>
              <label className={labelClass}>{t.requests.createLevel}</label>
              <select value={level} onChange={(e) => setLevel(e.target.value)} className={`${inputClass} cursor-pointer`}>
                {LEVELS.map((l) => (
                  <option key={l} value={l}>{l}</option>
                ))}
              </select>
            </div>
          </div>

          <div>
            <label className={labelClass}>{t.requests.createGroup}</label>
            <input
              value={groupId}
              onChange={(e) => setGroupId(e.target.value)}
              className={inputClass}
              autoComplete="off"
            />
          </div>

          <div>
            <label className={labelClass}>{t.requests.missedCourseTitle} *</label>
            <input
              value={missedLessonTitle}
              onChange={(e) => setMissedLessonTitle(e.target.value)}
              className={inputClass}
              autoComplete="off"
            />
          </div>

          <div>
            <label className={labelClass}>{t.requests.createDate}</label>
            <input
              type="date"
              value={missedDate}
              onChange={(e) => setMissedDate(e.target.value)}
              className={`${inputClass} [color-scheme:dark] cursor-pointer`}
            />
          </div>

          <div>
            <label className={labelClass}>{t.requests.createReason}</label>
            <textarea
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              rows={2}
              className={inputClass}
            />
          </div>

          {errors.length > 0 && (
            <div className="rounded-lg bg-red-500/15 border border-red-500/30 px-3 py-2.5 text-xs text-red-200 space-y-1">
              {errors.map((code) => (
                <p key={code} className="font-semibold">
                  {(t.requests as Record<string, string>)[`createErr_${code}`] || code}
                </p>
              ))}
            </div>
          )}

          {duplicateId && (
            <div className="rounded-lg bg-amber-500/15 border border-amber-500/30 px-3 py-2.5 text-xs space-y-2">
              <p className="font-semibold text-amber-200 flex items-center gap-1.5">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                {t.requests.createDuplicate.replace('{id}', duplicateId)}
              </p>
              <label className="flex items-center gap-2 text-neutral-200 font-medium cursor-pointer">
                <input
                  type="checkbox"
                  checked={confirmDuplicate}
                  onChange={(e) => setConfirmDuplicate(e.target.checked)}
                  className="w-4 h-4 accent-red-600 cursor-pointer"
                />
                {t.requests.createConfirmDuplicate}
              </label>
            </div>
          )}

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-lg border border-white/10 text-neutral-300 hover:bg-white/5 text-xs font-bold transition cursor-pointer min-h-[40px]"
            >
              {t.requests.createCancel}
            </button>
            <button
              type="submit"
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-red-600 hover:bg-red-500 active:scale-95 text-white text-xs font-bold transition cursor-pointer min-h-[40px]"
            >
              <Plus className="w-4 h-4" />
              {t.requests.createRequestSubmit}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
