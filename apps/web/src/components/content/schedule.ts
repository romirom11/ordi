/**
 * Time for the content calendar (plan 2026-11-30-001, U3).
 *
 * A publication carries an instant (`publishAt`) and the zone it is planned
 * in (`timezone`). The calendar lays days out in the reader's own zone; the
 * card edits the time in the publication's zone. Dragging to another day
 * keeps the time of day as the publication's zone reads it, so a post
 * planned for 09:30 Kyiv stays at 09:30 Kyiv on its new day, across a DST
 * change too. Pure functions, so they are tested on their own.
 */
import { addDays, toDayValue } from '../../lib/dates';

export interface WallClock { y: number; m: number; d: number; h: number; mi: number }

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    });
    formatters.set(tz, f);
  }
  return f;
}

/** The wall clock in `tz` at this instant. */
export function zonedParts(at: Date, tz: string): WallClock {
  const get = (type: string) => Number(formatter(tz).formatToParts(at).find((p) => p.type === type)?.value ?? 0);
  return { y: get('year'), m: get('month'), d: get('day'), h: get('hour') % 24, mi: get('minute') };
}

/** How far `tz` is ahead of UTC at this instant, in milliseconds. */
function offsetAt(at: Date, tz: string): number {
  const p = zonedParts(at, tz);
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi) - Math.floor(at.getTime() / 60_000) * 60_000;
}

/**
 * The instant a wall clock in `tz` names. The offset is guessed at the naive
 * instant and then read again where that guess lands, which settles it on
 * either side of a DST change. A time that does not exist (the hour a DST
 * change skips) comes out an hour off, as a clock would set it.
 */
export function zonedToInstant(w: WallClock, tz: string): Date {
  const naive = Date.UTC(w.y, w.m - 1, w.d, w.h, w.mi);
  const guess = naive - offsetAt(new Date(naive), tz);
  return new Date(naive - offsetAt(new Date(guess), tz));
}

const pad = (n: number) => String(n).padStart(2, '0');

/** `yyyy-MM-ddTHH:mm` for a datetime-local field showing the time in `tz`. */
export function toZonedInput(iso: string | null, tz: string): string {
  if (!iso) return '';
  const p = zonedParts(new Date(iso), tz);
  return `${p.y}-${pad(p.m)}-${pad(p.d)}T${pad(p.h)}:${pad(p.mi)}`;
}

/** A datetime-local value read in `tz`, as an ISO instant; null for an empty field. */
export function fromZonedInput(value: string, tz: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(value);
  if (!m) return null;
  return zonedToInstant({ y: +m[1]!, m: +m[2]!, d: +m[3]!, h: +m[4]!, mi: +m[5]! }, tz).toISOString();
}

/**
 * Whether two zones show this instant on different clocks. Names are not
 * enough: a browser may report the same zone under an older name
 * ("Europe/Kiev" for "Europe/Kyiv"), and two zones can share an offset.
 */
export function clocksDiffer(iso: string, a: string, b: string): boolean {
  try {
    return toZonedInput(iso, a) !== toZonedInput(iso, b);
  } catch {
    return a !== b;
  }
}

/** The local calendar day (reader's zone) an instant falls on. */
export function localDay(iso: string): Date {
  const d = new Date(iso);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

const DAY_MS = 86_400_000;
/** Whole days from `a` to `b`, both local midnights; DST-safe. */
export function daysBetween(a: Date, b: Date): number {
  return Math.round((Date.UTC(b.getFullYear(), b.getMonth(), b.getDate()) - Date.UTC(a.getFullYear(), a.getMonth(), a.getDate())) / DAY_MS);
}

/**
 * Drop on another day: the same time of day in the publication's zone, as
 * many days later (or earlier) as the calendar moved it.
 */
export function moveToDay(iso: string, tz: string, target: Date): string {
  const delta = daysBetween(localDay(iso), target);
  const p = zonedParts(new Date(iso), tz);
  const day = new Date(Date.UTC(p.y, p.m - 1, p.d + delta));
  return zonedToInstant({ y: day.getUTCFullYear(), m: day.getUTCMonth() + 1, d: day.getUTCDate(), h: p.h, mi: p.mi }, tz).toISOString();
}

/** Drop on an hour of the week view: that local day and hour, keeping the minutes it had. */
export function moveToHour(iso: string | null, target: Date, hour: number): string {
  const minutes = iso ? new Date(iso).getMinutes() : 0;
  return new Date(target.getFullYear(), target.getMonth(), target.getDate(), hour, minutes).toISOString();
}

/** A publication with no date yet, dropped on a day: that day at this local hour. */
export function placeOnDay(target: Date, hour = 10): string {
  return new Date(target.getFullYear(), target.getMonth(), target.getDate(), hour, 0).toISOString();
}

export type CalendarMode = 'month' | 'week' | 'list';
export const CALENDAR_MODES: readonly CalendarMode[] = ['month', 'week', 'list'];

function startOfWeek(d: Date, weekStart: 0 | 1): Date {
  const back = (d.getDay() - weekStart + 7) % 7;
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - back);
}

/**
 * The days a view shows and the instant range it asks the API for
 * (`to` exclusive). Month: whole weeks covering the month. Week and list: the
 * week of the anchor.
 */
export function viewRange(mode: CalendarMode, anchor: Date, weekStart: 0 | 1): { days: Date[]; from: Date; to: Date } {
  let first: Date;
  let count: number;
  if (mode === 'month') {
    const monthStart = new Date(anchor.getFullYear(), anchor.getMonth(), 1);
    const monthEnd = new Date(anchor.getFullYear(), anchor.getMonth() + 1, 0);
    first = startOfWeek(monthStart, weekStart);
    const last = addDays(startOfWeek(monthEnd, weekStart), 6);
    count = daysBetween(first, last) + 1;
  } else {
    first = startOfWeek(anchor, weekStart);
    count = 7;
  }
  const days = Array.from({ length: count }, (_, i) => addDays(first, i));
  return { days, from: first, to: addDays(first, count) };
}

/** The anchor one step back or forward: a month in the month view, a week otherwise. */
export function stepAnchor(mode: CalendarMode, anchor: Date, dir: -1 | 1): Date {
  if (mode === 'month') return new Date(anchor.getFullYear(), anchor.getMonth() + dir, 1);
  return addDays(anchor, 7 * dir);
}

/** Items by the local day they fall on, keyed yyyy-MM-dd; undated ones are left out. */
export function byDay<T extends { publishAt: string | null }>(items: readonly T[]): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const it of items) {
    if (!it.publishAt) continue;
    const k = toDayValue(localDay(it.publishAt));
    const list = out.get(k) ?? [];
    list.push(it);
    out.set(k, list);
  }
  return out;
}

/** The time zones a picker offers: the runtime's list when it has one, with the given ones first. */
export function timeZones(...first: Array<string | null | undefined>): string[] {
  let all: string[] = [];
  try {
    const intl = Intl as unknown as { supportedValuesOf?: (k: string) => string[] };
    all = intl.supportedValuesOf?.('timeZone') ?? [];
  } catch { /* older engines */ }
  if (!all.length) all = ['UTC', 'Europe/Kyiv', 'Europe/London', 'Europe/Warsaw', 'Europe/Berlin', 'America/New_York', 'America/Los_Angeles', 'Asia/Tokyo'];
  const head = [...new Set(first.filter((x): x is string => !!x))];
  return [...head, ...all.filter((z) => !head.includes(z))];
}
