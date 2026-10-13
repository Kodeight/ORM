import React, { useState } from 'react';
import {
  Sliders,
  Globe,
  UserCheck,
  RotateCcw,
  Save,
  CheckCircle2,
  Lock,
  Download,
  Trash2,
  AlertTriangle,
} from 'lucide-react';
import { motion, useReducedMotion } from 'motion/react';
import { SchedulingRuleConfig } from '../../services/schedulingEngine';
import { useLanguage } from '../../i18n/LanguageContext';
import { AuthenticatedUser } from '../../server/auth';

interface SettingsViewProps {
  schedulingConfig: SchedulingRuleConfig;
  currentUser: AuthenticatedUser | null;
  onSaveSchedulingConfig: (config: SchedulingRuleConfig) => void;
  onLoadDevFixture: () => void;
  onClearAllData: () => void;
}

export const SettingsView: React.FC<SettingsViewProps> = ({
  schedulingConfig,
  currentUser,
  onSaveSchedulingConfig,
  onLoadDevFixture,
  onClearAllData,
}) => {
  const { language, setLanguage, t } = useLanguage();
  const shouldReduceMotion = useReducedMotion();

  const [config, setConfig] = useState<SchedulingRuleConfig>({ ...schedulingConfig });
  const [saveSuccess, setSaveSuccess] = useState(false);

  const handleSaveAll = (e: React.FormEvent) => {
    e.preventDefault();
    onSaveSchedulingConfig(config);
    setSaveSuccess(true);
    setTimeout(() => setSaveSuccess(false), 2500);
  };

  return (
    <motion.div
      initial={{ opacity: 0, y: shouldReduceMotion ? 0 : 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.3 }}
      className="space-y-6 max-w-5xl mx-auto"
    >
      {/* Title */}
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-base font-bold text-white">
            {t.settings.title}
          </h2>
          <p className="text-xs text-neutral-400">
            {t.settings.subtitle}
          </p>
        </div>

        {saveSuccess && (
          <span className="text-xs font-bold text-emerald-300 flex items-center gap-1.5 bg-emerald-500/15 px-3 py-1.5 rounded-lg border border-emerald-500/30">
            <CheckCircle2 className="w-4 h-4" />
            <span>Paramètres enregistrés</span>
          </span>
        )}
      </div>

      {/* SECTION 1: DEDICATED LANGUAGE PREFERENCE (RULE 5) */}
      <div className="bg-[#0B0B0D] rounded-xl border border-white/10 p-5 shadow-2xs space-y-4">
        <div className="flex items-center gap-2.5 pb-3 border-b border-white/10">
          <Globe className="w-4 h-4 text-red-600" />
          <div>
            <h3 className="text-sm font-bold text-white">
              {t.settings.langSectionTitle || 'Langue de l’interface'}
            </h3>
            <p className="text-xs text-neutral-400">
              {t.settings.langSectionDesc || 'Choisissez votre langue de travail pour l’ensemble de la plateforme.'}
            </p>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
          <button
            type="button"
            onClick={() => setLanguage('fr')}
            className={`p-3.5 rounded-xl border text-left transition cursor-pointer flex items-center justify-between ${
              language === 'fr'
                ? 'border-red-600 bg-red-500/15 ring-1 ring-red-600/30'
                : 'border-white/10 hover:border-white/25 bg-[#0B0B0D]'
            }`}
          >
            <div className="flex items-center gap-3">
              <div>
                <p className="text-xs font-bold text-white">
                  {t.settings.frenchLabel || 'Français (Par défaut)'}
                </p>
                <p className="text-[11px] text-neutral-400">
                  Français académique · Fuseau Europe/Paris
                </p>
              </div>
            </div>
            {language === 'fr' && (
              <span className="w-2.5 h-2.5 rounded-full bg-red-600 shrink-0" />
            )}
          </button>

          <button
            type="button"
            onClick={() => setLanguage('en')}
            className={`p-3.5 rounded-xl border text-left transition cursor-pointer flex items-center justify-between ${
              language === 'en'
                ? 'border-red-600 bg-red-500/15 ring-1 ring-red-600/30'
                : 'border-white/10 hover:border-white/25 bg-[#0B0B0D]'
            }`}
          >
            <div className="flex items-center gap-3">
              <div>
                <p className="text-xs font-bold text-white">
                  {t.settings.englishLabel || 'English (Anglais)'}
                </p>
                <p className="text-[11px] text-neutral-400">
                  International English workspace
                </p>
              </div>
            </div>
            {language === 'en' && (
              <span className="w-2.5 h-2.5 rounded-full bg-red-600 shrink-0" />
            )}
          </button>
        </div>
      </div>

      {/* SECTION 2: ADMINISTRATOR PROFILE & SECURITY (RULE 3 & 4) */}
      <div className="bg-[#0B0B0D] rounded-xl border border-white/10 p-5 shadow-2xs space-y-4">
        <div className="flex items-center gap-2.5 pb-3 border-b border-white/10">
          <UserCheck className="w-4 h-4 text-emerald-300" />
          <div>
            <h3 className="text-sm font-bold text-white">
              Profil Administrateur Authentifié
            </h3>
            <p className="text-xs text-neutral-400">
              Identité vérifiée par le serveur d’authentification ODAK
            </p>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 text-xs">
          <div className="p-3 bg-white/5 rounded-lg border border-white/10">
            <span className="text-neutral-400 text-[11px] block">Nom affiché</span>
            <span className="font-bold text-white mt-0.5 block text-sm">
              {currentUser?.name || 'ODAK Pedago'}
            </span>
          </div>

          <div className="p-3 bg-white/5 rounded-lg border border-white/10">
            <span className="text-neutral-400 text-[11px] block">Adresse e-mail</span>
            <span className="font-mono text-white mt-0.5 block text-xs truncate">
              {currentUser?.email || 'odak.pedago.assistance@gmail.com'}
            </span>
          </div>

          <div className="p-3 bg-white/5 rounded-lg border border-white/10">
            <span className="text-neutral-400 text-[11px] block">Rôle & Session</span>
            <div className="flex items-center gap-1.5 mt-0.5">
              <span className="font-bold text-emerald-300">
                {currentUser?.role || 'Administrateur'}
              </span>
              <span className="text-[10px] text-neutral-400 font-mono">(HttpOnly)</span>
            </div>
          </div>
        </div>
      </div>

      {/* SECTION 3: DEVELOPMENT FIXTURES & DATA CLEAR (RULE 2) */}
      <div className="bg-[#0B0B0D] rounded-xl border border-white/10 p-5 shadow-2xs space-y-3">
        <div className="flex items-center gap-2.5 pb-2 border-b border-white/10">
          <AlertTriangle className="w-4 h-4 text-amber-500" />
          <div>
            <h3 className="text-sm font-bold text-white">
              {t.settings.devSectionTitle || 'Outils de développement & Fixtures de test'}
            </h3>
            <p className="text-xs text-neutral-400">
              {t.settings.devSectionDesc || 'Ces outils permettent de tester le moteur de planification sans charger automatiquement de données en production.'}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3 pt-2">
          <button
            type="button"
            onClick={onLoadDevFixture}
            className="px-3.5 py-2 bg-white/10 border border-white/10 text-white hover:bg-white/15 rounded-lg text-xs font-bold transition cursor-pointer flex items-center gap-2"
          >
            <Download className="w-3.5 h-3.5 text-amber-400" />
            <span>{t.settings.loadFixtureBtn || 'Charger la fixture de test ODAK'}</span>
          </button>

          <button
            type="button"
            onClick={onClearAllData}
            className="px-3.5 py-2 bg-transparent hover:bg-red-500/10 text-red-300 border border-red-500/30 rounded-lg text-xs font-bold transition cursor-pointer flex items-center gap-2"
          >
            <Trash2 className="w-3.5 h-3.5 text-red-500" />
            <span>{t.settings.clearDataBtn || 'Vider toutes les données (Remise à zéro)'}</span>
          </button>
        </div>
      </div>

      {/* Form: Algorithm weights */}
      <form onSubmit={handleSaveAll} className="space-y-6">
        {/* SECTION 4: SCHEDULING RULES CONFIG */}
        <div className="bg-[#0B0B0D] rounded-xl border border-white/10 p-5 shadow-2xs space-y-4">
          <div className="flex items-center gap-2.5 pb-3 border-b border-white/10">
            <Sliders className="w-4 h-4 text-red-600" />
            <div>
              <h3 className="text-sm font-bold text-white">
                {t.settings.engineWeightsTitle}
              </h3>
              <p className="text-xs text-neutral-400">
                {t.settings.engineWeightsDesc}
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
            {/* Same teacher weight */}
            <div className="space-y-1.5 p-3 rounded-lg border border-white/10 bg-white/5">
              <div className="flex items-center justify-between">
                <label className="font-bold text-neutral-100">
                  {t.settings.weightSameTeacher}
                </label>
                <span className="font-mono font-bold text-red-300 tabular-nums">
                  {config.preferSameTeacherWeight} pts
                </span>
              </div>
              <input
                type="range"
                min="0"
                max="100"
                value={config.preferSameTeacherWeight}
                onChange={(e) =>
                  setConfig({ ...config, preferSameTeacherWeight: parseInt(e.target.value, 10) })
                }
                className="w-full accent-red-600 cursor-pointer"
              />
              <p className="text-[11px] text-neutral-400">
                {t.settings.weightSameTeacherDesc}
              </p>
            </div>

            {/* Usual time match */}
            <div className="space-y-1.5 p-3 rounded-lg border border-white/10 bg-white/5">
              <div className="flex items-center justify-between">
                <label className="font-bold text-neutral-100">
                  {t.settings.weightUsualTime}
                </label>
                <span className="font-mono font-bold text-red-300 tabular-nums">
                  {config.matchUsualTimeWeight} pts
                </span>
              </div>
              <input
                type="range"
                min="0"
                max="100"
                value={config.matchUsualTimeWeight}
                onChange={(e) =>
                  setConfig({ ...config, matchUsualTimeWeight: parseInt(e.target.value, 10) })
                }
                className="w-full accent-red-600 cursor-pointer"
              />
              <p className="text-[11px] text-neutral-400">
                {t.settings.weightUsualTimeDesc}
              </p>
            </div>

            {/* Proximity / Earliest date */}
            <div className="space-y-1.5 p-3 rounded-lg border border-white/10 bg-white/5">
              <div className="flex items-center justify-between">
                <label className="font-bold text-neutral-100">
                  {t.settings.weightEarliest}
                </label>
                <span className="font-mono font-bold text-red-300 tabular-nums">
                  {config.earliestDateWeight} pts
                </span>
              </div>
              <input
                type="range"
                min="0"
                max="50"
                value={config.earliestDateWeight}
                onChange={(e) =>
                  setConfig({ ...config, earliestDateWeight: parseInt(e.target.value, 10) })
                }
                className="w-full accent-red-600 cursor-pointer"
              />
              <p className="text-[11px] text-neutral-400">
                {t.settings.weightEarliestDesc}
              </p>
            </div>

            {/* Hard constraint toggle */}
            <div className="p-3 rounded-lg border border-white/10 bg-white/5 flex items-center justify-between">
              <div>
                <label className="font-bold text-neutral-100 block">
                  {t.settings.weightMandatoryTeacher}
                </label>
                <p className="text-[11px] text-neutral-400 mt-0.5">
                  {t.settings.weightMandatoryTeacherDesc}
                </p>
              </div>
              <input
                type="checkbox"
                checked={config.isTeacherMandatory}
                onChange={(e) =>
                  setConfig({ ...config, isTeacherMandatory: e.target.checked })
                }
                className="w-4 h-4 accent-red-600 rounded cursor-pointer"
              />
            </div>
          </div>
        </div>

        {/* Save Bar */}
        <div className="flex items-center justify-end gap-3 pt-2">
          <button
            type="submit"
            className="flex items-center gap-2 px-5 py-2.5 bg-red-600 hover:bg-red-500 text-white font-bold rounded-xl text-xs transition shadow-sm cursor-pointer"
          >
            <Save className="w-4 h-4" />
            <span>{t.settings.saveSettingsBtn}</span>
          </button>
        </div>
      </form>
    </motion.div>
  );
};
