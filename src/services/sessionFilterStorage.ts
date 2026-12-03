/**
 * @file sessionFilterStorage.ts
 * Typed sessionStorage persistence for view-level filters across in-app
 * navigation. Filters survive route/tab switches within the same browser
 * session and reset cleanly on explicit reset or when switching from one
 * active school session to another.
 */
import { useEffect, useRef } from 'react';

export const FILTER_STORAGE_KEYS = {
  dashboard: 'orm_filters_dashboard',
  requests: 'orm_filters_requests',
  planning: 'orm_filters_planning',
  slots: 'orm_filters_slots',
  exceptions: 'orm_filters_exceptions',
  students: 'orm_filters_students',
} as const;

export type SessionFilterKey = (typeof FILTER_STORAGE_KEYS)[keyof typeof FILTER_STORAGE_KEYS];

function getSessionStorage(): Storage | null {
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      return window.sessionStorage;
    }
  } catch {
    /* storage blocked (private mode / SSR / test) */
  }
  return null;
}

export function readSessionFilters<T extends Record<string, unknown>>(
  key: SessionFilterKey,
  expectedSessionId?: string
): Partial<T> | null {
  const storage = getSessionStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const storedSession = typeof parsed.sessionId === 'string' ? parsed.sessionId : '';
    if (expectedSessionId && storedSession && storedSession !== expectedSessionId) {
      return null;
    }
    return parsed as Partial<T>;
  } catch {
    return null;
  }
}

export function writeSessionFilters<T extends Record<string, unknown>>(
  key: SessionFilterKey,
  value: T
): void {
  const storage = getSessionStorage();
  if (!storage) return;
  try {
    storage.setItem(key, JSON.stringify(value));
  } catch {
    /* quota / private mode */
  }
}

export function clearSessionFilters(key: SessionFilterKey): void {
  const storage = getSessionStorage();
  if (!storage) return;
  try {
    storage.removeItem(key);
  } catch {
    /* ignore */
  }
}

/**
 * Invokes `onSwitch` ONLY when the active school session transitions from
 * one loaded non-empty session ID to a different non-empty session ID.
 * Never fires on initial mount or when `sessionId` settles from undefined -> id.
 */
export function useSessionSwitchReset(
  sessionId: string | undefined,
  onSwitch: (prevId: string, nextId: string) => void
): void {
  const prevRef = useRef<string | undefined>(sessionId);
  const onSwitchRef = useRef(onSwitch);
  onSwitchRef.current = onSwitch;

  useEffect(() => {
    if (!sessionId) return;
    const prev = prevRef.current;
    if (prev && prev !== sessionId) {
      onSwitchRef.current(prev, sessionId);
    }
    prevRef.current = sessionId;
  }, [sessionId]);
}
