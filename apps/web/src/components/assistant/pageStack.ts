/**
 * What the assistant is told is open when more than one thing is on screen
 * (plan 2026-11-28-001, R22): a record page underneath, a list on it (a
 * project's tasks with their filters), and a panel opened over both (a
 * publication, a brand card, an idea). Each names itself while it is
 * mounted; the one on top wins, and closing it hands "here" back to the one
 * underneath instead of leaving the closed panel's record, or nothing.
 *
 * A panel outranks a list and a list its page, whatever order they mounted in: React runs a
 * child's effects before its parent's, so a page opened at a link that also
 * opens a panel registers after the panel does.
 */
import type { AssistantPage } from '@ordi/shared';

/** A page is a route's record; a list is shown on a page or is one; a panel is opened over them. */
export type AssistantPageLayer = 'page' | 'list' | 'panel';

export interface PageEntry {
  id: string;
  layer: AssistantPageLayer;
  page: AssistantPage;
}

/** Add or update an entry. An update keeps its place, so renaming a record does not lift it above a panel opened after it. */
export function registerPage(list: readonly PageEntry[], entry: PageEntry): PageEntry[] {
  const at = list.findIndex((e) => e.id === entry.id);
  if (at === -1) return [...list, entry];
  const next = list.slice();
  next[at] = entry;
  return next;
}

export function unregisterPage(list: readonly PageEntry[], id: string): PageEntry[] {
  return list.some((e) => e.id === id) ? list.filter((e) => e.id !== id) : (list as PageEntry[]);
}

/** What "here" means: the newest panel, else the newest list, else the newest page, else nothing. */
export function currentPage(list: readonly PageEntry[]): AssistantPage | null {
  for (const layer of ['panel', 'list', 'page'] as const) {
    for (let i = list.length - 1; i >= 0; i--) if (list[i]!.layer === layer) return list[i]!.page;
  }
  return null;
}

/** Tells one thing "here" can mean from another; a changed filter or a renamed record is still the same one. */
export function pageIdentity(page: AssistantPage | null): string {
  if (!page) return '';
  return 'view' in page ? `${page.view}:${page.project?.id ?? ''}` : `${page.entityType}:${page.entityId}`;
}
