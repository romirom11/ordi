/**
 * Where the assistant panel is opened from (plan 2026-11-28-001, R22, R26):
 * the shortcut, the command palette, or the button on a record page. A record
 * page names itself with `useAssistantPage`, so a message sent while it is
 * open carries it, and "here" means that record.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { AssistantPageRef } from '../../lib/queries';

interface AssistantState {
  isOpen: boolean;
  /** Text to start the composer with (from the command palette). */
  draft: string;
  page: AssistantPageRef | null;
  open: (draft?: string) => void;
  close: () => void;
  toggle: () => void;
  setPage: (page: AssistantPageRef | null) => void;
}

const AssistantContext = createContext<AssistantState | null>(null);

export function AssistantProvider({ children }: { children: ReactNode }) {
  const [isOpen, setOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const [page, setPage] = useState<AssistantPageRef | null>(null);
  const open = useCallback((text?: string) => { setDraft(text ?? ''); setOpen(true); }, []);
  const close = useCallback(() => setOpen(false), []);
  const toggle = useCallback(() => setOpen((o) => !o), []);
  const value = useMemo(() => ({ isOpen, draft, page, open, close, toggle, setPage }), [isOpen, draft, page, open, close, toggle]);
  return <AssistantContext.Provider value={value}>{children}</AssistantContext.Provider>;
}

export function useAssistant(): AssistantState | null {
  return useContext(AssistantContext);
}

/** A record page tells the assistant it is open, for as long as it is mounted. */
export function useAssistantPage(page: AssistantPageRef | null): void {
  const ctx = useContext(AssistantContext);
  const setPage = ctx?.setPage;
  const key = page ? `${page.entityType}:${page.entityId}:${page.label ?? ''}` : '';
  useEffect(() => {
    if (!setPage || !page) return;
    setPage(page);
    return () => setPage(null);
    // The key covers the page's fields; the object itself is new each render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [setPage, key]);
}
