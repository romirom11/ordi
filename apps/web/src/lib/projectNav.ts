/**
 * Getting back to a project's work in one click: the projects a person pinned
 * (on the server, so they follow them across devices) and the ones they were
 * in last, with the section they left each on (on this device).
 */
import { useCallback, useSyncExternalStore } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { projectPath } from '@ordi/shared';
import { api } from './api';
import { useMe } from './auth';

export interface NavProject { id: string; key: string; name: string; status: string; pinned?: number | null }

/** Projects and task pages both live under /projects/:id. */
export const projectIdOf = (path: string): string | null => /^\/projects\/([^/]+)/.exec(path)?.[1] ?? null;

/* ── Where the person was ── */

export const PROJECT_SECTIONS = ['overview', 'tasks', 'plan', 'intake'] as const;
export type ProjectSection = typeof PROJECT_SECTIONS[number];
/** `at`: when they were last there; the order of the visits is the order of the rows. */
export interface Visit { id: string; section?: ProjectSection; at?: number }
/** The projects the menu shows now. */
export interface Shown { pinned: readonly string[]; recent: readonly string[] }

const REMEMBERED = 30;
/** Recent projects shown beside the pins. */
export const RECENT_SHOWN = 3;

/** A link to a section; the overview is the project's own address. */
export const sectionPath = (id: string, section: ProjectSection): string =>
  (section === 'overview' ? projectPath(id) : `${projectPath(id)}?section=${section}`);

/** The section a project's address shows; null for a page inside it (a task) or a panel over it (settings). */
export function sectionOf(path: string, raw: string | null): ProjectSection | null {
  if (path.split('/').filter(Boolean).length !== 2 || raw === 'settings') return null;
  if (raw === 'cycles') return 'plan'; // the plan's old name
  return PROJECT_SECTIONS.find((s) => s === raw) ?? 'overview';
}

/**
 * The visits after one more. A project already on show keeps its place, so
 * the rows do not move under the pointer; any other goes to the top, and the
 * recent one left alone the longest makes room for it.
 */
export function visited(list: readonly Visit[], id: string, section: ProjectSection | null, shown: Shown, now = Date.now()): Visit[] {
  const known = list.find((v) => v.id === id);
  const visit: Visit = { id, section: section ?? known?.section, at: now };
  if (known && (shown.recent.includes(id) || shown.pinned.includes(id))) return list.map((v) => (v === known ? visit : v));
  const others = list.filter((v) => v.id !== id);
  if (shown.pinned.includes(id) || shown.recent.length < RECENT_SHOWN) return [visit, ...others].slice(0, REMEMBERED);
  const rows = others.filter((v) => shown.recent.includes(v.id));
  const oldest = rows.reduce((a, b) => ((b.at ?? 0) < (a.at ?? 0) ? b : a), rows[0]!);
  return [visit, ...rows.filter((v) => v !== oldest), oldest, ...others.filter((v) => !rows.includes(v))].slice(0, REMEMBERED);
}

/** The pins in their order, then the latest others; a project the person cannot open is in neither. */
export function navProjects(projects: readonly NavProject[], visits: readonly Visit[]): { pinned: NavProject[]; recent: NavProject[] } {
  const isPinned = (p: NavProject) => typeof p.pinned === 'number';
  const byId = new Map(projects.map((p) => [p.id, p]));
  return {
    pinned: projects.filter(isPinned).sort((a, b) => a.pinned! - b.pinned!),
    recent: visits.flatMap((v) => byId.get(v.id) ?? []).filter((p) => !isPinned(p) && p.status !== 'archived').slice(0, RECENT_SHOWN),
  };
}

const visitsKey = (userId: string) => `ordi:projects:recent:${userId}`;
const listeners = new Set<() => void>();
let cache: { key: string; raw: string | null; list: Visit[] } | null = null;

function readVisits(key: string): Visit[] {
  let raw: string | null = null;
  try { raw = localStorage.getItem(key); } catch {
    // No storage: what this page load remembers, the same array each time.
    if (cache?.key !== key) cache = { key, raw: null, list: [] };
    return cache.list;
  }
  if (cache?.key === key && cache.raw === raw) return cache.list;
  let list: Visit[] = [];
  try {
    const parsed = JSON.parse(raw ?? '[]') as unknown;
    if (Array.isArray(parsed)) {
      list = parsed.filter((v): v is Visit => typeof v?.id === 'string')
        .map((v) => ({ id: v.id, section: PROJECT_SECTIONS.find((s) => s === v.section), at: typeof v.at === 'number' ? v.at : undefined }));
    }
  } catch { /* not ours: start over */ }
  cache = { key, raw, list };
  return list;
}

function subscribe(onChange: () => void): () => void {
  listeners.add(onChange);
  window.addEventListener('storage', onChange); // another window of the same browser
  return () => { listeners.delete(onChange); window.removeEventListener('storage', onChange); };
}

export function useProjectVisits(): { visits: Visit[]; visit: (id: string, section: ProjectSection | null, shown: Shown) => void } {
  const key = visitsKey(useMe().user.id);
  const visits = useSyncExternalStore(subscribe, () => readVisits(key));
  const visit = useCallback((id: string, section: ProjectSection | null, shown: Shown) => {
    const list = visited(readVisits(key), id, section, shown);
    const raw = JSON.stringify(list);
    if (cache?.key === key && cache.raw === raw) return;
    cache = { key, raw, list };
    try { localStorage.setItem(key, raw); } catch { /* private mode: until the reload */ }
    for (const l of listeners) l();
  }, [key]);
  return { visits, visit };
}

/** Where a click on a project in the menu leads: where they left it, the first time its tasks. */
export const returnPath = (id: string, visits: readonly Visit[]): string =>
  sectionPath(id, visits.find((v) => v.id === id)?.section ?? 'tasks');

/* ── Pins ── */

const fetchProjects = () => api.get<{ data: NavProject[] }>('/projects').then((r) => r.data);

/**
 * The projects the person can open, as every list of them reads them. The
 * menu is never closed, so it looks again by itself (`live`): nothing tells
 * it that a project was closed to the person or deleted.
 */
export function useNavProjects({ live = false } = {}) {
  return useQuery<NavProject[]>({
    queryKey: ['projects'], queryFn: fetchProjects, staleTime: 60_000,
    ...(live ? { refetchInterval: 5 * 60_000, refetchOnWindowFocus: true } : {}),
  });
}

/** `project`'s place in the menu becomes `to`; null takes it off. The rest close up or make room. */
export function repinned<T extends { id: string; pinned?: number | null }>(projects: readonly T[], id: string, to: number | null): T[] {
  const order = projects.filter((p) => typeof p.pinned === 'number' && p.id !== id).sort((a, b) => a.pinned! - b.pinned!).map((p) => p.id);
  if (to !== null) order.splice(to, 0, id);
  return projects.map((p) => ({ ...p, pinned: order.includes(p.id) ? order.indexOf(p.id) : null }));
}

/** Pin changes on their way: until the last one lands, the list on screen is ahead of the server's. */
export const PIN_MUTATION = ['project-pins'];

/** Pin at a place (the end without one), move, or unpin with null. Sent one after another, shown at once. */
export function useSetPin() {
  const qc = useQueryClient();
  return useMutation({
    mutationKey: PIN_MUTATION,
    scope: { id: 'project-pins' },
    mutationFn: ({ id, to }: { id: string; to: number | null | 'last' }) =>
      (to === null ? api.del(`/projects/${id}/pin`) : api.post(`/projects/${id}/pin`, to === 'last' ? {} : { position: to })),
    onMutate: async ({ id, to }) => {
      await qc.cancelQueries({ queryKey: ['projects'] });
      qc.setQueryData<NavProject[]>(['projects'], (list) => list && repinned(list, id, to === 'last' ? list.length : to));
    },
    // Read again, after a failure too: putting an old list back would undo the changes made since.
    onSettled: () => { if (qc.isMutating({ mutationKey: PIN_MUTATION }) === 1) void qc.invalidateQueries({ queryKey: ['projects'] }); },
  });
}
