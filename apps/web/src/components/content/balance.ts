/**
 * The rubric balance panel's arithmetic (plan 2026-11-30-001, U5, R17): the
 * period it asks for, in the reader's days, and how long each bar is. Kept
 * apart from the component so it is tested without a browser.
 */
import { addDays, addMonths } from '../../lib/dates';

export type BalancePeriod = 'week' | 'month' | 'custom';

const midnight = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate());

/** `yyyy-MM-dd` of a local day, for a date field. */
export function dayValue(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** A `yyyy-MM-dd` date field's local midnight; null when it is not a date. */
function parseDayValue(v: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (!m) return null;
  const d = new Date(+m[1]!, +m[2]! - 1, +m[3]!);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * The window the balance counts, from (inclusive) to (exclusive), as ISO
 * instants of the reader's local midnights: this week (from the workspace's
 * first weekday), this month, or a custom range whose last day counts whole.
 * Null for a custom range that is not one yet.
 */
export function periodRange(
  period: BalancePeriod, today: Date, weekStart: 0 | 1, custom?: { from: string; to: string },
): { from: string; to: string } | null {
  const day = midnight(today);
  if (period === 'week') {
    const start = addDays(day, -((day.getDay() - weekStart + 7) % 7));
    return { from: start.toISOString(), to: addDays(start, 7).toISOString() };
  }
  if (period === 'month') {
    const start = new Date(day.getFullYear(), day.getMonth(), 1);
    return { from: start.toISOString(), to: addMonths(start, 1).toISOString() };
  }
  const from = custom ? parseDayValue(custom.from) : null;
  const last = custom ? parseDayValue(custom.to) : null;
  if (!from || !last || last < from) return null;
  return { from: from.toISOString(), to: addDays(last, 1).toISOString() };
}

/**
 * The share the bars are drawn against: the largest target or share among
 * the rubrics, rounded up to a ten, so the biggest bar nearly fills its
 * track and small rubrics stay readable. Never below 10.
 */
export function barScale(rows: ReadonlyArray<{ targetShare: number | null; share: number | null }>): number {
  const top = Math.max(0, ...rows.flatMap((r) => [r.targetShare ?? 0, r.share ?? 0]));
  return Math.min(100, Math.max(10, Math.ceil(top / 10) * 10));
}

/** A bar's width, in percent of its track. */
export function barWidth(value: number | null, scale: number): number {
  if (!value || value <= 0) return 0;
  return Math.min(100, (value / scale) * 100);
}

/** A drift in points with its sign: "+15", "−10" (a true minus), "0". */
export function signed(n: number): string {
  if (n > 0) return `+${n}`;
  if (n < 0) return `−${Math.abs(n)}`;
  return '0';
}
