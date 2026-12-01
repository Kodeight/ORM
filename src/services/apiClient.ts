/**
 * @file apiClient.ts
 * Type-safe API client for ODAK Rattrapage.
 * Handles communication with secure server-side authentication and data persistence routes.
 * Sends HttpOnly cookies and Bearer tokens for seamless persistence in production and iframe environments.
 */

import { AppDataPayload } from '../server/dataStore.ts';
import { AuthenticatedUser } from '../server/auth.ts';

export interface AuthStatusResponse {
  configured: boolean;
  setupRequired: boolean;
  adminEmail: string;
  adminName: string;
  message: string;
  revision?: string;
}

export interface LoginResponse {
  success: boolean;
  user?: AuthenticatedUser;
  token?: string;
  error?: string;
  message?: string;
}

export interface MeResponse {
  authenticated: boolean;
  user: AuthenticatedUser | null;
}

let currentBearerToken: string | null = null;

try {
  if (typeof window !== 'undefined' && window.sessionStorage) {
    currentBearerToken = window.sessionStorage.getItem('odak_auth_token');
  }
} catch {}

export function setAuthToken(token: string | null): void {
  currentBearerToken = token;
  if (token) {
    sessionExpiredDispatched = false;
  }
  clearInflight();
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      if (token) {
        window.sessionStorage.setItem('odak_auth_token', token);
      } else {
        window.sessionStorage.removeItem('odak_auth_token');
      }
    }
  } catch {}
}

export function getAuthToken(): string | null {
  return currentBearerToken;
}

export function getAuthHeaders(): HeadersInit {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (currentBearerToken) {
    headers['Authorization'] = `Bearer ${currentBearerToken}`;
  }
  return headers;
}

// Centralized session-expiration coordination:
// Any protected API 401 immediately clears the stored Bearer token, clears
// shared in-flight caches, and notifies the application at most once per
// active session so concurrent Requests-page calls or background polls never
// trigger duplicate redirects or Error 20 cascades.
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
// the API. Entries are cleared on settle and on auth-token changes.
const inflight = new Map<string, Promise<unknown>>();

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
}

function fetchWithTimeout(
  input: RequestInfo | URL,
  init: RequestInit = {},
  timeoutMs = 12000
): Promise<Response> {
  if (typeof AbortController === 'undefined') {
    return fetch(input, init);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(input, { ...init, signal: controller.signal }).finally(() => {
    clearTimeout(timer);
  });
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
        const err = new Error('SERVER_UNAVAILABLE');
        (err as any).code = 'SERVER_UNAVAILABLE';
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
        setAuthToken(data.token);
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
        return { authenticated: true, user: u };
      } catch {
        return { authenticated: false, user: null };
      }
    });
  }

  /**
   * Invalidate session and logout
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
   * Validates the payload shape so a proxy error page or truncated
   * response can never propagate as usable data.
   */
  static getAppData(): Promise<AppDataPayload> {
    return shareInflight('data', async (): Promise<AppDataPayload> => {
      let res: Response;
      try {
        res = await fetchWithTimeout(
          '/api/data',
          {
            headers: getAuthHeaders(),
            credentials: 'include',
          },
          18000
        );
      } catch (err: unknown) {
        throw normalizeClientError(err, 'SERVER_UNAVAILABLE');
      }

      if (res.status === 401) {
        notifySessionExpired();
        throw createUnauthorizedError();
      }

      const json = await res.json().catch(() => null);
      if (!res.ok || !json || !Array.isArray((json as AppDataPayload).schoolSessions)) {
        const err = new Error(
          res.status === 413 ? 'PAYLOAD_TOO_LARGE' : 'Échec du chargement des données.'
        );
        (err as any).status = res.status;
        throw err;
      }

      return json as AppDataPayload;
    });
  }

  /**
   * Save records back to server persistence.
   * Resolves with the authoritative server record ONLY after the DB commit.
   * Throws on failure — callers must not treat the write as successful.
   */
  static async saveAppData(data: Partial<AppDataPayload>): Promise<AppDataPayload> {
    const res = await fetch('/api/data', {
      method: 'PUT',
      headers: getAuthHeaders(),
      credentials: 'include',
      body: JSON.stringify(data),
    });

    if (res.status === 401) {
      notifySessionExpired();
      throw createUnauthorizedError();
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
    return ((json as any).data as AppDataPayload) || (json as AppDataPayload);
  }

  /**
   * Explicit development action: load test fixtures
   */
  static async loadDevFixture(): Promise<AppDataPayload> {
    const res = await fetch('/api/dev/load-fixture', {
      method: 'POST',
      headers: getAuthHeaders(),
      credentials: 'include',
    });

    if (res.status === 401) {
      notifySessionExpired();
      throw createUnauthorizedError();
    }

    if (!res.ok) {
      throw new Error('Échec du chargement des fixtures de développement.');
    }

    const json = await res.json();
    return json.data;
  }

  /**
   * Explicit action: reset all records back to empty state
   */
  static async clearAllData(): Promise<AppDataPayload> {
    const res = await fetch('/api/dev/clear-data', {
      method: 'POST',
      headers: getAuthHeaders(),
      credentials: 'include',
    });

    if (res.status === 401) {
      notifySessionExpired();
      throw createUnauthorizedError();
    }

    if (!res.ok) {
      throw new Error('Échec de la réinitialisation des données.');
    }

    const json = await res.json();
    return json.data;
  }

  /**
   * List registered users (authenticated directory, avatarUrl included, never password secrets).
   */
  static async listUsers(): Promise<AuthenticatedUser[]> {
    const res = await fetch('/api/users', {
      headers: getAuthHeaders(),
      credentials: 'include',
    });

    if (res.status === 401) {
      notifySessionExpired();
      throw createUnauthorizedError();
    }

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
    const res = await fetch('/api/users', {
      method: 'POST',
      headers: getAuthHeaders(),
      credentials: 'include',
      body: JSON.stringify(input),
    });

    if (res.status === 401) {
      notifySessionExpired();
      throw createUnauthorizedError();
    }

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
    const res = await fetch('/api/profile', {
      method: 'PATCH',
      headers: getAuthHeaders(),
      credentials: 'include',
      body: JSON.stringify(patch),
    });

    if (res.status === 401) {
      notifySessionExpired();
      throw createUnauthorizedError();
    }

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
      setAuthToken((json as any).token);
    }
    return json;
  }
}
