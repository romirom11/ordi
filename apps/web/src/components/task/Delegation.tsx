/**
 * An agent beside a person: the agent does the task, the person stays
 * responsible for it (delegation.ts in the API). Assignees are one list
 * underneath; here they are told apart, in the picker, on rows and cards, and
 * in My tasks, where the row says what the agent is doing.
 */
import type { ReactNode } from 'react';
import { useMe } from '../../lib/auth';
import { useT, extendDict } from '../../lib/i18n';
import { useUsersLookup } from '../../lib/queries';
import { MenuLabel, MenuSeparator } from '../overlays';
import { Avatar, AvatarGroup, cn } from '../ui';

extendDict({
  en: {
    'delegate.with': 'with {name}',
    'delegate.responsible': 'Responsible',
    'delegate.agent': 'Agent',
    'delegate.hint': 'An agent does the task, a person stays responsible for it.',
    'delegate.youStay': 'You stay responsible for the task.',
    'delegate.working': 'working',
    'delegate.needsYou': 'needs you',
    'delegate.waitsOn': 'waiting on {name}',
    'delegate.stopped': 'stopped',
    'delegate.done': 'done, take a look',
  },
  uk: {
    'delegate.with': 'з агентом {name}',
    'delegate.responsible': 'Відповідальний',
    'delegate.agent': 'Агент',
    'delegate.hint': 'Агент виконує задачу, а людина лишається відповідальною за неї.',
    'delegate.youStay': 'Ви лишаєтеся відповідальними за задачу.',
    'delegate.working': 'працює',
    'delegate.needsYou': 'чекає на вас',
    'delegate.waitsOn': 'чекає на {name}',
    'delegate.stopped': 'зупинився',
    'delegate.done': 'готово, перегляньте',
  },
});

interface Person { id: string; name?: string | null; avatar?: string | null; actorType?: string | null }

const isAgent = (u: Person) => u.actorType === 'agent';

/** People first, then the agents beside them. */
export function splitAssignees<T extends Person>(users: T[]): { people: T[]; agents: T[] } {
  return { people: users.filter((u) => !isAgent(u)), agents: users.filter(isAgent) };
}

const names = (users: Person[]) => users.map((u) => u.name ?? '?').join(', ');

/** "Olena" and "with Coder agent"; with no person or no agent, just the names. */
export function assigneeText(users: Person[], t: (k: string) => string): { main: string; beside: string | null } {
  const { people, agents } = splitAssignees(users);
  if (!people.length || !agents.length) return { main: names(users), beside: null };
  return { main: names(people), beside: t('delegate.with').replace('{name}', names(agents)) };
}

/** The avatars of a row or card: the person, and a little apart the agent. */
export function AssigneeAvatars({ users, size, max = 3 }: { users: Person[]; size: number; max?: number }) {
  const t = useT();
  const { people, agents } = splitAssignees(users);
  if (!people.length || !agents.length) return <AvatarGroup users={users} size={size} max={max} />;
  const { main, beside } = assigneeText(users, t);
  return (
    <span className="flex items-center gap-1.5" role="img" aria-label={`${main}, ${beside}`} title={`${main} · ${beside}`}>
      <AvatarGroup users={people} size={size} max={max} />
      <AvatarGroup users={agents} size={size - 4} max={2} />
    </span>
  );
}

/**
 * The options of an assignee picker, people and agents apart. Where there are
 * no agents it is the one list it always was.
 */
export function AssigneeOptions<T extends Person>({ users, selected, label, renderItem, implied }: {
  users: T[]; selected: string[]; label: string; renderItem: (u: T) => ReactNode;
  /** The person picking becomes responsible when they name an agent alone. */
  implied?: boolean;
}) {
  const t = useT();
  const { people, agents } = splitAssignees(users);
  const delegated = agents.some((a) => selected.includes(a.id));
  return (
    <>
      <MenuLabel>{delegated ? t('delegate.responsible') : label}</MenuLabel>
      {implied && delegated && !people.some((p) => selected.includes(p.id)) && (
        <p className="px-2 pb-1 text-xs text-muted-foreground">{t('delegate.youStay')}</p>
      )}
      {people.map(renderItem)}
      {agents.length > 0 && (
        <>
          <MenuSeparator />
          <MenuLabel>{t('delegate.agent')}</MenuLabel>
          <p className="px-2 pb-1 text-xs text-muted-foreground">{t('delegate.hint')}</p>
          {agents.map(renderItem)}
        </>
      )}
    </>
  );
}

/** An agent on a row of GET /me/tasks, with where its work stands. */
export interface TaskAgent {
  id: string;
  name: string;
  avatar: string | null;
  state: 'working' | 'needs_input' | 'stopped' | 'done' | null;
  waitingOn: string | null;
}

const URGENCY: TaskAgent['state'][] = ['needs_input', 'stopped', 'working', 'done', null];
const TONE: Record<NonNullable<TaskAgent['state']>, { text: string; dot: string }> = {
  needs_input: { text: 'text-warning', dot: 'bg-warning' },
  stopped: { text: 'text-destructive', dot: 'bg-destructive' },
  working: { text: 'text-muted-foreground', dot: 'bg-muted-foreground' },
  done: { text: 'text-success', dot: 'bg-success' },
};

/** Who does the task instead of the reader, and what it needs. On a phone the avatar and the dot carry it. */
export function AgentWorkMark({ agents }: { agents?: TaskAgent[] }) {
  const t = useT();
  const me = useMe().user.id;
  const users = useUsersLookup().data;
  if (!agents?.length) return null;
  const [first, ...rest] = [...agents].sort((a, b) => URGENCY.indexOf(a.state) - URGENCY.indexOf(b.state));
  const { state, name, waitingOn } = first!;
  const waitsOn = waitingOn && waitingOn !== me ? users?.find((u) => u.id === waitingOn)?.name : null;
  const says = !state ? null
    : state !== 'needs_input' ? t(`delegate.${state}`)
      : waitsOn ? t('delegate.waitsOn').replace('{name}', waitsOn) : t('delegate.needsYou');
  const label = [t('delegate.with').replace('{name}', name), says].filter(Boolean).join(' · ');
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground" role="img" aria-label={label} title={label}>
      <Avatar name={name} src={first!.avatar} size={16} agent />
      {state && <span className={cn('h-1.5 w-1.5 rounded-full', TONE[state].dot)} />}
      <span className="hidden max-w-56 truncate sm:inline">
        {name}{rest.length > 0 && ` +${rest.length}`}
        {says && <span className={state ? TONE[state].text : undefined}> · {says}</span>}
      </span>
    </span>
  );
}
