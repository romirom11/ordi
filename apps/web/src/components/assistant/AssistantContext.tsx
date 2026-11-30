/**
 * Where the assistant panel is opened from (plan 2026-11-28-001, R22, R26):
 * the shortcut, the command palette, or the button on a record page. A record
 * page names itself with `useAssistantPage`, so a message sent while it is
 * open carries it, and "here" means that record. A panel over a page (a
 * publication, a brand card, an idea) names itself the same way; while it is
 * open it is "here", and closing it hands "here" back to the page (pageStack.ts).
 */
import { createContext, useCallback, useContext, useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import type { AssistantPageRef } from '../../lib/queries';
import { currentPage, registerPage, unregisterPage, type AssistantPageLayer, type PageEntry } from './pageStack';

interface AssistantState {
  isOpen: boolean;
  /** Text to start the composer with (from the command palette). */
  draft: string;
  /** The record "here" means: the topmost one named by a mounted page or panel. */
  page: AssistantPageRef | null;
  open: (draft?: string) => void;
  close: () => void;
  toggle: () => void;
  registerPage: (entry: PageEntry) => void;
  unregisterPage: (id: string) => void;
}

const AssistantContext = createContext<AssistantState | null>(null);

export function AssistantProvider({ children }: { children: ReactNode }) {
  const [isOpen, setOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const [pages, setPages] = useState<PageEntry[]>([]);
  const open = useCallback((text?: string) => { setDraft(text ?? ''); setOpen(true); }, []);
  const close = useCallback(() => setOpen(false), []);
  const toggle = useCallback(() => setOpen((o) => !o), []);
  const register = useCallback((entry: PageEntry) => setPages((list) => registerPage(list, entry)), []);
  const unregister = useCallback((id: string) => setPages((list) => unregisterPage(list, id)), []);
  const page = useMemo(() => currentPage(pages), [pages]);
  const value = useMemo(
    () => ({ isOpen, draft, page, open, close, toggle, registerPage: register, unregisterPage: unregister }),
    [isOpen, draft, page, open, close, toggle, register, unregister],
  );
  return <AssistantContext.Provider value={value}>{children}</AssistantContext.Provider>;
}

export function useAssistant(): AssistantState | null {
  return useContext(AssistantContext);
}

/**
 * A record page or panel tells the assistant it is open, for as long as it is
 * mounted and `page` is set. A panel passes `layer: 'panel'`, so it is "here"
 * over the page beneath it until it closes.
 */
export function useAssistantPage(page: AssistantPageRef | null, layer: AssistantPageLayer = 'page'): void {
  const ctx = useContext(AssistantContext);
  const register = ctx?.registerPage;
  const unregister = ctx?.unregisterPage;
  const id = useId();
  const key = page ? `${page.entityType}:${page.entityId}:${page.label ?? ''}` : '';
  // Updated in place while mounted, so a renamed record keeps its place under a panel opened after it.
  useEffect(() => {
    if (!register || !page) return;
    register({ id, layer, page: { entityType: page.entityType, entityId: page.entityId, label: page.label ?? null } });
    // The key covers the page's fields; the object itself is new each render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [register, id, layer, key]);
  // Gone when it unmounts or stops naming a record.
  useEffect(() => {
    if (!unregister || !page) return;
    return () => unregister(id);
  }, [unregister, id, !!page]); // eslint-disable-line react-hooks/exhaustive-deps
}
