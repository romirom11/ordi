/**
 * The person's conversations (plan 2026-12-24-003, U6): each says where it
 * stands, those that need them first, and a search over titles and messages
 * that reads the archive too. The state is always in words; its mark is the
 * launcher's, for a quick look.
 */
import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Archive, ArchiveRestore, CircleAlert, Clock, Search, ShieldAlert } from 'lucide-react';
import { ASSISTANT_SEARCH_MIN, MESSENGER_NAMES } from '@ordi/shared';
import { api, ApiError } from '../../lib/api';
import { useT, extendDict } from '../../lib/i18n';
import { ASSISTANT_SEARCH_KEY, useAssistantConversations, useAssistantSearch, type AssistantConversation, type AssistantConversationMatch } from '../../lib/queries';
import { useDebounced } from '../../lib/useDebounced';
import { Button, EmptyState, Input, Skeleton, Spinner, cn, fmtRelative } from '../ui';
import { toast } from '../overlays';
import { splitMatches } from './matches';
import { byNeed, conversationState, withLiveState, type ConversationState } from './news';

extendDict({
  en: {
    'assistant.state.approval': 'Needs your approval',
    'assistant.state.answer': 'New answer',
    'assistant.state.failed': 'The answer failed',
    'assistant.state.working': 'Working',
    'assistant.state.waiting': 'Waiting to start',
    'assistant.state.waiting_quota': 'Waiting for Claude’s limit to reset',
    'assistant.archivedMark': 'Archived',
    'assistant.showArchived': 'Archived',
    'assistant.showActive': 'Active',
    'assistant.noConversations': 'No conversations yet',
    'assistant.noArchived': 'Nothing archived',
    'assistant.archive': 'Archive',
    'assistant.unarchive': 'Restore',
    'assistant.search': 'Search conversations',
    'assistant.nothingFound': 'Nothing found',
    'assistant.nothingFoundHint': 'The search looks for these words in titles and messages, archived conversations too.',
    'assistant.failedToSave': 'Could not save the change',
  },
  uk: {
    'assistant.state.approval': 'Потрібне ваше погодження',
    'assistant.state.answer': 'Нова відповідь',
    'assistant.state.failed': 'Відповідь не вдалася',
    'assistant.state.working': 'Працює',
    'assistant.state.waiting': 'Чекає своєї черги',
    'assistant.state.waiting_quota': 'Чекає, доки оновиться ліміт Claude',
    'assistant.archivedMark': 'В архіві',
    'assistant.showArchived': 'Архів',
    'assistant.showActive': 'Активні',
    'assistant.noConversations': 'Розмов ще немає',
    'assistant.noArchived': 'В архіві нічого немає',
    'assistant.archive': 'В архів',
    'assistant.unarchive': 'Відновити',
    'assistant.search': 'Пошук у розмовах',
    'assistant.nothingFound': 'Нічого не знайдено',
    'assistant.nothingFoundHint': 'Пошук шукає ці слова в назвах і повідомленнях, зокрема в архіві.',
    'assistant.failedToSave': 'Не вдалося зберегти зміну',
  },
});

/** The words for a turn that has not started: it waits for its place, or for Claude's limit. */
export function waitingKey(runStatus: string | undefined): string {
  return runStatus === 'waiting_quota' ? 'assistant.state.waiting_quota' : 'assistant.state.waiting';
}

const TONE: Record<ConversationState, string> = {
  approval: 'text-warning', answer: 'text-primary', failed: 'text-destructive', working: 'text-muted-foreground', waiting: 'text-muted-foreground', idle: '',
};

function StateMark({ state }: { state: ConversationState }) {
  if (state === 'approval') return <ShieldAlert size={12} aria-hidden className="shrink-0" />;
  if (state === 'failed') return <CircleAlert size={12} aria-hidden className="shrink-0" />;
  if (state === 'waiting') return <Clock size={12} aria-hidden className="shrink-0" />;
  if (state === 'working') return <Spinner className="h-3 w-3 shrink-0" />;
  return <span aria-hidden className="mx-0.5 h-2 w-2 shrink-0 rounded-full bg-current" />;
}

export function ConversationList({ onOpen, currentId, query, onQuery, focusSearch }: {
  /** At `messageId` when a search found it there. */
  onOpen: (id: string, messageId?: string) => void;
  currentId: string | null;
  /** Kept by the panel, so coming back from a result finds the others. */
  query: string;
  onQuery: (q: string) => void;
  focusSearch: boolean;
}) {
  const t = useT();
  const qc = useQueryClient();
  const [archived, setArchived] = useState(false);
  const wanted = query.trim();
  const settled = useDebounced(wanted);
  const searching = wanted.length >= ASSISTANT_SEARCH_MIN;
  const searchQ = useAssistantSearch(searching ? settled : '');
  const hits = searchQ.data ?? [];
  const activeQ = useAssistantConversations(false);
  const archivedQ = useAssistantConversations(true, searching ? hits.some((c) => c.archived) : archived);
  const listQ = archived ? archivedQ : activeQ;
  const archive = useMutation({
    mutationFn: (c: AssistantConversation) => api.patch(`/assistant/conversations/${c.id}`, { archived: !c.archived }),
    onSettled: () => Promise.all([qc.invalidateQueries({ queryKey: ['assistant'] }), qc.invalidateQueries({ queryKey: ASSISTANT_SEARCH_KEY })]),
    onError: (e) => toast.error(e instanceof ApiError ? e.message : t('assistant.failedToSave')),
  });
  const shownQ = searching ? searchQ : listQ;
  // By recency the archive too: nothing in it is news.
  const rows: AssistantConversationMatch[] = searching
    ? withLiveState(hits, [...activeQ.data ?? [], ...archivedQ.data ?? []])
    : (archived ? listQ.data ?? [] : byNeed(listQ.data ?? [])).map((c) => ({ ...c, match: null }));
  // Still on its way for what is typed now.
  const stale = searching && (settled !== wanted || searchQ.isPlaceholderData);
  return (
    <div className="p-2">
      <div className="relative mb-2">
        <Search size={13} aria-hidden className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-faint" />
        <Input
          role="searchbox"
          autoFocus={focusSearch}
          value={query}
          maxLength={200}
          onChange={(e) => onQuery(e.target.value)}
          onKeyDown={(e) => {
            // The first Escape clears the search, the next one closes the assistant.
            if (e.key === 'Escape' && query) { e.preventDefault(); onQuery(''); }
          }}
          placeholder={t('assistant.search')}
          aria-label={t('assistant.search')}
          className="pl-8"
        />
      </div>
      {!searching && (
        <div className="mb-2 flex gap-1">
          <Button size="xs" variant={archived ? 'ghost' : 'outline'} aria-pressed={!archived} onClick={() => setArchived(false)}>{t('assistant.showActive')}</Button>
          <Button size="xs" variant={archived ? 'outline' : 'ghost'} aria-pressed={archived} onClick={() => setArchived(true)}>{t('assistant.showArchived')}</Button>
        </div>
      )}
      {shownQ.isError ? (
        <EmptyState title={t('common.error')} />
      ) : rows.length === 0 && (shownQ.isLoading || stale) ? (
        <div className="space-y-1.5">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-9" />)}</div>
      ) : rows.length === 0 ? (
        searching
          ? <div role="status"><EmptyState title={t('assistant.nothingFound')} hint={t('assistant.nothingFoundHint')} /></div>
          : <EmptyState title={archived ? t('assistant.noArchived') : t('assistant.noConversations')} />
      ) : (
        <ul className={cn('space-y-0.5', stale && 'opacity-60')}>
          {rows.map((c) => (
            <Row
              key={c.id} conversation={c} current={c.id === currentId} query={searching ? wanted : ''}
              onOpen={() => onOpen(c.id, c.match?.messageId)} onArchive={() => archive.mutate(c)}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

function Row({ conversation: c, current, query, onOpen, onArchive }: {
  conversation: AssistantConversationMatch; current: boolean; query: string; onOpen: () => void; onArchive: () => void;
}) {
  const t = useT();
  const state = conversationState(c);
  const words = state === 'waiting' ? t(waitingKey(c.activeRun?.status)) : t(`assistant.state.${state}`);
  return (
    <li className={cn('group flex items-center gap-1 rounded-md pr-1 text-[13px] hover:bg-muted', current && 'bg-muted')}>
      <button type="button" aria-current={current || undefined} onClick={onOpen} className="min-w-0 flex-1 rounded-md px-2 py-1.5 text-left">
        <span className={cn('block truncate', (c.unread || c.pendingApprovals > 0) && 'font-medium')}>
          <Marked text={c.title || c.preview || t('assistant.untitled')} query={query} />
        </span>
        {c.match && <span className="mt-0.5 line-clamp-2 text-xs text-muted-foreground"><Marked text={c.match.snippet} query={query} /></span>}
        <span className="mt-0.5 flex min-w-0 items-center gap-1 text-[11px] text-faint">
          {state !== 'idle' && (
            <>
              <span className={cn('flex min-w-0 items-center gap-1', TONE[state])}><StateMark state={state} /><span className="truncate">{words}</span></span>
              <span aria-hidden>·</span>
            </>
          )}
          {c.archived && query && <><span className="shrink-0">{t('assistant.archivedMark')}</span><span aria-hidden>·</span></>}
          {c.channel && <><span className="shrink-0">{MESSENGER_NAMES[c.channel.provider]}</span><span aria-hidden>·</span></>}
          <span className="shrink-0">{fmtRelative(c.lastMessageAt)}</span>
        </span>
      </button>
      {/* A finger has no hover to bring it out. */}
      <Button
        size="xs" variant="ghost" aria-label={c.archived ? t('assistant.unarchive') : t('assistant.archive')} title={c.archived ? t('assistant.unarchive') : t('assistant.archive')}
        onClick={onArchive} className="opacity-0 focus-visible:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100"
      >
        {c.archived ? <ArchiveRestore size={13} /> : <Archive size={13} />}
      </Button>
    </li>
  );
}

function Marked({ text, query }: { text: string; query: string }) {
  if (!query) return <>{text}</>;
  return <>{splitMatches(text, query).map((p, i) => (p.hit ? <mark key={i} className="rounded-sm bg-primary/20 text-foreground">{p.text}</mark> : p.text))}</>;
}
