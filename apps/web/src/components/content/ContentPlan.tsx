/**
 * The content plan (plan 2026-11-30-001, U3): the calendar, the day list,
 * the filters and the publications without a date. Everything the reader
 * chose – mode, the day they are looking at, filters, the open card – is in
 * the URL, so a link shows the same plan to a colleague and the card a
 * notification links to (`?item=`) opens over it.
 */
import { useMemo, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { BarChart3, CalendarDays, ChevronLeft, ChevronRight, Inbox as InboxIcon, Plus } from 'lucide-react';
import { CONTENT_ITEM_TYPES, type ContentItemType } from '@ordi/shared';
import { api, ApiError } from '../../lib/api';
import { useT } from '../../lib/i18n';
import { useNavigate, useSearchParams } from '../../lib/router';
import { formatMonthTitle, today as todayDate, weekStartsOn } from '../../lib/dates';
import { useContentItems, type ContentBrand, type ContentItem } from '../../lib/queries';
import { Button, EmptyState, IconButton, Input, SegmentedControl, Select, Skeleton } from '../ui';
import { ConfirmDialog, Dialog, toast } from '../overlays';
import type { SavedView } from '../views/SavedViewsBar';
import { fill } from './i18n';
import { fmtDayHeading, fmtWhen, itemTitle } from './itemBits';
import { ItemPanel } from './ItemPanel';
import { RubricBalancePanel } from './RubricBalancePanel';
import { PlanFiltersBar, PlanSavedViews } from './PlanFiltersBar';
import { DayList, MonthView, UndatedTray, WeekView, type DropTarget } from './PlanViews';
import {
  anchorFromParams, dayParam, filtersFromParams, filtersQuery, modeFromParams, paramsFromSavedView, withFilters, type PlanFilters,
} from './planFilters';
import { moveToDay, moveToHour, placeOnDay, stepAnchor, viewRange, type CalendarMode } from './schedule';
import './planI18n';
import './ideasI18n';

export function ContentPlan({ brands, brandsLoading }: { brands: ContentBrand[]; brandsLoading: boolean }) {
  const t = useT();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const sp = useSearchParams();
  const mode = modeFromParams(sp);
  const anchor = anchorFromParams(sp, todayDate());
  const filters = filtersFromParams(sp);
  const itemId = sp.get('item');
  const [showUndated, setShowUndated] = useState(sp.get('undated') === '1');
  // The rubric balance beside the calendar (U5): in the URL, so a planner's link keeps it open.
  const showBalance = sp.get('balance') === '1';
  const seesBalance = brands.some((b) => b.rubrics !== undefined);
  const [creating, setCreating] = useState(false);
  const [pendingMove, setPendingMove] = useState<{ item: ContentItem; publishAt: string } | null>(null);

  const go = (next: URLSearchParams, replace = true) => {
    const s = next.toString();
    navigate(`/content${s ? `?${s}` : ''}`, { replace });
  };
  const setParam = (k: string, v: string | null) => {
    const next = new URLSearchParams(sp);
    if (v) next.set(k, v); else next.delete(k);
    go(next);
  };
  const open = (id: string) => { const next = new URLSearchParams(sp); next.set('item', id); go(next, false); };
  const close = () => setParam('item', null);

  const { days, from, to } = useMemo(() => viewRange(mode, anchor, weekStartsOn()), [mode, anchor.getTime()]); // eslint-disable-line react-hooks/exhaustive-deps
  // One query for the range and the undated ones: the API takes both at once.
  const items = useContentItems({ from: from.toISOString(), to: to.toISOString(), undated: 1, limit: 2000, ...filtersQuery(filters) });
  const all = items.data ?? [];
  const dated = all.filter((i) => i.publishAt);
  const undated = all.filter((i) => !i.publishAt);

  const move = useMutation({
    mutationFn: ({ item, publishAt }: { item: ContentItem; publishAt: string }) =>
      api.patch<ContentItem>(`/content/items/${item.id}`, { publishAt, version: item.version }),
    onSuccess: (next) => {
      setPendingMove(null);
      qc.setQueryData(['content-item', next.id], next);
      qc.invalidateQueries({ queryKey: ['content-items'] });
      toast(fill(t('content.moved'), { when: next.publishAt ? fmtWhen(next.publishAt) : '' }));
    },
    onError: (e) => {
      setPendingMove(null);
      qc.invalidateQueries({ queryKey: ['content-items'] });
      if (e instanceof ApiError && e.status === 409) toast.error(t('content.item.conflict'));
      else toast.error(e instanceof ApiError ? e.message : t('content.action.failed'));
    },
  });

  const onDrop = (id: string, target: DropTarget) => {
    const item = all.find((i) => i.id === id);
    if (!item || !item.access.edit) return;
    const publishAt = target.hour !== undefined
      ? moveToHour(item.publishAt, target.day, target.hour)
      : item.publishAt ? moveToDay(item.publishAt, item.timezone, target.day) : placeOnDay(target.day);
    if (item.publishAt && new Date(item.publishAt).getTime() === new Date(publishAt).getTime()) return;
    // Moving what a person approved takes the approval away (KD5): ask first.
    const approved = item.status === 'approved' || (item.status === 'paused' && item.pausedFrom === 'approved');
    if (approved) setPendingMove({ item, publishAt });
    else move.mutate({ item, publishAt });
  };

  const setFilters = (f: PlanFilters) => go(withFilters(sp, f));
  const applyView = (v: SavedView) => go(paramsFromSavedView(sp, v.filters as Record<string, unknown> | null));
  const step = (dir: -1 | 1) => setParam('date', dayParam(stepAnchor(mode, anchor, dir)));
  const title = mode === 'month' ? formatMonthTitle(anchor) : `${fmtDayHeading(days[0]!)} – ${fmtDayHeading(days[days.length - 1]!)}`;
  const writable = brands.filter((b) => b.access.edit && b.accounts.some((a) => !a.archived));

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* One toolbar, two rows, like CRM's: where in time, then what is shown. */}
      <div className="space-y-2 border-b border-border px-4 py-2">
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedControl<CalendarMode>
            value={mode}
            onChange={(m) => setParam('mode', m === 'month' ? null : m)}
            options={[
              { key: 'month', label: t('content.mode.month') },
              { key: 'week', label: t('content.mode.week') },
              { key: 'list', label: t('content.mode.list') },
            ]}
            className="w-56"
          />
          <div className="flex items-center gap-0.5">
            <IconButton size="sm" onClick={() => step(-1)} aria-label={t('content.prev')}><ChevronLeft size={15} /></IconButton>
            <Button size="xs" variant="outline" onClick={() => setParam('date', null)}>{t('content.today')}</Button>
            <IconButton size="sm" onClick={() => step(1)} aria-label={t('content.next')}><ChevronRight size={15} /></IconButton>
          </div>
          <h2 className="text-sm font-semibold capitalize" data-testid="content-range">{title}</h2>
          <div className="ml-auto flex items-center gap-2">
            {seesBalance && (
              <Button size="sm" variant={showBalance ? 'outline' : 'ghost'} onClick={() => setParam('balance', showBalance ? null : '1')} aria-pressed={showBalance} data-testid="balance-toggle">
                <BarChart3 size={14} /> {t('balance.toggle')}
              </Button>
            )}
            <Button size="sm" variant={showUndated ? 'outline' : 'ghost'} onClick={() => setShowUndated((v) => !v)} aria-pressed={showUndated}>
              <InboxIcon size={14} /> {t('content.undated')} <span className="tabular-nums text-faint">{undated.length}</span>
            </Button>
            {writable.length > 0 && (
              <Button size="sm" variant="primary" onClick={() => setCreating(true)}><Plus size={14} /> {t('content.newItem')}</Button>
            )}
          </div>
        </div>

        <PlanFiltersBar
          filters={filters}
          brands={brands}
          onChange={setFilters}
          trailing={<PlanSavedViews className="ml-auto" current={{ filters, mode }} onApply={applyView} />}
        />
      </div>

      <div className="p-4">
        {!brandsLoading && brands.every((b) => !b.accounts.length) ? (
          <div className="rounded-lg border border-border bg-card">
            <EmptyState icon={<CalendarDays size={18} />} title={t('content.planEmpty')} hint={t('content.noAccountsYet')} />
          </div>
        ) : (
          <div className="flex items-start gap-3">
            <div className="min-w-0 flex-1">
              {items.isLoading ? (
                <Skeleton className="h-96 w-full" />
              ) : items.isError ? (
                <p className="text-sm text-destructive">{t('content.itemsLoadFailed')}</p>
              ) : mode === 'month' ? (
                <MonthView days={days} anchor={anchor} items={dated} onOpen={open} onDrop={onDrop} />
              ) : mode === 'week' ? (
                <WeekView days={days} items={dated} onOpen={open} onDrop={onDrop} />
              ) : dated.length === 0 ? (
                <div className="rounded-lg border border-border bg-card">
                  <EmptyState icon={<CalendarDays size={18} />} title={t('content.planEmpty')} hint={t('content.planEmptyHint')} />
                </div>
              ) : (
                <DayList days={days} items={dated} onOpen={open} focus={sp.get('date')} />
              )}
            </div>
            {showUndated && <UndatedTray items={undated} onOpen={open} />}
            {showBalance && seesBalance && (
              <RubricBalancePanel brands={brands} brandId={filters.brandId} refreshAt={items.dataUpdatedAt} onOpenItem={open} />
            )}
          </div>
        )}
      </div>

      <ItemPanel itemId={itemId} onClose={close} />
      <NewItemDialog open={creating} onClose={() => setCreating(false)} brands={writable} onCreated={(id) => { setCreating(false); open(id); }} />
      <ConfirmDialog
        open={!!pendingMove}
        onClose={() => setPendingMove(null)}
        onConfirm={() => { if (pendingMove) move.mutate(pendingMove); }}
        title={t('content.drag.approvedTitle')}
        body={pendingMove ? fill(t('content.drag.approvedBody'), { topic: itemTitle(pendingMove.item, t('content.untitled')) }) : ''}
        confirmLabel={t('content.drag.confirm')}
        pending={move.isPending}
      />
    </div>
  );
}

function NewItemDialog({ open, onClose, brands, onCreated }: {
  open: boolean; onClose: () => void; brands: ContentBrand[]; onCreated: (id: string) => void;
}) {
  const t = useT();
  const qc = useQueryClient();
  const accounts = brands.flatMap((b) => b.accounts.filter((a) => !a.archived).map((a) => ({ brand: b, account: a })));
  const [accountId, setAccountId] = useState('');
  const [type, setType] = useState<ContentItemType>('post');
  const [status, setStatus] = useState<'idea' | 'draft'>('draft');
  const [topic, setTopic] = useState('');
  const chosen = accountId || accounts[0]?.account.id || '';
  const create = useMutation({
    mutationFn: () => api.post<ContentItem>('/content/items', { accountId: chosen, type, status, topic: topic.trim() }),
    onSuccess: (it) => {
      qc.invalidateQueries({ queryKey: ['content-items'] });
      toast(t('content.new.created'));
      setTopic('');
      onCreated(it.id);
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : t('content.action.failed')),
  });
  return (
    <Dialog open={open} onClose={onClose} title={t('content.new.title')} width={460}>
      <form className="space-y-3 px-4 pb-4 pt-1" onSubmit={(e) => { e.preventDefault(); if (chosen) create.mutate(); }}>
        {accounts.length === 0 ? <p className="text-xs text-muted-foreground">{t('content.new.noAccounts')}</p> : (
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-muted-foreground">{t('content.filter.account')}</span>
            <Select value={chosen} onChange={(e) => setAccountId(e.target.value)} className="w-full">
              {accounts.map(({ brand, account }) => <option key={account.id} value={account.id}>{brand.name} · {account.network.name} · {account.handle}</option>)}
            </Select>
          </label>
        )}
        <div className="grid grid-cols-2 gap-3">
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-muted-foreground">{t('content.filter.type')}</span>
            <Select value={type} onChange={(e) => setType(e.target.value as ContentItemType)} className="w-full">
              {CONTENT_ITEM_TYPES.map((ty) => <option key={ty} value={ty}>{t(`content.type.${ty}`)}</option>)}
            </Select>
          </label>
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-muted-foreground">{t('content.new.startAs')}</span>
            <Select value={status} onChange={(e) => setStatus(e.target.value as 'idea' | 'draft')} className="w-full">
              <option value="draft">{t('content.status.draft')}</option>
              <option value="idea">{t('content.status.idea')}</option>
            </Select>
          </label>
        </div>
        <label className="block">
          <span className="mb-1 block text-xs font-medium text-muted-foreground">{t('content.item.topic')}</span>
          <Input value={topic} onChange={(e) => setTopic(e.target.value)} maxLength={500} placeholder={t('content.item.topicPlaceholder')} autoFocus />
        </label>
        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" size="sm" variant="ghost" onClick={onClose}>{t('common.cancel')}</Button>
          <Button type="submit" size="sm" variant="primary" disabled={!chosen || create.isPending}>{t('content.new.create')}</Button>
        </div>
      </form>
    </Dialog>
  );
}
