/**
 * The content plan's filters and its saved views (plan 2026-11-30-001, R11).
 * Every filter lives in the URL (planFilters.ts); a saved view is a stored
 * set of them with the view mode, kept with the existing saved-views
 * mechanism under entity type `content_item`.
 */
import { useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Bookmark, ChevronDown, Plus, X } from 'lucide-react';
import { CONTENT_ITEM_STATUSES, CONTENT_ITEM_TYPES } from '@ordi/shared';
import { api, ApiError } from '../../lib/api';
import { useT } from '../../lib/i18n';
import { activeUsers, byName, useContentNetworks, useUsersLookup, type ContentBrand } from '../../lib/queries';
import { Button, Input, Select, Skeleton, cn } from '../ui';
import { ConfirmDialog, Dialog, DropdownMenu, MenuItem, toast } from '../overlays';
import type { SavedView } from '../views/SavedViewsBar';
import { fill } from './i18n';
import { activeFilterCount, savedViewBody, type PlanFilters } from './planFilters';
import type { CalendarMode } from './schedule';
import './planI18n';

export function PlanFiltersBar({ filters, brands, onChange }: {
  filters: PlanFilters; brands: ContentBrand[]; onChange: (f: PlanFilters) => void;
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
  const sel = 'h-7 max-w-[11rem] text-xs';

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <Select className={sel} value={filters.brandId ?? ''} onChange={(e) => set({ brandId: e.target.value || undefined, accountId: undefined, rubricId: undefined })} aria-label={t('content.filter.brand')}>
        <option value="">{t('content.filter.allBrands')}</option>
        {brands.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
      </Select>
      <Select className={sel} value={filters.networkId ?? ''} onChange={(e) => set({ networkId: e.target.value || undefined, accountId: undefined })} aria-label={t('content.filter.network')}>
        <option value="">{t('content.filter.allNetworks')}</option>
        {(networks.data ?? []).map((n) => <option key={n.id} value={n.id}>{n.name}</option>)}
      </Select>
      <Select className={sel} value={filters.accountId ?? ''} onChange={(e) => set({ accountId: e.target.value || undefined })} aria-label={t('content.filter.account')}>
        <option value="">{t('content.filter.allAccounts')}</option>
        {accounts.map((a) => <option key={a.id} value={a.id}>{a.handle}{brands.length > 1 && !filters.brandId ? ` · ${a.brandName}` : ''}</option>)}
      </Select>
      <MultiFilter
        label={t('content.filter.status')}
        empty={t('content.filter.anyStatus')}
        values={CONTENT_ITEM_STATUSES}
        picked={filters.status}
        labelOf={(s) => t(`content.status.${s}`)}
        onChange={(status) => set({ status })}
      />
      {showRubrics && (
        <Select className={sel} value={filters.rubricId ?? ''} onChange={(e) => set({ rubricId: e.target.value || undefined })} aria-label={t('content.filter.rubric')}>
          <option value="">{t('content.filter.allRubrics')}</option>
          {rubrics.map((r) => <option key={r.id} value={r.id}>{r.name}{scope.length > 1 ? ` · ${r.brandName}` : ''}</option>)}
        </Select>
      )}
      <Select className={sel} value={filters.assigneeId ?? ''} onChange={(e) => set({ assigneeId: e.target.value || undefined })} aria-label={t('content.filter.assignee')}>
        <option value="">{t('content.filter.anyone')}</option>
        {people.map((u) => <option key={u.id} value={u.id}>{u.name}{u.actorType === 'agent' ? ` (${t('content.item.agent')})` : ''}</option>)}
      </Select>
      <MultiFilter
        label={t('content.filter.type')}
        empty={t('content.filter.anyType')}
        values={CONTENT_ITEM_TYPES}
        picked={filters.type}
        labelOf={(s) => t(`content.type.${s}`)}
        onChange={(type) => set({ type })}
      />
      {activeFilterCount(filters) > 0 && (
        <Button size="xs" variant="ghost" onClick={() => onChange({ status: [], type: [] })}>
          <X size={12} /> {t('content.filter.clear')}
        </Button>
      )}
    </div>
  );
}

function MultiFilter<T extends string>({ label, empty, values, picked, labelOf, onChange }: {
  label: string; empty: string; values: readonly T[]; picked: T[]; labelOf: (v: T) => string; onChange: (next: T[]) => void;
}) {
  const t = useT();
  const text = picked.length === 0 ? empty : picked.length === 1 ? labelOf(picked[0]!) : fill(t('content.filter.picked'), { label, n: picked.length });
  return (
    <DropdownMenu
      width={200}
      trigger={(
        <button
          type="button"
          aria-label={label}
          className={cn(
            'inline-flex h-7 items-center gap-1 rounded-md border px-2 text-xs transition-colors hover:border-border-strong',
            picked.length ? 'border-primary/50 text-foreground' : 'border-input text-foreground',
          )}
        >
          {text} <ChevronDown size={12} className="text-muted-foreground" />
        </button>
      )}
    >
      {values.map((v) => (
        <MenuItem key={v} checked={picked.includes(v)} onSelect={() => onChange(picked.includes(v) ? picked.filter((x) => x !== v) : [...picked, v])}>
          {labelOf(v)}
        </MenuItem>
      ))}
    </DropdownMenu>
  );
}

/** The saved views of the plan: apply one, delete your own, save the current filters as a new one. */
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
    <div className="flex flex-wrap items-center gap-1.5">
      {viewsQ.isLoading && <Skeleton className="h-6 w-24" />}
      {(viewsQ.data ?? []).map((v) => (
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
      <button
        type="button"
        onClick={() => { setName(''); setSaving(true); }}
        className="inline-flex items-center gap-1 rounded-full border border-dashed border-border px-2 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
      >
        <Plus size={11} /> {t('content.views.save')}
      </button>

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
