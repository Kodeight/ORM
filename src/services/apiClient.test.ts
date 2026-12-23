/**
 * @file apiClient.test.ts
 * Regression tests for ApiClient hardening around large planning payloads
 * and initialization robustness (auth shape, concurrency, no fabrication).
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  ApiClient,
  authorizedFetch,
  clearInflight,
  getAuthHeaders,
  getAuthToken,
  getLocalizedAuthErrorMessage,
  getTokenExpiresAt,
  isUnauthorizedError,
  normalizeClientError,
  refreshSessionIfNeeded,
  resetClientCircuitBreakers,
  resetSessionExpiredNotification,
  setAuthToken,
  subscribeSessionExpired,
} from './apiClient.ts';
import { AIClient } from './aiClient.ts';
import { TreatmentClient } from './treatmentClient.ts';
import { translations } from '../i18n/translations.ts';

export interface ApiClientTestSummary {
  passed: number;
  failed: number;
  logs: string[];
}

type MockResponse = {
  status: number;
  ok: boolean;
  json: () => Promise<unknown>;
};

function mockFetch(res: MockResponse): () => void {
  const prev = (globalThis as Record<string, unknown>).fetch;
  (globalThis as Record<string, unknown>).fetch = async () => res as unknown as Response;
  return () => {
    (globalThis as Record<string, unknown>).fetch = prev;
  };
}

const okPayload = (over: Record<string, unknown> = {}) => ({
  status: 200,
  ok: true,
  json: async () => ({
    activeSessionId: '',
    schoolSessions: [],
    teachers: [],
    students: [],
    timetable: [],
    slots: [],
    requests: [],
    exceptions: [],
    updatedAt: new Date().toISOString(),
    ...over,
  }),
});

export async function runApiClientTests(): Promise<ApiClientTestSummary> {
  const logs: string[] = [];
  let passed = 0;
  let failed = 0;

  function check(name: string, cond: boolean, detail = '') {
    if (cond) {
      passed += 1;
      logs.push(`PASS: ${name}`);
    } else {
      failed += 1;
      logs.push(`FAIL: ${name}${detail ? ` — ${detail}` : ''}`);
    }
  }

  // 1. PUT 413 → PAYLOAD_TOO_LARGE with actionable message.
  {
    const restore = mockFetch({
      status: 413,
      ok: false,
      json: async () => ({ error: 'ENTITY_TOO_LARGE' }),
    });
    try {
      await ApiClient.saveAppData({ timetable: [] });
      check('PUT 413 throws', false, 'no throw');
    } catch (err: any) {
      check(
        'PUT 413 maps to PAYLOAD_TOO_LARGE',
        err.message === 'PAYLOAD_TOO_LARGE' && typeof err.serverMessage === 'string' && err.serverMessage.length > 0,
        err.message
      );
    } finally {
      restore();
    }
  }

  // 2. PUT 500 with JSON error → throws, keeps server message.
  {
    const restore = mockFetch({
      status: 500,
      ok: false,
      json: async () => ({ error: 'DATA_WRITE_FAILED', message: 'Échec.' }),
    });
    try {
      await ApiClient.saveAppData({ timetable: [] });
      check('PUT 500 throws', false, 'no throw');
    } catch (err: any) {
      check('PUT 500 surfaces server error', err.status === 500 && err.serverMessage === 'Échec.', String(err.status));
    } finally {
      restore();
    }
  }

  // 3. PUT 200 with authoritative record resolves it.
  {
    const restore = mockFetch({
      status: 200,
      ok: true,
      json: async () => ({ success: true, data: { schoolSessions: [{ id: 's1' }], updatedAt: 'x' } }),
    });
    try {
      const data = await ApiClient.saveAppData({ timetable: [] });
      check('PUT 200 resolves server record', (data.schoolSessions || []).length === 1);
    } catch {
      check('PUT 200 resolves server record', false, 'threw');
    } finally {
      restore();
    }
  }

  // 4. GET returning a proxy HTML error page (json parse fails) throws safely.
  {
    const restore = mockFetch({
      status: 502,
      ok: false,
      json: async () => {
        throw new SyntaxError('Unexpected token <');
      },
    });
    try {
      await ApiClient.getAppData();
      check('GET garbage throws', false, 'no throw');
    } catch (err: any) {
      check('GET garbage never propagates as data', err.message !== 'UNAUTHORIZED');
    } finally {
      resetClientCircuitBreakers();
      restore();
    }
  }

  // 5. GET 200 with wrong shape throws.
  {
    const restore = mockFetch({ status: 200, ok: true, json: async () => ({ success: true }) });
    try {
      await ApiClient.getAppData();
      check('GET wrong shape throws', false, 'no throw');
    } catch {
      check('GET wrong shape throws', true);
    } finally {
      restore();
    }
  }

  // 6. GET 200 valid shape resolves.
  {
    const restore = mockFetch(okPayload());
    try {
      const data = await ApiClient.getAppData();
      check('GET valid resolves', Array.isArray(data.schoolSessions));
    } catch {
      check('GET valid resolves', false, 'threw');
    } finally {
      restore();
    }
  }

  // --- Initialization robustness (getCurrentUser) ---
  clearInflight();

  // 7. Normal authenticated initialization.
  {
    const restore = mockFetch({
      status: 200,
      ok: true,
      json: async () => ({
        authenticated: true,
        user: { name: 'ODAK Pedago', email: 'admin@odak.test', role: 'Administrateur' },
      }),
    });
    try {
      const me = await ApiClient.getCurrentUser();
      check(
        'Auth init resolves real user',
        me.authenticated === true && me.user?.email === 'admin@odak.test'
      );
    } finally {
      restore();
    }
  }

  // 8. authenticated:true WITHOUT a user object must not authenticate.
  {
    const restore = mockFetch({
      status: 200,
      ok: true,
      json: async () => ({ authenticated: true }),
    });
    try {
      const me = await ApiClient.getCurrentUser();
      check('Missing user object never authenticates', me.authenticated === false && me.user === null);
    } finally {
      restore();
    }
  }

  // 9. Malformed / incomplete user data never authenticates.
  {
    const restore = mockFetch({
      status: 200,
      ok: true,
      json: async () => ({ authenticated: true, user: { name: 'Nobody' } }),
    });
    try {
      const me = await ApiClient.getCurrentUser();
      check('User without email never authenticates', me.authenticated === false && me.user === null);
    } finally {
      restore();
    }
  }

  // 10. Expired session (401) resolves unauthenticated, never throws.
  {
    const restore = mockFetch({ status: 401, ok: false, json: async () => ({}) });
    try {
      const me = await ApiClient.getCurrentUser();
      check('Expired session resolves unauthenticated', me.authenticated === false && me.user === null);
    } catch {
      check('Expired session resolves unauthenticated', false, 'threw');
    } finally {
      restore();
    }
  }

  // 11. Network failure resolves unauthenticated (no unhandled rejection).
  {
    const prev = (globalThis as Record<string, unknown>).fetch;
    (globalThis as Record<string, unknown>).fetch = async () => {
      throw new TypeError('network down');
    };
    try {
      const me = await ApiClient.getCurrentUser();
      check('Network failure resolves unauthenticated', me.authenticated === false);
    } catch {
      check('Network failure resolves unauthenticated', false, 'threw');
    } finally {
      (globalThis as Record<string, unknown>).fetch = prev;
    }
  }

  // 12. Concurrent initialization shares one request.
  {
    let calls = 0;
    const prev = (globalThis as Record<string, unknown>).fetch;
    (globalThis as Record<string, unknown>).fetch = async () => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 10));
      return {
        status: 200,
        ok: true,
        json: async () => ({
          authenticated: true,
          user: { name: 'A', email: 'a@odak.test', role: 'R' },
        }),
      } as unknown as Response;
    };
    try {
      clearInflight();
      const [a, b, c] = await Promise.all([
        ApiClient.getCurrentUser(),
        ApiClient.getCurrentUser(),
        ApiClient.getCurrentUser(),
      ]);
      check(
        'Concurrent init performs one fetch',
        calls === 1 && a.authenticated && b.authenticated && c.authenticated,
        `calls=${calls}`
      );
    } finally {
      (globalThis as Record<string, unknown>).fetch = prev;
    }
  }

  // 13. Auth-token change resets sharing (login/logout boundaries).
  {
    let calls = 0;
    const prev = (globalThis as Record<string, unknown>).fetch;
    (globalThis as Record<string, unknown>).fetch = async () => {
      calls += 1;
      return { status: 401, ok: false, json: async () => ({}) } as unknown as Response;
    };
    try {
      clearInflight();
      await ApiClient.getCurrentUser();
      setAuthToken(null);
      await ApiClient.getCurrentUser();
      check('Token change issues a fresh request', calls === 2, `calls=${calls}`);
    } finally {
      (globalThis as Record<string, unknown>).fetch = prev;
    }
  }

  // 14. Profile update persists the rotated session token (avatar/name
  // survive refresh and sign-in-again flows).
  {
    const restore = mockFetch({
      status: 200,
      ok: true,
      json: async () => ({ success: true, user: { id: 'u1' }, token: 'rotated-token-123' }),
    });
    try {
      setAuthToken('stale-token');
      await ApiClient.updateProfile({ name: 'New Name' });
      const headers = getAuthHeaders() as Record<string, string>;
      check('Rotated profile token replaces the invalidated Bearer', headers['Authorization'] === 'Bearer rotated-token-123');
      setAuthToken(null);
    } finally {
      restore();
    }
  }

  // 15. AbortError with DOMException numeric code 20 NEVER leaks `20` from getAuthStatus/login/getAppData.
  {
    const prev = (globalThis as Record<string, unknown>).fetch;
    (globalThis as Record<string, unknown>).fetch = async () => {
      const abortErr = new Error('The operation was aborted.');
      abortErr.name = 'AbortError';
      (abortErr as any).code = 20;
      throw abortErr;
    };
    try {
      let authStatusErr: any = null;
      try {
        await ApiClient.getAuthStatus();
      } catch (e) {
        authStatusErr = e;
      }
      let loginErr: any = null;
      try {
        await ApiClient.login('admin@odak.test', 'secret');
      } catch (e) {
        loginErr = e;
      }
      let dataErr: any = null;
      try {
        clearInflight();
        await ApiClient.getAppData();
      } catch (e) {
        dataErr = e;
      }
      const norm = normalizeClientError({ name: 'AbortError', code: 20 });
      check(
        'DOMException AbortError code 20 normalizes to REQUEST_TIMEOUT (never 20)',
        authStatusErr?.code === 'REQUEST_TIMEOUT' &&
          loginErr?.code === 'REQUEST_TIMEOUT' &&
          dataErr?.code === 'REQUEST_TIMEOUT' &&
          (norm as any).code === 'REQUEST_TIMEOUT',
        `codes=${authStatusErr?.code}/${loginErr?.code}/${dataErr?.code}`
      );
    } finally {
      resetClientCircuitBreakers();
      (globalThis as Record<string, unknown>).fetch = prev;
    }
  }

  // 16. LoginView localized error mapper never outputs raw numeric codes like 20.
  {
    const frMsg20Num = getLocalizedAuthErrorMessage(20, translations.fr.auth);
    const frMsg20Str = getLocalizedAuthErrorMessage('20', translations.fr.auth);
    const frExpired = getLocalizedAuthErrorMessage('SESSION_EXPIRED', translations.fr.auth);
    const enExpired = getLocalizedAuthErrorMessage('UNAUTHORIZED', translations.en.auth);
    const frTimeout = getLocalizedAuthErrorMessage('REQUEST_TIMEOUT', translations.fr.auth);
    check(
      'LoginView error mapper blocks raw 20 and maps SESSION_EXPIRED/REQUEST_TIMEOUT cleanly',
      frMsg20Num === translations.fr.auth.unexpectedError &&
        frMsg20Str === translations.fr.auth.unexpectedError &&
        !frMsg20Num.includes('20') &&
        !frMsg20Str.includes('20') &&
        frExpired === translations.fr.auth.sessionExpired &&
        enExpired === translations.en.auth.sessionExpired &&
        frTimeout === translations.fr.auth.serverUnavailable
    );
  }

  // 17. Concurrent 401 responses across Requests-page clients (ApiClient, AIClient, TreatmentClient)
  // clear the auth token immediately and notify the session-expiration listener ONCE.
  {
    const restore = mockFetch({
      status: 401,
      ok: false,
      json: async () => ({ error: 'UNAUTHORIZED' }),
    });
    let notifyCount = 0;
    resetSessionExpiredNotification();
    setAuthToken('live-session-token');
    const unsub = subscribeSessionExpired(() => {
      notifyCount += 1;
    });
    try {
      clearInflight();
      const settled = await Promise.allSettled([
        ApiClient.getAppData(),
        ApiClient.saveAppData({ requests: [] }),
        ApiClient.listUsers(),
        AIClient.suggestGroupMatch('req-1'),
        TreatmentClient.setStatus('req-1', 'UNTREATED'),
      ]);
      const allRejectedUnauthorized = settled.every(
        (r) => r.status === 'rejected' && isUnauthorizedError(r.reason)
      );
      check(
        'Concurrent protected 401s clear token and fire expiration handler once',
        allRejectedUnauthorized && getAuthToken() === null && notifyCount === 1,
        `notifyCount=${notifyCount}, token=${getAuthToken()}`
      );
    } finally {
      unsub();
      resetSessionExpiredNotification();
      setAuthToken(null);
      restore();
    }
  }

  // 18. Bootstrap getCurrentUser() 401 and intentional logout() NEVER fire session-expired notifications.
  {
    const restore = mockFetch({ status: 401, ok: false, json: async () => ({}) });
    let notifyCount = 0;
    resetSessionExpiredNotification();
    const unsub = subscribeSessionExpired(() => {
      notifyCount += 1;
    });
    try {
      clearInflight();
      const me = await ApiClient.getCurrentUser();
      setAuthToken('temp-token');
      await ApiClient.logout();
      check(
        'Bootstrap 401 and intentional logout never emit SESSION_EXPIRED notification',
        me.authenticated === false && getAuthToken() === null && notifyCount === 0,
        `notifyCount=${notifyCount}`
      );
    } finally {
      unsub();
      resetSessionExpiredNotification();
      setAuthToken(null);
      restore();
    }
  }

  // 19. Non-auth failures (500/413) do NOT trigger session expiration.
  {
    const restore = mockFetch({
      status: 500,
      ok: false,
      json: async () => ({ error: 'SERVER_ERROR', message: 'Erreur DB' }),
    });
    let notifyCount = 0;
    resetSessionExpiredNotification();
    setAuthToken('valid-token');
    const unsub = subscribeSessionExpired(() => {
      notifyCount += 1;
    });
    try {
      try {
        await ApiClient.saveAppData({ timetable: [] });
      } catch (err) {
        check(
          'Server 500 preserves token and does not emit SESSION_EXPIRED',
          !isUnauthorizedError(err) && getAuthToken() === 'valid-token' && notifyCount === 0
        );
      }
    } finally {
      unsub();
      resetSessionExpiredNotification();
      setAuthToken(null);
      restore();
    }
  }

  // 20. TreatmentClient.recommendBulk stops immediately on 401 instead of continuing fallback chunks.
  {
    let fetchCalls = 0;
    const prev = (globalThis as Record<string, unknown>).fetch;
    (globalThis as Record<string, unknown>).fetch = async (url: RequestInfo | URL) => {
      fetchCalls += 1;
      if (String(url).includes('/recommend-bulk')) {
        return { status: 404, ok: false, json: async () => ({}) } as unknown as Response;
      }
      return { status: 401, ok: false, json: async () => ({ error: 'UNAUTHORIZED' }) } as unknown as Response;
    };
    resetSessionExpiredNotification();
    let expiredFired = 0;
    const unsub = subscribeSessionExpired(() => {
      expiredFired += 1;
    });
    try {
      let caught: unknown = null;
      try {
        await TreatmentClient.recommendBulk(['r1', 'r2', 'r3', 'r4', 'r5', 'r6']);
      } catch (e) {
        caught = e;
      }
      check(
        'TreatmentClient.recommendBulk aborts cleanly on 401',
        isUnauthorizedError(caught) && expiredFired === 1 && fetchCalls <= 4,
        `fetchCalls=${fetchCalls}, expiredFired=${expiredFired}`
      );
    } finally {
      unsub();
      resetSessionExpiredNotification();
      (globalThis as Record<string, unknown>).fetch = prev;
    }
  }

  // 21. Re-login reset allows a subsequent session expiration to trigger cleanly once.
  {
    const restore = mockFetch({ status: 401, ok: false, json: async () => ({}) });
    let notifyCount = 0;
    resetSessionExpiredNotification();
    const unsub = subscribeSessionExpired(() => {
      notifyCount += 1;
    });
    try {
      setAuthToken('session-1');
      try { await ApiClient.saveAppData({}); } catch {}
      setAuthToken('session-2');
      try { await ApiClient.saveAppData({}); } catch {}
      check(
        'New session token re-arms single-fire expiration handler',
        notifyCount === 2,
        `notifyCount=${notifyCount}`
      );
    } finally {
      unsub();
      resetSessionExpiredNotification();
      setAuthToken(null);
      restore();
    }
  }

  // 22. Structural checks across App.tsx, LoginView.tsx, ImportView.tsx, SchoolSessionsView.tsx, apiClient.ts
  {
    const appSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'App.tsx'), 'utf-8');
    const loginSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'components', 'auth', 'LoginView.tsx'), 'utf-8');
    const importSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'components', 'imports', 'ImportView.tsx'), 'utf-8');
    const sessionsSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'components', 'sessions', 'SchoolSessionsView.tsx'), 'utf-8');
    const apiClientSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'services', 'apiClient.ts'), 'utf-8');
    check(
      'App & views wire authorizedFetch, non-destructive re-auth overlay, and memory-only bearer tokens',
      appSrc.includes('subscribeSessionExpired') &&
        appSrc.includes('handleSessionExpired') &&
        appSrc.includes("setLoginReason('SESSION_EXPIRED')") &&
        appSrc.includes('initialReason={loginReason}') &&
        appSrc.includes('isReauthOverlay') &&
        !/sessionStorage\.setItem\([^)]*(loginReason|SESSION_EXPIRED)/.test(appSrc) &&
        !/localStorage\.setItem\([^)]*(loginReason|SESSION_EXPIRED)/.test(appSrc) &&
        !/localStorage\.setItem\([^)]*odak_auth_token/.test(apiClientSrc) &&
        !/sessionStorage\.setItem\([^)]*odak_auth_token/.test(apiClientSrc) &&
        loginSrc.includes('getLocalizedAuthErrorMessage') &&
        importSrc.includes('authorizedFetch') &&
        sessionsSrc.includes('authorizedFetch')
    );
  }

  // 23. Silent refresh + transparent retry across concurrent 401s (single-flight refresh, zero expiration emission)
  {
    let refreshCalls = 0;
    let notifyCount = 0;
    let activeToken = 'stale-token';
    const prev = (globalThis as Record<string, unknown>).fetch;
    (globalThis as Record<string, unknown>).fetch = async (url: RequestInfo | URL, init?: RequestInit) => {
      const target = String(url);
      if (target.includes('/api/auth/refresh')) {
        refreshCalls += 1;
        await new Promise((r) => setTimeout(r, 15));
        activeToken = 'refreshed-token-xyz';
        return {
          status: 200,
          ok: true,
          json: async () => ({
            authenticated: true,
            token: activeToken,
            expiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000,
          }),
        } as unknown as Response;
      }
      const headers = (init?.headers || {}) as Record<string, string>;
      const authHeader = headers['Authorization'] || '';
      if (authHeader !== 'Bearer refreshed-token-xyz') {
        return { status: 401, ok: false, json: async () => ({ error: 'UNAUTHORIZED' }) } as unknown as Response;
      }
      if (target.includes('/api/data')) {
        return okPayload({ requests: [{ id: 'req-ok' }] }) as unknown as Response;
      }
      return {
        status: 200,
        ok: true,
        json: async () => ({ success: true, ok: true, assignedSlots: [] }),
      } as unknown as Response;
    };

    resetSessionExpiredNotification();
    setAuthToken('stale-token', Date.now() + 60 * 60 * 1000);
    const unsub = subscribeSessionExpired(() => {
      notifyCount += 1;
    });
    try {
      clearInflight();
      const [appData, aiRes, treatRes] = await Promise.all([
        ApiClient.getAppData(),
        AIClient.suggestGroupMatch('req-ok'),
        TreatmentClient.setStatus('req-ok', 'UNTREATED'),
      ]);
      check(
        'Concurrent 401s trigger single-flight refresh, update token, retry transparently, and never emit expiry',
        refreshCalls === 1 &&
          getAuthToken() === 'refreshed-token-xyz' &&
          notifyCount === 0 &&
          (appData.requests || []).length === 1 &&
          aiRes !== null &&
          treatRes !== null,
        `refreshCalls=${refreshCalls}, token=${getAuthToken()}, notifyCount=${notifyCount}`
      );
    } finally {
      unsub();
      resetSessionExpiredNotification();
      setAuthToken(null);
      (globalThis as Record<string, unknown>).fetch = prev;
    }
  }

  // 24. Transient refresh failure (503 or network error) preserves auth token and NEVER triggers session expiration
  {
    let notifyCount = 0;
    const prev = (globalThis as Record<string, unknown>).fetch;
    (globalThis as Record<string, unknown>).fetch = async (url: RequestInfo | URL) => {
      if (String(url).includes('/api/auth/refresh')) {
        throw new TypeError('temporary network drop');
      }
      return { status: 401, ok: false, json: async () => ({ error: 'UNAUTHORIZED' }) } as unknown as Response;
    };

    resetSessionExpiredNotification();
    setAuthToken('preserved-token', Date.now() + 60 * 60 * 1000);
    const unsub = subscribeSessionExpired(() => {
      notifyCount += 1;
    });
    try {
      let caught: any = null;
      try {
        await authorizedFetch('/api/data', { method: 'GET' });
      } catch (e) {
        caught = e;
      }
      check(
        'Transient refresh failure preserves bearer token and emits no session expiration',
        caught?.code === 'SERVER_UNAVAILABLE' &&
          caught?.retryable === true &&
          getAuthToken() === 'preserved-token' &&
          notifyCount === 0,
        `code=${caught?.code}, token=${getAuthToken()}, notifyCount=${notifyCount}`
      );
    } finally {
      unsub();
      resetSessionExpiredNotification();
      setAuthToken(null);
      (globalThis as Record<string, unknown>).fetch = prev;
    }
  }

  // 25. Proactive refresh triggers automatically before token expiry when within 5-minute margin
  {
    let refreshCalls = 0;
    const nextExpiresAt = Date.now() + 7 * 24 * 60 * 60 * 1000;
    const prev = (globalThis as Record<string, unknown>).fetch;
    (globalThis as Record<string, unknown>).fetch = async (url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url).includes('/api/auth/refresh')) {
        refreshCalls += 1;
        return {
          status: 200,
          ok: true,
          json: async () => ({
            authenticated: true,
            token: 'proactive-fresh-token',
            expiresAt: nextExpiresAt,
          }),
        } as unknown as Response;
      }
      const headers = (init?.headers || {}) as Record<string, string>;
      return {
        status: headers['Authorization'] === 'Bearer proactive-fresh-token' ? 200 : 401,
        ok: headers['Authorization'] === 'Bearer proactive-fresh-token',
        json: async () => ({ ok: true }),
      } as unknown as Response;
    };

    try {
      setAuthToken('near-expiry-token', Date.now() + 30_000);
      const res = await authorizedFetch('/api/ping', { method: 'GET' });
      const skipped = await refreshSessionIfNeeded(false);
      check(
        'Proactive refresh renews near-expiry token before request and skips redundant checks after renewal',
        refreshCalls === 1 &&
          res.ok &&
          getAuthToken() === 'proactive-fresh-token' &&
          getTokenExpiresAt() === nextExpiresAt &&
          skipped === 'REFRESHED',
        `refreshCalls=${refreshCalls}, token=${getAuthToken()}`
      );
    } finally {
      setAuthToken(null);
      (globalThis as Record<string, unknown>).fetch = prev;
    }
  }

  // 26. Non-destructive re-auth & draft preservation contracts across App.tsx, RequestsView.tsx, BulkTreatmentModal.tsx
  {
    const appSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'App.tsx'), 'utf-8');
    const reqSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'components', 'requests', 'RequestsView.tsx'), 'utf-8');
    const bulkSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'components', 'requests', 'BulkTreatmentModal.tsx'), 'utf-8');
    const handleExpiredSlice = appSrc.slice(
      appSrc.indexOf('const handleSessionExpired'),
      appSrc.indexOf('useEffect(() => {\n    currentUserRef.current')
    );
    check(
      'App preserves active state on session expiry and views buffer/clear treatment drafts',
      !handleExpiredSlice.includes('setCurrentUser(null)') &&
        !handleExpiredSlice.includes('setSelectedRequestForDetail(null)') &&
        handleExpiredSlice.includes('setReauthRequired(true)') &&
        appSrc.includes('refreshSessionIfNeeded') &&
        appSrc.includes('orm_requests_draft_v1') &&
        appSrc.includes('orm_bulk_draft_v1') &&
        reqSrc.includes('orm_requests_draft_v1') &&
        bulkSrc.includes('orm_bulk_draft_v1')
    );
  }

  // 27. ETag conditional fetching sends If-None-Match, reuses cached payload on 304, and invalidates after saveAppData
  {
    const seenIfNoneMatch: Array<string | undefined> = [];
    let callCount = 0;
    const prev = (globalThis as Record<string, unknown>).fetch;
    (globalThis as Record<string, unknown>).fetch = async (url: RequestInfo | URL, init?: RequestInit) => {
      const target = String(url);
      if (target.includes('/api/data') && (init?.method || 'GET') === 'PUT') {
        return {
          status: 200,
          ok: true,
          json: async () => ({
            success: true,
            data: {
              schoolSessions: [{ id: 's-v2' }],
              teachers: [],
              students: [],
              timetable: [],
              slots: [],
              requests: [],
              exceptions: [],
              updatedAt: 'v2',
            },
          }),
        } as unknown as Response;
      }
      callCount += 1;
      const headers = (init?.headers || {}) as Record<string, string>;
      seenIfNoneMatch.push(headers['If-None-Match']);
      if (callCount === 2) {
        return {
          status: 304,
          ok: false,
          headers: { get: (k: string) => (k.toLowerCase() === 'etag' ? '"odak-v1"' : null) },
          json: async () => {
            throw new Error('304 has no body');
          },
        } as unknown as Response;
      }
      const ver = callCount === 1 ? 'v1' : 'v2';
      return {
        status: 200,
        ok: true,
        headers: { get: (k: string) => (k.toLowerCase() === 'etag' ? `"odak-${ver}"` : null) },
        json: async () => ({
          schoolSessions: [{ id: `s-${ver}` }],
          teachers: [],
          students: [],
          timetable: [],
          slots: [],
          requests: [],
          exceptions: [],
          updatedAt: ver,
        }),
      } as unknown as Response;
    };

    try {
      clearInflight();
      const first = await ApiClient.getAppData();
      const second = await ApiClient.getAppData();
      await ApiClient.saveAppData({ activeSessionId: 's-v2' });
      const third = await ApiClient.getAppData();
      check(
        'ETag conditional fetch sends If-None-Match, reuses cached payload on 304, and invalidates after write',
        seenIfNoneMatch[0] === undefined &&
          seenIfNoneMatch[1] === '"odak-v1"' &&
          seenIfNoneMatch[2] === undefined &&
          first.updatedAt === 'v1' &&
          second === first &&
          third.updatedAt === 'v2',
        `headers=${JSON.stringify(seenIfNoneMatch)}, v1=${first.updatedAt}, v2=${second.updatedAt}, v3=${third.updatedAt}`
      );
    } finally {
      clearInflight();
      (globalThis as Record<string, unknown>).fetch = prev;
    }
  }

  return { passed, failed, logs };
}
