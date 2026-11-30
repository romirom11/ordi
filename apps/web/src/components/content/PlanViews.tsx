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
import { useEffect, useRef, useState, type DragEvent, type ReactNode } from 'react';
import { appLocale, toDayValue, today as todayDate, isSameDay, weekdayLabels } from '../../lib/dates';
import { useT } from '../../lib/i18n';
import type { ContentItem } from '../../lib/queries';
import { cn } from '../ui';
import { fill } from './i18n';
import { AccountLabel, StatusBadge, fmtDayHeading, fmtTime, itemTitle, partLabel } from './itemBits';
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
        'group block w-full rounded-md border border-border border-l-[3px] bg-card px-1.5 py-1 text-left text-[11px] leading-tight shadow-sm transition-colors hover:bg-muted/60',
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
          <StatusBadge status={item.status} returned={item.returned} />
        </span>
      )}
    </button>
  );
}

export function MonthView({ days, anchor, items, onOpen, onDrop }: {
  days: Date[]; anchor: Date; items: ContentItem[]; onOpen: (id: string) => void; onDrop: (id: string, target: DropTarget) => void;
}) {
  const grouped = byDay(items);
  const labels = weekdayLabels();
  return (
    <div className="overflow-hidden rounded-lg border border-border bg-card" data-testid="content-month">
      <div className="grid grid-cols-7 border-b border-border bg-muted/40">
        {labels.map((l) => <div key={l} className="px-2 py-1.5 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{l}</div>)}
      </div>
      <div className="grid grid-cols-7">
        {days.map((d) => (
          <MonthCell key={toDayValue(d)} day={d} outside={d.getMonth() !== anchor.getMonth()} items={grouped.get(toDayValue(d)) ?? []} onOpen={onOpen} onDrop={onDrop} />
        ))}
      </div>
    </div>
  );
}

function MonthCell({ day, outside, items, onOpen, onDrop }: {
  day: Date; outside: boolean; items: ContentItem[]; onOpen: (id: string) => void; onDrop: (id: string, target: DropTarget) => void;
}) {
  const zone = useDropZone({ day }, onDrop);
  const isToday = isSameDay(day, todayDate());
  return (
    <div
      {...zone.props}
      data-day={toDayValue(day)}
      className={cn(
        'min-h-[7.5rem] border-b border-r border-border p-1 transition-colors [&:nth-child(7n)]:border-r-0',
        outside && 'bg-muted/30',
        zone.over && 'bg-primary/10',
      )}
    >
      <div className={cn('mb-1 flex h-5 w-5 items-center justify-center rounded-full text-[11px] tabular-nums', isToday ? 'bg-primary font-semibold text-primary-foreground' : outside ? 'text-faint' : 'text-muted-foreground')}>
        {day.getDate()}
      </div>
      <div className="space-y-1">
        {items.map((it) => <ItemChip key={it.id} item={it} onOpen={onOpen} />)}
      </div>
    </div>
  );
}

const HOURS = Array.from({ length: 24 }, (_, h) => h);
/** An hour of the week view's gutter, in the locale's clock like the chips' times. */
const fmtHour = (h: number) => new Date(2000, 0, 1, h).toLocaleTimeString(appLocale(), { hour: 'numeric' });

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
              <span className="text-xs font-normal text-faint">{list.length ? fill(t('content.dayCount'), { n: list.length }) : ''}</span>
            </h3>
            {list.length === 0 ? (
              <p className="rounded-md border border-dashed border-border px-3 py-2 text-xs text-faint">–</p>
            ) : (
              <div className="space-y-2">{list.map((it) => <FullItem key={it.id} item={it} onOpen={onOpen} />)}</div>
            )}
          </section>
        );
      })}
    </div>
  );
}

/** A publication with all of its parts, as the list and the review queue show it. */
export function FullItem({ item, onOpen, lead }: { item: ContentItem; onOpen?: (id: string) => void; lead?: ReactNode }) {
  const t = useT();
  return (
    <article className="overflow-hidden rounded-lg border border-border border-l-[3px] bg-card" style={{ borderLeftColor: item.brand.color }}>
      <header className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2 text-xs">
        {lead}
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
    </article>
  );
}

/** Publications without a date, ready to be dragged onto a day. */
export function UndatedTray({ items, onOpen }: { items: ContentItem[]; onOpen: (id: string) => void }) {
  const t = useT();
  return (
    <aside className="w-60 shrink-0 rounded-lg border border-border bg-card p-2" aria-label={t('content.undatedTitle')} data-testid="content-undated">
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
