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
import { ApiClient } from '../../services/apiClient';
import { useLanguage } from '../../i18n/LanguageContext';
import { AuthenticatedUser } from '../../server/auth';

interface SettingsViewProps {
  schedulingConfig: SchedulingRuleConfig;
  currentUser: AuthenticatedUser | null;
  onSaveSchedulingConfig: (config: SchedulingRuleConfig) => void;
  onLoadDevFixture: () => void;
  onClearAllData: () => void;
  theme: 'dark' | 'light';
  onThemeChange: (theme: 'dark' | 'light') => void;
  onProfileUpdated: (user: AuthenticatedUser) => void;
}

export const SettingsView: React.FC<SettingsViewProps> = ({
  schedulingConfig,
  currentUser,
  onSaveSchedulingConfig,
  onLoadDevFixture,
  onClearAllData,
  theme,
  onThemeChange,
  onProfileUpdated,
}) => {
  const { language, setLanguage, t } = useLanguage();
  const shouldReduceMotion = useReducedMotion();

  const [config, setConfig] = useState<SchedulingRuleConfig>({ ...schedulingConfig });
  const [saveSuccess, setSaveSuccess] = useState(false);

  // Profile state
  const [profileName, setProfileName] = useState(currentUser?.name || '');
  const [profileAvatar, setProfileAvatar] = useState<string | null>(currentUser?.avatarUrl || null);
  const [profileBusy, setProfileBusy] = useState(false);
  const [profileMsg, setProfileMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  // Accounts state (admin only)
  const [users, setUsers] = useState<AuthenticatedUser[]>([]);
  const [usersLoaded, setUsersLoaded] = useState(false);
  const [usersError, setUsersError] = useState<string | null>(null);
  const [newEmail, setNewEmail] = useState('');
  const [newName, setNewName] = useState('');
  const [newUsername, setNewUsername] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [newRole, setNewRole] = useState('Coordinateur');
  const [createBusy, setCreateBusy] = useState(false);
  const [createMsg, setCreateMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const isAdmin = currentUser?.role === 'Administrateur';

  const loadUsers = async () => {
    setUsersError(null);
    try {
      setUsers(await ApiClient.listUsers());
      setUsersLoaded(true);
    } catch (err: any) {
      setUsersError(err?.code || 'USERS_LOAD_FAILED');
    }
  };

  const handleAvatarFile = (file: File | undefined) => {
    if (!file) return;
    if (!/^image\/(png|jpe?g|webp)$/.test(file.type)) {
      setProfileMsg({ kind: 'err', text: t.settings.avatarTypeError });
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const url = String(reader.result || '');
      if (url.length > 131072) {
        setProfileMsg({ kind: 'err', text: t.settings.avatarSizeError });
        return;
      }
      setProfileAvatar(url);
      setProfileMsg(null);
    };
    reader.readAsDataURL(file);
  };

  const handleSaveProfile = async () => {
    setProfileBusy(true);
    setProfileMsg(null);
    try {
      const res = await ApiClient.updateProfile({ name: profileName.trim(), avatarDataUrl: profileAvatar || undefined });
      onProfileUpdated(res.user);
      setProfileMsg({ kind: 'ok', text: t.settings.profileSaved });
    } catch (err: any) {
      setProfileMsg({ kind: 'err', text: String(err?.serverMessage || err?.code || t.settings.profileSaveError) });
    } finally {
      setProfileBusy(false);
    }
  };

  const handleCreateUser = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreateBusy(true);
    setCreateMsg(null);
    try {
      const res = await ApiClient.createUser({
        email: newEmail.trim(),
        name: newName.trim(),
        password: newPassword,
        username: newUsername.trim() || undefined,
        role: newRole.trim() || undefined,
      });
      setCreateMsg({ kind: 'ok', text: res.message || t.settings.accountCreated });
      setNewEmail('');
      setNewName('');
      setNewUsername('');
      setNewPassword('');
      await loadUsers();
    } catch (err: any) {
      setCreateMsg({ kind: 'err', text: String(err?.serverMessage || err?.code || t.settings.accountCreateError) });
    } finally {
      setCreateBusy(false);
    }
  };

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

      {/* APPEARANCE (Settings-only theme switch; dark default approved) */}
      <div className="bg-[#0B0B0D] rounded-xl border border-white/10 p-5 shadow-2xs space-y-4">
        <div className="flex items-center gap-2.5 pb-3 border-b border-white/10">
          <Sliders className="w-4 h-4 text-amber-400" />
          <div>
            <h3 className="text-sm font-bold text-white">
              {t.settings.appearanceTitle}
            </h3>
            <p className="text-xs text-neutral-400">
              {t.settings.appearanceDesc}
            </p>
          </div>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {(['dark', 'light'] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              onClick={() => onThemeChange(mode)}
              aria-pressed={theme === mode}
              className={`p-3.5 rounded-xl border text-left transition cursor-pointer flex items-center justify-between min-h-[54px] ${
                theme === mode
                  ? 'border-red-600 bg-red-500/10 ring-1 ring-red-600/30'
                  : 'border-white/10 hover:border-white/25 bg-white/5'
              }`}
            >
              <div>
                <p className="text-xs font-bold text-white">
                  {mode === 'dark' ? t.settings.themeDark : t.settings.themeLight}
                </p>
                <p className="text-[11px] text-neutral-400">
                  {mode === 'dark' ? t.settings.themeDarkDesc : t.settings.themeLightDesc}
                </p>
              </div>
              {theme === mode && (
                <span className="w-2.5 h-2.5 rounded-full bg-red-600 shrink-0" />
              )}
            </button>
          ))}
        </div>
      </div>

      {/* PROFILE (self only, persisted server-side) */}
      <div className="bg-[#0B0B0D] rounded-xl border border-white/10 p-5 shadow-2xs space-y-4">
        <div className="flex items-center gap-2.5 pb-3 border-b border-white/10">
          <UserCheck className="w-4 h-4 text-emerald-400" />
          <div>
            <h3 className="text-sm font-bold text-white">
              {t.settings.profileTitle}
            </h3>
            <p className="text-xs text-neutral-400">
              {t.settings.profileDesc}
            </p>
          </div>
        </div>
        <div className="flex flex-col sm:flex-row items-start gap-4">
          <div className="flex flex-col items-center gap-2 shrink-0">
            {profileAvatar ? (
              <img src={profileAvatar} alt="" className="w-16 h-16 rounded-full object-cover border border-white/10" />
            ) : (
              <div className="w-16 h-16 rounded-full bg-white/10 border border-white/10 flex items-center justify-center text-lg font-bold text-amber-300">
                {(currentUser?.name || 'O').trim().charAt(0).toUpperCase()}
              </div>
            )}
            <label className="px-3 py-1.5 rounded-lg border border-white/10 bg-white/5 hover:bg-white/10 text-[11px] font-bold text-neutral-200 transition cursor-pointer">
              {t.settings.avatarChange}
              <input
                type="file"
                accept="image/png,image/jpeg,image/webp"
                className="hidden"
                onChange={(e) => handleAvatarFile(e.target.files?.[0])}
              />
            </label>
            {profileAvatar && (
              <button
                type="button"
                onClick={() => setProfileAvatar(null)}
                className="text-[11px] font-bold text-neutral-400 hover:text-white transition cursor-pointer"
              >
                {t.settings.avatarRemove}
              </button>
            )}
          </div>
          <div className="flex-1 w-full space-y-3">
            <div>
              <label className="block text-[11px] font-bold text-neutral-300 mb-1">
                {t.settings.profileName}
              </label>
              <input
                value={profileName}
                onChange={(e) => setProfileName(e.target.value)}
                maxLength={80}
                className="w-full text-xs p-2.5 rounded-lg border border-white/10 bg-black/60 text-neutral-100 placeholder:text-neutral-500 focus:outline-none focus:ring-2 focus:ring-red-500/20"
              />
            </div>
            {profileMsg && (
              <p className={`text-xs font-semibold ${profileMsg.kind === 'ok' ? 'text-emerald-300' : 'text-red-300'}`}>
                {profileMsg.text}
              </p>
            )}
            <button
              type="button"
              onClick={handleSaveProfile}
              disabled={profileBusy}
              className="px-4 py-2 rounded-lg bg-red-600 hover:bg-red-500 disabled:opacity-50 text-white text-xs font-bold transition cursor-pointer min-h-[40px]"
            >
              {profileBusy ? t.settings.profileSaving : t.settings.profileSave}
            </button>
          </div>
        </div>
      </div>

      {/* ACCOUNTS (admin only) */}
      {isAdmin && (
        <div className="bg-[#0B0B0D] rounded-xl border border-white/10 p-5 shadow-2xs space-y-4">
          <div className="flex items-center gap-2.5 pb-3 border-b border-white/10">
            <Lock className="w-4 h-4 text-red-400" />
            <div>
              <h3 className="text-sm font-bold text-white">
                {t.settings.accountsTitle}
              </h3>
              <p className="text-xs text-neutral-400">
                {t.settings.accountsDesc}
              </p>
            </div>
          </div>
          {!usersLoaded ? (
            <button
              type="button"
              onClick={loadUsers}
              className="px-4 py-2 rounded-lg border border-white/10 bg-white/5 hover:bg-white/10 text-xs font-bold text-neutral-100 transition cursor-pointer min-h-[40px]"
            >
              {t.settings.accountsLoad}
            </button>
          ) : (
            <div className="space-y-1.5">
              {users.map((u) => (
                <div key={u.id} className="flex items-center gap-3 p-2.5 rounded-lg bg-white/5 border border-white/10 text-xs">
                  {u.avatarUrl ? (
                    <img src={u.avatarUrl} alt="" className="w-8 h-8 rounded-full object-cover border border-white/10 shrink-0" />
                  ) : (
                    <div className="w-8 h-8 rounded-full bg-white/10 border border-white/10 flex items-center justify-center text-xs font-bold text-amber-300 shrink-0">
                      {(u.name || '?').trim().charAt(0).toUpperCase()}
                    </div>
                  )}
                  <div className="min-w-0 flex-1">
                    <p className="font-bold text-white truncate">{u.name}</p>
                    <p className="text-[11px] text-neutral-400 truncate font-mono">{u.email} · {u.role}</p>
                  </div>
                </div>
              ))}
              {users.length === 0 && (
                <p className="text-xs text-neutral-400">{t.settings.accountsEmpty}</p>
              )}
            </div>
          )}
          {usersError && (
            <p className="text-xs font-semibold text-red-300">{usersError}</p>
          )}
          <form onSubmit={handleCreateUser} className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
            <div>
              <label className="block text-[11px] font-bold text-neutral-300 mb-1">{t.settings.accountName}</label>
              <input value={newName} onChange={(e) => setNewName(e.target.value)} maxLength={80} className="w-full text-xs p-2.5 rounded-lg border border-white/10 bg-black/60 text-neutral-100 focus:outline-none focus:ring-2 focus:ring-red-500/20" />
            </div>
            <div>
              <label className="block text-[11px] font-bold text-neutral-300 mb-1">{t.settings.accountEmail}</label>
              <input value={newEmail} onChange={(e) => setNewEmail(e.target.value)} type="email" autoComplete="off" className="w-full text-xs p-2.5 rounded-lg border border-white/10 bg-black/60 text-neutral-100 focus:outline-none focus:ring-2 focus:ring-red-500/20" />
            </div>
            <div>
              <label className="block text-[11px] font-bold text-neutral-300 mb-1">{t.settings.accountUsername}</label>
              <input value={newUsername} onChange={(e) => setNewUsername(e.target.value)} autoComplete="off" className="w-full text-xs p-2.5 rounded-lg border border-white/10 bg-black/60 text-neutral-100 focus:outline-none focus:ring-2 focus:ring-red-500/20" />
            </div>
            <div>
              <label className="block text-[11px] font-bold text-neutral-300 mb-1">{t.settings.accountRole}</label>
              <select value={newRole} onChange={(e) => setNewRole(e.target.value)} className="w-full text-xs p-2.5 rounded-lg border border-white/10 bg-black/60 text-neutral-100 focus:outline-none focus:ring-2 focus:ring-red-500/20 cursor-pointer">
                <option value="Coordinateur">Coordinateur</option>
                <option value="Administrateur">Administrateur</option>
              </select>
            </div>
            <div className="sm:col-span-2">
              <label className="block text-[11px] font-bold text-neutral-300 mb-1">{t.settings.accountPassword}</label>
              <input value={newPassword} onChange={(e) => setNewPassword(e.target.value)} type="password" autoComplete="new-password" minLength={8} className="w-full text-xs p-2.5 rounded-lg border border-white/10 bg-black/60 text-neutral-100 focus:outline-none focus:ring-2 focus:ring-red-500/20" />
            </div>
            {createMsg && (
              <p className={`sm:col-span-2 text-xs font-semibold ${createMsg.kind === 'ok' ? 'text-emerald-300' : 'text-red-300'}`}>
                {createMsg.text}
              </p>
            )}
            <div className="sm:col-span-2">
              <button
                type="submit"
                disabled={createBusy}
                className="px-4 py-2 rounded-lg bg-red-600 hover:bg-red-500 disabled:opacity-50 text-white text-xs font-bold transition cursor-pointer min-h-[40px]"
              >
                {createBusy ? t.settings.accountCreating : t.settings.accountCreate}
              </button>
            </div>
          </form>
        </div>
      )}
      {/* SECTION: DEVELOPMENT FIXTURES & DATA CLEAR */}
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
