/**
 * The content plan's view controls (plan 2026-11-30-001, R11), in the same
 * pieces as the project Tasks list (components/views/ViewControls):
 * - the filter kinds for the Filter popover, and the chips of the active ones;
 * - the saved views behind the bookmark: a stored set of filters with the
 *   view mode, kept with the saved-views mechanism under `content_item`;
 * - the Display popover: Month / Week / List and the rubric balance.
 * Every filter lives in the URL (planFilters.ts); these only draw it.
 */
import { useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AtSign, CircleDot, FileText, Globe, Hash, Tag, UserCircle2 } from 'lucide-react';
import { CONTENT_ITEM_STATUSES, CONTENT_ITEM_TYPES, type ContentItemStatus } from '@ordi/shared';
import { api, ApiError } from '../../lib/api';
import { useT } from '../../lib/i18n';
import { activeUsers, byName, useContentNetworks, useUsersLookup, type ContentBrand } from '../../lib/queries';
import { Avatar, Button, Input, SegmentedControl, Switch, cn } from '../ui';
import { ConfirmDialog, Dialog, toast } from '../overlays';
import type { SavedView } from '../views/SavedViewsBar';
import {
  DisplayMenu, DisplayRow, SavedViewsMenu, toggleIn, type ChipSpec, type FilterDim,
} from '../views/ViewControls';
import { BrandDot, NetworkIcon } from './shared';
import { fill } from './i18n';
import { savedViewBody, type PlanFilters } from './planFilters';
import type { CalendarMode } from './schedule';
import './planI18n';
import './ideasI18n';

/** A publication status as a dot, in the colour its badge carries. */
const STATUS_DOT: Record<ContentItemStatus, string> = {
  idea: 'bg-faint',
  draft: 'bg-muted-foreground',
  in_review: 'bg-warning',
  approved: 'bg-success',
  published: 'bg-primary',
  paused: 'bg-border-strong',
};
export function StatusDot({ status, size = 8 }: { status: ContentItemStatus; size?: number }) {
  return <span aria-hidden className={cn('mx-0.5 block shrink-0 rounded-full', STATUS_DOT[status])} style={{ width: size, height: size }} />;
}

const colourDot = (color: string, size = 8) => (
  <span aria-hidden className="mx-0.5 block shrink-0 rounded-full" style={{ width: size, height: size, background: color }} />
);

/**
 * The plan's filter kinds and the chips of the ones in use. Picking a brand
 * clears the account and rubric (they belong to a brand), picking a network
 * clears the account; single-value kinds take a second click on the picked
 * value back.
 */
export function usePlanFilters(filters: PlanFilters, brands: ContentBrand[], onChange: (f: PlanFilters) => void): {
  dims: FilterDim[]; chips: ChipSpec[]; clear: () => void;
} {
  const t = useT();
  const networks = useContentNetworks().data ?? [];
  const users = useUsersLookup();
  const set = (patch: Partial<PlanFilters>) => onChange({ ...filters, ...patch });
  // Accounts and rubrics narrow to the brand picked, when one is.
  const scope = filters.brandId ? brands.filter((b) => b.id === filters.brandId) : brands;
  const accounts = scope.flatMap((b) => b.accounts.filter((a) => !a.archived || a.id === filters.accountId)
    .filter((a) => !filters.networkId || a.network.id === filters.networkId)
    .map((a) => ({ ...a, brandName: b.name })));
  const rubrics = scope.flatMap((b) => (b.rubrics ?? []).filter((r) => !r.archived || r.id === filters.rubricId).map((r) => ({ ...r, brandName: b.name })));
  // Guests get no rubrics with their brands, so they get no rubric filter either.
  const showRubrics = brands.some((b) => b.rubrics !== undefined);
  const people = byName(activeUsers(users.data));
  const agentMark = (u: { actorType?: string }) => (u.actorType === 'agent' ? ` (${t('content.item.agent')})` : '');
  const accountLabel = (a: { handle: string; brandName: string }) => `${a.handle}${brands.length > 1 && !filters.brandId ? ` · ${a.brandName}` : ''}`;

  const dims: FilterDim[] = [
    {
      key: 'brand', label: t('content.filter.brand'), icon: <Tag size={14} />, count: filters.brandId ? 1 : 0,
      options: brands.map((b) => ({
        key: b.id, icon: <BrandDot color={b.color} size={9} />, label: b.name, selected: filters.brandId === b.id,
        toggle: () => set({ brandId: filters.brandId === b.id ? undefined : b.id, accountId: undefined, rubricId: undefined }),
      })),
    },
    {
      key: 'network', label: t('content.filter.network'), icon: <Globe size={14} />, count: filters.networkId ? 1 : 0,
      options: networks.map((n) => ({
        key: n.id, icon: <NetworkIcon kind={n.kind} size={14} />, label: n.name, selected: filters.networkId === n.id,
        toggle: () => set({ networkId: filters.networkId === n.id ? undefined : n.id, accountId: undefined }),
      })),
    },
    {
      key: 'account', label: t('content.filter.account'), icon: <AtSign size={14} />, count: filters.accountId ? 1 : 0,
      options: accounts.map((a) => ({
        key: a.id, icon: <NetworkIcon kind={a.network.kind} size={14} />, label: accountLabel(a), selected: filters.accountId === a.id,
        toggle: () => set({ accountId: filters.accountId === a.id ? undefined : a.id }),
      })),
    },
    {
      key: 'status', label: t('content.filter.status'), icon: <CircleDot size={14} />, count: filters.status.length,
      options: CONTENT_ITEM_STATUSES.map((s) => ({
        key: s, icon: <StatusDot status={s} />, label: t(`content.status.${s}`), selected: filters.status.includes(s),
        toggle: () => set({ status: toggleIn(filters.status, s) }),
      })),
    },
    ...(showRubrics ? [{
      key: 'rubric', label: t('content.filter.rubric'), icon: <Hash size={14} />, count: filters.rubricId ? 1 : 0,
      options: rubrics.map((r) => ({
        key: r.id, icon: colourDot(r.color), label: `${r.name}${scope.length > 1 ? ` · ${r.brandName}` : ''}`,
        selected: filters.rubricId === r.id,
        toggle: () => set({ rubricId: filters.rubricId === r.id ? undefined : r.id }),
      })),
    }] : []),
    {
      key: 'assignee', label: t('content.filter.assignee'), icon: <UserCircle2 size={14} />, count: filters.assigneeId ? 1 : 0,
      options: people.map((u) => ({
        key: u.id, icon: <Avatar name={u.name} src={u.avatar} size={16} agent={u.actorType === 'agent'} />,
        label: `${u.name}${agentMark(u)}`, selected: filters.assigneeId === u.id,
        toggle: () => set({ assigneeId: filters.assigneeId === u.id ? undefined : u.id }),
      })),
    },
    {
      key: 'type', label: t('content.filter.type'), icon: <FileText size={14} />, count: filters.type.length,
      options: CONTENT_ITEM_TYPES.map((ty) => ({
        key: ty, icon: <FileText size={14} />, label: t(`content.type.${ty}`), selected: filters.type.includes(ty),
        toggle: () => set({ type: toggleIn(filters.type, ty) }),
      })),
    },
  ];

  const chips: ChipSpec[] = [];
  const brand = brands.find((b) => b.id === filters.brandId);
  if (filters.brandId) {
    chips.push({ key: 'brand', icon: brand ? <BrandDot color={brand.color} size={8} /> : <Tag size={12} />, label: brand?.name ?? t('content.filter.brand'),
      onRemove: () => set({ brandId: undefined, accountId: undefined, rubricId: undefined }) });
  }
  if (filters.networkId) {
    const n = networks.find((x) => x.id === filters.networkId);
    chips.push({ key: 'network', icon: n ? <NetworkIcon kind={n.kind} size={12} /> : <Globe size={12} />, label: n?.name ?? t('content.filter.network'),
      onRemove: () => set({ networkId: undefined, accountId: undefined }) });
  }
  if (filters.accountId) {
    const a = brands.flatMap((b) => b.accounts).find((x) => x.id === filters.accountId);
    chips.push({ key: 'account', icon: a ? <NetworkIcon kind={a.network.kind} size={12} /> : <AtSign size={12} />, label: a?.handle ?? t('content.filter.account'),
      onRemove: () => set({ accountId: undefined }) });
  }
  for (const s of filters.status) {
    chips.push({ key: `status-${s}`, icon: <StatusDot status={s} size={7} />, label: t(`content.status.${s}`),
      onRemove: () => set({ status: filters.status.filter((x) => x !== s) }) });
  }
  if (filters.rubricId) {
    const r = brands.flatMap((b) => b.rubrics ?? []).find((x) => x.id === filters.rubricId);
    chips.push({ key: 'rubric', icon: r ? colourDot(r.color, 7) : <Hash size={12} />, label: r?.name ?? t('content.filter.rubric'),
      onRemove: () => set({ rubricId: undefined }) });
  }
  if (filters.assigneeId) {
    const u = (users.data ?? []).find((x) => x.id === filters.assigneeId);
    chips.push({ key: 'assignee', icon: <Avatar name={u?.name ?? '?'} src={u?.avatar} size={14} agent={u?.actorType === 'agent'} />, label: u?.name ?? '?',
      onRemove: () => set({ assigneeId: undefined }) });
  }
  for (const ty of filters.type) {
    chips.push({ key: `type-${ty}`, icon: <FileText size={12} className="text-muted-foreground" />, label: t(`content.type.${ty}`),
      onRemove: () => set({ type: filters.type.filter((x) => x !== ty) }) });
  }

  return { dims, chips, clear: () => onChange({ status: [], type: [] }) };
}

/**
 * The plan's saved views behind the bookmark: apply one, delete your own,
 * save the current filters and mode as a new one.
 */
export function PlanSavedViews({ current, onApply }: {
  current: { filters: PlanFilters; mode: CalendarMode };
  onApply: (v: SavedView) => void;
}) {
  const t = useT();
  const qc = useQueryClient();
  const [saving, setSaving] = useState(false);
  const [name, setName] = useState('');
  const [toDelete, setToDelete] = useState<SavedView | null>(null);
  const viewsQ = useQuery<SavedView[]>({
    queryKey: ['saved-views', 'content_item'],
    queryFn: () => api.get<{ data: SavedView[] }>('/saved-views?entityType=content_item').then((r) => r.data),
  });
  const invalidate = () => qc.invalidateQueries({ queryKey: ['saved-views', 'content_item'] });
  const save = useMutation({
    mutationFn: (n: string) => api.post('/saved-views', savedViewBody(n, current)),
    onSuccess: () => { invalidate(); setSaving(false); setName(''); toast(t('content.views.saved')); },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : t('content.views.failed')),
  });
  const remove = useMutation({
    mutationFn: (id: string) => api.del(`/saved-views/${id}`),
    onSuccess: () => { invalidate(); setToDelete(null); },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : t('content.views.deleteFailed')),
  });

  return (
    <>
      <SavedViewsMenu
        views={viewsQ.data ?? []}
        loading={viewsQ.isLoading}
        onApply={onApply}
        onDelete={setToDelete}
        onSave={() => { setName(''); setSaving(true); }}
      />
      <Dialog open={saving} onClose={() => setSaving(false)} title={t('content.views.save')} width={380}>
        <form onSubmit={(e: FormEvent) => { e.preventDefault(); const v = name.trim(); if (v) save.mutate(v); }} className="space-y-3 px-4 pb-4 pt-1">
          <Input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder={t('content.views.name')} maxLength={120} />
          <div className="flex justify-end gap-2">
            <Button type="button" size="sm" variant="ghost" onClick={() => setSaving(false)}>{t('common.cancel')}</Button>
            <Button type="submit" size="sm" variant="primary" disabled={save.isPending || !name.trim()}>{t('content.item.save')}</Button>
          </div>
        </form>
      </Dialog>
      <ConfirmDialog
        open={!!toDelete}
        onClose={() => setToDelete(null)}
        onConfirm={() => { if (toDelete) remove.mutate(toDelete.id); }}
        title={t('content.views.delete')}
        body={toDelete ? fill(t('content.views.deleteBody'), { name: toDelete.name }) : ''}
        confirmLabel={t('content.action.delete')}
        danger
        pending={remove.isPending}
      />
    </>
  );
}

/**
 * The plan's Display popover: the calendar mode, and the rubric balance
 * beside it (a panel shown or hidden, so a display option, not an action).
 * `balance` is left out for a reader who has no rubrics.
 */
export function PlanDisplayMenu({ mode, onMode, balance, side = 'top' }: {
  mode: CalendarMode;
  onMode: (m: CalendarMode) => void;
  balance?: { on: boolean; onChange: (on: boolean) => void };
  side?: 'top' | 'bottom';
}) {
  const t = useT();
  return (
    <DisplayMenu side={side} width={260}>
      <div className="px-1.5 pb-1.5 pt-1.5">
        <SegmentedControl<CalendarMode>
          className="w-full"
          value={mode}
          onChange={onMode}
          options={[
            { key: 'month', label: t('content.mode.month') },
            { key: 'week', label: t('content.mode.week') },
            { key: 'list', label: t('content.mode.list') },
          ]}
        />
      </div>
      {balance && (
        <div className="border-t border-border px-1 py-1">
          <DisplayRow label={t('balance.title')}>
            <Switch checked={balance.on} onChange={balance.onChange} label={t('balance.title')} />
          </DisplayRow>
        </div>
      )}
    </DisplayMenu>
  );
}
