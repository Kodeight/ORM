/**
 * @file apiClient.test.ts
 * Regression tests for ApiClient hardening around large planning payloads
 * and initialization robustness (auth shape, concurrency, no fabrication).
 */
import { ApiClient, clearInflight, getAuthHeaders, setAuthToken } from './apiClient.ts';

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

  return { passed, failed, logs };
}
