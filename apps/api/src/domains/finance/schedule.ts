/** Dates of things that repeat: recurring invoices and subscriptions. */
import { addMonthsIso } from '@ordi/shared';

/** The date one weekly, monthly, quarterly or yearly step later (UTC). */
export function advanceRecurringDate(date: string, interval: string): string {
  if (interval === 'monthly') return addMonthsIso(date, 1);
  if (interval === 'quarterly') return addMonthsIso(date, 3);
  if (interval === 'yearly') return addMonthsIso(date, 12);
  const d = new Date(date + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + 7);
  return d.toISOString().slice(0, 10);
}

/** Where a paused schedule picks up: its first date that is not behind today. What fell into the pause is not made up for. */
export function resumeDate(date: string, interval: string): string {
  const today = new Date().toISOString().slice(0, 10);
  let next = date;
  while (next < today) next = advanceRecurringDate(next, interval);
  return next;
}
