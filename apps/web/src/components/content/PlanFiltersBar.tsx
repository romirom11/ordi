/**
 * The content plan's filters and its saved views (plan 2026-11-30-001, R11).
 * Every filter lives in the URL (planFilters.ts); a saved view is a stored
 * set of them with the view mode, kept with the existing saved-views
 * mechanism under entity type `content_item`.
 */
import { useState, type FormEvent, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Bookmark, Plus, X } from 'lucide-react';
import { CONTENT_ITEM_STATUSES, CONTENT_ITEM_TYPES } from '@ordi/shared';
import { api, ApiError } from '../../lib/api';
import { useT } from '../../lib/i18n';
import { activeUsers, byName, useContentNetworks, useUsersLookup, type ContentBrand } from '../../lib/queries';
import { Avatar, Button, Input, Skeleton, cn } from '../ui';
import { ConfirmDialog, Dialog, DropdownMenu, MenuItem, toast } from '../overlays';
import { SearchSelect, SelectTrigger } from '../SearchSelect';
import type { SavedView } from '../views/SavedViewsBar';
import { BrandDot, FILTER_PILL, NetworkIcon, filterPillTrigger } from './shared';
import { fill } from './i18n';
import { activeFilterCount, savedViewBody, type PlanFilters } from './planFilters';
import type { CalendarMode } from './schedule';
import './planI18n';

export function PlanFiltersBar({ filters, brands, onChange, trailing }: {
  filters: PlanFilters; brands: ContentBrand[]; onChange: (f: PlanFilters) => void;
  /** Right end of the row: the saved views. */
  trailing?: ReactNode;
}) {
  const t = useT();
  const networks = useContentNetworks();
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

  return (
    <div className="flex flex-wrap items-center gap-2">
      <SearchSelect
        className={FILTER_PILL}
        triggerClassName={filterPillTrigger(!!filters.brandId)}
        ariaLabel={t('content.filter.brand')}
        value={filters.brandId ?? ''}
        onChange={(v) => set({ brandId: v || undefined, accountId: undefined, rubricId: undefined })}
        options={[
          { value: '', label: t('content.filter.allBrands') },
          ...brands.map((b) => ({ value: b.id, label: b.name, icon: <BrandDot color={b.color} size={8} /> })),
        ]}
      />
      <SearchSelect
        className={FILTER_PILL}
        triggerClassName={filterPillTrigger(!!filters.networkId)}
        ariaLabel={t('content.filter.network')}
        value={filters.networkId ?? ''}
        onChange={(v) => set({ networkId: v || undefined, accountId: undefined })}
        options={[
          { value: '', label: t('content.filter.allNetworks') },
          ...(networks.data ?? []).map((n) => ({ value: n.id, label: n.name, icon: <NetworkIcon kind={n.kind} size={13} /> })),
        ]}
      />
      <SearchSelect
        className={FILTER_PILL}
        triggerClassName={filterPillTrigger(!!filters.accountId)}
        width={220}
        ariaLabel={t('content.filter.account')}
        value={filters.accountId ?? ''}
        onChange={(v) => set({ accountId: v || undefined })}
        options={[
          { value: '', label: t('content.filter.allAccounts') },
          ...accounts.map((a) => ({
            value: a.id,
            label: `${a.handle}${brands.length > 1 && !filters.brandId ? ` · ${a.brandName}` : ''}`,
            icon: <NetworkIcon kind={a.network.kind} size={13} />,
          })),
        ]}
      />
      <MultiFilter
        label={t('content.filter.status')}
        empty={t('content.filter.anyStatus')}
        values={CONTENT_ITEM_STATUSES}
        picked={filters.status}
        labelOf={(s) => t(`content.status.${s}`)}
        onChange={(status) => set({ status })}
      />
      {showRubrics && (
        <SearchSelect
          className={FILTER_PILL}
          triggerClassName={filterPillTrigger(!!filters.rubricId)}
          ariaLabel={t('content.filter.rubric')}
          value={filters.rubricId ?? ''}
          onChange={(v) => set({ rubricId: v || undefined })}
          options={[
            { value: '', label: t('content.filter.allRubrics') },
            ...rubrics.map((r) => ({ value: r.id, label: `${r.name}${scope.length > 1 ? ` · ${r.brandName}` : ''}` })),
          ]}
        />
      )}
      <SearchSelect
        className={FILTER_PILL}
        triggerClassName={filterPillTrigger(!!filters.assigneeId)}
        width={220}
        ariaLabel={t('content.filter.assignee')}
        value={filters.assigneeId ?? ''}
        onChange={(v) => set({ assigneeId: v || undefined })}
        options={[
          { value: '', label: t('content.filter.anyone') },
          ...people.map((u) => ({
            value: u.id,
            label: `${u.name}${u.actorType === 'agent' ? ` (${t('content.item.agent')})` : ''}`,
            icon: <Avatar name={u.name} src={u.avatar} size={16} agent={u.actorType === 'agent'} />,
          })),
        ]}
      />
      <MultiFilter
        label={t('content.filter.type')}
        empty={t('content.filter.anyType')}
        values={CONTENT_ITEM_TYPES}
        picked={filters.type}
        labelOf={(s) => t(`content.type.${s}`)}
        onChange={(type) => set({ type })}
      />
      {activeFilterCount(filters) > 0 && (
        <Button size="sm" variant="ghost" onClick={() => onChange({ status: [], type: [] })}>
          <X size={13} /> {t('content.filter.clear')}
        </Button>
      )}
      {trailing}
    </div>
  );
}

/** A filter that takes several values: its own menu, which stays a checklist, behind a SearchSelect-looking pill. */
function MultiFilter<T extends string>({ label, empty, values, picked, labelOf, onChange }: {
  label: string; empty: string; values: readonly T[]; picked: T[]; labelOf: (v: T) => string; onChange: (next: T[]) => void;
}) {
  const t = useT();
  const text = picked.length === 0 ? empty : picked.length === 1 ? labelOf(picked[0]!) : fill(t('content.filter.picked'), { label, n: picked.length });
  return (
    <DropdownMenu
      width={200}
      className={FILTER_PILL}
      trigger={<SelectTrigger aria-label={label} className={filterPillTrigger(picked.length > 0)}>{text}</SelectTrigger>}
    >
      {values.map((v) => (
        <MenuItem key={v} checked={picked.includes(v)} onSelect={() => onChange(picked.includes(v) ? picked.filter((x) => x !== v) : [...picked, v])}>
          {labelOf(v)}
        </MenuItem>
      ))}
    </DropdownMenu>
  );
}

/**
 * The saved views of the plan: apply one, delete your own, save the current
 * filters as a new one. Saving is offered only once a filter is set: a view
 * of the unfiltered plan is the plan itself.
 */
export function PlanSavedViews({ current, onApply, className }: {
  current: { filters: PlanFilters; mode: CalendarMode };
  onApply: (v: SavedView) => void;
  className?: string;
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

  const canSave = activeFilterCount(current.filters) > 0;
  const views = viewsQ.data ?? [];
  if (!viewsQ.isLoading && !views.length && !canSave && !saving && !toDelete) return null;

  return (
    <div className={cn('flex flex-wrap items-center gap-1.5', className)}>
      {viewsQ.isLoading && <Skeleton className="h-6 w-24" />}
      {views.map((v) => (
        <span key={v.id} className={cn('inline-flex items-center gap-1 rounded-full border border-border bg-card pl-1 text-xs', v.canDelete ? 'pr-0.5' : 'pr-2')}>
          <button type="button" onClick={() => onApply(v)} className="inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 transition-colors hover:bg-muted">
            <Bookmark size={11} className="text-muted-foreground" />
            <span className="max-w-40 truncate">{v.name}</span>
            {v.isShared && <span className="text-[10px] text-muted-foreground">{t('content.views.shared')}</span>}
          </button>
          {v.canDelete && (
            <button
              type="button"
              onClick={() => setToDelete(v)}
              aria-label={fill(t('content.views.deleteNamed'), { name: v.name })}
              className="rounded-full p-0.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <X size={11} />
            </button>
          )}
        </span>
      ))}
      {canSave && (
        <Button size="sm" variant="outline" onClick={() => { setName(''); setSaving(true); }}>
          <Plus size={14} /> {t('content.views.save')}
        </Button>
      )}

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
    </div>
  );
}
