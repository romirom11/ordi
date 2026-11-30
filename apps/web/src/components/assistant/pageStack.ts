/**
 * Which record the assistant is told about when more than one is on screen
 * (plan 2026-11-28-001, R22): a record page underneath, and a panel opened
 * over it (a publication, a brand card, an idea). Each names itself while it
 * is mounted; the one on top wins, and closing it hands "here" back to the
 * one underneath instead of leaving the closed panel's record, or nothing.
 *
 * A panel outranks a page whatever order they mounted in: React runs a
 * child's effects before its parent's, so a page opened at a link that also
 * opens a panel registers after the panel does.
 */
import type { AssistantPageRef } from '../../lib/queries';

/** A page is a route's record; a panel is opened over a page. */
export type AssistantPageLayer = 'page' | 'panel';

export interface PageEntry {
  id: string;
  layer: AssistantPageLayer;
  page: AssistantPageRef;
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

/** The record "here" means: the newest panel, else the newest page, else none. */
export function currentPage(list: readonly PageEntry[]): AssistantPageRef | null {
  for (const layer of ['panel', 'page'] as const) {
    for (let i = list.length - 1; i >= 0; i--) if (list[i]!.layer === layer) return list[i]!.page;
  }
  return null;
}
