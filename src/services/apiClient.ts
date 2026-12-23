/**
 * @file apiClient.ts
 * Type-safe API client for ODAK Rattrapage.
 * Handles communication with secure server-side authentication and data persistence routes.
 * Uses HttpOnly access + long-lived refresh cookies alongside in-memory Bearer tokens,
 * with proactive & single-flight 401 silent refresh so active work never drops unexpectedly.
 */

import { AppDataPayload } from '../server/dataStore.ts';
import { AuthenticatedUser } from '../server/auth.ts';

export interface AuthStatusResponse {
  configured: boolean;
  setupRequired: boolean;
  dbConfigured?: boolean;
  adminEmail: string;
  adminName: string;
  message: string;
  revision?: string;
}

export interface LoginResponse {
  success: boolean;
  user?: AuthenticatedUser;
  token?: string;
  expiresAt?: number;
  refreshExpiresAt?: number;
  error?: string;
  message?: string;
}

export interface MeResponse {
  authenticated: boolean;
  user: AuthenticatedUser | null;
  token?: string;
  expiresAt?: number;
  transientError?: boolean;
  errorCode?: string;
  message?: string;
}

export type RefreshOutcome = 'REFRESHED' | 'REVOKED' | 'TRANSIENT_ERROR';

export interface AuthorizedFetchOptions {
  timeoutMs?: number;
  retryOnUnauthorized?: boolean;
  emitUnauthorizedOnRevoked?: boolean;
}

const PROACTIVE_REFRESH_MARGIN_MS = 5 * 60 * 1000;
const QUOTA_BACKOFF_MS = 10 * 60 * 1000;
const CB_REFRESH_KEY = 'odak_cb_refresh_v1';
const CB_DATA_KEY = 'odak_cb_data_v1';

interface CircuitState {
  pausedUntil: number;
  failures: number;
  code: string;
  message: string;
}

const memoryCircuits = new Map<string, CircuitState>();

function readCircuit(key: string): CircuitState {
  const mem = memoryCircuits.get(key);
  if (mem) return mem;
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      const raw = window.sessionStorage.getItem(key);
      if (raw) {
        const parsed = JSON.parse(raw) as CircuitState;
        if (parsed && typeof parsed.pausedUntil === 'number' && parsed.pausedUntil > Date.now()) {
          memoryCircuits.set(key, parsed);
          return parsed;
        }
        window.sessionStorage.removeItem(key);
      }
    }
  } catch {
    /* ignore restricted storage */
  }
  return { pausedUntil: 0, failures: 0, code: '', message: '' };
}

function recordCircuitFailure(key: string, code: string, message: string): CircuitState {
  const prev = readCircuit(key);
  const failures = prev.failures + 1;
  const isQuota = /DATABASE_QUOTA_EXCEEDED/i.test(code);
  const delayMs = isQuota
    ? QUOTA_BACKOFF_MS
    : failures === 1
      ? 30_000
      : failures === 2
        ? 2 * 60_000
        : 5 * 60_000;
  const next: CircuitState = {
    pausedUntil: Date.now() + delayMs,
    failures,
    code: code || 'SERVER_UNAVAILABLE',
    message: message || 'La base de données est momentanément indisponible.',
  };
  memoryCircuits.set(key, next);
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      window.sessionStorage.setItem(key, JSON.stringify(next));
    }
  } catch {
    /* ignore restricted storage */
  }
  return next;
}

function clearCircuit(key: string): void {
  memoryCircuits.delete(key);
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      window.sessionStorage.removeItem(key);
    }
  } catch {
    /* ignore restricted storage */
  }
}

export function resetClientCircuitBreakers(): void {
  clearCircuit(CB_REFRESH_KEY);
  clearCircuit(CB_DATA_KEY);
}

let currentBearerToken: string | null = null;
let tokenExpiresAt: number | null = null;
let refreshPromise: Promise<RefreshOutcome> | null = null;

function clearLegacyStoredTokens(): void {
  try {
    if (typeof window !== 'undefined') {
      window.sessionStorage?.removeItem('odak_auth_token');
      window.localStorage?.removeItem('odak_auth_token');
    }
  } catch {
    /* ignore restricted storage contexts */
  }
}

// One-time cleanup of any legacy client-stored bearer tokens (auth relies on HttpOnly cookies + JS memory).
clearLegacyStoredTokens();

export function setAuthToken(
  token: string | null,
  expiresAt?: number | null,
  options?: { preserveInflight?: boolean }
): void {
  currentBearerToken = token;
  tokenExpiresAt = token && typeof expiresAt === 'number' && Number.isFinite(expiresAt) ? expiresAt : null;
  if (token) {
    sessionExpiredDispatched = false;
  } else {
    clearLegacyStoredTokens();
    resetClientCircuitBreakers();
  }
  if (!options?.preserveInflight) {
    clearInflight();
  }
}

export function getAuthToken(): string | null {
  return currentBearerToken;
}

export function getTokenExpiresAt(): number | null {
  return tokenExpiresAt;
}

export function getAuthHeaders(): HeadersInit {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-Requested-With': 'XMLHttpRequest',
  };
  if (currentBearerToken) {
    headers['Authorization'] = `Bearer ${currentBearerToken}`;
  }
  return headers;
}

function mergeAuthHeaders(customHeaders?: HeadersInit): Record<string, string> {
  const merged: Record<string, string> = {
    ...(getAuthHeaders() as Record<string, string>),
  };
  if (customHeaders) {
    if (typeof Headers !== 'undefined' && customHeaders instanceof Headers) {
      customHeaders.forEach((value, key) => {
        if (key.toLowerCase() === 'authorization') return;
        merged[key] = value;
      });
    } else if (Array.isArray(customHeaders)) {
      for (const [key, value] of customHeaders) {
        if (key.toLowerCase() === 'authorization') continue;
        merged[key] = value;
      }
    } else {
      for (const [key, value] of Object.entries(customHeaders)) {
        if (key.toLowerCase() === 'authorization' || value === undefined) continue;
        merged[key] = String(value);
      }
    }
  }
  return merged;
}

// Centralized session-expiration coordination:
// Only triggered on confirmed, non-recoverable session revocation (after silent
// refresh confirms 401/403), never on transient network blips, timeouts, or 5xx errors.
type SessionExpiredListener = () => void;
const sessionExpiredListeners = new Set<SessionExpiredListener>();
let sessionExpiredDispatched = false;

export function subscribeSessionExpired(listener: SessionExpiredListener): () => void {
  sessionExpiredListeners.add(listener);
  return () => {
    sessionExpiredListeners.delete(listener);
  };
}

export function resetSessionExpiredNotification(): void {
  sessionExpiredDispatched = false;
}

export function notifySessionExpired(): void {
  setAuthToken(null);
  if (sessionExpiredDispatched) return;
  sessionExpiredDispatched = true;
  for (const listener of Array.from(sessionExpiredListeners)) {
    try {
      listener();
    } catch {
      /* never let one subscriber break session teardown */
    }
  }
}

export function createUnauthorizedError(): Error {
  const err = new Error('UNAUTHORIZED');
  (err as any).code = 'UNAUTHORIZED';
  (err as any).status = 401;
  (err as any).retryable = false;
  return err;
}

export function isUnauthorizedError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const anyErr = err as { code?: unknown; message?: unknown; status?: unknown };
  return (
    anyErr.code === 'UNAUTHORIZED' ||
    anyErr.message === 'UNAUTHORIZED' ||
    anyErr.status === 401
  );
}

/**
 * Normalize client/fetch errors so browser DOMException codes (notably
 * AbortError `.code === 20`) or raw numeric codes never leak into UI banners.
 */
export function normalizeClientError(
  err: unknown,
  fallbackCode = 'SERVER_UNAVAILABLE'
): Error {
  const anyErr = err as { name?: unknown; code?: unknown; status?: unknown; serverMessage?: unknown } | null;
  if (anyErr && (anyErr.name === 'AbortError' || anyErr.code === 20 || anyErr.code === '20')) {
    const timeoutErr = new Error('REQUEST_TIMEOUT');
    (timeoutErr as any).code = 'REQUEST_TIMEOUT';
    (timeoutErr as any).retryable = true;
    return timeoutErr;
  }
  if (
    anyErr &&
    typeof anyErr.code === 'string' &&
    anyErr.code.trim().length > 0 &&
    !/^\d+$/.test(anyErr.code.trim())
  ) {
    return err as Error;
  }
  const netErr = new Error(fallbackCode);
  (netErr as any).code = fallbackCode;
  (netErr as any).retryable = true;
  return netErr;
}

export interface AuthErrorTranslations {
  serverUnavailable: string;
  invalidCredentials: string;
  accountDisabled: string;
  missingFields: string;
  tooManyRequests: string;
  sessionExpired: string;
  passwordLength: string;
  unexpectedError: string;
}

/**
 * Strictly maps known authentication error codes to localized user messages.
 * Never passes through raw numeric DOMException codes (such as `20` for
 * AbortError), HTTP numbers, or unmapped technical strings.
 */
export function getLocalizedAuthErrorMessage(
  errorCode: unknown,
  authT: AuthErrorTranslations
): string {
  const code = typeof errorCode === 'string' ? errorCode.trim() : '';
  switch (code) {
    case 'SERVER_UNAVAILABLE':
    case 'SERVER_ERROR':
    case 'DATABASE_QUOTA_EXCEEDED':
    case 'DATABASE_UNAVAILABLE':
    case 'ALL_DATABASES_UNAVAILABLE':
    case 'REQUEST_TIMEOUT':
    case 'NETWORK_ERROR':
      return authT.serverUnavailable;
    case 'INVALID_CREDENTIALS':
      return authT.invalidCredentials;
    case 'ACCOUNT_DISABLED':
      return authT.accountDisabled;
    case 'MISSING_FIELDS':
      return authT.missingFields;
    case 'TOO_MANY_REQUESTS':
      return authT.tooManyRequests;
    case 'SESSION_EXPIRED':
    case 'UNAUTHORIZED':
      return authT.sessionExpired;
    case 'PASSWORD_TOO_SHORT':
      return authT.passwordLength;
    default:
      return authT.unexpectedError;
  }
}

// In-flight request sharing: concurrent initialization, polling, and
// focus-refresh callers share one network request instead of stampeding
// the API. Entries are cleared on settle and on explicit auth boundaries.
const inflight = new Map<string, Promise<unknown>>();
let lastAppDataCache: { etag: string; data: AppDataPayload } | null = null;
const cacheClearListeners = new Set<() => void>();

export function registerCacheClearListener(listener: () => void): () => void {
  cacheClearListeners.add(listener);
  return () => {
    cacheClearListeners.delete(listener);
  };
}

function invalidateAppDataCache(): void {
  lastAppDataCache = null;
}

function shareInflight<T>(key: string, run: () => Promise<T>): Promise<T> {
  const existing = inflight.get(key) as Promise<T> | undefined;
  if (existing) return existing;
  const task = run().finally(() => {
    if (inflight.get(key) === task) inflight.delete(key);
  });
  inflight.set(key, task);
  return task;
}

export function clearInflight(): void {
  inflight.clear();
  lastAppDataCache = null;
  for (const listener of Array.from(cacheClearListeners)) {
    try {
      listener();
    } catch {
      /* ignore listener errors */
    }
  }
}

function fetchWithTimeout(
  input: RequestInfo | URL,
  init: RequestInit = {},
  timeoutMs = 12000
): Promise<Response> {
  if (!timeoutMs || timeoutMs <= 0 || typeof AbortController === 'undefined') {
    return fetch(input, init);
  }
  const controller = new AbortController();
  const externalSignal = init.signal;
  let onExternalAbort: (() => void) | null = null;
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      onExternalAbort = () => controller.abort();
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(input, { ...init, signal: controller.signal }).finally(() => {
    clearTimeout(timer);
    if (externalSignal && onExternalAbort) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  });
}

/**
 * Single-flight silent session refresh against `/api/auth/refresh`.
 * Concurrent callers share one network call; network/timeout/5xx failures return
 * `'TRANSIENT_ERROR'` and NEVER wipe auth state.
 */
export function refreshSessionSingleFlight(): Promise<RefreshOutcome> {
  if (refreshPromise) return refreshPromise;

  const circuit = readCircuit(CB_REFRESH_KEY);
  if (circuit.pausedUntil > Date.now()) {
    return Promise.resolve('TRANSIENT_ERROR');
  }

  const task = (async (): Promise<RefreshOutcome> => {
    try {
      const res = await fetchWithTimeout(
        '/api/auth/refresh',
        {
          method: 'POST',
          headers: getAuthHeaders(),
          credentials: 'include',
        },
        10000
      );

      const json = await res.json().catch(() => null);

      if (res.status === 401 || (res.status === 403 && json?.error !== 'CSRF_REJECTED')) {
        clearCircuit(CB_REFRESH_KEY);
        return 'REVOKED';
      }

      if (!res.ok || res.status >= 500) {
        recordCircuitFailure(
          CB_REFRESH_KEY,
          (json as any)?.error || 'SERVER_UNAVAILABLE',
          (json as any)?.message || 'La base de données est momentanément indisponible.'
        );
        return 'TRANSIENT_ERROR';
      }

      if (json && json.authenticated === true) {
        clearCircuit(CB_REFRESH_KEY);
        if (typeof json.token === 'string' && json.token) {
          setAuthToken(json.token, typeof json.expiresAt === 'number' ? json.expiresAt : null, {
            preserveInflight: true,
          });
        } else if (typeof json.expiresAt === 'number') {
          tokenExpiresAt = json.expiresAt;
        }
        return 'REFRESHED';
      }

      recordCircuitFailure(CB_REFRESH_KEY, 'SERVER_UNAVAILABLE', 'Réponse de session invalide.');
      return 'TRANSIENT_ERROR';
    } catch {
      recordCircuitFailure(CB_REFRESH_KEY, 'SERVER_UNAVAILABLE', 'Impossible de joindre le serveur.');
      return 'TRANSIENT_ERROR';
    }
  })().finally(() => {
    if (refreshPromise === task) refreshPromise = null;
  });

  refreshPromise = task;
  return task;
}

/**
 * Proactively refreshes the session when near expiry or when triggered by
 * focus/visibility/interval keepalive.
 */
export async function refreshSessionIfNeeded(forceCheck = false): Promise<RefreshOutcome> {
  if (!forceCheck && tokenExpiresAt !== null && Date.now() < tokenExpiresAt - PROACTIVE_REFRESH_MARGIN_MS) {
    return 'REFRESHED';
  }
  return refreshSessionSingleFlight();
}

/**
 * Authenticated fetch wrapper with proactive refresh, single-flight 401 recovery + retry,
 * and strict preservation of auth state across transient network/API failures.
 */
export async function authorizedFetch(
  input: RequestInfo | URL,
  init: RequestInit = {},
  opts: AuthorizedFetchOptions = {}
): Promise<Response> {
  const {
    timeoutMs = 0,
    retryOnUnauthorized = true,
    emitUnauthorizedOnRevoked = true,
  } = opts;

  if (tokenExpiresAt !== null && Date.now() >= tokenExpiresAt - PROACTIVE_REFRESH_MARGIN_MS) {
    await refreshSessionSingleFlight();
  }

  const buildRequestInit = (): RequestInit => ({
    ...init,
    headers: mergeAuthHeaders(init.headers),
    credentials: 'include',
  });

  const res = await fetchWithTimeout(input, buildRequestInit(), timeoutMs);

  if (res.status !== 401) {
    return res;
  }

  if (init.signal?.aborted) {
    throw createUnauthorizedError();
  }

  if (!retryOnUnauthorized) {
    if (emitUnauthorizedOnRevoked) notifySessionExpired();
    throw createUnauthorizedError();
  }

  const outcome = await refreshSessionSingleFlight();

  if (outcome === 'REFRESHED') {
    const retryRes = await fetchWithTimeout(input, buildRequestInit(), timeoutMs);
    if (retryRes.status === 401) {
      if (emitUnauthorizedOnRevoked) notifySessionExpired();
      throw createUnauthorizedError();
    }
    return retryRes;
  }

  if (outcome === 'REVOKED') {
    if (emitUnauthorizedOnRevoked) notifySessionExpired();
    throw createUnauthorizedError();
  }

  // Transient error while refreshing (network blip / 503): never log the user out.
  const err = new Error('SERVER_UNAVAILABLE');
  (err as any).code = 'SERVER_UNAVAILABLE';
  (err as any).status = 503;
  (err as any).retryable = true;
  (err as any).serverMessage =
    'Le serveur est momentanément indisponible. Votre session est conservée.';
  throw err;
}

export class ApiClient {
  /**
   * Check if administrator has been provisioned
   */
  static async getAuthStatus(): Promise<AuthStatusResponse> {
    try {
      const res = await fetchWithTimeout(
        '/api/auth/status',
        {
          headers: getAuthHeaders(),
          credentials: 'include',
        },
        10000
      );
      const data = await res.json().catch(() => null);
      if (!res.ok || !data) {
        const code = (data as any)?.error || 'SERVER_UNAVAILABLE';
        const err = new Error(code);
        (err as any).code = code;
        (err as any).status = res.status;
        (err as any).serverMessage = (data as any)?.message;
        throw err;
      }
      return data;
    } catch (err: unknown) {
      throw normalizeClientError(err, 'SERVER_UNAVAILABLE');
    }
  }

  /**
   * Initialize administrator credentials during initial setup
   */
  static async provisionAdmin(
    password: string,
    email?: string,
    name?: string
  ): Promise<{ success: boolean; message: string }> {
    try {
      const res = await fetch('/api/auth/provision', {
        method: 'POST',
        headers: getAuthHeaders(),
        credentials: 'include',
        body: JSON.stringify({ password, email, name }),
      });

      const data = await res.json().catch(() => null);
      if (!res.ok || !data) {
        const err = new Error(data?.message || data?.error || 'PROVISIONING_FAILED');
        (err as any).code = data?.error || 'PROVISIONING_FAILED';
        throw err;
      }
      return data;
    } catch (err: unknown) {
      throw normalizeClientError(err, 'SERVER_UNAVAILABLE');
    }
  }

  /**
   * Authenticate with email and password
   */
  static async login(email: string, password: string): Promise<LoginResponse> {
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: getAuthHeaders(),
        credentials: 'include',
        body: JSON.stringify({ email, password }),
      });

      const data = await res.json().catch(() => null);

      if (!res.ok || !data) {
        const code = data?.error || (res.status >= 500 ? 'SERVER_UNAVAILABLE' : 'INVALID_CREDENTIALS');
        const err = new Error(code);
        (err as any).code = code;
        (err as any).status = res.status;
        (err as any).serverMessage = data?.message;
        throw err;
      }

      if (data.token) {
        setAuthToken(data.token, typeof data.expiresAt === 'number' ? data.expiresAt : null);
      }

      return data;
    } catch (err: unknown) {
      throw normalizeClientError(err, 'SERVER_UNAVAILABLE');
    }
  }

  /**
   * Validate current session cookie / Bearer token.
   * Never throws and never fabricates a user: any missing, malformed, or
   * incomplete response resolves to unauthenticated. Concurrent callers
   * share a single in-flight request.
   */
  static getCurrentUser(): Promise<MeResponse> {
    return shareInflight('me', async (): Promise<MeResponse> => {
      try {
        const res = await fetchWithTimeout(
          '/api/auth/me',
          {
            headers: getAuthHeaders(),
            credentials: 'include',
          },
          8000
        );
        if (!res.ok) {
          if (res.status >= 500 || res.status === 429) {
            const errJson = await res.json().catch(() => null);
            return {
              authenticated: false,
              user: null,
              transientError: true,
              errorCode: (errJson as any)?.error || 'SERVER_UNAVAILABLE',
              message:
                (errJson as any)?.message ||
                'La base de données est momentanément indisponible. Votre session est conservée.',
            };
          }
          return { authenticated: false, user: null };
        }
        const json = await res.json().catch(() => null);
        if (!json || typeof json !== 'object' || json.authenticated !== true) {
          return { authenticated: false, user: null };
        }
        const u = (json as MeResponse).user;
        if (!u || typeof u !== 'object' || typeof u.email !== 'string' || !u.email) {
          // Authenticated flag without a usable identity: refuse, don't invent.
          return { authenticated: false, user: null };
        }
        if (typeof (json as MeResponse).token === 'string' && (json as MeResponse).token) {
          setAuthToken(
            (json as MeResponse).token!,
            typeof (json as MeResponse).expiresAt === 'number' ? (json as MeResponse).expiresAt : null,
            { preserveInflight: true }
          );
        } else if (typeof (json as MeResponse).expiresAt === 'number') {
          tokenExpiresAt = (json as MeResponse).expiresAt!;
        }
        return {
          authenticated: true,
          user: u,
          token: (json as MeResponse).token,
          expiresAt: (json as MeResponse).expiresAt,
        };
      } catch (err: unknown) {
        const norm = normalizeClientError(err, 'SERVER_UNAVAILABLE');
        return {
          authenticated: false,
          user: null,
          transientError: true,
          errorCode: (norm as any).code || 'SERVER_UNAVAILABLE',
          message:
            'Impossible de joindre le serveur pour vérifier la session. Vérifiez la connexion ou le quota base de données.',
        };
      }
    });
  }

  static refreshSession(): Promise<RefreshOutcome> {
    return refreshSessionSingleFlight();
  }

  static refreshSessionIfNeeded(forceCheck = false): Promise<RefreshOutcome> {
    return refreshSessionIfNeeded(forceCheck);
  }

  /**
   * Explicit user-initiated logout: revokes access + refresh tokens and clears auth state.
   */
  static async logout(): Promise<void> {
    try {
      await fetch('/api/auth/logout', {
        method: 'POST',
        headers: getAuthHeaders(),
        credentials: 'include',
      });
    } catch (err) {
      console.error('Logout error:', err);
    } finally {
      sessionExpiredDispatched = false;
      setAuthToken(null);
    }
  }

  /**
   * Retrieve real persisted records from server.
   * Silently refreshes expired access tokens once before ever reporting unauthorized.
   */
  static getAppData(options?: { bypassCooldown?: boolean }): Promise<AppDataPayload> {
    if (!options?.bypassCooldown) {
      const circuit = readCircuit(CB_DATA_KEY);
      if (circuit.pausedUntil > Date.now()) {
        if (lastAppDataCache) {
          return Promise.resolve(lastAppDataCache.data);
        }
        const err = new Error(circuit.code || 'SERVER_UNAVAILABLE');
        (err as any).code = circuit.code || 'SERVER_UNAVAILABLE';
        (err as any).status = 503;
        (err as any).serverMessage = circuit.message;
        (err as any).retryable = true;
        return Promise.reject(err);
      }
    }
    return shareInflight('data', async (): Promise<AppDataPayload> => {
      const cached = lastAppDataCache;
      let res: Response;
      try {
        res = await authorizedFetch(
          '/api/data',
          {
            method: 'GET',
            ...(cached?.etag ? { headers: { 'If-None-Match': cached.etag } } : {}),
          },
          { timeoutMs: 18000 }
        );
      } catch (err: unknown) {
        if (isUnauthorizedError(err)) throw err;
        const norm = normalizeClientError(err, 'SERVER_UNAVAILABLE');
        recordCircuitFailure(
          CB_DATA_KEY,
          (norm as any)?.code || 'SERVER_UNAVAILABLE',
          (norm as any)?.serverMessage || 'La base de données est momentanément indisponible.'
        );
        throw norm;
      }

      if (res.status === 304 && cached) {
        clearCircuit(CB_DATA_KEY);
        return cached.data;
      }

      const json = await res.json().catch(() => null);
      if (!res.ok || !json || !Array.isArray((json as AppDataPayload).schoolSessions)) {
        const code =
          res.status === 413
            ? 'PAYLOAD_TOO_LARGE'
            : (json as any)?.error || (res.status >= 500 ? 'SERVER_UNAVAILABLE' : 'DATA_READ_FAILED');
        const message =
          res.status === 413
            ? 'PAYLOAD_TOO_LARGE'
            : (json as any)?.message || 'Échec du chargement des données.';
        if (res.status >= 500 || res.status === 429 || /DATABASE_QUOTA_EXCEEDED/i.test(code)) {
          recordCircuitFailure(CB_DATA_KEY, code, message);
        }
        const err = new Error(message);
        (err as any).code = code;
        (err as any).status = res.status;
        (err as any).serverMessage = (json as any)?.message;
        (err as any).retryable = (json as any)?.retryable === true || res.status >= 500;
        throw err;
      }

      clearCircuit(CB_DATA_KEY);
      const payload = json as AppDataPayload;
      const etag = typeof res.headers?.get === 'function' ? res.headers.get('etag') : null;
      lastAppDataCache = etag ? { etag, data: payload } : null;
      return payload;
    });
  }

  /**
   * Save records back to server persistence.
   * Resolves with the authoritative server record ONLY after the DB commit.
   * Throws on failure — callers must not treat the write as successful.
   */
  static async saveAppData(data: Partial<AppDataPayload>): Promise<AppDataPayload> {
    let res: Response;
    try {
      res = await authorizedFetch('/api/data', {
        method: 'PUT',
        body: JSON.stringify(data),
      });
    } catch (err: unknown) {
      if (isUnauthorizedError(err)) throw err;
      throw normalizeClientError(err, 'SERVER_UNAVAILABLE');
    }

    const json = await res.json().catch(() => null);
    if (res.status === 413) {
      const err = new Error('PAYLOAD_TOO_LARGE');
      (err as any).status = 413;
      (err as any).serverMessage =
        'Données trop volumineuses pour la requête. Réessayez ou importez un niveau à la fois.';
      throw err;
    }
    if (!res.ok || !json) {
      const err = new Error((json as any)?.error || 'Échec de l’enregistrement des données.');
      (err as any).status = res.status;
      (err as any).serverMessage = (json as any)?.message;
      throw err;
    }
    invalidateAppDataCache();
    return ((json as any).data as AppDataPayload) || (json as AppDataPayload);
  }

  /**
   * Explicit development action: load test fixtures
   */
  static async loadDevFixture(): Promise<AppDataPayload> {
    const res = await authorizedFetch('/api/dev/load-fixture', {
      method: 'POST',
    });

    if (!res.ok) {
      throw new Error('Échec du chargement des fixtures de développement.');
    }

    invalidateAppDataCache();
    const json = await res.json();
    return json.data;
  }

  /**
   * Explicit action: reset all records back to empty state
   */
  static async clearAllData(): Promise<AppDataPayload> {
    const res = await authorizedFetch('/api/dev/clear-data', {
      method: 'POST',
    });

    if (!res.ok) {
      throw new Error('Échec de la réinitialisation des données.');
    }

    invalidateAppDataCache();
    const json = await res.json();
    return json.data;
  }

  /**
   * List registered users (authenticated directory, avatarUrl included, never password secrets).
   */
  static async listUsers(): Promise<AuthenticatedUser[]> {
    const res = await authorizedFetch('/api/users', {
      method: 'GET',
    });

    const json = await res.json().catch(() => null);
    if (!res.ok || !json || !Array.isArray((json as any).users)) {
      const err = new Error((json as any)?.error || 'USERS_LOAD_FAILED');
      (err as any).code = (json as any)?.error || 'USERS_LOAD_FAILED';
      (err as any).status = res.status;
      throw err;
    }
    return (json as any).users as AuthenticatedUser[];
  }

  /**
   * Create a new user account (Administrateur role required server-side;
   * 403 USER_CREATION_FORBIDDEN and 409 USER_EXISTS surface as error codes).
   */
  static async createUser(input: {
    email: string;
    name: string;
    password: string;
    username?: string;
    role?: string;
  }): Promise<{ success: boolean; user: AuthenticatedUser; message?: string }> {
    const res = await authorizedFetch('/api/users', {
      method: 'POST',
      body: JSON.stringify(input),
    });

    const json = await res.json().catch(() => null);
    if (!res.ok || !json) {
      const code =
        (json as any)?.error ||
        (res.status === 403
          ? 'USER_CREATION_FORBIDDEN'
          : res.status === 409
            ? 'USER_EXISTS'
            : 'USER_CREATION_FAILED');
      const err = new Error(code);
      (err as any).code = code;
      (err as any).status = res.status;
      (err as any).serverMessage = (json as any)?.message;
      throw err;
    }
    return json;
  }

  /**
   * Update the current session user's own profile (name and/or avatar data URL).
   */
  static async updateProfile(patch: {
    name?: string;
    avatarDataUrl?: string;
  }): Promise<{ success: boolean; user: AuthenticatedUser; token?: string }> {
    const res = await authorizedFetch('/api/profile', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });

    const json = await res.json().catch(() => null);
    if (!res.ok || !json) {
      const code = (json as any)?.error || 'PROFILE_UPDATE_FAILED';
      const err = new Error(code);
      (err as any).code = code;
      (err as any).status = res.status;
      (err as any).serverMessage = (json as any)?.message;
      throw err;
    }
    // Persist the rotated session token (mirrors login) so the new profile
    // survives refresh and sign-in-again flows.
    if ((json as any)?.token) {
      setAuthToken(
        (json as any).token,
        typeof (json as any).expiresAt === 'number' ? (json as any).expiresAt : null
      );
    }
    return json;
  }
}
