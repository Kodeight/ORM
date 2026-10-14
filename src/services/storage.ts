import {
  ExceptionItem,
  MakeUpRequest,
  MakeUpSlot,
  SchoolSession,
  Student,
  Teacher,
  TimetableSlot,
} from '../types/index.ts';
import {
  INITIAL_EXCEPTIONS,
  INITIAL_MAKEUP_SLOTS,
  INITIAL_REQUESTS,
  INITIAL_SCHOOL_SESSIONS,
  INITIAL_STUDENTS,
  INITIAL_TEACHERS,
  INITIAL_TIMETABLE,
} from './mockData.ts';
import { DEFAULT_SCHEDULING_CONFIG, SchedulingRuleConfig } from './schedulingEngine.ts';
import { enrichSessionsWithComputedStatus } from './sessionService.ts';

const STORAGE_KEY_PREFIX = 'odak_rattrapage_';

function getStored<T>(key: string, fallback: T): T {
  try {
    const item = localStorage.getItem(STORAGE_KEY_PREFIX + key);
    return item ? JSON.parse(item) : fallback;
  } catch {
    return fallback;
  }
}

function setStored<T>(key: string, value: T): void {
  try {
    localStorage.setItem(STORAGE_KEY_PREFIX + key, JSON.stringify(value));
  } catch (e) {
    console.error('Storage error', e);
  }
}

export class AppState {
  static getActiveSessionId(): string {
    return getStored<string>('activeSessionId', 'sess-sept-2026');
  }

  static setActiveSessionId(id: string): void {
    setStored('activeSessionId', id);
  }

  static getSchoolSessions(): SchoolSession[] {
    const sessions = getStored<SchoolSession[]>('schoolSessions', INITIAL_SCHOOL_SESSIONS);
    return enrichSessionsWithComputedStatus(sessions);
  }

  static saveSchoolSessions(sessions: SchoolSession[]): void {
    const enriched = enrichSessionsWithComputedStatus(sessions);
    setStored('schoolSessions', enriched);
  }

  static getTeachers(): Teacher[] {
    return getStored<Teacher[]>('teachers', INITIAL_TEACHERS);
  }

  static getStudents(): Student[] {
    return getStored<Student[]>('students', INITIAL_STUDENTS);
  }

  static getTimetable(): TimetableSlot[] {
    return getStored<TimetableSlot[]>('timetable', INITIAL_TIMETABLE);
  }

  static getSlots(): MakeUpSlot[] {
    return getStored<MakeUpSlot[]>('makeupSlots', INITIAL_MAKEUP_SLOTS);
  }

  static saveSlots(slots: MakeUpSlot[]): void {
    setStored('makeupSlots', slots);
  }

  static getRequests(): MakeUpRequest[] {
    return getStored<MakeUpRequest[]>('requests', INITIAL_REQUESTS);
  }

  static saveRequests(requests: MakeUpRequest[]): void {
    setStored('requests', requests);
  }

  static getExceptions(): ExceptionItem[] {
    return getStored<ExceptionItem[]>('exceptions', INITIAL_EXCEPTIONS);
  }

  static saveExceptions(exceptions: ExceptionItem[]): void {
    setStored('exceptions', exceptions);
  }

  static getSchedulingConfig(): SchedulingRuleConfig {
    return getStored<SchedulingRuleConfig>('schedulingConfig', DEFAULT_SCHEDULING_CONFIG);
  }

  static saveSchedulingConfig(config: SchedulingRuleConfig): void {
    setStored('schedulingConfig', config);
  }

  static getAuth(): { isAuthenticated: boolean; user: { name: string; email: string; role: string } | null } {    return getStored('auth', {
      isAuthenticated: true,
      user: {
        name: 'Coordinateur Pédagogique ODAK',
        email: 'odak.pedago.assistance@gmail.com',
        role: 'ADMINISTRATEUR',
      },
    });
  }

  static saveAuth(auth: { isAuthenticated: boolean; user: { name: string; email: string; role: string } | null }): void {
    setStored('auth', auth);
  }

  /** Desktop sidebar collapse preference (desktop only — mobile uses More page). */
  static getSidebarCollapsed(): boolean {
    return getStored<boolean>('sidebarCollapsed', false);
  }

  static setSidebarCollapsed(collapsed: boolean): void {
    setStored('sidebarCollapsed', collapsed);
  }

  /** Requests-table layout preference: column order + widths (no content). */
  static getRequestsTableLayout(): { order: string[]; widths: Record<string, number> } | null {
    return getStored<{ order: string[]; widths: Record<string, number> } | null>('requestsTableLayout', null);
  }

  static saveRequestsTableLayout(layout: { order: string[]; widths: Record<string, number> }): void {
    setStored('requestsTableLayout', layout);
  }

  /** Appearance preference: 'dark' default approved design, 'light' optional. */
  static getTheme(): 'dark' | 'light' {
    const v = getStored<string>('theme', 'dark');
    return v === 'light' ? 'light' : 'dark';
  }

  static setTheme(theme: 'dark' | 'light'): void {
    setStored('theme', theme);
  }

  static resetAllToDefaults(): void {
    localStorage.removeItem(STORAGE_KEY_PREFIX + 'activeSessionId');
    localStorage.removeItem(STORAGE_KEY_PREFIX + 'schoolSessions');
    localStorage.removeItem(STORAGE_KEY_PREFIX + 'teachers');
    localStorage.removeItem(STORAGE_KEY_PREFIX + 'students');
    localStorage.removeItem(STORAGE_KEY_PREFIX + 'timetable');
    localStorage.removeItem(STORAGE_KEY_PREFIX + 'makeupSlots');
    localStorage.removeItem(STORAGE_KEY_PREFIX + 'requests');
    localStorage.removeItem(STORAGE_KEY_PREFIX + 'exceptions');
    localStorage.removeItem(STORAGE_KEY_PREFIX + 'schedulingConfig');
  }
}
