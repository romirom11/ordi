/**
 * How far a project's budget goes (plan 2026-12-24-005, U2): what is used,
 * what it comes to at the end, the day it runs out, or what is missing to
 * tell. Pure: the caller brings the sums and the day it is.
 *
 * Money and hours are two parts worked out side by side, so a reader who may
 * see only the hours gets a whole answer about them and nothing of the money.
 */
export type BudgetPeriod = 'total' | 'month';

/** What the forecast rests on: what is left of the estimates, or the pace of the last four weeks. */
export type BudgetBasis = 'estimates' | 'pace';

/** Why there is no forecast. */
export type BudgetGap = 'no_end_date' | 'end_date_passed' | 'too_little_work' | 'too_few_estimates' | 'no_rate';

/** ok, then the levels a person hears about: three quarters used, more is coming than there is, nothing left. */
export type BudgetState = 'ok' | 'high' | 'forecast_over' | 'used_up';

/** The pace is read over this many days. */
export const BUDGET_PACE_DAYS = 28;
/** From this share on, the use of a budget is worth saying. */
export const BUDGET_HIGH_SHARE = 0.75;

/** Estimates speak for the rest of the work when this share of the open tasks has one. */
const MIN_ESTIMATED = 0.7;
const MIN_PACE_WORKING_DAYS = 5;
const MIN_PACE_HOURS = 8;
/** Further ahead than this, four weeks of work say nothing about the day. */
const MAX_RUNS_OUT_DAYS = 182;

const DAY_MS = 86_400_000;
const round2 = (n: number): number => Math.round(n * 100) / 100;
const addDays = (day: string, n: number): string => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const daysBetween = (from: string, to: string): number => Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS);
/** 1 Monday … 7 Sunday. */
const weekday = (day: string): number => new Date(`${day}T00:00:00Z`).getUTCDay() || 7;

/** Working days from `from` to `to`, both included. */
export function workingDaysIn(from: string, to: string, workingDays: readonly number[]): number {
  const days = daysBetween(from, to) + 1;
  if (days <= 0) return 0;
  const weeks = Math.floor(days / 7);
  let n = weeks * new Set(workingDays).size;
  for (let i = weeks * 7; i < days; i++) if (workingDays.includes(weekday(addDays(from, i)))) n++;
  return n;
}

/* ─────────────────────────── What is left of the estimates ─────────────────────────── */

export interface BudgetTask {
  id: string;
  parentId: string | null;
  open: boolean;
  /** Hours. */
  estimate: number | null;
  /** Hours logged on the task itself. */
  logged: number;
}

export interface WorkLeft {
  /** Hours the open tasks still take: estimate minus time logged, never below 0. */
  hours: number;
  /** Open pieces of work, and those of them that have an estimate. */
  open: number;
  estimated: number;
}

/**
 * A task's estimate covers its subtasks: the time logged on them counts
 * against it and they are not asked for estimates of their own. When what is
 * left of theirs comes to more, they know better. A task with no estimate that
 * has open subtasks is only their folder.
 */
export function workLeft(tasks: readonly BudgetTask[]): WorkLeft {
  const known = new Set(tasks.map((t) => t.id));
  const children = new Map<string | null, BudgetTask[]>();
  for (const t of tasks) {
    const parent = t.parentId && known.has(t.parentId) ? t.parentId : null;
    children.set(parent, [...(children.get(parent) ?? []), t]);
  }
  const visit = (t: BudgetTask): WorkLeft & { logged: number } => {
    const below = { hours: 0, open: 0, estimated: 0, logged: 0 };
    for (const c of children.get(t.id) ?? []) {
      const left = visit(c);
      below.hours += left.hours; below.open += left.open; below.estimated += left.estimated; below.logged += left.logged;
    }
    const logged = t.logged + below.logged;
    if (!t.open) return { ...below, logged };
    if (t.estimate) return { hours: Math.max(t.estimate - logged, below.hours, 0), open: 1, estimated: 1, logged };
    return below.open ? { ...below, logged } : { hours: 0, open: 1, estimated: 0, logged };
  };
  const total: WorkLeft = { hours: 0, open: 0, estimated: 0 };
  for (const root of children.get(null) ?? []) {
    const left = visit(root);
    total.hours += left.hours; total.open += left.open; total.estimated += left.estimated;
  }
  return { ...total, hours: round2(total.hours) };
}

/* ─────────────────────────── The work ahead ─────────────────────────── */

export interface BudgetWork {
  /** YYYY-MM-DD in the workspace, and the days it works, 1 Monday to 7 Sunday. */
  today: string;
  workingDays: readonly number[];
  targetDate: string | null;
  /** Completed or archived: nothing more is coming. */
  finished: boolean;
  /** Whether the project estimates in hours; points say nothing about them. */
  estimatesInHours: boolean;
  /** Whether there are tasks at all: with none, "everything is done" is not true. */
  hasTasks: boolean;
  left: WorkLeft;
  /** The day of the first billable hour. */
  firstDay: string | null;
  /** Billable hours of the last BUDGET_PACE_DAYS days, today included, and whether some of them are of today. */
  recentHours: number;
  workedToday: boolean;
}

/** Billable hours a working day, by the last four weeks; null when there is too little to go by. */
export function pacePerDay(w: BudgetWork): number | null {
  if (!w.firstDay || w.recentHours < MIN_PACE_HOURS) return null;
  const last = lastWorkedDay(w);
  if (workingDaysIn(w.firstDay, last, w.workingDays) < MIN_PACE_WORKING_DAYS) return null;
  const from = addDays(w.today, 1 - BUDGET_PACE_DAYS);
  return w.recentHours / workingDaysIn(w.firstDay > from ? w.firstDay : from, last, w.workingDays);
}

/** A day with nothing logged yet is still ahead; one with hours counts as worked. */
const lastWorkedDay = (w: BudgetWork): string => (w.workedToday ? w.today : addDays(w.today, -1));

export function monthEnd(day: string): string {
  const [y, m] = day.split('-').map(Number);
  return new Date(Date.UTC(y!, m!, 0)).toISOString().slice(0, 10);
}

type Ahead = { hours: number; basis: BudgetBasis } | { missing: BudgetGap[] };

function workAhead(w: BudgetWork, period: BudgetPeriod): Ahead {
  if (w.finished) return { hours: 0, basis: 'estimates' };
  // The open tasks of a retainer are not all of this month: only its pace says something.
  const byTasks = period === 'total' && w.hasTasks;
  if (byTasks && (w.left.open === 0 || (w.estimatesInHours && w.left.estimated >= MIN_ESTIMATED * w.left.open))) {
    return { hours: w.left.hours, basis: 'estimates' };
  }
  const end = period === 'month' ? monthEnd(w.today) : w.targetDate;
  const perDay = pacePerDay(w);
  if (end && end >= w.today && perDay !== null) {
    return { hours: perDay * workingDaysIn(addDays(lastWorkedDay(w), 1), end, w.workingDays), basis: 'pace' };
  }
  return {
    missing: [
      ...(period === 'total' && w.estimatesInHours ? ['too_few_estimates' as const] : []),
      ...(!end ? ['no_end_date' as const] : end < w.today ? ['end_date_passed' as const] : []),
      ...(perDay === null ? ['too_little_work' as const] : []),
    ],
  };
}

/* ─────────────────────────── One part of the budget ─────────────────────────── */

export interface BudgetPart {
  period: BudgetPeriod;
  /** The month a monthly budget is counted for, YYYY-MM. */
  month: string | null;
  /** Null: nothing is set for this part. Then the rest is what is used, and nothing else. */
  budget: number | null;
  used: number;
  /** used / budget. */
  share: number | null;
  forecast: number | null;
  basis: BudgetBasis | null;
  /** The billable hours the forecast adds to those already worked. */
  hoursAhead: number | null;
  /** Without a forecast: what it lacks. */
  missing: BudgetGap[];
  /** The day it ends at the present pace, when that is before the project (or the month) ends; and how many days before. */
  runsOut: string | null;
  daysEarly: number | null;
  state: BudgetState;
}

export interface BudgetPartInput {
  period: BudgetPeriod;
  budget: number | null;
  used: number;
  /** What an hour takes from this part: 1 for hours, a rate for money, by what the forecast rests on. Null: nobody knows. */
  perHour: Record<BudgetBasis, number | null>;
}

export function budgetPart(p: BudgetPartInput, w: BudgetWork): BudgetPart {
  const part: BudgetPart = {
    period: p.period, month: p.period === 'month' ? w.today.slice(0, 7) : null, budget: p.budget, used: round2(p.used),
    share: null, forecast: null, basis: null, hoursAhead: null, missing: [], runsOut: null, daysEarly: null, state: 'ok',
  };
  if (p.budget === null) return part;
  part.share = p.used / p.budget;

  const ahead = workAhead(w, p.period);
  if ('missing' in ahead) part.missing = ahead.missing;
  else if (ahead.hours > 0 && p.perHour[ahead.basis] === null) part.missing = ['no_rate'];
  else {
    part.basis = ahead.basis;
    part.hoursAhead = round2(ahead.hours);
    part.forecast = round2(p.used + ahead.hours * (p.perHour[ahead.basis] ?? 0));
  }

  // A forecast is a guess: it is over from the first percent it shows, not from the first cent.
  const over = part.forecast !== null && Math.round((part.forecast / p.budget) * 100) > 100;
  part.state = p.used >= p.budget ? 'used_up' : over ? 'forecast_over' : part.share >= BUDGET_HIGH_SHARE ? 'high' : 'ok';
  if (part.state !== 'used_up' && !w.finished && (over || part.forecast === null)) {
    const day = runsOutOn(p, w);
    const end = p.period === 'month' ? monthEnd(w.today) : w.targetDate;
    // Past an end date nobody moved, any day is late: there is nothing to be early for.
    const known = end && end >= w.today ? end : null;
    if (day && (!known || day < known)) {
      part.runsOut = day;
      part.daysEarly = known ? daysBetween(day, known) : null;
    }
  }
  return part;
}

function runsOutOn(p: BudgetPartInput, w: BudgetWork): string | null {
  const perDay = (pacePerDay(w) ?? 0) * (p.perHour.pace ?? 0);
  if (perDay <= 0) return null;
  let left = Math.ceil(round2((p.budget! - p.used) / perDay));
  let day = lastWorkedDay(w);
  const last = addDays(w.today, MAX_RUNS_OUT_DAYS);
  while (left > 0 && day <= last) {
    day = addDays(day, 1);
    if (w.workingDays.includes(weekday(day))) left--;
  }
  return day <= last ? day : null;
}
