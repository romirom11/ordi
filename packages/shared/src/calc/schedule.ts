/**
 * When an automation's schedule is due next (plan 2026-11-28-001, R30).
 *
 * Local times are read in the schedule's time zone, so "Monday 09:00 Kyiv"
 * is 06:00 UTC in summer and 07:00 UTC in winter. A local time a
 * daylight-saving change skips (03:30 on the night clocks go forward) runs an
 * hour later, as the clocks moved; one the change repeats runs once.
 *
 * The next run is always strictly after `after`, and the ticker passes now:
 * however many slots passed while ordi was down, one run catches them up.
 */
import type { AutomationSchedule } from '../schemas/automations';

/** The zone a schedule without its own is read in, as workspace_settings.timezone defaults. */
export const DEFAULT_SCHEDULE_TIMEZONE = 'Europe/Kyiv';

const MINUTE = 60_000;

/** How far `timeZone` is ahead of UTC at `instant`, in ms. */
function offsetAt(instant: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).formatToParts(new Date(instant));
  const n = (type: string) => Number(parts.find((p) => p.type === type)!.value);
  const asUtc = Date.UTC(n('year'), n('month') - 1, n('day'), n('hour'), n('minute'));
  return asUtc - Math.floor(instant / MINUTE) * MINUTE;
}

/** The instant the wall clock in `timeZone` reads `day` `time`. */
export function zonedInstant(day: string, time: string, timeZone: string): Date {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  const [hh, mm] = time.split(':').map(Number) as [number, number];
  const naive = Date.UTC(y, m - 1, d, hh, mm);
  const first = offsetAt(naive, timeZone);
  const guess = naive - first;
  const second = offsetAt(guess, timeZone);
  if (second === first) return new Date(guess);
  const retry = naive - second;
  if (offsetAt(retry, timeZone) === second) return new Date(retry);
  // The local time does not exist (the clocks skip it): an hour later, as the clocks moved.
  return new Date(naive - Math.min(first, second));
}

/** "2026-11-30" as the calendar day it is in `timeZone` at `instant`. */
function localDay(instant: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(instant);
}

function addDay(day: string, n: number): string {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** 1 = Monday … 7 = Sunday. */
function isoWeekday(day: string): number {
  const w = new Date(`${day}T12:00:00Z`).getUTCDay();
  return w === 0 ? 7 : w;
}

/**
 * The first time the schedule is due strictly after `after`, or null when it
 * never is again (a `once` already past). An interval keeps its rhythm from
 * `previousDue`, the slot that just fell due, when there is one.
 */
export function nextScheduledRun(schedule: AutomationSchedule, after: Date, opts: { previousDue?: Date | null } = {}): Date | null {
  if (schedule.kind === 'interval') {
    const step = schedule.minutes * MINUTE;
    const from = opts.previousDue?.getTime();
    if (from === undefined || from > after.getTime()) return new Date(after.getTime() + step);
    // The first slot of the rhythm after `after`: missed slots are not run one by one.
    const slots = Math.floor((after.getTime() - from) / step) + 1;
    return new Date(from + slots * step);
  }
  const tz = schedule.timezone ?? DEFAULT_SCHEDULE_TIMEZONE;
  if (schedule.kind === 'once') {
    const at = zonedInstant(schedule.date, schedule.time, tz);
    return at.getTime() > after.getTime() ? at : null;
  }
  // Today where the schedule is read, and the week after: one of them matches.
  const today = localDay(after, tz);
  for (let i = 0; i <= 7; i++) {
    const day = addDay(today, i);
    if (!schedule.days.includes(isoWeekday(day))) continue;
    const at = zonedInstant(day, schedule.time, tz);
    if (at.getTime() > after.getTime()) return at;
  }
  return null;
}
