/**
 * The assistant's state in the shell (plan 2026-11-28-001, R22, R26): open or
 * closed, how it sits beside the page, which conversation it shows and what
 * waits in the others. The launcher, the shortcut and the command palette
 * open it; nothing else does.
 *
 * What is on screen names itself: a record page and a panel over it with
 * `AssistantHere`, a list or calendar with `useAssistantList`. A message sent
 * meanwhile carries it, so "here" means that record or list (pageStack.ts).
 */
import { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from 'react';
import type { AssistantPage } from '@ordi/shared';
import { useCan, useMe } from '../../lib/auth';
import { useNavigate, usePathname, useSearchParams } from '../../lib/router';
import { oneOfPref, usePersistedState } from '../../lib/prefs';
import { useInboxCount } from '../../lib/inbox';
import { useAssistantConversations, useAssistantStatus } from '../../lib/queries';
import { addToDraft, loadDraft, loadSkill, moveDraft, returnToDraft, saveDraft, saveSkill, type PickedSkill } from './drafts';
import { ASSISTANT_DEFAULT_WIDTH, assistantLayout, type AssistantMode } from './layout';
import { NO_NEWS, assistantNews, type AssistantNews } from './news';
import { restoreNewChats, sendEnded, sendStarted, showNew, startNew } from './newChats';
import { currentPage, registerPage, unregisterPage, type AssistantPageLayer, type PageEntry } from './pageStack';

interface AssistantState {
  isOpen: boolean;
  /** How it sits beside the page at this window width, and how wide. */
  mode: AssistantMode;
  width: number;
  setWidth: (px: number) => void;
  /** What "here" means: what the person chose to discuss, else the topmost thing a mounted page or panel named. */
  page: AssistantPage | null;
  /** The conversation the panel shows; null is a new one. */
  conversationId: string | null;
  selectConversation: (id: string | null) => void;
  /** Where its draft is: the conversation's id, or the name of the new one. */
  place: string;
  /** A message from `place` is on its way. */
  isSending: boolean;
  /** The place whose composer is on screen, which the panel keeps: null while it is closed or shows the list. */
  composerAt: RefObject<string | null>;
  /**
   * A message left `place`, and how it ended. These outlive the panel, which
   * may be closed before the answer comes.
   */
  sending: {
    started: (place: string) => void;
    /** Shows the conversation it went to only if the person is still in the composer it left from. */
    sent: (place: string, id: string) => void;
    /** The text and its skill are back in the draft of `place`. Answers whether it is on screen. */
    failed: (place: string, message: string, skill: PickedSkill | null, isNew: boolean) => boolean;
  };
  /** Opens a new conversation whose message was not sent. */
  showUnsent: (place: string) => void;
  /** Goes up when something outside the panel wants its composer: text was added to the draft, or a conversation is to be written. */
  draftRevision: number;
  news: AssistantNews;
  /** Off, or nothing to run it on: only someone who can set it up is offered it. */
  needsSetup: boolean;
  /** The round button is on screen: allowed, wanted, and the assistant is closed. */
  launcherShown: boolean;
  launcherPref: LauncherPref;
  setLauncherPref: (v: LauncherPref) => void;
  /** Opens a new conversation about `page`, for its first message; null when there is no assistant to ask. */
  discuss: ((page: AssistantPage) => void) | null;
  /** Opens a new conversation with the skill picked, for the person to add details and send; null when there is no assistant to ask. */
  runSkill: ((skill: PickedSkill) => void) | null;
  /** Open, on the conversation that needs the person if there is one, else where they were; `text` joins the draft. */
  open: (text?: string) => void;
  close: () => void;
  toggle: () => void;
}

type LauncherPref = 'show' | 'hide';

const AssistantContext = createContext<AssistantState | null>(null);

/** Apart from the state above, so naming a page does not re-render with it. */
const PagesContext = createContext<{ register: (entry: PageEntry) => void; unregister: (id: string) => void } | null>(null);

const CONVERSATION_KEY = 'ordi:assistant:conversation';

function rememberedConversation(): string | null {
  try { return localStorage.getItem(CONVERSATION_KEY); } catch { return null; }
}

function rememberConversation(id: string | null): void {
  try {
    if (id) localStorage.setItem(CONVERSATION_KEY, id);
    else localStorage.removeItem(CONVERSATION_KEY);
  } catch { /* private mode */ }
}

const onResize = (cb: () => void) => { window.addEventListener('resize', cb); return () => window.removeEventListener('resize', cb); };

export function AssistantProvider({ children }: { children: ReactNode }) {
  const can = useCan();
  const allowed = can('assistant.use');
  const userId = useMe().user.id;
  const [opened, setOpen] = useState(false);
  const isOpen = opened && allowed;
  // Access taken away while it is open closes it for good: getting it back opens nothing.
  useEffect(() => { if (!allowed) setOpen(false); }, [allowed]);
  const [conversationId, setConversationId] = useState<string | null>(rememberedConversation);
  const [draftRevision, setDraftRevision] = useState(0);
  const [pages, setPages] = useState<PageEntry[]>([]);
  const [preferred, setWidth] = usePersistedState<number>(
    'ordi:assistant:width', ASSISTANT_DEFAULT_WIDTH, (raw) => (typeof raw === 'number' && Number.isFinite(raw) ? raw : ASSISTANT_DEFAULT_WIDTH),
  );
  const [launcherPref, setLauncherPref] = usePersistedState<LauncherPref>('ordi:assistant:launcher', 'show', oneOfPref(['show', 'hide'], 'show'));
  // A string, so a resize that changes neither the mode nor the width renders nothing.
  const layout = useSyncExternalStore(onResize, () => {
    const l = assistantLayout(window.innerWidth, preferred);
    return `${l.mode}:${l.width}`;
  });
  const [mode, width] = layout.split(':') as [AssistantMode, string];

  const status = useAssistantStatus(allowed).data;
  const reason = status?.refusal?.reason;
  const needsSetup = reason === 'assistant_off' || reason === 'no_credential';
  const list = useAssistantConversations(false, allowed && !!status && !needsSetup).data;
  const unseen = useInboxCount(allowed).data?.suggestions ?? 0;
  const news = useMemo(() => (list ? assistantNews(list, unseen) : NO_NEWS), [list, unseen]);
  const launcherShown = allowed && !!status && !isOpen && launcherPref === 'show' && (!needsSetup || can('agents.manage'));

  const [about, setAbout] = useState<AssistantPage | null>(null);
  const hasDraft = useCallback((name: string) => !!loadDraft(userId, name).trim() || !!loadSkill(userId, name), [userId]);
  const [newChats, setNewChats] = useState(() => restoreNewChats(hasDraft));
  const place = conversationId ?? newChats.current;
  const isSending = newChats.sending.includes(place);
  const composerAt = useRef<string | null>(null);
  const selectConversation = useCallback((id: string | null) => {
    if (!id) setNewChats((s) => startNew(s, hasDraft));
    setConversationId(id); rememberConversation(id); setAbout(null);
  }, [hasDraft]);
  // Read when an answer comes back, maybe long after the render that asked.
  const now = useRef({ place });
  now.current = { place };
  const sending = useMemo<AssistantState['sending']>(() => ({
    started: (from) => { saveDraft(userId, from, ''); saveSkill(userId, from, null); setNewChats((s) => sendStarted(s, from)); },
    sent: (from, id) => {
      if (from !== id) moveDraft(userId, from, id);
      setNewChats((s) => sendEnded(s, from));
      // That was the message about it: "here" is the page again.
      if (now.current.place === from) setAbout(null);
      if (from !== id && composerAt.current === from) selectConversation(id);
    },
    failed: (from, message, skill, isNew) => {
      returnToDraft(userId, from, message, skill);
      setNewChats((s) => sendEnded(s, from, isNew));
      return composerAt.current === from;
    },
  }), [userId, selectConversation]);
  const showUnsent = useCallback((name: string) => {
    setNewChats((s) => showNew(s, name, hasDraft));
    setConversationId(null); rememberConversation(null); setAbout(null);
    setDraftRevision((n) => n + 1);
    setOpen(true);
  }, [hasDraft]);
  const open = useCallback((text?: string) => {
    if (text) {
      addToDraft(userId, place, text);
      setDraftRevision((n) => n + 1);
    } else if (news.conversationId || news.state === 'suggestion') {
      selectConversation(news.conversationId);
    }
    setOpen(true);
  }, [userId, place, news.conversationId, news.state, selectConversation]);
  const close = useCallback(() => { setOpen(false); setAbout(null); }, []);
  const canDiscuss = allowed && !!status && !needsSetup;
  const discuss = useMemo(() => (canDiscuss ? (what: AssistantPage) => {
    selectConversation(null);
    setAbout(what);
    setDraftRevision((n) => n + 1); // puts the cursor in the composer
    setOpen(true);
  } : null), [canDiscuss, selectConversation]);
  const runSkill = useMemo(() => (canDiscuss ? (skill: PickedSkill) => {
    // Which new conversation it is, before the skill makes one of them look written in.
    const next = startNew(newChats, hasDraft);
    setNewChats(next);
    setConversationId(null); rememberConversation(null); setAbout(null);
    saveSkill(userId, next.current, skill);
    setDraftRevision((n) => n + 1);
    setOpen(true);
  } : null), [canDiscuss, newChats, hasDraft, userId]);
  const toggle = useCallback(() => { if (isOpen) close(); else open(); }, [isOpen, open, close]);

  // A link to a conversation, as the messengers' answers carry it: opens it, and leaves the address clean.
  const linked = useSearchParams().get('assistant');
  const path = usePathname();
  const navigate = useNavigate();
  useEffect(() => {
    if (!linked || !allowed) return;
    selectConversation(linked);
    setOpen(true);
    navigate(path, { replace: true });
  }, [linked, allowed, selectConversation, navigate, path]);

  const registry = useMemo(() => ({
    register: (entry: PageEntry) => setPages((l) => registerPage(l, entry)),
    unregister: (id: string) => setPages((l) => unregisterPage(l, id)),
  }), []);
  const page = useMemo(() => about ?? currentPage(pages), [about, pages]);

  const value = useMemo(() => ({
    isOpen, mode, width: Number(width), setWidth, page, conversationId, selectConversation, draftRevision,
    place, isSending, composerAt, sending, showUnsent,
    news, needsSetup, launcherShown, launcherPref, setLauncherPref, discuss, runSkill, open, close, toggle,
  }), [isOpen, mode, width, setWidth, page, conversationId, selectConversation, draftRevision, place, isSending, sending, showUnsent, news, needsSetup, launcherShown, launcherPref, setLauncherPref, discuss, runSkill, open, close, toggle]);
  return (
    <PagesContext.Provider value={registry}>
      <AssistantContext.Provider value={value}>{children}</AssistantContext.Provider>
    </PagesContext.Provider>
  );
}

export function useAssistant(): AssistantState | null {
  return useContext(AssistantContext);
}

/** Tells the assistant `page` is open, for as long as the caller is mounted and `page` is set. */
function useAssistantPage(page: AssistantPage | null, layer: AssistantPageLayer): void {
  const registry = useContext(PagesContext);
  const id = useId();
  const key = page ? JSON.stringify(page) : '';
  // Updated in place while mounted, so a renamed record keeps its place under a panel opened after it.
  useEffect(() => {
    if (registry && key) registry.register({ id, layer, page: JSON.parse(key) as AssistantPage });
  }, [registry, id, layer, key]);
  // Gone when it unmounts or stops naming anything.
  const named = !!page;
  useEffect(() => {
    if (!registry || !named) return;
    return () => registry.unregister(id);
  }, [registry, id, named]);
}

/** The record a page shows ("here"), or a side panel over it with `layer="panel"`. Draws nothing. */
export function AssistantHere({ page, layer = 'page' }: { page: AssistantPage; layer?: 'page' | 'panel' }) {
  useAssistantPage(page, layer);
  return null;
}

/** The list or calendar on screen and what narrows it; null while there is none. */
export function useAssistantList(page: Extract<AssistantPage, { view: unknown }> | null): void {
  useAssistantPage(page, 'list');
}
