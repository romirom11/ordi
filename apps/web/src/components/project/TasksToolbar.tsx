/**
 * Compact Linear-style toolbar for the project Tasks section: active filter
 * chips on the left, quiet icon buttons on the right (saved views bookmark,
 * Filter funnel, Display sliders). The view layout choice lives inside the
 * Display popover, so this row stays a single quiet line.
 */
import { useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CalendarDays, Diamond, MessageCircleQuestion, Repeat } from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import { Avatar, Button, Input, PriorityIcon, Spinner, StatusIcon } from '../ui';
import { ConfirmDialog, Dialog, toast } from '../overlays';
import { FilterChipsRow, SavedViewsMenu, ViewFab, type ChipSpec } from '../views/ViewControls';
import { useT } from '../../lib/i18n';
import type { SavedView } from '../views/SavedViewsBar';
import { FilterPopover, type CycleLite, type LabelLite, type MilestoneLite, type StatusLite } from './FilterPopover';
import { DisplayPopover } from './DisplayPopover';
import {
  DUE_LABEL_KEY, PRIORITY_LABEL_KEY, EMPTY_FILTERS,
  countFilters, isTaskView, sanitizeFilters,
  type TaskFilters, type TaskViewPrefs,
} from './taskViewPrefs';
import type { UserLite } from './pickers';

/* ───────────────────────── Filter chips ───────────────────────── */

function taskChips({ filters, onFilters, statuses, labels, users, milestones, cycles, t }: {
  filters: TaskFilters; onFilters: (f: TaskFilters) => void;
  statuses: StatusLite[]; labels: LabelLite[]; users: UserLite[]; milestones: MilestoneLite[]; cycles?: CycleLite[];
  t: (k: string) => string;
}): ChipSpec[] {
  const chips: ChipSpec[] = [];

  for (const sid of filters.statusIds) {
    const s = statuses.find((x) => x.id === sid);
    if (!s) continue;
    chips.push({ key: `s-${sid}`, icon: <StatusIcon category={s.category} color={s.color} size={13} />, label: s.name,
      onRemove: () => onFilters({ ...filters, statusIds: filters.statusIds.filter((x) => x !== sid) }) });
  }
  for (const p of filters.priorities) {
    chips.push({ key: `p-${p}`, icon: <PriorityIcon priority={p} size={13} />, label: t(PRIORITY_LABEL_KEY[p] ?? p),
      onRemove: () => onFilters({ ...filters, priorities: filters.priorities.filter((x) => x !== p) }) });
  }
  for (const uid of filters.assigneeIds) {
    const u = users.find((x) => x.id === uid);
    chips.push({ key: `u-${uid}`, icon: <Avatar name={u?.name ?? '?'} src={u?.avatar} size={14} />, label: u?.name ?? '?',
      onRemove: () => onFilters({ ...filters, assigneeIds: filters.assigneeIds.filter((x) => x !== uid) }) });
  }
  for (const lid of filters.labelIds) {
    const l = labels.find((x) => x.id === lid);
    if (!l) continue;
    chips.push({ key: `l-${lid}`,
      icon: <span className="block h-2 w-2 rounded-full" style={{ backgroundColor: l.color ?? '#8a8f98' }} />, label: l.name,
      onRemove: () => onFilters({ ...filters, labelIds: filters.labelIds.filter((x) => x !== lid) }) });
  }
  for (const mid of filters.milestoneIds) {
    const name = mid === 'none' ? t('tasksview.noMilestone') : milestones.find((x) => x.id === mid)?.name;
    if (!name) continue;
    chips.push({ key: `m-${mid}`, icon: <Diamond size={12} className="text-muted-foreground" />, label: name,
      onRemove: () => onFilters({ ...filters, milestoneIds: filters.milestoneIds.filter((x) => x !== mid) }) });
  }
  for (const cid of filters.cycleIds) {
    const name = cid === 'none' ? t('tasksview.noCycle') : cycles?.find((x) => x.id === cid)?.name;
    if (!name) continue;
    chips.push({ key: `c-${cid}`, icon: <Repeat size={12} className="text-muted-foreground" />, label: name,
      onRemove: () => onFilters({ ...filters, cycleIds: filters.cycleIds.filter((x) => x !== cid) }) });
  }
  if (filters.waitingOnMe) {
    chips.push({ key: 'waiting', icon: <MessageCircleQuestion size={12} className="text-warning" />, label: t('tasksview.waitingOnMe'),
      onRemove: () => onFilters({ ...filters, waitingOnMe: false }) });
  }
  if (filters.due) {
    chips.push({ key: 'due', icon: <CalendarDays size={12} className="text-muted-foreground" />, label: t(DUE_LABEL_KEY[filters.due]),
      onRemove: () => onFilters({ ...filters, due: null }) });
  }
  return chips;
}

/* ───────────────────────── Toolbar ───────────────────────── */

export function TasksToolbar({ projectId, prefs, onPrefs, filters, onFilters, statuses, labels, users, milestones, cycles }: {
  projectId: string;
  prefs: TaskViewPrefs;
  onPrefs: (patch: Partial<TaskViewPrefs>) => void;
  filters: TaskFilters;
  onFilters: (f: TaskFilters) => void;
  statuses: StatusLite[];
  labels: LabelLite[];
  users: UserLite[];
  milestones: MilestoneLite[];
  /** The project's cycles where it uses them; undefined hides everything cycle-related. */
  cycles?: CycleLite[];
}) {
  const t = useT();
  const qc = useQueryClient();
  const [saving, setSaving] = useState(false);
  const [saveName, setSaveName] = useState('');
  const [toDelete, setToDelete] = useState<SavedView | null>(null);

  const viewsQ = useQuery<SavedView[]>({
    queryKey: ['saved-views', 'tasks'],
    queryFn: () => api.get<{ data: SavedView[] }>('/saved-views?entityType=tasks').then((r) => r.data),
  });
  const views = (viewsQ.data ?? []).filter((v) => {
    const pid = (v.filters as { projectId?: unknown } | null | undefined)?.projectId;
    return pid == null || pid === projectId;
  });
  const invalidate = () => qc.invalidateQueries({ queryKey: ['saved-views', 'tasks'] });

  const save = useMutation({
    mutationFn: (name: string) => api.post('/saved-views', {
      entityType: 'tasks',
      name,
      layout: prefs.view,
      filters: {
        projectId,
        taskFilters: filters,
        display: {
          grouping: prefs.grouping, ordering: prefs.ordering, orderingDir: prefs.orderingDir,
          showSubtasks: prefs.showSubtasks, showEmptyGroups: prefs.showEmptyGroups, props: prefs.props,
        },
      },
      isShared: false,
    }),
    onSuccess: () => { invalidate(); setSaving(false); setSaveName(''); toast(t('tasksview.viewSaved')); },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : t('tasksview.saveViewFailed')),
  });

  const remove = useMutation({
    mutationFn: (id: string) => api.del(`/saved-views/${id}`),
    onSuccess: () => { invalidate(); setToDelete(null); },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : t('tasksview.deleteViewFailed')),
  });

  const applyView = (v: SavedView) => {
    const patch: Partial<TaskViewPrefs> = {};
    if (isTaskView(v.layout)) patch.view = v.layout;
    const f = v.filters as { taskFilters?: unknown; display?: Partial<TaskViewPrefs> } | null | undefined;
    const display = f?.display;
    if (display && typeof display === 'object') {
      if (display.grouping) patch.grouping = display.grouping;
      if (display.ordering) patch.ordering = display.ordering;
      // Views saved before the direction toggle read as ascending, the default.
      patch.orderingDir = display.orderingDir === 'desc' ? 'desc' : 'asc';
      if (typeof display.showSubtasks === 'boolean') patch.showSubtasks = display.showSubtasks;
      if (typeof display.showEmptyGroups === 'boolean') patch.showEmptyGroups = display.showEmptyGroups;
      if (display.props && typeof display.props === 'object') patch.props = { ...prefs.props, ...display.props };
    }
    onPrefs(patch);
    if (f && 'taskFilters' in (f as object)) onFilters(sanitizeFilters(f.taskFilters));
  };

  // The view controls float at the bottom right instead of owning a row at the
  // top: with no filters set that row held three icons and nothing else. The
  // row comes back only to show the active filters as removable chips.
  const chips = taskChips({ filters, onFilters, statuses, labels, users, milestones, cycles, t });
  return (
    <>
      <FilterChipsRow chips={chips} hidden={Math.max(0, countFilters(filters) - chips.length)} onClear={() => onFilters(EMPTY_FILTERS)} />

      <ViewFab>
        <SavedViewsMenu
          views={views}
          loading={viewsQ.isLoading}
          onApply={applyView}
          onDelete={setToDelete}
          onSave={() => { setSaveName(''); setSaving(true); }}
        />
        <FilterPopover statuses={statuses} labels={labels} users={users} milestones={milestones} cycles={cycles} filters={filters} onChange={onFilters} side="top" />
        <DisplayPopover prefs={prefs} onChange={onPrefs} side="top" cyclesEnabled={!!cycles} />
      </ViewFab>

      <Dialog open={saving} onClose={() => setSaving(false)} title={t('tasksview.saveView')} width={380}>
        <form
          onSubmit={(e: FormEvent) => { e.preventDefault(); const v = saveName.trim(); if (v) save.mutate(v); }}
          className="space-y-3 px-4 pb-4 pt-1"
        >
          <Input autoFocus value={saveName} onChange={(e) => setSaveName(e.target.value)} placeholder={t('tasksview.viewName')} />
          <div className="flex justify-end gap-2">
            <Button type="button" size="sm" variant="ghost" onClick={() => setSaving(false)}>{t('common.cancel')}</Button>
            <Button type="submit" size="sm" disabled={save.isPending || !saveName.trim()}>
              {save.isPending ? <Spinner /> : t('common.save')}
            </Button>
          </div>
        </form>
      </Dialog>

      <ConfirmDialog
        open={!!toDelete}
        onClose={() => setToDelete(null)}
        onConfirm={() => { if (toDelete) remove.mutate(toDelete.id); }}
        title={toDelete?.name ?? ''}
        body={t('tasksview.noUndo')}
        confirmLabel={t('tasksview.deleteView')}
        danger
        pending={remove.isPending}
      />
    </>
  );
}
