/**
 * Profile → Connections → Your agent, the first thing on the page: one agent
 * of your own for Claude Code, Codex and the like. It works your tasks under
 * its own name – it asks you instead of writing as you. What it may do is
 * yours to choose, from your own permissions: by default tasks, the content
 * plan, the knowledge base and the CRM's leads, contacts and companies, and
 * never more than you can or than a member on a project. Its clients are
 * connected below and listed under Connected clients, so this card is only the
 * agent itself: its name, its switch, one line on what it does, and what it
 * can do behind a disclosure, where you change it.
 */
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { BookOpen, Bot, Pencil, Zap } from 'lucide-react';
import { mcpToolsOfKind, type Permission } from '@ordi/shared';
import { api, ApiError } from '../../lib/api';
import { Avatar, Button, IconButton, Input, Skeleton, Spinner, Switch, cn } from '../ui';
import { ConfirmDialog, toast } from '../overlays';
import { useT, extendDict } from '../../lib/i18n';
import { useMe } from '../../lib/auth';
import '../../lib/permissionLabels';
import { agentPermissionGroups, myAgentView, renameOutcome, toggledPermissions } from './myAgentView';
import { Disclosure, RowList, SubHead } from './primitives';
import type { AgentToken } from './connections';

extendDict({
  en: {
    'myAgent.title': 'Your agent',
    'myAgent.summary': 'Works your tasks under its own name, and asks you when it is unsure instead of writing as you.',
    'myAgent.summaryOff': 'Switched off: no client can work as it until you switch it back on.',
    'myAgent.details': 'What it can do',
    'myAgent.desc': 'By default it works with tasks, the content plan, the knowledge base and CRM leads, contacts and companies. You decide what else it may do, from what your role allows; it never gets more than you have, and on a project it works as a member at most. A client connected as you instead works with everything your role allows.',
    'myAgent.permsTitle': 'What you let it do',
    'myAgent.permsHint': 'A change applies at once to every client connected as your agent. If your role loses a permission, your agent loses it too.',
    'myAgent.permsDefault': 'The default set. Change any switch to choose your own.',
    'myAgent.permsSaved': 'Your agent’s permissions are saved.',
    'myAgent.permsNone': 'Your role has no permissions to give your agent.',
    'myAgent.confirm': 'Ask before irreversible actions',
    'myAgent.confirmHint': 'Sending an invoice, deleting a status, rewriting a page or what a person wrote in a task waits in your Inbox until you approve it, and then runs with your rights. A client connected as your agent can then work only through ordi’s tools.',
    'myAgent.confirmOn': 'Your agent now asks you before irreversible actions.',
    'myAgent.confirmOff': 'Your agent no longer asks before irreversible actions.',
    'myAgent.toolsHint': 'The tools ordi offers a connected client; each one still checks what it works as may do.',
    'myAgent.readTools': 'Read',
    'myAgent.actionTools': 'Actions',
    'myAgent.name': 'Agent name',
    'myAgent.rename': 'Rename agent',
    'myAgent.renamed': 'Agent renamed.',
    'myAgent.none': 'No agent yet',
    'myAgent.noneHint': 'Create one to run Claude Code, Codex or another client on your tasks under a name of its own, instead of as you.',
    'myAgent.namePh': 'e.g. Jarvis',
    'myAgent.create': 'Create agent',
    'myAgent.on': 'Switched on',
    'myAgent.offState': 'Switched off',
    'myAgent.switch': 'Agent switched on',
    'myAgent.offTitle': 'Switch your agent off?',
    'myAgent.offBody': 'Every client connected as it is disconnected for good: switching it back on needs each one connected again.',
    'myAgent.off': 'Switch off',
  },
  uk: {
    'myAgent.title': 'Ваш агент',
    'myAgent.summary': 'Працює над вашими задачами під власним іменем і питає вас, коли не впевнений, а не пише від вашого імені.',
    'myAgent.summaryOff': 'Вимкнений: жоден клієнт не може працювати як він, доки ви його не ввімкнете.',
    'myAgent.details': 'Що він уміє',
    'myAgent.desc': 'Типово він працює із задачами, контент-планом, базою знань і лідами, контактами та компаніями CRM. Що ще йому можна, вирішуєте ви, з того, що дозволяє ваша роль; більше, ніж у вас, він не отримає ніколи, а в проєкті працює щонайбільше як учасник. Клієнт, підключений як ви, натомість працює з усім, що дозволяє ваша роль.',
    'myAgent.permsTitle': 'Що ви йому дозволяєте',
    'myAgent.permsHint': 'Зміна діє одразу для всіх клієнтів, підключених як ваш агент. Якщо ваша роль втратить право, агент його теж втратить.',
    'myAgent.permsDefault': 'Типовий набір. Змініть будь-який перемикач, щоб обрати свій.',
    'myAgent.permsSaved': 'Права агента збережено.',
    'myAgent.permsNone': 'У вашій ролі немає прав, які можна дати агенту.',
    'myAgent.confirm': 'Питати перед незворотними діями',
    'myAgent.confirmHint': 'Надсилання рахунку, видалення статусу, перезапис сторінки чи того, що людина написала в задачі, чекає у ваших Вхідних, доки ви не підтвердите, і тоді виконується з вашими правами. Клієнт, підключений як ваш агент, тоді працює лише через інструменти ordi.',
    'myAgent.confirmOn': 'Тепер агент питатиме вас перед незворотними діями.',
    'myAgent.confirmOff': 'Агент більше не питає перед незворотними діями.',
    'myAgent.toolsHint': 'Інструменти, які ordi надає підключеному клієнту; кожен із них перевіряє, що дозволено тому, як він працює.',
    'myAgent.readTools': 'Читання',
    'myAgent.actionTools': 'Дії',
    'myAgent.name': 'Ім’я агента',
    'myAgent.rename': 'Перейменувати агента',
    'myAgent.renamed': 'Агента перейменовано.',
    'myAgent.none': 'Агента ще немає',
    'myAgent.noneHint': 'Створіть його, щоб запускати Claude Code, Codex чи інший клієнт на своїх задачах під окремим іменем, а не від вашого.',
    'myAgent.namePh': 'напр. Jarvis',
    'myAgent.create': 'Створити агента',
    'myAgent.on': 'Увімкнено',
    'myAgent.offState': 'Вимкнено',
    'myAgent.switch': 'Агент увімкнений',
    'myAgent.offTitle': 'Вимкнути вашого агента?',
    'myAgent.offBody': 'Усі клієнти, підключені як він, буде відключено назавжди: після ввімкнення кожен доведеться підключити знову.',
    'myAgent.off': 'Вимкнути',
  },
});

export interface MyAgent {
  id: string; name: string; avatar: string | null; isActive: boolean; tokens: AgentToken[];
  /** What it may do: the owner's choice, or the default set until they choose. */
  permissions: Permission[];
  permissionsChosen: boolean;
  /** It asks its owner before an irreversible action. */
  confirmIrreversible: boolean;
}

const KEY = ['my-agent'];

/** The person's own agent, or null when they have none yet. */
export function useMyAgent() {
  // Back from signing a client in as the agent through another tab: it shows up.
  return useQuery({ queryKey: KEY, queryFn: () => api.get<{ agent: MyAgent | null }>('/my-agent').then((r) => r.agent), refetchOnWindowFocus: true });
}

/** The catalog the MCP server serves, split by whether a tool changes anything. */
const READ_TOOLS = mcpToolsOfKind('read');
const ACTION_TOOLS = mcpToolsOfKind('write', 'destructive');

export function MyAgentSection() {
  const t = useT();
  const qc = useQueryClient();
  const q = useMyAgent();
  const refresh = () => { qc.invalidateQueries({ queryKey: KEY }); qc.invalidateQueries({ queryKey: ['users-lookup'] }); };
  const apiError = (e: unknown) => toast.error(e instanceof ApiError ? e.message : t('common.saveFailed'));
  const view = myAgentView(q);

  const [name, setName] = useState('');
  const create = useMutation({
    mutationFn: () => api.post('/my-agent', { name: name.trim() }),
    onSuccess: () => { setName(''); refresh(); },
    onError: apiError,
  });

  return (
    <section className="mb-10" aria-labelledby="my-agent">
      <SubHead title={<span id="my-agent">{t('myAgent.title')}</span>} />
      <RowList className="px-4 py-3.5">
        {view === 'loading' ? (
          <div className="flex items-center gap-3">
            <Skeleton className="h-9 w-9 shrink-0 rounded-full" />
            <div className="min-w-0 flex-1 space-y-1.5">
              <Skeleton className="h-4 w-32" />
              <Skeleton className="h-3 w-full max-w-sm" />
            </div>
          </div>
        ) : view === 'error' ? (
          <div className="flex min-h-9 items-center gap-2 text-[13px] text-muted-foreground">
            {t('common.loadFailed')}
            <Button size="xs" variant="ghost" onClick={() => q.refetch()}>{t('common.retry')}</Button>
          </div>
        ) : view === 'none' || !q.data ? (
          <div className="flex items-start gap-3">
            <div className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-muted text-muted-foreground"><Bot size={16} aria-hidden /></div>
            <div className="min-w-0 flex-1">
              <p className="text-sm font-semibold leading-5">{t('myAgent.none')}</p>
              <p className="mt-0.5 text-xs text-muted-foreground">{t('myAgent.noneHint')}</p>
              <form className="mt-2.5 flex flex-wrap gap-2" onSubmit={(e: FormEvent) => { e.preventDefault(); if (name.trim()) create.mutate(); }}>
                <Input value={name} maxLength={60} onChange={(e) => setName(e.target.value)} placeholder={t('myAgent.namePh')} aria-label={t('myAgent.name')} className="h-8 max-w-xs" />
                <Button type="submit" size="sm" variant="outline" className="h-8" disabled={!name.trim() || create.isPending}>
                  {create.isPending && <Spinner />} {t('myAgent.create')}
                </Button>
              </form>
            </div>
          </div>
        ) : (
          <AgentDetails agent={q.data} onChanged={refresh} onError={apiError} />
        )}
        {/* Lined up under the text, past the avatar. */}
        <Disclosure label={t('myAgent.details')} className="mt-1.5 pl-12">
          <div className="space-y-3 pb-1 pl-5 pt-2">
            <p className="text-xs text-muted-foreground">{t('myAgent.desc')}</p>
            {view === 'ready' && q.data && <AgentConfirm agent={q.data} onError={apiError} />}
            {view === 'ready' && q.data && <AgentPermissions agent={q.data} onError={apiError} />}
            <p className="text-xs text-muted-foreground">{t('myAgent.toolsHint')}</p>
            <ToolGroup icon={<BookOpen size={13} aria-hidden />} label={t('myAgent.readTools')} tools={READ_TOOLS} />
            <ToolGroup icon={<Zap size={13} aria-hidden />} label={t('myAgent.actionTools')} tools={ACTION_TOOLS} />
          </div>
        </Disclosure>
      </RowList>
    </section>
  );
}

function AgentDetails({ agent, onChanged, onError }: { agent: MyAgent; onChanged: () => void; onError: (e: unknown) => void }) {
  const t = useT();
  const [editing, setEditing] = useState(false);
  const [confirmOff, setConfirmOff] = useState(false);
  const pencil = useRef<HTMLButtonElement>(null);
  // Focus goes back to the pencil once editing closes – only then, not on the
  // first render, so opening the page does not jump to it.
  const refocus = useRef(false);
  useEffect(() => {
    if (!editing && refocus.current) { refocus.current = false; pencil.current?.focus(); }
  }, [editing]);
  const close = () => { refocus.current = true; setEditing(false); };

  const toggle = useMutation({
    mutationFn: (on: boolean) => api.post(`/my-agent/${on ? 'enable' : 'disable'}`),
    onSuccess: () => { setConfirmOff(false); onChanged(); },
    onError: (e) => { setConfirmOff(false); onError(e); },
  });

  return (
    <div>
      <div className="flex items-start gap-3">
        <Avatar name={agent.name} src={agent.avatar} size={36} agent className={agent.isActive ? undefined : 'opacity-50'} />
        <div className="min-w-0 flex-1">
          <div className="flex min-h-8 flex-wrap items-center gap-x-3 gap-y-2">
            {editing ? (
              <RenameForm agent={agent} onDone={(saved) => { close(); if (saved) onChanged(); }} onError={onError} />
            ) : (
              <div className="flex min-w-0 items-center gap-0.5">
                <span className="truncate text-sm font-semibold">{agent.name}</span>
                <IconButton ref={pencil} aria-label={t('myAgent.rename')} title={t('myAgent.rename')} onClick={() => setEditing(true)}>
                  <Pencil size={13} aria-hidden />
                </IconButton>
              </div>
            )}
            {/* The words are part of the control: the switch alone is a small target. */}
            <label className="ml-auto flex min-h-7 cursor-pointer items-center gap-2 text-xs text-muted-foreground">
              <span aria-hidden>{agent.isActive ? t('myAgent.on') : t('myAgent.offState')}</span>
              <Switch checked={agent.isActive} disabled={toggle.isPending} onChange={(v) => (v ? toggle.mutate(true) : setConfirmOff(true))} label={t('myAgent.switch')} />
            </label>
          </div>
          <p className={cn('text-xs text-muted-foreground', editing && 'mt-1.5')}>{agent.isActive ? t('myAgent.summary') : t('myAgent.summaryOff')}</p>
        </div>
      </div>

      <ConfirmDialog
        open={confirmOff}
        onClose={() => setConfirmOff(false)}
        onConfirm={() => toggle.mutate(false)}
        title={t('myAgent.offTitle')}
        body={t('myAgent.offBody')}
        confirmLabel={t('myAgent.off')}
        danger
        pending={toggle.isPending}
      />
    </div>
  );
}

/**
 * The name, being edited in place: Enter or Save keeps it, Escape or Cancel
 * puts it back. Nothing is saved by just leaving the field, so tabbing on to
 * Save or Cancel never decides for you.
 */
function RenameForm({ agent, onDone, onError }: { agent: MyAgent; onDone: (saved: boolean) => void; onError: (e: unknown) => void }) {
  const t = useT();
  const qc = useQueryClient();
  // The name as it was when editing began: a refetch bringing a rename from
  // another tab must not turn an untouched draft into a change.
  const [initial] = useState(agent.name);
  const [draft, setDraft] = useState(agent.name);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { input.current?.select(); }, []);

  const rename = useMutation({
    mutationFn: (n: string) => api.patch('/my-agent', { name: n }),
    onSuccess: (_r, n) => {
      // The new name shows the moment editing closes, not after the refetch.
      qc.setQueryData<MyAgent | null>(KEY, (a) => (a ? { ...a, name: n } : a));
      toast(t('myAgent.renamed'));
      onDone(true);
    },
    // The draft stays, so a failed save can be retried or cancelled. Enter
    // keeps focus in the field (read-only while saving, never disabled);
    // clicking Save, which is disabled while saving, drops it, so it comes
    // back to the field – unless the person has moved on meanwhile.
    onError: (e) => {
      onError(e);
      if (!document.activeElement || document.activeElement === document.body) input.current?.focus();
    },
  });
  const outcome = renameOutcome(draft, initial);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (rename.isPending) return;
    if (outcome.kind === 'save') rename.mutate(outcome.name);
    else if (outcome.kind === 'close') onDone(false);
    else input.current?.focus();
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || rename.isPending) return;
    // Escape belongs to this field here, not to whatever else listens for it.
    e.preventDefault();
    e.stopPropagation();
    onDone(false);
  };

  return (
    // Narrow, the field and its buttons take a line of their own and the switch moves under them.
    <form className="flex min-w-0 flex-1 basis-full items-center gap-2 sm:basis-auto" onSubmit={submit} onKeyDown={onKeyDown}>
      <Input
        ref={input}
        autoFocus
        value={draft}
        maxLength={60}
        aria-label={t('myAgent.name')}
        readOnly={rename.isPending}
        aria-busy={rename.isPending}
        className="h-8 w-auto min-w-0 max-w-xs flex-1"
        onChange={(e) => setDraft(e.target.value)}
      />
      <div className="flex shrink-0 items-center gap-1">
        <Button type="submit" size="sm" className="h-8" disabled={outcome.kind === 'invalid' || rename.isPending}>
          {rename.isPending && <Spinner />} {t('common.save')}
        </Button>
        <Button type="button" size="sm" variant="ghost" className="h-8" disabled={rename.isPending} onClick={() => onDone(false)}>{t('common.cancel')}</Button>
      </div>
    </form>
  );
}

/** "Ask before irreversible actions": saved on the flip, for every client at once. */
function AgentConfirm({ agent, onError }: { agent: MyAgent; onError: (e: unknown) => void }) {
  const t = useT();
  const qc = useQueryClient();
  const save = useMutation({
    mutationFn: (on: boolean) => api.put<MyAgent>('/my-agent/confirm', { confirmIrreversible: on }),
    onSuccess: (saved) => {
      qc.setQueryData<MyAgent | null>(KEY, (a) => (a ? { ...a, confirmIrreversible: saved.confirmIrreversible } : a));
      toast(t(saved.confirmIrreversible ? 'myAgent.confirmOn' : 'myAgent.confirmOff'));
    },
    onError,
  });
  return (
    <label className="flex cursor-pointer items-start justify-between gap-3 rounded-lg border border-border bg-card p-3">
      <span className="min-w-0">
        <span className="block text-xs font-medium">{t('myAgent.confirm')}</span>
        <span className="mt-0.5 block text-xs text-muted-foreground">{t('myAgent.confirmHint')}</span>
      </span>
      <Switch checked={agent.confirmIrreversible} disabled={save.isPending} label={t('myAgent.confirm')} onChange={(on) => save.mutate(on)} />
    </label>
  );
}

/**
 * A switch for each of the owner's permissions. Each flip saves the whole set
 * at once, so what the card shows is what the agent can do; switches wait
 * while a save is in flight, so two quick flips never race.
 */
function AgentPermissions({ agent, onError }: { agent: MyAgent; onError: (e: unknown) => void }) {
  const t = useT();
  const qc = useQueryClient();
  const me = useMe();
  const groups = agentPermissionGroups(me.permissions, agent.permissions);
  const save = useMutation({
    mutationFn: (permissions: Permission[]) => api.put<MyAgent>('/my-agent/permissions', { permissions }),
    onSuccess: (saved) => {
      qc.setQueryData<MyAgent | null>(KEY, (a) => (a ? { ...a, permissions: saved.permissions, permissionsChosen: saved.permissionsChosen } : a));
      toast(t('myAgent.permsSaved'));
    },
    onError,
  });

  return (
    <div className="rounded-lg border border-border bg-card p-3">
      <div className="text-xs font-medium">{t('myAgent.permsTitle')}</div>
      <p className="mt-0.5 text-xs text-muted-foreground">{t('myAgent.permsHint')}</p>
      {!agent.permissionsChosen && <p className="mt-0.5 text-xs text-muted-foreground">{t('myAgent.permsDefault')}</p>}
      {groups.length === 0 ? (
        <p className="mt-2 text-xs text-muted-foreground">{t('myAgent.permsNone')}</p>
      ) : (
        <div className="mt-2.5 space-y-3">
          {groups.map((g) => (
            <div key={g.domain}>
              <div className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-faint">{t(`permdomain.${g.domain}`, g.domain)}</div>
              <div className="divide-y divide-border">
                {g.perms.map((p) => {
                  const label = t(`perm.${p.key}`, p.label);
                  return (
                    <label key={p.key} className="flex min-h-8 cursor-pointer items-center justify-between gap-3 py-1">
                      <span className="min-w-0">
                        <span className="block text-[13px]">{label}</span>
                        <span className="block font-mono text-[10px] text-faint">{p.key}</span>
                      </span>
                      <Switch
                        checked={p.on}
                        disabled={save.isPending}
                        label={label}
                        onChange={(on) => save.mutate(toggledPermissions(me.permissions, agent.permissions, p.key, on))}
                      />
                    </label>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function ToolGroup({ icon, label, tools }: { icon: React.ReactNode; label: string; tools: string[] }) {
  return (
    <div className="rounded-lg border border-border bg-card p-3">
      <div className="mb-2 flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
        {icon} {label} <span className="tabular-nums text-faint">· {tools.length}</span>
      </div>
      <div className="flex flex-wrap gap-1.5">
        {tools.map((name) => (
          <span key={name} className="rounded-md bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
            {name}
          </span>
        ))}
      </div>
    </div>
  );
}
