import React from 'react';
import {
  GraduationCap,
  Mail,
  Calendar,
  Layers,
  AlertTriangle,
} from 'lucide-react';
import type { ResolvedTeacher } from '../../services/planningManage';
import { useLanguage } from '../../i18n/LanguageContext';
import { PageContainer, PageSection } from '../layout/PageMotion';

interface TeachersViewProps {
  teachers: ResolvedTeacher[];
  /** Non-auth load failure: shown as an error, never as a fake empty list. */
  loadError?: string | null;
  onUpdateTeacherZoom?: (teacherId: string, zoomLink: string) => void;
}

export const TeachersView: React.FC<TeachersViewProps> = ({ teachers, loadError }) => {
  const { t } = useLanguage();

  return (
    <PageContainer className="space-y-5 max-w-7xl mx-auto">
      {/* Header */}
      <PageSection className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 bg-white p-5 rounded-2xl border border-neutral-200 shadow-2xs">
        <div>
          <h2 className="text-base font-bold text-neutral-900">
            {t.teachers.title}
          </h2>
          <p className="text-xs text-neutral-500 mt-0.5">
            Corps professoral, affectations pédagogiques et sessions actives
          </p>
        </div>
        <span className="text-xs font-mono tabular-nums text-neutral-500 bg-neutral-100 px-2.5 py-1 rounded-lg">
          {teachers.length} enseignant{teachers.length > 1 ? 's' : ''}
        </span>
      </PageSection>

      {/* Load failure is an error, never an empty success */}
      {loadError && (
        <PageSection className="flex items-start gap-2.5 bg-red-50 border border-red-200 rounded-2xl p-4 text-xs">
          <AlertTriangle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
          <div>
            <p className="font-bold text-red-800">Échec du chargement des enseignants</p>
            <p className="text-red-700 mt-0.5">{loadError}</p>
          </div>
        </PageSection>
      )}

      {/* Grid of Teacher Cards */}
      <PageSection className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
        {teachers.map((teacher) => (
          <div
            key={teacher.id}
            className="bg-white rounded-2xl border border-neutral-200 p-5 space-y-4 hover:border-neutral-300 transition shadow-2xs text-xs flex flex-col justify-between"
          >
            <div className="space-y-3">
              <div className="flex items-start justify-between">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-full bg-red-50 border border-red-200 flex items-center justify-center text-red-600 font-bold text-sm shrink-0">
                    {teacher.fullName.charAt(0)}
                  </div>
                  <div className="min-w-0">
                    <h3 className="font-bold text-sm text-neutral-900 truncate">{teacher.fullName}</h3>
                    <div className="flex items-center gap-1.5 mt-0.5">
                      {teacher.fromPlanning && (
                        <span className="text-[10px] font-bold px-1.5 py-px rounded bg-amber-100 text-amber-800" title="Nom issu de l'emploi du temps importé — aucun dossier enseignant enregistré">
                          Planning
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5 text-neutral-500 text-[11px] font-mono mt-0.5">
                      <Mail className="w-3 h-3 text-neutral-400" />
                      <span className="truncate">{teacher.email || 'E-mail non renseigné'}</span>
                    </div>
                  </div>
                </div>
              </div>

              {/* Levels Taught */}
              <div className="pt-2 border-t border-neutral-100 space-y-1.5">
                <span className="text-[11px] font-semibold text-neutral-500 uppercase tracking-wider block">
                  Niveaux enseignés
                </span>
                <div className="flex flex-wrap gap-1">
                  {teacher.levels.map((lvl) => (
                    <span
                      key={lvl}
                      className="px-2 py-0.5 rounded-md text-[10px] font-mono font-bold bg-neutral-100 text-neutral-800"
                    >
                      {lvl}
                    </span>
                  ))}
                </div>
              </div>

              {/* Active Sessions */}
              {teacher.activeSessions && teacher.activeSessions.length > 0 && (
                <div className="pt-2 border-t border-neutral-100 space-y-1">
                  <span className="text-[11px] font-semibold text-neutral-500 uppercase tracking-wider block">
                    Sessions affectées
                  </span>
                  <div className="flex items-center gap-1.5 text-neutral-700 text-[11px]">
                    <Calendar className="w-3.5 h-3.5 text-neutral-400" />
                    <span>{teacher.activeSessions.length} session{teacher.activeSessions.length > 1 ? 's' : ''} active{teacher.activeSessions.length > 1 ? 's' : ''}</span>
                  </div>
                </div>
              )}
            </div>
          </div>
        ))}

        {teachers.length === 0 && (
          <div className="col-span-full py-16 text-center text-neutral-400 text-xs bg-white rounded-2xl border border-neutral-200 p-8 space-y-2">
            <GraduationCap className="w-10 h-10 text-neutral-300 mx-auto mb-2" />
            <p className="font-semibold text-neutral-800">Aucun enseignant enregistré</p>
            <p className="text-neutral-500 text-xs max-w-sm mx-auto">
              Les professeurs et leurs affectations de cours apparaîtront automatiquement lors de l'importation de l'emploi du temps.
            </p>
          </div>
        )}
      </PageSection>
    </PageContainer>
  );
};
