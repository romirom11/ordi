/**
 * The ordi assistant's panel (plan 2026-11-28-001, R21, R26-R28). A side
 * panel beside the page, not a dialog: the person keeps the record open that
 * "here" means. It lists their conversations, streams the turn that is
 * running as readable lines of tool activity and the text so far, shows the
 * cards of actions waiting for their approval, and has Stop.
 *
 * Answers are Markdown drawn by the read-only renderer (answer.ts): no HTML
 * from the model reaches the page (KD9). Everything the assistant does, it
 * does with the person's own access – the API holds it to that.
 */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Archive, ArchiveRestore, ArrowUp, Eye, History, MessageSquarePlus, Pencil, ShieldAlert, Sparkles, Square, Wrench, X,
} from 'lucide-react';
import { api, ApiError, appOrigin } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { useT, extendDict } from '../../lib/i18n';
import {
  useAssistantConversation, useAssistantConversations, useAssistantStatus, useAssistantTurnEvents,
  type AssistantConversation, type AssistantConversationDetail, type AssistantMessage, type AssistantRefusal,
} from '../../lib/queries';
import { Button, EmptyState, Input, Kbd, Skeleton, Spinner, Textarea, cn, fmtRelative } from '../ui';
import { toast } from '../overlays';
import { RichText } from '../richtext/RichText';
import { ProposalCard } from '../task/ProposalCard';
import { MOD } from '../../lib/shortcuts';
import { KEEP_ATTR } from '../../lib/overlayA11y';
import { activityLines, answerDoc, streamingText, type ActivityLine } from './answer';
import { useAssistant } from './AssistantContext';

extendDict({
  en: {
    'assistant.title': 'Assistant',
    'assistant.new': 'New conversation',
    'assistant.history': 'Conversations',
    'assistant.close': 'Close the assistant',
    'assistant.emptyTitle': 'Ask for what you need done',
    'assistant.emptyHint': 'The assistant works in ordi with your access. Anything that cannot be undone waits for your approval.',
    'assistant.placeholder': 'Move the overdue tasks to the next cycle…',
    'assistant.send': 'Send',
    'assistant.stop': 'Stop',
    'assistant.working': 'Working…',
    'assistant.queued': 'Sent after the current answer',
    'assistant.notSent': 'Not sent',
    'assistant.stopped': 'Stopped',
    'assistant.failed': 'This answer failed',
    'assistant.on': 'On {label}',
    'assistant.dropPage': 'Do not send the page with the message',
    'assistant.untitled': 'New conversation',
    'assistant.showArchived': 'Archived',
    'assistant.showActive': 'Active',
    'assistant.noConversations': 'No conversations yet',
    'assistant.noArchived': 'Nothing archived',
    'assistant.archive': 'Archive',
    'assistant.unarchive': 'Restore',
    'assistant.rename': 'Rename',
    'assistant.failedToSend': 'Could not send the message',
    'assistant.notice.approved': 'You approved the proposal; the assistant goes on from it.',
    'assistant.notice.declined': 'You declined the proposal; the assistant goes on from it.',
    'assistant.notice.failed': 'The approved action failed; the assistant goes on from it.',
    'assistant.notice.expired': 'The proposal expired.',
    'assistant.notice.notStarted': 'The next turn was not started.',
    'assistant.refusal.no_permission': 'Your role no longer lets you use the assistant.',
    'assistant.refusal.assistant_off': 'The assistant is off in this workspace. Someone who manages agents turns it on in Settings → Agents.',
    'assistant.refusal.no_credential': 'No Claude access is connected. Someone who manages agents connects Claude in Settings → Agents.',
    'assistant.refusal.turn_limit': 'You have used your {limit} assistant turns for this month.',
    'assistant.refusal.cost_limit': 'You have used your ${limit} of assistant spend for this month.',
    'assistant.ask': 'Ask the assistant',
  },
  uk: {
    'assistant.title': 'Асистент',
    'assistant.new': 'Нова розмова',
    'assistant.history': 'Розмови',
    'assistant.close': 'Закрити асистента',
    'assistant.emptyTitle': 'Попросіть зробити те, що потрібно',
    'assistant.emptyHint': 'Асистент працює в ordi з вашим доступом. Усе, що не можна скасувати, чекає на ваше погодження.',
    'assistant.placeholder': 'Перенеси прострочені задачі в наступний цикл…',
    'assistant.send': 'Надіслати',
    'assistant.stop': 'Зупинити',
    'assistant.working': 'Працює…',
    'assistant.queued': 'Буде надіслано після поточної відповіді',
    'assistant.notSent': 'Не надіслано',
    'assistant.stopped': 'Зупинено',
    'assistant.failed': 'Ця відповідь не вдалася',
    'assistant.on': 'На сторінці: {label}',
    'assistant.dropPage': 'Не надсилати сторінку з повідомленням',
    'assistant.untitled': 'Нова розмова',
    'assistant.showArchived': 'Архів',
    'assistant.showActive': 'Активні',
    'assistant.noConversations': 'Розмов ще немає',
    'assistant.noArchived': 'В архіві нічого немає',
    'assistant.archive': 'В архів',
    'assistant.unarchive': 'Відновити',
    'assistant.rename': 'Перейменувати',
    'assistant.failedToSend': 'Не вдалося надіслати повідомлення',
    'assistant.notice.approved': 'Ви погодили пропозицію; асистент продовжує з неї.',
    'assistant.notice.declined': 'Ви відхилили пропозицію; асистент продовжує з цього.',
    'assistant.notice.failed': 'Погоджена дія не вдалася; асистент продовжує з цього.',
    'assistant.notice.expired': 'Термін пропозиції минув.',
    'assistant.notice.notStarted': 'Наступне звернення не розпочато.',
    'assistant.refusal.no_permission': 'Ваша роль більше не дозволяє користуватися асистентом.',
    'assistant.refusal.assistant_off': 'Асистента вимкнено в цьому воркспейсі. Його вмикає той, хто керує агентами, у Налаштування → Агенти.',
    'assistant.refusal.no_credential': 'Доступ до Claude не підключено. Його підключає той, хто керує агентами, у Налаштування → Агенти.',
    'assistant.refusal.turn_limit': 'Ви використали свої {limit} звернень до асистента цього місяця.',
    'assistant.refusal.cost_limit': 'Ви використали свої ${limit} витрат на асистента цього місяця.',
    'assistant.ask': 'Запитати асистента',
    // The tools the assistant uses most, as its activity lines read; the rest keep the catalog's title.
    'assistant.tool.search': 'Пошук',
    'assistant.tool.list_projects': 'Список проєктів',
    'assistant.tool.list_tasks': 'Список задач',
    'assistant.tool.list_my_tasks': 'Мої задачі',
    'assistant.tool.get_task': 'Читання задачі',
    'assistant.tool.create_task': 'Створення задачі',
    'assistant.tool.update_task': 'Переписування задачі',
    'assistant.tool.update_task_status': 'Зміна статусу задачі',
    'assistant.tool.assign_task': 'Призначення задачі',
    'assistant.tool.comment_on_task': 'Коментар до задачі',
    'assistant.tool.log_time': 'Облік часу',
    'assistant.tool.get_project_schema': 'Схема проєкту',
    'assistant.tool.list_companies': 'Список компаній',
    'assistant.tool.get_company': 'Читання компанії',
    'assistant.tool.list_deals': 'Список угод',
    'assistant.tool.move_deal': 'Переміщення угоди',
    'assistant.tool.create_quote': 'Створення пропозиції',
    'assistant.tool.list_overdue_invoices': 'Прострочені рахунки',
    'assistant.tool.get_receivables_aging': 'Старіння дебіторки',
    'assistant.tool.send_invoice': 'Надсилання рахунку',
    'assistant.tool.find_kb_page': 'Пошук у базі знань',
    'assistant.tool.get_kb_page': 'Читання сторінки бази знань',
  },
});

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

/**
 * The panel, mounted by the shell; nothing for someone without `assistant.use`.
 * It is drawn on <body>, above side panels and dialogs and never made inert
 * by them: its button sits in side panels too (a publication, a brand card,
 * an idea), and the person talks to it with that panel still open.
 */
export function AssistantPanel() {
  const ctx = useAssistant();
  const can = useCan();
  if (!ctx?.isOpen || !can('assistant.use')) return null;
  return <Panel />;
}

function refusalText(t: (k: string, f?: string) => string, refusal: AssistantRefusal): string {
  return t(`assistant.refusal.${refusal.reason}`, refusal.message).replace('{limit}', String(refusal.limit ?? ''));
}

function Panel() {
  const t = useT();
  const ctx = useAssistant()!;
  const qc = useQueryClient();
  const [view, setView] = useState<'thread' | 'list'>('thread');
  const [conversationId, setConversationId] = useState<string | null>(rememberedConversation);
  const [text, setText] = useState(ctx.draft);
  const [withPage, setWithPage] = useState(true);
  const statusQ = useAssistantStatus();
  const detailQ = useAssistantConversation(view === 'thread' ? conversationId : null);
  const panelRef = useRef<HTMLElement>(null);
  // The composer's wrapper: the shared Textarea takes no ref.
  const composerRef = useRef<HTMLDivElement>(null);
  const focusComposer = () => composerRef.current?.querySelector('textarea')?.focus();

  // A conversation that is gone (another browser archived nothing; a reset
  // database did) starts a fresh one instead of an error.
  useEffect(() => {
    if (detailQ.error instanceof ApiError && detailQ.error.status === 404) { setConversationId(null); rememberConversation(null); }
  }, [detailQ.error]);
  useEffect(() => { setText(ctx.draft); focusComposer(); }, [ctx.draft]);
  useEffect(() => { setWithPage(true); }, [ctx.page?.entityId]);

  const open = (id: string | null) => { setConversationId(id); rememberConversation(id); setView('thread'); };
  const refresh = () => qc.invalidateQueries({ queryKey: ['assistant'] });

  const send = useMutation({
    mutationFn: async (message: string) => {
      const body = { text: message, page: withPage ? ctx.page : null };
      if (conversationId) return api.post<{ runId: string | null }>(`/assistant/conversations/${conversationId}/messages`, body);
      const created = await api.post<{ conversation: AssistantConversation; runId: string | null }>('/assistant/conversations', body);
      open(created.conversation.id);
      return created;
    },
    onSuccess: () => { setText(''); void refresh(); },
    onError: (e) => {
      void refresh();
      toast.error(e instanceof ApiError ? e.message : t('assistant.failedToSend'));
    },
  });
  const stop = useMutation({
    mutationFn: () => api.post(`/assistant/conversations/${conversationId}/stop`, {}),
    onSettled: () => { void refresh(); },
  });

  const detail = detailQ.data;
  const active = detail?.conversation.activeRun ?? null;
  const refusal = statusQ.data?.refusal ?? null;
  const submit = () => {
    const message = text.trim();
    if (!message || send.isPending || refusal) return;
    send.mutate(message);
  };
  const onComposerKey = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); submit(); }
  };

  // A side panel or dialog opened meanwhile keeps clear of this one on a wide
  // screen (index.css), so there the assistant sits above modals (z-55, under
  // menus and toasts). On a narrow screen nothing makes room, so it goes under
  // them (z-40) and never covers a panel's header or a dialog's buttons.
  useEffect(() => {
    document.documentElement.setAttribute('data-assistant-open', '');
    return () => document.documentElement.removeAttribute('data-assistant-open');
  }, []);

  return createPortal(
    <aside
      ref={panelRef}
      aria-label={t('assistant.title')}
      {...{ [KEEP_ATTR]: '' }}
      onKeyDown={(e) => { if (e.key === 'Escape' && !e.defaultPrevented) { e.preventDefault(); ctx.close(); } }}
      className="fixed bottom-2 right-2 top-2 z-40 flex lg:z-[55] w-[min(420px,calc(100vw-1rem))] flex-col overflow-hidden rounded-lg border border-border bg-surface shadow-lg"
    >
      <header className="flex h-11 shrink-0 items-center gap-1 border-b border-border px-3">
        <Sparkles size={15} className="shrink-0 text-primary" aria-hidden />
        <ConversationTitle detail={view === 'thread' ? detail ?? null : null} fallback={view === 'list' ? t('assistant.history') : t('assistant.title')} />
        <Button size="xs" variant="ghost" aria-label={t('assistant.history')} aria-pressed={view === 'list'} onClick={() => setView(view === 'list' ? 'thread' : 'list')}>
          <History size={14} />
        </Button>
        <Button size="xs" variant="ghost" aria-label={t('assistant.new')} onClick={() => { open(null); focusComposer(); }}>
          <MessageSquarePlus size={14} />
        </Button>
        <Button size="xs" variant="ghost" aria-label={t('assistant.close')} onClick={ctx.close}>
          <X size={14} />
        </Button>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {view === 'list'
          ? <ConversationList onOpen={open} currentId={conversationId} />
          : <Thread conversationId={conversationId} detail={detail ?? null} loading={!!conversationId && detailQ.isLoading} />}
      </div>

      {view === 'thread' && (
        <div className="shrink-0 border-t border-border p-2.5">
          {refusal && <p role="status" className="mb-2 rounded-md border border-warning/40 bg-warning/5 px-2.5 py-2 text-xs">{refusalText(t, refusal)}</p>}
          {ctx.page && withPage && (
            <div className="mb-1.5 flex min-w-0 items-center gap-1 text-[11px] text-muted-foreground">
              <span className="min-w-0 truncate">{t('assistant.on').replace('{label}', ctx.page.label || ctx.page.entityType)}</span>
              <button type="button" aria-label={t('assistant.dropPage')} onClick={() => setWithPage(false)} className="rounded p-0.5 hover:bg-muted hover:text-foreground">
                <X size={11} />
              </button>
            </div>
          )}
          <div ref={composerRef} className="flex items-end gap-1.5">
            <Textarea
              rows={2}
              value={text}
              maxLength={8000}
              disabled={!!refusal}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={onComposerKey}
              placeholder={t('assistant.placeholder')}
              aria-label={t('assistant.title')}
              className="max-h-40 min-h-[2.5rem] resize-none"
            />
            {active ? (
              <Button size="sm" variant="outline" onClick={() => stop.mutate()} disabled={stop.isPending} aria-label={t('assistant.stop')}>
                <Square size={13} /> {t('assistant.stop')}
              </Button>
            ) : (
              <Button size="sm" onClick={submit} disabled={!text.trim() || send.isPending || !!refusal} aria-label={t('assistant.send')}>
                {send.isPending ? <Spinner className="h-3 w-3" /> : <ArrowUp size={14} />}
              </Button>
            )}
          </div>
          {/* A message sent while a turn runs waits for it (R11): sending stays open. */}
          {active && text.trim() && (
            <div className="mt-1.5 flex justify-end">
              <Button size="xs" variant="ghost" onClick={submit} disabled={send.isPending || !!refusal}>{t('assistant.send')}</Button>
            </div>
          )}
        </div>
      )}
    </aside>,
    document.body,
  );
}

function ConversationTitle({ detail, fallback }: { detail: AssistantConversationDetail | null; fallback: string }) {
  const t = useT();
  const qc = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState('');
  const rename = useMutation({
    mutationFn: (value: string) => api.patch(`/assistant/conversations/${detail!.conversation.id}`, { title: value }),
    onSuccess: () => { setEditing(false); void qc.invalidateQueries({ queryKey: ['assistant'] }); },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : t('assistant.failedToSend')),
  });
  const name = detail ? (detail.conversation.title || detail.conversation.preview || t('assistant.untitled')) : fallback;
  if (editing && detail) {
    return (
      <form className="min-w-0 flex-1" onSubmit={(e) => { e.preventDefault(); if (title.trim()) rename.mutate(title.trim()); }}>
        <Input autoFocus value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} onBlur={() => setEditing(false)} aria-label={t('assistant.rename')} className="h-7 text-[13px]" />
      </form>
    );
  }
  return (
    <div className="flex min-w-0 flex-1 items-center gap-1">
      <h2 className="min-w-0 truncate text-[13px] font-semibold">{name}</h2>
      {detail && (
        <button type="button" aria-label={t('assistant.rename')} onClick={() => { setTitle(detail.conversation.title || detail.conversation.preview); setEditing(true); }} className="shrink-0 rounded p-0.5 text-faint hover:bg-muted hover:text-foreground">
          <Pencil size={11} />
        </button>
      )}
    </div>
  );
}

function ConversationList({ onOpen, currentId }: { onOpen: (id: string) => void; currentId: string | null }) {
  const t = useT();
  const qc = useQueryClient();
  const [archived, setArchived] = useState(false);
  const listQ = useAssistantConversations(archived);
  const archive = useMutation({
    mutationFn: (c: AssistantConversation) => api.patch(`/assistant/conversations/${c.id}`, { archived: !c.archived }),
    onSettled: () => qc.invalidateQueries({ queryKey: ['assistant'] }),
  });
  const rows = listQ.data ?? [];
  return (
    <div className="p-2">
      <div className="mb-2 flex gap-1">
        <Button size="xs" variant={archived ? 'ghost' : 'outline'} onClick={() => setArchived(false)}>{t('assistant.showActive')}</Button>
        <Button size="xs" variant={archived ? 'outline' : 'ghost'} onClick={() => setArchived(true)}>{t('assistant.showArchived')}</Button>
      </div>
      {listQ.isLoading ? (
        <div className="space-y-1.5">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-9" />)}</div>
      ) : rows.length === 0 ? (
        <EmptyState title={archived ? t('assistant.noArchived') : t('assistant.noConversations')} />
      ) : rows.map((c) => (
        <div key={c.id} className={cn('group flex items-center gap-2 rounded-md px-2 py-1.5 text-[13px] hover:bg-muted', c.id === currentId && 'bg-muted')}>
          <button type="button" onClick={() => onOpen(c.id)} className="min-w-0 flex-1 text-left">
            <span className="block truncate">{c.title || c.preview || t('assistant.untitled')}</span>
            <span className="block text-[11px] text-faint">{fmtRelative(c.lastMessageAt)}{c.activeRun ? ` · ${t('assistant.working')}` : ''}</span>
          </button>
          <Button size="xs" variant="ghost" aria-label={c.archived ? t('assistant.unarchive') : t('assistant.archive')} onClick={() => archive.mutate(c)} className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100">
            {c.archived ? <ArchiveRestore size={13} /> : <Archive size={13} />}
          </Button>
        </div>
      ))}
    </div>
  );
}

function Thread({ conversationId, detail, loading }: { conversationId: string | null; detail: AssistantConversationDetail | null; loading: boolean }) {
  const t = useT();
  const bottomRef = useRef<HTMLDivElement>(null);
  const origins = useMemo(() => [appOrigin()], []);
  const messages = detail?.messages ?? [];
  const active = detail?.conversation.activeRun ?? null;
  useEffect(() => { bottomRef.current?.scrollIntoView({ block: 'end' }); }, [messages.length, active?.id]);

  if (!conversationId) {
    return <EmptyState icon={<Sparkles size={18} />} title={t('assistant.emptyTitle')} hint={t('assistant.emptyHint')} action={<span className="text-[11px] text-faint"><Kbd>{MOD}</Kbd> <Kbd>J</Kbd></span>} />;
  }
  if (loading || !detail) return <div className="space-y-2 p-3">{[0, 1].map((i) => <Skeleton key={i} className="h-12" />)}</div>;

  const proposalsOf = (runId: string | null) => detail.proposals.filter((p) => p.runId && p.runId === runId);
  const shownRuns = new Set([...messages.filter((m) => m.role === 'assistant').map((m) => m.runId), active?.id ?? null]);
  const loose = detail.proposals.filter((p) => !shownRuns.has(p.runId));

  return (
    <div className="space-y-3 p-3">
      {messages.map((m) => (
        <div key={m.id}>
          <MessageRow message={m} origins={origins} />
          {m.role === 'assistant' && proposalsOf(m.runId).map((p) => (
            <div key={p.id} className="mt-2 rounded-md border border-border bg-card"><ProposalCard proposal={p} /></div>
          ))}
        </div>
      ))}
      {active && conversationId && <LiveTurn conversationId={conversationId} runId={active.id} origins={origins} />}
      {active && proposalsOf(active.id).map((p) => (
        <div key={p.id} className="rounded-md border border-border bg-card"><ProposalCard proposal={p} /></div>
      ))}
      {loose.map((p) => <div key={p.id} className="rounded-md border border-border bg-card"><ProposalCard proposal={p} /></div>)}
      <div ref={bottomRef} />
    </div>
  );
}

function MessageRow({ message: m, origins }: { message: AssistantMessage; origins: string[] }) {
  const t = useT();
  if (m.role === 'user') {
    return (
      <div className="ml-8 flex flex-col items-end">
        <p className={cn('whitespace-pre-wrap break-words rounded-lg bg-muted px-3 py-2 text-[13px]', m.status === 'cancelled' && 'opacity-60')}>{m.text}</p>
        {m.status === 'queued' && <span className="mt-0.5 text-[11px] text-faint">{t('assistant.queued')}</span>}
        {m.status === 'cancelled' && <span className="mt-0.5 text-[11px] text-faint">{t('assistant.notSent')}</span>}
      </div>
    );
  }
  if (m.role === 'notice') {
    if (m.meta.kind === 'not_started') {
      const reason = m.meta.reason ? refusalText(t, { reason: m.meta.reason, message: m.text, limit: m.meta.limit }) : m.text;
      return (
        <p role="status" className="rounded-md border border-warning/40 bg-warning/5 px-2.5 py-1.5 text-[11px]">
          {t('assistant.notice.notStarted')} {reason}
        </p>
      );
    }
    return (
      <p className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
        <ShieldAlert size={12} aria-hidden className="shrink-0" />
        {t(`assistant.notice.${m.meta.status ?? 'approved'}`)}
      </p>
    );
  }
  return (
    <div className="text-[13px]">
      {m.text && <RichText doc={answerDoc(m.text, origins)} />}
      {m.status === 'failed' && <p className="mt-1 text-xs text-destructive">{t('assistant.failed')}{m.error ? `: ${m.error}` : ''}</p>}
      {m.status === 'cancelled' && <p className="mt-1 text-xs text-faint">{t('assistant.stopped')}</p>}
    </div>
  );
}

function ActivityRow({ line }: { line: ActivityLine }) {
  const t = useT();
  const Icon = line.kind === 'read' ? Eye : line.kind === 'destructive' ? ShieldAlert : line.kind === 'write' ? Pencil : Wrench;
  return (
    <li className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
      <Icon size={11} aria-hidden className="shrink-0" />
      <span className="min-w-0 truncate">{t(`assistant.tool.${line.tool}`, line.title)}{line.count > 1 ? ` ×${line.count}` : ''}</span>
      {line.failed > 0 && <span className="text-destructive">({line.failed} ✕)</span>}
    </li>
  );
}

/** The turn as it runs: its tool calls in a few lines, and the text written so far. */
function LiveTurn({ conversationId, runId, origins }: { conversationId: string; runId: string; origins: string[] }) {
  const t = useT();
  const eventsQ = useAssistantTurnEvents(conversationId, runId);
  const events = eventsQ.data ?? [];
  const lines = activityLines(events);
  const textSoFar = streamingText(events);
  return (
    <div className="space-y-1.5 text-[13px]" aria-live="polite">
      {lines.length > 0 && <ul className="space-y-0.5">{lines.map((l, i) => <ActivityRow key={`${l.tool}-${i}`} line={l} />)}</ul>}
      {textSoFar && <RichText doc={answerDoc(textSoFar, origins)} />}
      <p className="flex items-center gap-1.5 text-[11px] text-faint"><Spinner className="h-3 w-3" /> {t('assistant.working')}</p>
    </div>
  );
}
