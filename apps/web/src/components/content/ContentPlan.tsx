/**
 * The content plan (plan 2026-11-30-001, U3): the calendar, the day list,
 * the filters and the publications without a date. Everything the reader
 * chose – mode, the day they are looking at, filters, the open card – is in
 * the URL, so a link shows the same plan to a colleague and the card a
 * notification links to (`?item=`) opens over it.
 */
import { useMemo, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { CalendarDays, ChevronLeft, ChevronRight, Inbox as InboxIcon } from 'lucide-react';
import { CONTENT_ITEM_TYPES, type ContentItemType } from '@ordi/shared';
import { api, ApiError } from '../../lib/api';
import { useT } from '../../lib/i18n';
import { useNavigate, useSearchParams } from '../../lib/router';
import { formatMonthTitle, today as todayDate, weekStartsOn } from '../../lib/dates';
import { useContentItems, type ContentBrand, type ContentItem } from '../../lib/queries';
import { Button, EmptyState, IconButton, Input, Skeleton, Tooltip } from '../ui';
import { SearchSelect } from '../SearchSelect';
import { ConfirmDialog, Dialog, DialogBody, DialogFooter, toast } from '../overlays';
import type { SavedView } from '../views/SavedViewsBar';
import { fill } from './i18n';
import { accountOptions } from './shared';
import { fmtDayHeading, fmtWhen, itemTitle } from './itemBits';
import { ItemPanel } from './ItemPanel';
import { RubricBalancePanel } from './RubricBalancePanel';
import { FilterChipsRow, FilterMenu, ToolbarPortal, ViewFab } from '../views/ViewControls';
import { PlanDisplayMenu, PlanSavedViews, usePlanFilters } from './PlanViewControls';
import { DayList, MonthView, UndatedTray, WeekView, type DropTarget } from './PlanViews';
import {
  anchorFromParams, dayParam, filtersFromParams, filtersQuery, modeFromParams, paramsFromSavedView, withFilters, type PlanFilters,
} from './planFilters';
import { moveToDay, moveToHour, placeOnDay, stepAnchor, viewRange } from './schedule';
import './planI18n';
import './ideasI18n';

export function ContentPlan({ brands, brandsLoading, creating, onCreating, toolbarSlot }: {
  brands: ContentBrand[]; brandsLoading: boolean;
  /** The New publication dialog: opened from the page header's primary action. */
  creating: boolean; onCreating: (open: boolean) => void;
  /**
   * The trailing side of the page's tab strip (`TabToolbar`). The date
   * navigation and the undated tray render there, so tabs and "where in
   * time" share one line; without a slot they get a line of their own.
   */
  toolbarSlot?: HTMLElement | null;
}) {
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
  const filterKit = usePlanFilters(filters, brands, setFilters);
  const applyView = (v: SavedView) => go(paramsFromSavedView(sp, v.filters as Record<string, unknown> | null));
  const step = (dir: -1 | 1) => setParam('date', dayParam(stepAnchor(mode, anchor, dir)));
  const title = mode === 'month' ? formatMonthTitle(anchor) : `${fmtDayHeading(days[0]!)} – ${fmtDayHeading(days[days.length - 1]!)}`;
  const writable = writableBrands(brands);

  const timeNav = (
    <>
      <div className="flex items-center gap-0.5">
        <Tooltip label={t('content.prev')}>
          <IconButton onClick={() => step(-1)} aria-label={t('content.prev')}><ChevronLeft size={15} /></IconButton>
        </Tooltip>
        <Button size="sm" variant="outline" onClick={() => setParam('date', null)}>{t('content.today')}</Button>
        <Tooltip label={t('content.next')}>
          <IconButton onClick={() => step(1)} aria-label={t('content.next')}><ChevronRight size={15} /></IconButton>
        </Tooltip>
      </div>
      <h2 className="text-sm font-semibold capitalize" data-testid="content-range">{title}</h2>
      <Button
        size="sm"
        variant={showUndated ? 'outline' : 'ghost'}
        className="ml-auto"
        onClick={() => setShowUndated((v) => !v)}
        aria-pressed={showUndated}
        title={t('content.undatedTitle')}
      >
        <InboxIcon size={14} /> {t('content.undated')} <span className="tabular-nums text-faint">{undated.length}</span>
      </Button>
    </>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Where in time, and the undated tray as the one quiet item beside it.
          It sits in the tab strip's trailing slot so tabs and dates are one
          line. The primary action is the page header's; filters, saved views
          and the display options sit behind the floating pill (progressive
          disclosure, like the project Tasks list). */}
      <ToolbarPortal slot={toolbarSlot}>
        {toolbarSlot !== undefined && <span aria-hidden className="tab-strip-divider h-4 w-px bg-border" />}
        {timeNav}
      </ToolbarPortal>

      <FilterChipsRow chips={filterKit.chips} onClear={filterKit.clear} />

      <ViewFab>
        <PlanSavedViews current={{ filters, mode }} onApply={applyView} />
        <FilterMenu dims={filterKit.dims} active={filterKit.chips.length > 0} side="top" />
        <PlanDisplayMenu
          mode={mode}
          onMode={(m) => setParam('mode', m === 'month' ? null : m)}
          balance={seesBalance ? { on: showBalance, onChange: (on) => setParam('balance', on ? '1' : null) } : undefined}
        />
      </ViewFab>

      {/* pb-16: room under the last row for the floating view controls. */}
      <div className="p-4 pb-16">
        {!brandsLoading && brands.every((b) => !b.accounts.length) ? (
          <EmptyState icon={<CalendarDays size={20} />} title={t('content.planEmpty')} hint={t('content.noAccountsYet')} />
        ) : (
          <div className="flex flex-col gap-3 md:flex-row md:items-start">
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
                <EmptyState icon={<CalendarDays size={20} />} title={t('content.planEmpty')} hint={t('content.planEmptyHint')} />
              ) : (
                <DayList days={days} items={dated} onOpen={open} focus={sp.get('date')} />
              )}
            </div>
            {/* One column beside the calendar, so opening both still leaves the calendar its width. */}
            {(showUndated || (showBalance && seesBalance)) && (
              <div className="flex w-full shrink-0 flex-col gap-3 md:w-72">
                {showUndated && <UndatedTray items={undated} onOpen={open} />}
                {showBalance && seesBalance && (
                  <RubricBalancePanel brands={brands} brandId={filters.brandId} refreshAt={items.dataUpdatedAt} onOpenItem={open} />
                )}
              </div>
            )}
          </div>
        )}
      </div>

      <ItemPanel itemId={itemId} onClose={close} />
      <NewItemDialog open={creating} onClose={() => onCreating(false)} brands={writable} onCreated={(id) => { onCreating(false); open(id); }} />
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

/** The brands a publication can be created for: writable, with an account in use. */
export function writableBrands(brands: ContentBrand[]): ContentBrand[] {
  return brands.filter((b) => b.access.edit && b.accounts.some((a) => !a.archived));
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
      <DialogBody onSubmit={(e) => { e.preventDefault(); if (chosen) create.mutate(); }}>
        {accounts.length === 0 ? <p className="text-xs text-muted-foreground">{t('content.new.noAccounts')}</p> : (
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-muted-foreground">{t('content.filter.account')}</span>
            <SearchSelect
              className="w-full"
              value={chosen}
              onChange={setAccountId}
              ariaLabel={t('content.filter.account')}
              options={accountOptions(accounts)}
            />
          </label>
        )}
        <div className="grid grid-cols-2 gap-3">
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-muted-foreground">{t('content.filter.type')}</span>
            <SearchSelect
              className="w-full"
              value={type}
              onChange={(v) => setType(v as ContentItemType)}
              ariaLabel={t('content.filter.type')}
              options={CONTENT_ITEM_TYPES.map((ty) => ({ value: ty, label: t(`content.type.${ty}`) }))}
            />
          </label>
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-muted-foreground">{t('content.new.startAs')}</span>
            <SearchSelect
              className="w-full"
              value={status}
              onChange={(v) => setStatus(v as 'idea' | 'draft')}
              ariaLabel={t('content.new.startAs')}
              options={[{ value: 'draft', label: t('content.status.draft') }, { value: 'idea', label: t('content.status.idea') }]}
            />
          </label>
        </div>
        <label className="block">
          <span className="mb-1 block text-xs font-medium text-muted-foreground">{t('content.item.topic')}</span>
          <Input value={topic} onChange={(e) => setTopic(e.target.value)} maxLength={500} placeholder={t('content.item.topicPlaceholder')} autoFocus />
        </label>
        <DialogFooter>
          <Button type="button" size="sm" variant="ghost" onClick={onClose}>{t('common.cancel')}</Button>
          <Button type="submit" size="sm" variant="primary" disabled={!chosen || create.isPending}>{t('content.new.create')}</Button>
        </DialogFooter>
      </DialogBody>
    </Dialog>
  );
}
