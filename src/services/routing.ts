/**
 * @file routing.ts
 * Page URLs for the workspace (history-mode routing without a router
 * dependency). Each main section owns a stable path; App syncs section
 * state with the address bar (pushState + popstate), so pages open directly,
 * survive refresh, and support Back/Forward/new-tab. Production hosting
 * serves index.html for all non-/api paths (vercel.json rewrites), and the
 * Vite dev server falls back to index.html the same way.
 */
import type { NavSection } from '../components/layout/Sidebar.tsx';

export const SECTION_PATHS: Record<NavSection, string> = {
  dashboard: '/dashboard',
  requests: '/requests',
  exceptions: '/exceptions',
  sessions: '/sessions',
  timetable: '/timetable',
  slots: '/slots',
  students: '/students',
  teachers: '/teachers',
  imports: '/imports',
  settings: '/settings',
  more: '/more',
};

const PATH_SECTIONS: Record<string, NavSection> = Object.fromEntries(
  Object.entries(SECTION_PATHS).map(([section, path]) => [path, section as NavSection])
);

/** Section for a pathname, or null when unknown (caller defaults to dashboard). */
export function sectionFromPath(pathname: string): NavSection | null {
  const clean = (pathname || '/').split('?')[0].replace(/\/+$/, '') || '/';
  if (clean === '/') return 'dashboard';
  return PATH_SECTIONS[clean] || null;
}

export interface RequestsUrlState {
  treatment: string;
  q: string;
}

/** Reads shareable Requests state (?treatment=, ?q=) from a query string. */
export function parseRequestsQuery(search: string): RequestsUrlState {
  const params = new URLSearchParams(search || '');
  return {
    treatment: (params.get('treatment') || 'ALL').slice(0, 32),
    q: (params.get('q') || '').slice(0, 200),
  };
}

/** Builds a section URL, embedding shareable Requests state when relevant. */
export function pathForSection(section: NavSection, opts?: { treatment?: string; q?: string }): string {
  const base = SECTION_PATHS[section] || '/dashboard';
  if (section !== 'requests' || !opts) return base;
  const params = new URLSearchParams();
  if (opts.treatment && opts.treatment !== 'ALL') params.set('treatment', opts.treatment);
  if (opts.q) params.set('q', opts.q);
  const qs = params.toString();
  return qs ? `${base}?${qs}` : base;
}
