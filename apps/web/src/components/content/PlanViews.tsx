/**
 * The content plan's views (plan 2026-11-30-001, R11, R14): a month and a
 * week calendar coloured by brand, a day-by-day list with the full text,
 * and the tray of publications without a date.
 *
 * A publication its reader may edit can be dragged. Dropped on a day it
 * keeps its time of day; dropped on an hour of the week view it takes that
 * hour. What happens next – asking first for an approved one – is the
 * caller's (`onDrop`), so the views only say where it landed.
 */
import { useEffect, useLayoutEffect, useRef, useState, type DragEvent, type ReactNode } from 'react';
import { formatClock, toDayValue, today as todayDate, isSameDay, weekdayLabels } from '../../lib/dates';
import { useT } from '../../lib/i18n';
import type { ContentItem } from '../../lib/queries';
import { DropdownMenu, MenuItem } from '../overlays';
import { cn } from '../ui';
import { fill } from './i18n';
import { AccountLabel, STATUS_TONE, StatusBadge, fmtDayHeading, fmtTime, itemTitle, partLabel } from './itemBits';
import { BrandDot, NetworkIcon } from './shared';
import { byDay } from './schedule';
import './planI18n';

const DRAG_TYPE = 'application/x-ordi-content-item';

export interface DropTarget { day: Date; hour?: number }

function startDrag(e: DragEvent, item: ContentItem) {
  e.dataTransfer.setData(DRAG_TYPE, item.id);
  e.dataTransfer.setData('text/plain', item.id);
  e.dataTransfer.effectAllowed = 'move';
}

/** A day or an hour cell that takes a dragged publication. */
function useDropZone(target: DropTarget, onDrop: (id: string, target: DropTarget) => void) {
  const [over, setOver] = useState(false);
  return {
    over,
    props: {
      onDragOver: (e: DragEvent) => {
        if (!e.dataTransfer.types.includes(DRAG_TYPE)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        if (!over) setOver(true);
      },
      onDragLeave: () => setOver(false),
      onDrop: (e: DragEvent) => {
        setOver(false);
        const id = e.dataTransfer.getData(DRAG_TYPE);
        if (!id) return;
        e.preventDefault();
        onDrop(id, target);
      },
    },
  };
}

/** One publication on the calendar: brand colour, time, account, type, status and topic. */
export function ItemChip({ item, onOpen, compact }: { item: ContentItem; onOpen: (id: string) => void; compact?: boolean }) {
  const t = useT();
  const draggable = item.access.edit;
  return (
    <button
      type="button"
      draggable={draggable}
      onDragStart={draggable ? (e) => startDrag(e, item) : undefined}
      onClick={() => onOpen(item.id)}
      data-testid="content-chip"
      title={itemTitle(item, t('content.untitled'))}
      className={cn(
        'group block w-full min-w-0 overflow-hidden rounded-md border border-border border-l-[3px] bg-card px-1.5 py-1 text-left text-[11px] leading-tight shadow-sm transition-colors hover:bg-muted/60',
        draggable && 'cursor-grab active:cursor-grabbing',
        item.status === 'paused' && 'opacity-60',
      )}
      // The brand's colour is data, like its dot.
      style={{ borderLeftColor: item.brand.color }}
    >
      <span className="flex min-w-0 items-center gap-1 text-muted-foreground">
        {item.publishAt && <span className="shrink-0 font-medium tabular-nums text-foreground">{fmtTime(item.publishAt)}</span>}
        <AccountLabel account={item.account} />
      </span>
      <span className="mt-0.5 block truncate font-medium text-foreground">{itemTitle(item, t('content.untitled'))}</span>
      {!compact && (
        <span className="mt-0.5 flex min-w-0 flex-wrap items-center gap-1">
          <span className="text-faint">{t(`content.type.${item.type}`)}</span>
          {/* It may use the card's right padding before it shortens, as it always has; the card clips it. */}
          <StatusBadge status={item.status} returned={item.returned} className="max-w-[calc(100%+0.375rem)]" />
        </span>
      )}
    </button>
  );
}

/**
 * The narrowest day, in pixels, that still shows a card's time, title and
 * status. A narrower day – a phone, or a narrow window beside the undated
 * tray – shows each publication as a bar instead.
 */
const MIN_CARD_DAY = 80;
/** Bars a narrow day shows before the rest go behind "+n". */
const MAX_BARS = 3;

/** Whether the month's days are too narrow for cards, from the grid's own width. */
function useNarrowDays() {
  const ref = useRef<HTMLDivElement>(null);
  const [narrow, setNarrow] = useState(false);
  // Before paint, so a phone never flashes the cards it cannot fit.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setNarrow(el.clientWidth / 7 < MIN_CARD_DAY);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return { ref, narrow };
}

export function MonthView({ days, anchor, items, onOpen, onDrop }: {
  days: Date[]; anchor: Date; items: ContentItem[]; onOpen: (id: string) => void; onDrop: (id: string, target: DropTarget) => void;
}) {
  const grouped = byDay(items);
  const labels = weekdayLabels();
  const { ref, narrow } = useNarrowDays();
  return (
    <div className="overflow-hidden rounded-lg border border-border bg-card" data-testid="content-month" data-narrow={narrow || undefined}>
      <div className="grid grid-cols-7 border-b border-border bg-muted/40">
        {labels.map((l) => <div key={l} className={cn('truncate py-1.5 text-[11px] font-medium uppercase tracking-wide text-muted-foreground', narrow ? 'px-1' : 'px-2')}>{l}</div>)}
      </div>
      <div ref={ref} className="grid grid-cols-7">
        {days.map((d) => (
          <MonthCell key={toDayValue(d)} day={d} outside={d.getMonth() !== anchor.getMonth()} items={grouped.get(toDayValue(d)) ?? []} narrow={narrow} onOpen={onOpen} onDrop={onDrop} />
        ))}
      </div>
    </div>
  );
}

function MonthCell({ day, outside, items, narrow, onOpen, onDrop }: {
  day: Date; outside: boolean; items: ContentItem[]; narrow: boolean; onOpen: (id: string) => void; onDrop: (id: string, target: DropTarget) => void;
}) {
  const zone = useDropZone({ day }, onDrop);
  const isToday = isSameDay(day, todayDate());
  return (
    <div
      {...zone.props}
      data-day={toDayValue(day)}
      className={cn(
        // min-w-0: a grid cell is otherwise as wide as its widest card, and spills into the next day.
        'min-h-[7.5rem] min-w-0 border-b border-r border-border p-1 transition-colors [&:nth-child(7n)]:border-r-0',
        outside && 'bg-muted/30',
        zone.over && 'bg-primary/10',
      )}
    >
      <div className={cn('mb-1 flex h-5 w-5 items-center justify-center rounded-full text-[11px] tabular-nums', isToday ? 'bg-primary font-semibold text-primary-foreground' : outside ? 'text-faint' : 'text-muted-foreground')}>
        {day.getDate()}
      </div>
      {narrow ? <DayBars day={day} items={items} onOpen={onOpen} /> : (
        <div className="space-y-1">
          {items.map((it) => <ItemChip key={it.id} item={it} onOpen={onOpen} />)}
        </div>
      )}
    </div>
  );
}

/** What a bar or a menu row says aloud: time, account, title and status. */
function itemSummary(item: ContentItem, t: (k: string) => string): string {
  return [
    item.publishAt ? fmtTime(item.publishAt) : null,
    item.account.handle,
    itemTitle(item, t('content.untitled')),
    t(`content.status.${item.status}`),
    item.returned ? t('content.returnedMark') : null,
  ].filter(Boolean).join(', ');
}

/**
 * A narrow day's publications: one bar each, in its status tone and edged
 * in its brand's colour, and "+n" for the rest when they do not fit. The
 * "+n" menu lists the whole day with times, titles and statuses.
 */
function DayBars({ day, items, onOpen }: { day: Date; items: ContentItem[]; onOpen: (id: string) => void }) {
  const t = useT();
  if (items.length === 0) return null;
  const shown = items.length > MAX_BARS ? items.slice(0, MAX_BARS - 1) : items;
  const hidden = items.length - shown.length;
  return (
    <div className="space-y-1">
      {shown.map((it) => <ItemBar key={it.id} item={it} onOpen={onOpen} />)}
      {hidden > 0 && (
        <DropdownMenu
          className="w-full"
          width={280}
          trigger={(
            <button
              type="button"
              data-testid="content-day-more"
              aria-label={fill(t('content.dayAll'), { hidden, n: items.length, day: fmtDayHeading(day) })}
              className="flex h-7 w-full min-w-0 items-center justify-center rounded border border-dashed border-border text-[11px] font-medium tabular-nums text-muted-foreground transition-colors hover:bg-muted/60"
            >
              +{hidden}
            </button>
          )}
        >
          {/* A busy day can outgrow the screen; the list scrolls instead. */}
          <div className="max-h-[60vh] overflow-y-auto">
          {items.map((it) => (
            <MenuItem key={it.id} icon={<BrandDot color={it.brand.color} size={8} />} onSelect={() => onOpen(it.id)}>
              <span className="flex min-w-0 items-center gap-1.5">
                {it.publishAt && <span className="shrink-0 tabular-nums text-muted-foreground">{fmtTime(it.publishAt)}</span>}
                <span className="min-w-0 flex-1 truncate">{itemTitle(it, t('content.untitled'))}</span>
                <StatusBadge status={it.status} returned={it.returned} />
              </span>
            </MenuItem>
          ))}
          </div>
        </DropdownMenu>
      )}
    </div>
  );
}

/** One publication on a day too narrow for its card; opens like the card does. */
function ItemBar({ item, onOpen }: { item: ContentItem; onOpen: (id: string) => void }) {
  const t = useT();
  const draggable = item.access.edit;
  const summary = itemSummary(item, t);
  return (
    <button
      type="button"
      draggable={draggable}
      onDragStart={draggable ? (e) => startDrag(e, item) : undefined}
      onClick={() => onOpen(item.id)}
      data-testid="content-bar"
      aria-label={summary}
      title={summary}
      className={cn(
        'flex h-7 w-full min-w-0 items-center justify-center overflow-hidden rounded border border-border border-l-[3px] transition-opacity hover:opacity-80',
        STATUS_TONE[item.status],
        draggable && 'cursor-grab active:cursor-grabbing',
        item.status === 'paused' && 'opacity-60',
      )}
      // The brand's colour is data, like its dot.
      style={{ borderLeftColor: item.brand.color }}
    >
      <NetworkIcon kind={item.account.network.kind} size={12} />
    </button>
  );
}

const HOURS = Array.from({ length: 24 }, (_, h) => h);
/** An hour of the week view's gutter, on the same clock as the chips' times. */
const fmtHour = (h: number) => formatClock(new Date(2000, 0, 1, h), { hourOnly: true });

export function WeekView({ days, items, onOpen, onDrop }: {
  days: Date[]; items: ContentItem[]; onOpen: (id: string) => void; onDrop: (id: string, target: DropTarget) => void;
}) {
  const grouped = byDay(items);
  const scroller = useRef<HTMLDivElement>(null);
  // Open on the working day, not at midnight.
  useEffect(() => { if (scroller.current) scroller.current.scrollTop = 7 * 48; }, []);
  return (
    <div className="overflow-hidden rounded-lg border border-border bg-card" data-testid="content-week">
      <div className="grid grid-cols-[3rem_repeat(7,minmax(0,1fr))] border-b border-border bg-muted/40">
        <div />
        {days.map((d) => (
          <div key={toDayValue(d)} className={cn('px-2 py-1.5 text-[11px] font-medium text-muted-foreground', isSameDay(d, todayDate()) && 'text-primary')}>
            {fmtDayHeading(d)}
          </div>
        ))}
      </div>
      <div ref={scroller} className="max-h-[68vh] overflow-y-auto">
        <div className="grid grid-cols-[3rem_repeat(7,minmax(0,1fr))]">
          {HOURS.map((h) => (
            <HourRow key={h} hour={h} days={days} grouped={grouped} onOpen={onOpen} onDrop={onDrop} />
          ))}
        </div>
      </div>
    </div>
  );
}

function HourRow({ hour, days, grouped, onOpen, onDrop }: {
  hour: number; days: Date[]; grouped: Map<string, ContentItem[]>; onOpen: (id: string) => void; onDrop: (id: string, target: DropTarget) => void;
}) {
  return (
    <>
      <div className="h-12 border-b border-border pr-1.5 pt-0.5 text-right text-[10px] tabular-nums text-faint">{fmtHour(hour)}</div>
      {days.map((d) => (
        <HourCell
          key={toDayValue(d)}
          day={d}
          hour={hour}
          items={(grouped.get(toDayValue(d)) ?? []).filter((it) => new Date(it.publishAt!).getHours() === hour)}
          onOpen={onOpen}
          onDrop={onDrop}
        />
      ))}
    </>
  );
}

function HourCell({ day, hour, items, onOpen, onDrop }: {
  day: Date; hour: number; items: ContentItem[]; onOpen: (id: string) => void; onDrop: (id: string, target: DropTarget) => void;
}) {
  const zone = useDropZone({ day, hour }, onDrop);
  return (
    <div
      {...zone.props}
      data-slot={`${toDayValue(day)}T${String(hour).padStart(2, '0')}`}
      className={cn('min-h-12 space-y-0.5 border-b border-l border-border p-0.5 transition-colors', zone.over && 'bg-primary/10')}
    >
      {items.map((it) => <ItemChip key={it.id} item={it} onOpen={onOpen} compact />)}
    </div>
  );
}

/** Day by day, every publication with its whole text: the batch as it will go out. */
/**
 * Every day of the week with its publications in full. `focus`, a day the
 * link named (the tomorrow digest opens its day), is scrolled into view.
 */
export function DayList({ days, items, onOpen, focus }: { days: Date[]; items: ContentItem[]; onOpen: (id: string) => void; focus?: string | null }) {
  const t = useT();
  const grouped = byDay(items);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!focus) return;
    ref.current?.querySelector(`[data-day="${focus}"]`)?.scrollIntoView({ block: 'start' });
  }, [focus]);
  return (
    <div ref={ref} className="space-y-5" data-testid="content-list">
      {days.map((d) => {
        const list = grouped.get(toDayValue(d)) ?? [];
        return (
          <section key={toDayValue(d)} data-day={toDayValue(d)} className="scroll-mt-4">
            <h3 className={cn('mb-2 flex items-baseline gap-2 text-[13px] font-semibold', isSameDay(d, todayDate()) && 'text-primary')}>
              {fmtDayHeading(d)}
              <span className="text-xs font-normal text-faint">{list.length ? fill(t('content.dayCount'), { n: list.length }) : t('content.dayNothing')}</span>
            </h3>
            {list.length > 0 && <div className="space-y-2">{list.map((it) => <FullItem key={it.id} item={it} onOpen={onOpen} />)}</div>}
          </section>
        );
      })}
    </div>
  );
}

/** The blocker and every part of a publication, numbered as a thread is. */
function ItemParts({ item }: { item: ContentItem }) {
  const t = useT();
  return (
    <>
      {item.blocker && <p className="border-t border-destructive/30 bg-destructive/10 px-3 py-1 text-xs text-destructive">{t('content.item.blocked')}: {item.blocker}</p>}
      <div className="divide-y divide-border border-t border-border">
        {item.parts.length === 0 ? (
          <p className="px-3 py-2 text-xs text-faint">–</p>
        ) : item.parts.map((p, i) => (
          <div key={i} className="flex gap-2 px-3 py-2">
            {item.parts.length > 1 && <span className="shrink-0 font-mono text-[11px] text-faint">{partLabel(i, item.parts.length, t)}</span>}
            <p className="min-w-0 whitespace-pre-wrap break-words text-[13px] leading-relaxed">{p.body}</p>
          </div>
        ))}
      </div>
    </>
  );
}

/**
 * A publication with all of its parts, as the list and the review queue show
 * it. `inline` is for under a row that already names it (the Inbox queue): no
 * card and no line repeating the row, only what the row leaves out, the text
 * at a width that reads well, and `footer` (the row's actions) under it.
 */
export function FullItem({ item, onOpen, inline, footer }: {
  item: ContentItem; onOpen?: (id: string) => void; inline?: boolean; footer?: ReactNode;
}) {
  const t = useT();
  if (inline) {
    return (
      // About 80 characters a line: a paragraph as wide as a large screen is hard to follow.
      <article aria-label={itemTitle(item, t('content.untitled'))} className="max-w-[31rem]">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 pb-2 text-xs empty:hidden">
          {item.returned && <StatusBadge status={item.status} returned />}
          {item.rubric && <span className="text-muted-foreground">{item.rubric.name}</span>}
          {item.assignee && <span className="text-faint">{item.assignee.name}</span>}
        </div>
        <ItemParts item={item} />
        {footer && <div className="border-t border-border px-3 pt-2.5">{footer}</div>}
      </article>
    );
  }
  return (
    <article className="overflow-hidden rounded-lg border border-border border-l-[3px] bg-card" style={{ borderLeftColor: item.brand.color }}>
      <header className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2 text-xs">
        {item.publishAt && <span className="font-medium tabular-nums">{fmtTime(item.publishAt)}</span>}
        <span className="text-muted-foreground">{item.brand.name}</span>
        <AccountLabel account={item.account} className="text-muted-foreground" />
        <span className="text-faint">{t(`content.type.${item.type}`)}</span>
        <StatusBadge status={item.status} returned={item.returned} />
        {item.rubric && <span className="text-faint">{item.rubric.name}</span>}
        {item.assignee && <span className="text-faint">{item.assignee.name}</span>}
        {onOpen ? (
          <button type="button" onClick={() => onOpen(item.id)} className="ml-auto min-w-0 truncate font-medium text-foreground hover:underline">
            {itemTitle(item, t('content.untitled'))}
          </button>
        ) : <span className="ml-auto min-w-0 truncate font-medium">{itemTitle(item, t('content.untitled'))}</span>}
      </header>
      <ItemParts item={item} />
    </article>
  );
}

/** Publications without a date, ready to be dragged onto a day. */
export function UndatedTray({ items, onOpen }: { items: ContentItem[]; onOpen: (id: string) => void }) {
  const t = useT();
  return (
    <aside className="w-full rounded-lg border border-border bg-card p-2" aria-label={t('content.undatedTitle')} data-testid="content-undated">
      <h3 className="px-1 text-xs font-semibold">{t('content.undatedTitle')}</h3>
      <p className="mb-2 px-1 text-[11px] text-faint">{t('content.undatedHint')}</p>
      {items.length === 0 ? (
        <p className="px-1 text-xs text-muted-foreground">{t('content.undatedEmpty')}</p>
      ) : (
        <div className="max-h-[68vh] space-y-1 overflow-y-auto">{items.map((it) => <ItemChip key={it.id} item={it} onOpen={onOpen} />)}</div>
      )}
    </aside>
  );
}
