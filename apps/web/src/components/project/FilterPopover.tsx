/**
 * The Tasks Filter popover: the shared FilterMenu (components/views) with the
 * task filter kinds – Status / Priority / Assignee / Labels / Milestone /
 * Cycle / Due date, and the "Waiting on me" switch. Options multi-select
 * without closing the popover.
 */
import type { ReactNode } from 'react';
import { CalendarDays, Diamond, MessageCircleQuestion, Repeat, Tag, UserCircle2 } from 'lucide-react';
import { Avatar, PriorityIcon, StatusIcon } from '../ui';
import { useT } from '../../lib/i18n';
import { FilterMenu, toggleIn, type FilterDim } from '../views/ViewControls';
import {
  DUE_LABEL_KEY, DUE_PRESETS, PRIORITIES, PRIORITY_LABEL_KEY,
  countFilters, type TaskFilters,
} from './taskViewPrefs';
import type { UserLite } from './pickers';
import { useHasTeammates } from '../../lib/solo';

export interface LabelLite { id: string; name: string; color?: string | null }
export interface StatusLite { id: string; name: string; category?: string; color?: string }
export interface MilestoneLite { id: string; name: string; done?: boolean }

/** A cycle as the filter offers it; `current` marks the one running now. */
export interface CycleLite { id: string; name: string; current?: boolean }

export function FilterPopover({ statuses, labels, users, milestones, cycles, filters, onChange, side = 'bottom' }: {
  statuses: StatusLite[]; labels: LabelLite[]; users: UserLite[]; milestones: MilestoneLite[];
  /** Undefined where the project does not use cycles: no Cycle kind then. */
  cycles?: CycleLite[];
  filters: TaskFilters; onChange: (f: TaskFilters) => void;
  /** Which way the panel opens; `top` from a control docked at the bottom. */
  side?: 'top' | 'bottom';
}) {
  const t = useT();
  const teammates = useHasTeammates();
  const set = (patch: Partial<TaskFilters>) => onChange({ ...filters, ...patch });
  const dot = (color?: string | null): ReactNode => (
    <span className="mx-0.5 block h-2.5 w-2.5 rounded-full" style={{ backgroundColor: color ?? '#8a8f98' }} />
  );

  const dims: FilterDim[] = [
    {
      key: 'status', label: t('common.status'), icon: <StatusIcon category="todo" size={14} />, count: filters.statusIds.length,
      options: statuses.map((s) => ({
        key: s.id, icon: <StatusIcon category={s.category} color={s.color} size={14} />, label: s.name,
        selected: filters.statusIds.includes(s.id), toggle: () => set({ statusIds: toggleIn(filters.statusIds, s.id) }),
      })),
    },
    {
      key: 'priority', label: t('tasks.priority'), icon: <PriorityIcon priority="high" size={14} />, count: filters.priorities.length,
      options: PRIORITIES.map((p) => ({
        key: p, icon: <PriorityIcon priority={p} size={14} />, label: t(PRIORITY_LABEL_KEY[p]!),
        selected: filters.priorities.includes(p), toggle: () => set({ priorities: toggleIn(filters.priorities, p) }),
      })),
    },
    ...(teammates ? [{
      key: 'assignee', label: t('tasksview.assignee'), icon: <UserCircle2 size={14} />, count: filters.assigneeIds.length,
      options: users.map((u) => ({
        key: u.id, icon: <Avatar name={u.name} src={u.avatar} size={16} />, label: u.name,
        selected: filters.assigneeIds.includes(u.id), toggle: () => set({ assigneeIds: toggleIn(filters.assigneeIds, u.id) }),
      })),
    }] : []),
    {
      key: 'label', label: t('tasksview.labels'), icon: <Tag size={14} />, count: filters.labelIds.length,
      options: labels.map((l) => ({
        key: l.id, icon: dot(l.color), label: l.name,
        selected: filters.labelIds.includes(l.id), toggle: () => set({ labelIds: toggleIn(filters.labelIds, l.id) }),
      })),
    },
    {
      key: 'milestone', label: t('tasksview.milestone'), icon: <Diamond size={14} />, count: filters.milestoneIds.length,
      options: [...milestones, { id: 'none', name: t('tasksview.noMilestone') }].map((m) => ({
        key: m.id, icon: <Diamond size={14} />, label: m.name,
        selected: filters.milestoneIds.includes(m.id), toggle: () => set({ milestoneIds: toggleIn(filters.milestoneIds, m.id) }),
      })),
    },
    ...(cycles ? [{
      key: 'cycle', label: t('tasksview.cycle'), icon: <Repeat size={14} />, count: filters.cycleIds.length,
      options: [...cycles, { id: 'none', name: t('tasksview.noCycle') } as CycleLite].map((c) => ({
        key: c.id, icon: <Repeat size={14} />,
        label: c.current ? `${c.name} · ${t('tasksview.currentCycle')}` : c.name,
        selected: filters.cycleIds.includes(c.id), toggle: () => set({ cycleIds: toggleIn(filters.cycleIds, c.id) }),
      })),
    }] : []),
    {
      key: 'due', label: t('tasks.dueDate'), icon: <CalendarDays size={14} />, count: filters.due ? 1 : 0,
      options: DUE_PRESETS.map((p) => ({
        key: p, icon: <CalendarDays size={14} />, label: t(DUE_LABEL_KEY[p]),
        selected: filters.due === p, toggle: () => set({ due: filters.due === p ? null : p }),
      })),
    },
  ];

  return (
    <FilterMenu
      dims={dims}
      switches={teammates ? [{
        key: 'waiting', icon: <MessageCircleQuestion size={14} />, label: t('tasksview.waitingOnMe'),
        selected: filters.waitingOnMe, toggle: () => set({ waitingOnMe: !filters.waitingOnMe }),
      }] : []}
      active={countFilters(filters) > 0}
      side={side}
    />
  );
}
