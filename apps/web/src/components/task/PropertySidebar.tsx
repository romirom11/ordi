/**
 * Right-hand properties sidebar of the full task page (Linear-style).
 * Every row is a DropdownMenu that PATCHes the task (with optimistic-lock
 * version handled by the parent's mutation).
 */
import type { ReactNode } from 'react';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, CalendarDays, CalendarPlus, Diamond, Gauge, Repeat, Tag, UserPlus2, X } from 'lucide-react';
import { currentCycle, cyclePhase, useCycles } from '../project/PlanTab';
import { api } from '../../lib/api';
import {
  Avatar, Badge, PriorityIcon, StatusIcon, cn, fmtDate,
} from '../ui';
import { DropdownMenu, MenuItem, MenuLabel, MenuSeparator, useMenuClose } from '../overlays';
import { LabelsMenu } from '../LabelsMenu';
import { AssigneeAvatars, AssigneeOptions, assigneeText, splitAssignees } from './Delegation';
import { GitBlock } from './GitBlock';
import { useT, extendDict } from '../../lib/i18n';
import { TaskTimer } from './TaskTimer';
import { TaskTimeRow } from './TaskTime';
import type { MilestoneLite, TaskDetail, TaskPatch, TaskStatus, UserLite } from './types';
import { activeUsers, useProjectMembers } from '../../lib/queries';
import { Calendar } from '../DatePicker';
import { useMe } from '../../lib/auth';
import { useHasTeammates } from '../../lib/solo';
import { useTaskPullRequests } from '../../lib/reviews';
import { linksBeside } from '../reviews/reviewText';

extendDict({
  en: {
    'task.properties': 'Properties',
    'task.labels': 'Labels',
    'task.startDate': 'Start date',
    'task.estimate': 'Estimate',
    'task.milestone': 'Milestone',
    'task.setMilestone': 'No milestone',
    'task.noMilestones': 'No milestones in this project yet',
    'task.cycle': 'Cycle',
    'task.setCycle': 'No cycle',
    'task.noCycles': 'No open cycles – create one in the Plan tab',
    'task.cycleCurrent': 'current',
    'task.unassigned': 'Unassigned',
    'task.deactivatedUser': 'deactivated',
    'task.reporter': 'Reporter',
    'task.noReporter': 'No reporter',
    'task.reporterHint': 'Who set the task – the person to ask what it is for',
    'task.addLabel': 'Add label',
    'task.setDue': 'Set due date',
    'task.setStart': 'Set start date',
    'task.setEstimate': 'Set estimate',
    'task.clear': 'Clear',
    'task.points': 'points',
    'task.hoursUnit': 'h',
    'task.created': 'Created',
    'task.updated': 'Updated',
    'task.pickDate': 'Pick a date',
    'task.today': 'Today',
    'task.tomorrow': 'Tomorrow',
    'task.nextWeek': 'Next week',
    'task.priority.urgent': 'Urgent',
    'task.priority.high': 'High',
    'task.priority.medium': 'Medium',
    'task.priority.low': 'Low',
    'task.priority.none': 'No priority',
  },
  uk: {
    'task.properties': 'Властивості',
    'task.labels': 'Мітки',
    'task.startDate': 'Дата початку',
    'task.estimate': 'Оцінка',
    'task.milestone': 'Етап',
    'task.setMilestone': 'Без етапу',
    'task.noMilestones': 'У проєкті ще немає етапів',
    'task.cycle': 'Цикл',
    'task.setCycle': 'Без циклу',
    'task.noCycles': 'Немає відкритих циклів – створіть у вкладці «План»',
    'task.cycleCurrent': 'поточний',
    'task.unassigned': 'Не призначено',
    'task.deactivatedUser': 'деактивовано',
    'task.reporter': 'Постановник',
    'task.noReporter': 'Без постановника',
    'task.reporterHint': 'Хто поставив задачу – кого питати, для чого вона',
    'task.addLabel': 'Додати мітку',
    'task.setDue': 'Вказати дедлайн',
    'task.setStart': 'Вказати початок',
    'task.setEstimate': 'Вказати оцінку',
    'task.clear': 'Очистити',
    'task.points': 'балів',
    'task.hoursUnit': 'год',
    'task.created': 'Створено',
    'task.updated': 'Оновлено',
    'task.pickDate': 'Оберіть дату',
    'task.today': 'Сьогодні',
    'task.tomorrow': 'Завтра',
    'task.nextWeek': 'Наступного тижня',
    'task.priority.urgent': 'Терміновий',
    'task.priority.high': 'Високий',
    'task.priority.medium': 'Середній',
    'task.priority.low': 'Низький',
    'task.priority.none': 'Без пріоритету',
  },
});

const PRIORITIES = ['urgent', 'high', 'medium', 'low', 'none'] as const;

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div role="group" aria-label={label} className="flex items-start gap-2 px-3 py-0.5">
      <span className="w-[72px] shrink-0 pt-[7px] text-xs text-faint">{label}</span>
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

function Chip({ children, empty }: { children: ReactNode; empty?: boolean }) {
  return (
    <button type="button"
      className={cn(
        'flex min-h-7 w-full cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-1 text-[13px]',
        'transition-colors duration-150 hover:bg-muted',
        empty && 'text-faint',
      )}
    >
      {children}
    </button>
  );
}

/** Menu row that toggles without closing the dropdown (multi-select). */
function ToggleItem({ children, icon, checked, onToggle }: {
  children: ReactNode; icon?: ReactNode; checked: boolean; onToggle: () => void;
}) {
  return (
    <button
      role="menuitemcheckbox"
      aria-checked={checked}
      onClick={onToggle}
      className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] text-foreground transition-colors duration-150 hover:bg-muted"
    >
      {icon && <span className="[&>svg]:block">{icon}</span>}
      <span className="flex-1 truncate">{children}</span>
      <span className={cn('text-primary transition-opacity duration-150', checked ? 'opacity-100' : 'opacity-0')}>✓</span>
    </button>
  );
}

function isoDate(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** The shared calendar inside a menu – picking a day applies it and closes. */
function DatePickInput({ value, onSet }: {
  value: string | null; onSet: (v: string) => void;
}) {
  const close = useMenuClose();
  return <Calendar value={value} onSelect={(day) => { onSet(day); close(); }} />;
}

/** Numeric estimate input inside the menu – Enter applies and closes. */
function EstimateInput({ onSubmit }: { onSubmit: (n: number) => void }) {
  const close = useMenuClose();
  const [draft, setDraft] = useState('');
  const submit = () => {
    const n = Number(draft);
    if (draft.trim() !== '' && Number.isFinite(n) && n >= 0) { onSubmit(n); close(); }
  };
  return (
    <input
      type="number"
      min={0}
      placeholder="8"
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onKeyDown={(e) => { if (e.key === 'Enter') submit(); }}
      className="h-7 w-full rounded-md border border-input bg-transparent px-2 text-[13px] tabular-nums outline-none transition-colors duration-150 hover:border-border-strong focus:border-primary/60"
    />
  );
}

function DateMenu({ label, emptyLabel, icon, value, overdue, onSet, t }: {
  label: string; emptyLabel: string; icon: ReactNode; value: string | null;
  overdue?: boolean; onSet: (v: string | null) => void; t: (k: string) => string;
}) {
  const now = new Date();
  const tomorrow = new Date(now.getTime() + 86_400_000);
  const nextWeek = new Date(now.getTime() + 7 * 86_400_000);
  return (
    <Row label={label}>
      <DropdownMenu
        className="w-full"
        width={264}
        trigger={
          <Chip empty={!value}>
            {icon}
            <span className={cn('inline-flex items-center gap-1 truncate', overdue && 'text-destructive')}>
              {overdue && <><AlertTriangle size={12} aria-hidden /><span className="sr-only">{t('date.overdue')} </span></>}
              {value ? fmtDate(value) : emptyLabel}
            </span>
          </Chip>
        }
      >
        <MenuLabel>{label}</MenuLabel>
        <DatePickInput value={value} onSet={onSet} />
        <MenuSeparator />
        <MenuItem icon={<CalendarDays size={14} />} onSelect={() => onSet(isoDate(now))}>{t('task.today')}</MenuItem>
        <MenuItem icon={<CalendarDays size={14} />} onSelect={() => onSet(isoDate(tomorrow))}>{t('task.tomorrow')}</MenuItem>
        <MenuItem icon={<CalendarDays size={14} />} onSelect={() => onSet(isoDate(nextWeek))}>{t('task.nextWeek')}</MenuItem>
        {value && (
          <>
            <MenuSeparator />
            <MenuItem icon={<X size={14} />} danger onSelect={() => onSet(null)}>{t('task.clear')}</MenuItem>
          </>
        )}
      </DropdownMenu>
    </Row>
  );
}

export function PropertySidebar({ task, statuses, users, onPatch, hasRepos }: {
  task: TaskDetail;
  statuses: TaskStatus[];
  users: UserLite[];
  onPatch: (patch: TaskPatch) => void;
  hasRepos?: boolean;
}) {
  const t = useT();
  const hasTeammates = useHasTeammates();
  const meId = useMe().user.id;
  // Work left on a switched-off agent has to stay reachable to be taken back.
  const teammates = hasTeammates || task.assignees.some((a) => a.userId !== meId);
  // A pull request with a record has its own block beside the task's text; until that is known, none is shown twice.
  const pullRequestsQ = useTaskPullRequests(task.id);
  const gitLinks = pullRequestsQ.isPending
    ? (task.gitLinks ?? []).filter((l) => l.type !== 'pr' && l.type !== 'mr')
    : linksBeside(task.gitLinks ?? [], pullRequestsQ.data ?? []);

  // The project's milestones, so a task can say which one it delivers.
  const { data: milestoneRows } = useQuery<MilestoneLite[]>({
    queryKey: ['milestones', task.projectId],
    queryFn: () => api.get<{ data: MilestoneLite[] }>(`/projects/${task.projectId}/milestones`).then((r) => r.data),
    staleTime: 60_000,
  });
  const milestones = milestoneRows ?? [];
  const milestone = milestones.find((m) => m.id === task.milestoneId);

  // Cycles, only where the project uses them (the project query is shared with the project page).
  const { data: projectRow } = useQuery<{ cyclesEnabled?: boolean; visibility?: string; settings?: { estimateUnit?: string } }>({
    queryKey: ['project', task.projectId],
    queryFn: () => api.get<{ cyclesEnabled?: boolean; visibility?: string; settings?: { estimateUnit?: string } }>(`/projects/${task.projectId}`),
    staleTime: 60_000,
  });
  const membersQ = useProjectMembers(task.projectId);
  // Time spent compares with the estimate only when both are hours.
  const estimateInHours = projectRow?.settings?.estimateUnit === 'hours';
  const estimateSeconds = estimateInHours && task.estimate != null && Number(task.estimate) > 0
    ? Math.round(Number(task.estimate) * 3600) : null;
  const cyclesQ = useCycles(task.projectId, !!projectRow?.cyclesEnabled);
  const allCycles = cyclesQ.data ?? [];
  const cycle = allCycles.find((c) => c.id === task.cycleId);
  const running = currentCycle(allCycles);
  // Offer what can still take work; a completed cycle stays visible only as the current value.
  const cycleChoices = allCycles
    .filter((c) => cyclePhase(c) !== 'completed')
    .sort((a, b) => (a.startDate ?? '').localeCompare(b.startDate ?? ''));

  const status = statuses.find((s) => s.id === task.statusId);
  const assigneeIds = task.assignees.map((a) => a.userId);
  const assignees = task.assignees.map((a) => {
    const u = users.find((x) => x.id === a.userId);
    return { id: a.userId, name: a.name, avatar: a.avatar ?? u?.avatar, actorType: a.actorType ?? u?.actorType };
  });
  const { people, agents } = splitAssignees(assignees);
  const who = assigneeText(assignees, t);
  const labelIds = task.labels.map((l) => l.id);
  const dueOverdue = !!task.dueDate
    && new Date(task.dueDate).setHours(0, 0, 0, 0) < new Date().setHours(0, 0, 0, 0)
    && status?.category !== 'done' && status?.category !== 'canceled';

  const toggleAssignee = (id: string) => {
    if (!assigneeIds.includes(id)) { onPatch({ assigneeIds: [...assigneeIds, id] }); return; }
    const next = assigneeIds.filter((a) => a !== id);
    // The last person comes off a task an agent does only when that is said:
    // the list alone would keep them responsible.
    const agentOnly = next.length > 0 && !splitAssignees(assignees.filter((a) => next.includes(a.id))).people.length;
    onPatch({ assigneeIds: next, ...(agentOnly ? { agentOnly } : {}) });
  };
  // Deactivated people are not offered, but one already on the task stays in
  // the list so they can be taken off it (ORD-22): hiding them left the task
  // stuck with an assignee nobody could remove. Someone missing from the
  // lookup altogether gets a row from the task's own assignee record.
  const pickableAssignees: UserLite[] = [
    ...activeUsers(users),
    ...task.assignees
      .filter((a) => !users.some((u) => u.id === a.userId && u.isActive !== false))
      .map((a) => users.find((u) => u.id === a.userId) ?? { id: a.userId, name: a.name, avatar: a.avatar, isActive: false, actorType: a.actorType }),
  ];

  // The reporter is shown even when deactivated, so the task says who set it.
  const reporter = task.reporterId ? users.find((u) => u.id === task.reporterId) : undefined;
  // Offered: who the API accepts – project members, plus, on a workspace
  // project, the people (not agents) it is open to.
  const memberIds = new Set((membersQ.data ?? []).map((m) => m.userId));
  const reporterChoices = activeUsers(users).filter((u) => memberIds.has(u.id)
    || (projectRow?.visibility !== 'private' && u.actorType !== 'agent'));

  return (
    <div className="flex flex-col gap-0.5 py-3">
      <TaskTimer taskId={task.id} />
      <p className="px-3 pb-1.5 pt-2 text-[11px] font-semibold uppercase tracking-wider text-faint">{t('task.properties')}</p>

      {/* Status */}
      <Row label={t('common.status')}>
        <DropdownMenu
          className="w-full"
          width={200}
          trigger={
            <Chip>
              <StatusIcon category={status?.category} color={status?.color} />
              <span className="truncate">{status?.name ?? '–'}</span>
            </Chip>
          }
        >
          {statuses.map((s) => (
            <MenuItem
              key={s.id}
              icon={<StatusIcon category={s.category} color={s.color} />}
              checked={s.id === task.statusId}
              onSelect={() => { if (s.id !== task.statusId) onPatch({ statusId: s.id }); }}
            >
              {s.name}
            </MenuItem>
          ))}
        </DropdownMenu>
      </Row>

      {/* Priority */}
      <Row label={t('tasks.priority')}>
        <DropdownMenu
          className="w-full"
          width={190}
          trigger={
            <Chip empty={task.priority === 'none'}>
              <PriorityIcon priority={task.priority} />
              <span className="truncate">{t(`task.priority.${task.priority}`)}</span>
            </Chip>
          }
        >
          {PRIORITIES.map((p) => (
            <MenuItem
              key={p}
              icon={<PriorityIcon priority={p} />}
              checked={p === task.priority}
              onSelect={() => { if (p !== task.priority) onPatch({ priority: p }); }}
            >
              {t(`task.priority.${p}`)}
            </MenuItem>
          ))}
        </DropdownMenu>
      </Row>

      {/* Who does it and who asked: nothing to say while there is one person. */}
      {teammates && (<>
      {/* Assignees */}
      <Row label={t('tasks.assignees')}>
        <DropdownMenu
          className="w-full"
          width={220}
          trigger={
            <Chip empty={task.assignees.length === 0}>
              {task.assignees.length === 0 ? (
                <>
                  <UserPlus2 size={14} />
                  <span className="truncate">{t('task.unassigned')}</span>
                </>
              ) : (
                <>
                  <AssigneeAvatars users={[...people, ...agents]} size={18} max={4} />
                  {who.beside ? (
                    // The agent does it; the person is the one it belongs to.
                    <span className="min-w-0 text-left leading-tight" title={`${who.main} · ${who.beside}`}>
                      <span className="block truncate">{who.main}</span>
                      <span className="block truncate text-xs text-muted-foreground">{who.beside}</span>
                    </span>
                  ) : (
                    <span className="truncate">
                      {task.assignees.length === 1 ? task.assignees[0]!.name : task.assignees.length}
                    </span>
                  )}
                </>
              )}
            </Chip>
          }
        >
          <AssigneeOptions users={pickableAssignees} selected={assigneeIds} label={t('tasks.assignees')} renderItem={(u) => (
            <ToggleItem
              key={u.id}
              icon={<Avatar name={u.name} src={u.avatar} size={18} agent={u.actorType === 'agent'} className={u.isActive === false ? 'opacity-60' : undefined} />}
              checked={assigneeIds.includes(u.id)}
              onToggle={() => toggleAssignee(u.id)}
            >
              {u.isActive === false ? (
                <span className="text-muted-foreground">{u.name} <span className="text-[11px] text-faint">· {t('task.deactivatedUser')}</span></span>
              ) : u.name}
            </ToggleItem>
          )} />
        </DropdownMenu>
      </Row>

      {/* Reporter */}
      <Row label={t('task.reporter')}>
        <DropdownMenu
          className="w-full"
          width={220}
          trigger={
            <Chip empty={!task.reporterId}>
              {reporter ? (
                <>
                  <Avatar name={reporter.name} src={reporter.avatar} size={18} agent={reporter.actorType === 'agent'} className={reporter.isActive === false ? 'opacity-60' : undefined} />
                  <span className="truncate">{reporter.name}</span>
                </>
              ) : (
                <>
                  <UserPlus2 size={14} />
                  <span className="truncate">{t('task.noReporter')}</span>
                </>
              )}
            </Chip>
          }
        >
          <MenuLabel>{t('task.reporterHint')}</MenuLabel>
          {reporterChoices.map((u) => (
            <MenuItem
              key={u.id}
              icon={<Avatar name={u.name} src={u.avatar} size={18} agent={u.actorType === 'agent'} />}
              checked={u.id === task.reporterId}
              onSelect={() => { if (u.id !== task.reporterId) onPatch({ reporterId: u.id }); }}
            >
              {u.name}
            </MenuItem>
          ))}
          {task.reporterId && (
            <>
              <MenuSeparator />
              <MenuItem icon={<X size={14} />} danger onSelect={() => onPatch({ reporterId: null })}>{t('task.clear')}</MenuItem>
            </>
          )}
        </DropdownMenu>
      </Row>
      </>)}

      {/* Labels */}
      <Row label={t('task.labels')}>
        <DropdownMenu
          className="w-full"
          width={240}
          trigger={
            <Chip empty={task.labels.length === 0}>
              {task.labels.length === 0 ? (
                <>
                  <Tag size={14} />
                  <span className="truncate">{t('task.addLabel')}</span>
                </>
              ) : (
                <span className="flex flex-wrap items-center gap-1">
                  {task.labels.map((l) => (
                    <Badge key={l.id} color={l.color}>
                      <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: l.color }} />
                      {l.name}
                    </Badge>
                  ))}
                </span>
              )}
            </Chip>
          }
        >
          <LabelsMenu scope="task" value={labelIds} onChange={(ids) => onPatch({ labelIds: ids })} />
        </DropdownMenu>
      </Row>

      {/* Milestone */}
      <Row label={t('task.milestone')}>
        <DropdownMenu
          className="w-full"
          width={220}
          trigger={
            <Chip empty={!milestone}>
              <Diamond size={14} className={cn(milestone?.done && 'text-success')} fill={milestone?.done ? 'currentColor' : 'none'} />
              <span className="truncate">{milestone?.name ?? t('task.setMilestone')}</span>
            </Chip>
          }
        >
          {milestones.length === 0 && <MenuLabel>{t('task.noMilestones')}</MenuLabel>}
          {milestones.map((m) => (
            <MenuItem
              key={m.id}
              icon={<Diamond size={14} className={cn(m.done && 'text-success')} fill={m.done ? 'currentColor' : 'none'} />}
              checked={m.id === task.milestoneId}
              onSelect={() => onPatch({ milestoneId: m.id === task.milestoneId ? null : m.id })}
            >
              {m.name}
            </MenuItem>
          ))}
          {task.milestoneId && (
            <>
              <MenuSeparator />
              <MenuItem icon={<X size={14} />} danger onSelect={() => onPatch({ milestoneId: null })}>{t('task.clear')}</MenuItem>
            </>
          )}
        </DropdownMenu>
      </Row>

      {projectRow?.cyclesEnabled && (
        <Row label={t('task.cycle')}>
          <DropdownMenu
            className="w-full"
            width={240}
            trigger={
              <Chip empty={!cycle}>
                <Repeat size={14} />
                <span className="truncate">{cycle?.name ?? t('task.setCycle')}</span>
              </Chip>
            }
          >
            {cycleChoices.length === 0 && <MenuLabel>{t('task.noCycles')}</MenuLabel>}
            {cycleChoices.map((c) => (
              <MenuItem
                key={c.id}
                icon={<Repeat size={14} />}
                checked={c.id === task.cycleId}
                onSelect={() => onPatch({ cycleId: c.id === task.cycleId ? null : c.id })}
              >
                {c.name}{c.id === running?.id ? ` · ${t('task.cycleCurrent')}` : ''}
              </MenuItem>
            ))}
            {task.cycleId && (
              <>
                <MenuSeparator />
                <MenuItem icon={<X size={14} />} danger onSelect={() => onPatch({ cycleId: null })}>{t('task.clear')}</MenuItem>
              </>
            )}
          </DropdownMenu>
        </Row>
      )}

      <div className="mx-3 my-2 h-px bg-border" />

      {/* Due date */}
      <DateMenu
        label={t('tasks.dueDate')}
        emptyLabel={t('task.setDue')}
        icon={<CalendarDays size={14} className={cn(dueOverdue && 'text-destructive')} />}
        value={task.dueDate}
        overdue={dueOverdue}
        onSet={(v) => onPatch({ dueDate: v })}
        t={t}
      />

      {/* Start date */}
      <DateMenu
        label={t('task.startDate')}
        emptyLabel={t('task.setStart')}
        icon={<CalendarPlus size={14} />}
        value={task.startDate}
        onSet={(v) => onPatch({ startDate: v })}
        t={t}
      />

      {/* Estimate */}
      <Row label={t('task.estimate')}>
        <DropdownMenu
          className="w-full"
          width={190}
          trigger={
            <Chip empty={task.estimate == null}>
              <Gauge size={14} />
              <span className="truncate tabular-nums">
                {task.estimate != null ? `${Number(task.estimate)} ${estimateInHours ? t('task.hoursUnit') : t('task.points')}` : t('task.setEstimate')}
              </span>
            </Chip>
          }
        >
          <MenuLabel>{t('task.estimate')}</MenuLabel>
          <div className="px-2 pb-1.5">
            <EstimateInput onSubmit={(n) => onPatch({ estimate: n })} />
          </div>
          <MenuSeparator />
          <div className="grid grid-cols-6 gap-0.5 px-1 pb-1">
            {[1, 2, 3, 5, 8, 13].map((n) => (
              <MenuItem key={n} onSelect={() => onPatch({ estimate: n })}>
                <span className="block text-center tabular-nums">{n}</span>
              </MenuItem>
            ))}
          </div>
          {task.estimate != null && (
            <>
              <MenuSeparator />
              <MenuItem icon={<X size={14} />} danger onSelect={() => onPatch({ estimate: null })}>{t('task.clear')}</MenuItem>
            </>
          )}
        </DropdownMenu>
      </Row>

      {/* Time spent */}
      <TaskTimeRow task={task} estimateSeconds={estimateSeconds} Row={Row} Chip={Chip} />

      <div className="mx-3 my-2 h-px bg-border" />

      {/* Git */}
      <div className="px-1.5 pb-1">
        <GitBlock taskId={task.id} links={gitLinks} showLinks={hasRepos} />
      </div>

      <div className="mx-3 my-2 h-px bg-border" />

      <div className="space-y-1 px-3 pt-1 text-xs text-faint">
        <p className="flex justify-between gap-2"><span>{t('task.created')}</span><span>{fmtDate(task.createdAt)}</span></p>
        <p className="flex justify-between gap-2"><span>{t('task.updated')}</span><span>{fmtDate(task.updatedAt)}</span></p>
      </div>
    </div>
  );
}
