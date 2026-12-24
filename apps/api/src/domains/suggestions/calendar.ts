/** The workspace's days, for checks that count in them: its time zone and its working days. */
import { schema, eq } from '@ordi/db';
import { DEFAULT_SCHEDULE_TIMEZONE } from '@ordi/shared';
import { localDateKey, safeTimeZone } from '../../lib/timezone';
import type { CheckReader } from './check';
import { addDays } from './words';

const DAY_MS = 86_400_000;

/** 1 Monday … 7 Sunday. */
export const weekdayOf = (day: string): number => new Date(`${day}T00:00:00Z`).getUTCDay() || 7;

export interface WorkCalendar {
  timeZone: string;
  /** 1 Monday … 7 Sunday. */
  workingDays: readonly number[];
  /** Today in the workspace, YYYY-MM-DD. */
  today: string;
  dayOf(at: Date): string;
  /** The first working day after `day`. */
  nextWorkingDay(day: string): string;
  /** `n` working days after `day`. */
  addWorkingDays(day: string, n: number): string;
  /**
   * Whether `n` working days have passed since `at`: the n-th working day
   * after it has begun, and as many times 24 hours are over. What came on
   * Friday afternoon has waited two of them on Tuesday, not on Sunday.
   */
  waited(at: Date, n: number): boolean;
  /** How many working days have begun since the day of `at`. */
  workingDaysSince(at: Date): number;
}

export async function workCalendar(db: CheckReader, now: Date): Promise<WorkCalendar> {
  const { workspaceSettings } = schema;
  const [ws] = await db.select({ timezone: workspaceSettings.timezone, workingDays: workspaceSettings.workingDays })
    .from(workspaceSettings).where(eq(workspaceSettings.id, 'workspace'));
  const timeZone = safeTimeZone(ws?.timezone ?? DEFAULT_SCHEDULE_TIMEZONE);
  const set = (Array.isArray(ws?.workingDays) ? ws.workingDays as number[] : []).filter((d) => d >= 1 && d <= 7);
  const working = new Set(set.length ? set : [1, 2, 3, 4, 5]);
  const dayOf = (at: Date) => localDateKey(at, timeZone);
  const today = dayOf(now);
  const nextWorkingDay = (day: string): string => {
    let next = addDays(day, 1);
    while (!working.has(weekdayOf(next))) next = addDays(next, 1);
    return next;
  };
  const addWorkingDays = (day: string, n: number): string => {
    let next = day;
    for (let i = 0; i < n; i++) next = nextWorkingDay(next);
    return next;
  };
  const workingDaysSince = (at: Date): number => {
    let n = 0;
    for (let day = nextWorkingDay(dayOf(at)); day <= today; day = nextWorkingDay(day)) n++;
    return n;
  };
  return {
    timeZone, workingDays: [...working], today, workingDaysSince, dayOf, nextWorkingDay, addWorkingDays,
    waited: (at, n) => now.getTime() - at.getTime() >= n * DAY_MS && addWorkingDays(dayOf(at), n) <= today,
  };
}
