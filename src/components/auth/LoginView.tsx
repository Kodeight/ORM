import React, { useState, useEffect } from 'react';
import {
  Lock,
  Mail,
  Eye,
  EyeOff,
  ShieldCheck,
  ArrowRight,
  AlertCircle,
  KeyRound,
  CheckCircle2,
} from 'lucide-react';
import { motion, useReducedMotion } from 'motion/react';
import { ApiClient, AuthStatusResponse, getLocalizedAuthErrorMessage } from '../../services/apiClient';
import { useLanguage } from '../../i18n/LanguageContext';
import { Logo } from '../layout/Logo';

export interface AuthenticatedUser {
  name: string;
  email: string;
  role: string;
}

interface LoginViewProps {
  onLoginSuccess: (user: AuthenticatedUser) => void;
  initialReason?: 'SESSION_EXPIRED' | null;
  isReauthOverlay?: boolean;
  onSwitchAccount?: () => void;
}

export const LoginView: React.FC<LoginViewProps> = ({
  onLoginSuccess,
  initialReason = null,
  isReauthOverlay = false,
  onSwitchAccount,
}) => {
  const { t } = useLanguage();
  const shouldReduceMotion = useReducedMotion();

  // Status check state
  const [authStatus, setAuthStatus] = useState<AuthStatusResponse | null>(null);
  const [isCheckingStatus, setIsCheckingStatus] = useState(true);
  const [showSetupForm, setShowSetupForm] = useState(false);

  // Login form state (empty by default, secure)
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(() =>
    initialReason === 'SESSION_EXPIRED' ? t.auth.sessionExpired : null
  );

  // Provisioning form state
  const [setupName, setSetupName] = useState('ODAK Pedago');
  const [setupEmail, setSetupEmail] = useState('odak.pedago.assistance@gmail.com');
  const [setupPassword, setSetupPassword] = useState('');
  const [setupConfirm, setSetupConfirm] = useState('');
  const [showSetupPassword, setShowSetupPassword] = useState(false);
  const [isProvisioning, setIsProvisioning] = useState(false);
  const [setupSuccessMessage, setSetupSuccessMessage] = useState<string | null>(null);

  const getLocalizedErrorMessage = (errorCode: unknown): string =>
    getLocalizedAuthErrorMessage(errorCode, t.auth);

  useEffect(() => {
    if (initialReason === 'SESSION_EXPIRED') {
      setErrorMessage(t.auth.sessionExpired);
    }
  }, [initialReason, t.auth.sessionExpired]);

  const fetchStatus = async () => {
    try {
      setIsCheckingStatus(true);
      const status = await ApiClient.getAuthStatus();
      setAuthStatus(status);
      if (status.adminEmail) {
        setSetupEmail(status.adminEmail);
      }
      if (status.adminName) {
        setSetupName(status.adminName);
      }
      const needsAccountCreation = Boolean(
        !isReauthOverlay && status.setupRequired && status.dbConfigured !== false
      );
      setShowSetupForm(needsAccountCreation);
      if (status.dbConfigured === false && initialReason !== 'SESSION_EXPIRED') {
        setErrorMessage(
          status.message ||
            'La base de données n’est pas configurée dans cet environnement. Impossible de vérifier votre compte.'
        );
      }
    } catch (err: any) {
      if (initialReason !== 'SESSION_EXPIRED') {
        setErrorMessage(
          err?.serverMessage || getLocalizedErrorMessage(err?.code || err?.message)
        );
      }
    } finally {
      setIsCheckingStatus(false);
    }
  };

  useEffect(() => {
    fetchStatus();
  }, []);

  const handleLoginSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMessage(null);

    const trimmedEmail = email.trim();
    if (!trimmedEmail || !password) {
      setErrorMessage(t.auth.missingFields);
      return;
    }

    try {
      setIsLoading(true);
      const res = await ApiClient.login(trimmedEmail, password);
      if (res.success && res.user) {
        onLoginSuccess(res.user);
      } else {
        setErrorMessage(t.auth.invalidCredentials);
      }
    } catch (err: any) {
      const code = err?.code || err?.message;
      setErrorMessage(err?.serverMessage || getLocalizedErrorMessage(code));
    } finally {
      setIsLoading(false);
    }
  };

  const handleProvisionSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMessage(null);

    const trimmedEmail = setupEmail.trim() || authStatus?.adminEmail || 'odak.pedago.assistance@gmail.com';
    const trimmedName = setupName.trim() || authStatus?.adminName || 'ODAK Pedago';

    if (setupPassword.length < 8) {
      setErrorMessage(t.auth.passwordLength);
      return;
    }

    if (setupPassword !== setupConfirm) {
      setErrorMessage(t.auth.passwordsDoNotMatch);
      return;
    }

    try {
      setIsProvisioning(true);
      const res = await ApiClient.provisionAdmin(
        setupPassword,
        trimmedEmail,
        trimmedName
      );
      setSetupSuccessMessage(res.message);
      // Auto-login or refresh status
      setTimeout(async () => {
        try {
          const loginRes = await ApiClient.login(
            trimmedEmail || 'admin',
            setupPassword
          );
          if (loginRes.success && loginRes.user) {
            onLoginSuccess(loginRes.user);
          } else {
            await fetchStatus();
          }
        } catch {
          await fetchStatus();
        }
      }, 500);
    } catch (err: any) {
      setErrorMessage(err?.serverMessage || getLocalizedErrorMessage(err?.code || err?.message));
    } finally {
      setIsProvisioning(false);
    }
  };

  const animVariants = {
    hidden: { opacity: 0, y: shouldReduceMotion ? 0 : 16 },
    visible: { opacity: 1, y: 0, transition: { duration: 0.35, ease: 'easeOut' as const } },
  };

  return (
    <div
      className={
        isReauthOverlay
          ? 'fixed inset-0 z-50 bg-black/80 backdrop-blur-md text-neutral-100 flex flex-col justify-center items-center p-4 sm:p-6 overflow-y-auto select-none'
          : 'min-h-lvh bg-[#08080A] text-neutral-100 flex flex-col justify-center items-center p-4 sm:p-6 relative overflow-x-clip select-none'
      }
      role={isReauthOverlay ? 'dialog' : undefined}
      aria-modal={isReauthOverlay ? true : undefined}
    >
      {/* Refined subtle German ambient accents */}
      {!isReauthOverlay && (
        <>
          <div className="absolute top-0 left-0 right-0 h-1 bg-gradient-to-r from-neutral-900 via-red-600 to-amber-500/80" />
          <div className="hidden sm:block absolute -top-32 -left-32 w-80 h-80 bg-red-600/5 rounded-full blur-3xl pointer-events-none" />
          {/* Gold ambient glow: desktop-only. On the installed iPhone PWA it
              bled into the bottom safe area as an unwanted gold band. */}
          <div className="hidden sm:block absolute -bottom-32 -right-32 w-80 h-80 bg-amber-400/5 rounded-full blur-3xl pointer-events-none" />
        </>
      )}

      <motion.div
        initial={false}
        animate="visible"
        variants={animVariants}
        className="w-full max-w-md bg-[#0B0B0D] border border-white/10 rounded-2xl p-6 sm:p-8 shadow-2xl relative z-10"
      >
        {/* Brand Header — shared logo treatment */}
        <div className="flex flex-col items-center text-center mb-6">
          <div className="relative mb-3">
            <Logo
              className="h-14 w-auto sm:h-16"
              wrapClassName="rounded-2xl"
            />
          </div>
          <p className="text-xs text-neutral-400 font-medium">
            ODAK Rattrapage Manager · ORM
          </p>
        </div>

        {/* Loading status indicator */}
        {isCheckingStatus ? (
          <div className="py-8 flex flex-col items-center justify-center space-y-3">
            <div className="w-6 h-6 border-2 border-white/20 border-t-red-600 rounded-full animate-spin" />
            <p className="text-xs text-neutral-400">Vérification de la sécurité du serveur...</p>
          </div>
        ) : showSetupForm && authStatus?.setupRequired && authStatus?.dbConfigured !== false ? (
          /* PROVISIONING / SETUP REQUIRED VIEW (force-shown until an account exists in the DB) */
          <div className="space-y-4">
            <div className="p-3.5 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-200 flex items-start gap-2.5">
              <KeyRound className="w-5 h-5 text-amber-400 shrink-0 mt-0.5" />
              <div className="text-xs space-y-1">
                <span className="font-bold text-amber-300">
                  {t.auth.setupTitle || 'Initialisation Requise'}
                </span>
                <p className="text-neutral-300 text-[11px] leading-relaxed">
                  {t.auth.setupDesc ||
                    'Définissez votre compte administrateur pour sécuriser la plateforme ORM (identifiant « admin » activé automatiquement) :'}
                </p>
              </div>
            </div>

            {errorMessage && (
              <div className="p-3 rounded-lg bg-red-500/15 border border-red-500/30 text-red-200 text-xs flex items-center gap-2">
                <AlertCircle className="w-4 h-4 shrink-0 text-red-400" />
                <span>{errorMessage}</span>
              </div>
            )}

            {setupSuccessMessage && (
              <div className="p-3 rounded-lg bg-emerald-500/15 border border-emerald-500/30 text-emerald-200 text-xs flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-400" />
                <span>{setupSuccessMessage}</span>
              </div>
            )}

            <form onSubmit={handleProvisionSubmit} className="space-y-3.5 text-xs">
              <div>
                <label className="block font-semibold text-neutral-300 mb-1">
                  Nom complet
                </label>
                <input
                  type="text"
                  value={setupName}
                  onChange={(e) => setSetupName(e.target.value)}
                  placeholder="ODAK Pedago"
                  required
                  className="odak-input text-[11px]"
                />
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="block font-semibold text-neutral-300">
                    E-mail administrateur
                  </label>
                  <span className="text-[10px] font-mono text-amber-400">
                    Identifiant : admin
                  </span>
                </div>
                <div className="relative">
                  <Mail className="w-4 h-4 text-neutral-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="email"
                    value={setupEmail}
                    onChange={(e) => setSetupEmail(e.target.value)}
                    placeholder="odak.pedago.assistance@gmail.com"
                    required
                    className="odak-input odak-input-icon font-mono text-[11px]"
                  />
                </div>
              </div>

              <div>
                <label className="block font-semibold text-neutral-300 mb-1">
                  {t.auth.setupPasswordLabel || 'Nouveau mot de passe (min. 8 caractères)'}
                </label>
                <div className="relative">
                  <input
                    type={showSetupPassword ? 'text' : 'password'}
                    value={setupPassword}
                    onChange={(e) => setSetupPassword(e.target.value)}
                    placeholder="••••••••••••"
                    required
                    minLength={8}
                    className="odak-input odak-input-toggle font-mono text-[11px]"
                  />
                  <button
                    type="button"
                    onClick={() => setShowSetupPassword(!showSetupPassword)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-neutral-400 hover:text-white cursor-pointer"
                    aria-label={showSetupPassword ? 'Masquer' : 'Afficher'}
                  >
                    {showSetupPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </div>

              <div>
                <label className="block font-semibold text-neutral-300 mb-1">
                  {t.auth.setupConfirmLabel || 'Confirmez le mot de passe'}
                </label>
                <input
                  type={showSetupPassword ? 'text' : 'password'}
                  value={setupConfirm}
                  onChange={(e) => setSetupConfirm(e.target.value)}
                  placeholder="••••••••••••"
                  required
                  minLength={8}
                  className="odak-input font-mono text-[11px]"
                />
              </div>

              <button
                type="submit"
                disabled={isProvisioning}
                className="w-full mt-2 py-2.5 px-4 bg-red-600 hover:bg-red-700 text-white font-bold rounded-lg transition flex items-center justify-center gap-2 cursor-pointer shadow-md disabled:opacity-50"
              >
                {isProvisioning ? (
                  <>
                    <div className="w-3.5 h-3.5 border-2 border-white/40 border-t-white rounded-full animate-spin" />
                    <span>{t.auth.settingUp || 'Initialisation...'}</span>
                  </>
                ) : (
                  <>
                    <ShieldCheck className="w-4 h-4" />
                    <span>{t.auth.setupBtn || 'Initialiser le compte ODAK Pedago'}</span>
                  </>
                )}
              </button>
            </form>
          </div>
        ) : (
          /* STANDARD SECURE LOGIN VIEW */
          <div className="space-y-4">
            <div className="text-center pb-1">
              <h2 className="text-sm font-bold text-white tracking-tight">
                {t.auth.loginTitle || 'Connexion Administrateur (ORM)'}
              </h2>
              <p className="text-[11px] text-neutral-400 mt-0.5">
                Veuillez vous authentifier pour accéder à l&apos;espace de gestion
              </p>
            </div>

            {errorMessage && (
              <div className="p-3 rounded-lg bg-red-500/15 border border-red-500/30 text-red-200 text-xs flex items-start gap-2">
                <AlertCircle className="w-4 h-4 shrink-0 text-red-400 mt-0.5" />
                <div className="space-y-1">
                  <span>{errorMessage}</span>
                  {isReauthOverlay && (
                    <p className="text-[11px] text-amber-200/90 leading-relaxed">
                      {t.auth.reauthPreservedNote}
                    </p>
                  )}
                </div>
              </div>
            )}

            <form onSubmit={handleLoginSubmit} className="space-y-3.5 text-xs">
              <div>
                <label className="block font-semibold text-neutral-300 mb-1">
                  Nom d’utilisateur ou e-mail
                </label>
                <div className="relative">
                  <Mail className="w-4 h-4 text-neutral-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="text"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="Nom d'utilisateur ou e-mail"
                    required
                    className="odak-input odak-input-icon odak-input-toggle font-mono text-[11px]"
                  />
                </div>
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="font-semibold text-neutral-300">
                    {t.auth.passwordLabel || 'Mot de passe'}
                  </label>
                </div>
                <div className="relative">
                  <Lock className="w-4 h-4 text-neutral-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type={showPassword ? 'text' : 'password'}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="••••••••••••"
                    required
                    className="odak-input odak-input-icon odak-input-toggle font-mono text-[11px]"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword(!showPassword)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-neutral-400 hover:text-white cursor-pointer"
                    aria-label={showPassword ? t.auth.hidePassword : t.auth.showPassword}
                  >
                    {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </div>

              <button
                type="submit"
                disabled={isLoading}
                className="w-full mt-2 py-2.5 px-4 bg-red-600 hover:bg-red-700 text-white font-bold rounded-lg transition flex items-center justify-center gap-2 cursor-pointer shadow-md disabled:opacity-50"
              >
                {isLoading ? (
                  <>
                    <div className="w-3.5 h-3.5 border-2 border-white/40 border-t-white rounded-full animate-spin" />
                    <span>{t.auth.loggingIn || 'Connexion...'}</span>
                  </>
                ) : (
                  <>
                    <span>{t.auth.loginBtn || 'Se connecter'}</span>
                    <ArrowRight className="w-4 h-4" />
                  </>
                )}
              </button>
              {isReauthOverlay && onSwitchAccount && (
                <button
                  type="button"
                  onClick={onSwitchAccount}
                  className="w-full mt-2 py-2 px-3 rounded-lg border border-white/10 bg-white/5 hover:bg-white/10 text-neutral-300 hover:text-white text-[11px] font-semibold transition cursor-pointer"
                >
                  {t.auth.switchAccountLogout}
                </button>
              )}
            </form>
          </div>
        )}

        <div className="mt-6 pt-4 border-t border-white/10 text-center">
          <p className="text-[11px] text-neutral-400 font-medium">
            ODAK Rattrapage Manager (ORM) · Sécurisé · Tous droits réservés
          </p>
        </div>
      </motion.div>
    </div>
  );
};
