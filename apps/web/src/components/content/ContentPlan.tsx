/**
 * The content plan (plan 2026-11-30-001, U3): the calendar, the day list,
 * the filters and the publications without a date. Everything the reader
 * chose – mode, the day they are looking at, filters, the open card – is in
 * the URL, so a link shows the same plan to a colleague and the card a
 * notification links to (`?item=`) opens over it.
 */
import { useMemo, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { CalendarDays, ChevronLeft, ChevronRight, Inbox as InboxIcon, PenLine } from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import { useT } from '../../lib/i18n';
import { useNavigate, useSearchParams } from '../../lib/router';
import { formatMonthTitle, today as todayDate } from '../../lib/dates';
import { useContentItems, type ContentBrand, type ContentItem } from '../../lib/queries';
import { Button, EmptyState, IconButton, Skeleton, Tooltip } from '../ui';
import { ConfirmDialog, toast } from '../overlays';
import type { SavedView } from '../views/SavedViewsBar';
import { fill } from './i18n';
import { fmtDayHeading, fmtWhen, itemTitle } from './itemBits';
import { ItemPanel } from './ItemPanel';
import { Composer } from './Composer';
import { RubricBalancePanel } from './RubricBalancePanel';
import { FilterChipsRow, FilterMenu, ToolbarPortal, ViewFab } from '../views/ViewControls';
import { PlanDisplayMenu, PlanSavedViews, usePlanFilters } from './PlanViewControls';
import { DayList, MonthView, UndatedTray, WeekView, type DropTarget } from './PlanViews';
import {
  anchorFromParams, dayParam, filtersFromParams, filtersQuery, modeFromParams, paramsFromSavedView, withFilters, type PlanFilters,
} from './planFilters';
import { moveToDay, moveToHour, placeOnDay, stepAnchor, viewRange } from './schedule';
import { useAssistantList } from '../assistant/AssistantContext';
import { pickedFilters } from '../assistant/listFilters';
import './planI18n';
import './ideasI18n';
import './composeI18n';

export function ContentPlan({ brands, brandsLoading, creating, onCreating, accountId, onStart, toolbarSlot }: {
  brands: ContentBrand[]; brandsLoading: boolean;
  /** The composer: opened from the page header's primary action. */
  creating: boolean; onCreating: (open: boolean) => void;
  /** The account the composer starts on: the one the guided start just added. */
  accountId?: string | null;
  /** Opens the guided start; absent for someone who cannot create a brand. */
  onStart?: () => void;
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

  const { days, from, to } = useMemo(() => viewRange(mode, anchor), [mode, anchor.getTime()]); // eslint-disable-line react-hooks/exhaustive-deps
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
  useAssistantList({
    view: 'content_plan', layout: mode, period: { from: dayParam(days[0]!), to: dayParam(days[days.length - 1]!) },
    filters: pickedFilters(filterKit.dims, null, {
      brand: filters.brandId, network: filters.networkId, account: filters.accountId, rubric: filters.rubricId, assignee: filters.assigneeId,
    }),
  });
  const applyView = (v: SavedView) => go(paramsFromSavedView(sp, v.filters as Record<string, unknown> | null));
  const step = (dir: -1 | 1) => setParam('date', dayParam(stepAnchor(mode, anchor, dir)));
  const title = mode === 'month' ? formatMonthTitle(anchor) : `${fmtDayHeading(days[0]!)} – ${fmtDayHeading(days[days.length - 1]!)}`;
  const writable = writableBrands(brands);
  // A brand of theirs that has no account to write for yet.
  const bare = brands.find((b) => b.access.edit);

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
      <h2 className="text-sm font-semibold first-letter:uppercase" data-testid="content-range">{title}</h2>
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
          !brands.length && onStart ? (
            <EmptyState
              icon={<PenLine size={20} />}
              title={t('content.start.title')}
              hint={t('content.start.hint')}
              action={<Button size="sm" variant="primary" onClick={onStart}>{t('content.start.action')}</Button>}
            />
          ) : bare ? (
            <EmptyState
              icon={<PenLine size={20} />}
              title={t('content.start.noAccountTitle')}
              hint={fill(t('content.start.noAccountHint'), { brand: bare.name })}
              action={<Button size="sm" variant="primary" onClick={() => navigate(`/content/brands/${bare.id}`)}>{fill(t('content.start.openBrand'), { brand: bare.name })}</Button>}
            />
          ) : (
            <EmptyState icon={<CalendarDays size={20} />} title={t('content.planEmpty')} hint={t('content.noAccountsYet')} />
          )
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
      <Composer open={creating} onClose={() => onCreating(false)} brands={writable} accountId={accountId} onCreated={(id) => { onCreating(false); open(id); }} />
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
