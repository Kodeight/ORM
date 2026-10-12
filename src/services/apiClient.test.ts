/**
 * @file apiClient.test.ts
 * Regression tests for ApiClient hardening around large planning payloads:
 * - HTTP 413 maps to PAYLOAD_TOO_LARGE with an actionable message.
 * - Garbage / wrong-shape GET responses never propagate as usable data.
 */
import { ApiClient } from './apiClient.ts';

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

  return { passed, failed, logs };
}
