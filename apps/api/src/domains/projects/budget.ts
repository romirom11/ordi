/**
 * A project's budget: reading it with what is used and where it goes, and
 * setting it (plan 2026-12-24-005, U2, KTD3). `loadBudgets` works for one
 * project or hundreds in the same few queries and serves the project page, MCP
 * and the budget_running_out check; the arithmetic is in calc/budget.ts of
 * @ordi/shared.
 *
 * Access: the budget is the team's own, so a guest of the project gets "not
 * found". The hours are for everybody else in it, the money only for
 * finance.read. Someone without it gets, for a budget that is money only,
 * exactly what a project with no budget gives them, and may set hours beside
 * it without learning of it: that is why the hours have their own period, and
 * why a stale edit is told by what the reader saw (`rev`) and not by the row's
 * version, which moves with the money too.
 *
 * Payroll booked on a project is used money only for finance.read_costs. For
 * everyone else the money is counted without it (`moneyWithoutPayroll`), and
 * the view says that payroll is left out, whether this project has any or not.
 */
import { createHash } from 'node:crypto';
import { getDb, schema, eq, sql } from '@ordi/db';
import {
  BUDGET_PACE_DAYS, budgetPart, computeProfitability, pacePerDay, workLeft,
  quoteLineTitle, type BudgetChange, type BudgetPeriod, type BudgetTask, type BudgetWork, type ProjectBudgetChange, type ProjectBudgetHours, type ProjectBudgetMoney, type ProjectBudgetView,
} from '@ordi/shared';
import type { Actor } from '../../context';
import { assertProject, isGuest } from '../../core/access';
import { writeActivity } from '../../core/activity';
import { err } from '../../lib/errors';
import { payrollExpenses, payrollHidden, seesPayroll } from '../finance/payroll';
import { costPieces, workspaceCurrency } from '../finance/profitability';
import { workCalendar } from '../suggestions/calendar';
import type { CheckReader } from '../suggestions/check';
import { addDays } from '../suggestions/words';
import { entryCurrency, hasNoRate } from '../time/billing';

type BudgetRow = typeof schema.projectBudgets.$inferSelect;

const round2 = (n: number): number => Math.round(n * 100) / 100;
const total = <T>(rows: readonly T[], of: (r: T) => number): number => round2(rows.reduce((sum, r) => sum + of(r), 0));

/* ─────────────────────────── What is set ─────────────────────────── */

export interface SetBudget {
  money: { amount: number; currency: string; period: BudgetPeriod } | null;
  hours: { hours: number; period: BudgetPeriod } | null;
}

function setOf(row: Pick<BudgetRow, 'amount' | 'currency' | 'hours' | 'period' | 'hoursPeriod'> | undefined): SetBudget {
  return {
    money: row?.amount != null ? { amount: Number(row.amount), currency: row.currency!, period: row.period as BudgetPeriod } : null,
    hours: row?.hours != null ? { hours: Number(row.hours), period: (row.hoursPeriod ?? row.period) as BudgetPeriod } : null,
  };
}

const seesMoney = (actor: Actor): boolean => actor.access.permissions.has('finance.read');
const seenBy = (actor: Actor, set: SetBudget): SetBudget => (seesMoney(actor) ? set : { ...set, money: null });

/** Names the budget as somebody sees it; the same values give the same name. */
export function revOf(seen: SetBudget): string | null {
  return seen.money || seen.hours ? createHash('sha256').update(JSON.stringify([seen.money, seen.hours])).digest('hex').slice(0, 16) : null;
}

/* ─────────────────────────── The days of time entries ─────────────────────────── */

/** An entry's day is its UTC day, as on an invoice and in the reports: hours typed for a day are stored at its midnight in UTC. */
const from = (day: string) => sql`${`${day}T00:00:00Z`}::timestamptz`;

/** Today, or the UTC day where that has gone further: no entry made now is one of the future. */
function budgetDay(now: Date, workspaceDay: string): string {
  const utc = now.toISOString().slice(0, 10);
  return utc > workspaceDay ? utc : workspaceDay;
}

/* ─────────────────────────── What is used, for many projects at once ─────────────────────────── */

interface EntryGroup { billable: boolean; unrated: boolean; currency: string | null; rate: number; secs: number; monthSecs: number; recentSecs: number }
interface ExpenseSum { currency: string; amount: number; monthAmount: number; payroll: boolean }

/** An accepted change order as a budget counts it: money before tax, in the month it was accepted. */
interface Change { quoteId: string; number: string; title: string; acceptedOn: string; hours: number; amount: number; currency: string }

export interface ProjectBudget {
  projectId: string;
  set: SetBudget;
  hours: ProjectBudgetHours;
  /** Everything counted: for finance.read_costs. */
  money: ProjectBudgetMoney | null;
  /** For everyone else who sees money. */
  moneyWithoutPayroll: ProjectBudgetMoney | null;
  outlook: ProjectBudgetView['outlook'];
}

export async function loadBudgets(db: CheckReader, now: Date, projectIds: readonly string[]): Promise<ProjectBudget[]> {
  if (!projectIds.length) return [];
  const ids = sql`any(${sql.param([...new Set(projectIds)])}::text[])`;
  const { today: workspaceDay, workingDays } = await workCalendar(db, now);
  const today = budgetDay(now, workspaceDay);
  /** Up to today: hours dated ahead are neither this month's use yet nor a sign of the pace. */
  const since = (day: string) => sql`te.started_at >= ${from(day)} and te.started_at < ${from(addDays(today, 1))}`;
  const month = today.slice(0, 7);

  const projects = await db.execute(sql`
    select p.id, p.status, p.target_date, p.settings->>'estimateUnit' as unit,
      pb.period, pb.amount, pb.currency, pb.hours, pb.hours_period as "hoursPeriod",
      r.hourly_rate as rate, r.currency as rate_currency,
      exists (select 1 from tasks t join task_statuses ts on ts.id = t.status_id
        where t.project_id = p.id and t.deleted_at is null and ts.category <> 'canceled') as has_tasks
    from projects p
    left join project_budgets pb on pb.project_id = p.id
    left join lateral (select pr.hourly_rate, pr.currency from project_rates pr
      where pr.project_id = p.id and pr.user_id is null order by pr.created_at desc limit 1) r on true
    where p.id = ${ids}`) as unknown as (Pick<BudgetRow, 'amount' | 'currency' | 'hours' | 'period' | 'hoursPeriod'>
      & { id: string; status: string; target_date: string | null; unit: string | null; rate: string | null; rate_currency: string | null; has_tasks: boolean })[];

  const entries = grouped(await db.execute(sql`
    select te.project_id, te.billable, ${hasNoRate} as unrated, case when ${hasNoRate} then null else ${entryCurrency} end as currency, te.hourly_rate as rate,
      sum(te.duration_seconds) as secs,
      sum(te.duration_seconds) filter (where ${since(`${month}-01`)}) as month_secs,
      sum(te.duration_seconds) filter (where ${since(addDays(today, 1 - BUDGET_PACE_DAYS))}) as recent_secs,
      min(te.started_at) as first_at, bool_or(${since(today)}) as of_today
    from time_entries te where te.project_id = ${ids} and te.duration_seconds > 0
    group by 1, 2, 3, 4, 5`) as unknown as { project_id: string; billable: boolean; unrated: boolean; currency: string | null; rate: string; secs: string; month_secs: string | null; recent_secs: string | null; first_at: string | Date; of_today: boolean }[]);

  const expenses = grouped(await db.execute(sql`
    select e.project_id, e.currency, pay.id is not null as payroll, sum(e.amount) as amount, sum(e.amount) filter (where left(e.date, 7) = ${month}) as month_amount
    from expenses e left join ${payrollExpenses} pay on pay.id = e.id
    where e.deleted_at is null and e.project_id = ${ids} group by 1, 2, 3`) as unknown as { project_id: string; currency: string; payroll: boolean; amount: string; month_amount: string | null }[]);

  // Closed and deleted tasks matter only for the time they add to a parent.
  const tasks = grouped(await db.execute(sql`
    select t.project_id, t.id, t.parent_id, t.estimate, t.deleted_at is null and ts.category not in ('done', 'canceled') as open, coalesce(te.secs, 0) as secs
    from tasks t join task_statuses ts on ts.id = t.status_id
    left join (select task_id, sum(duration_seconds) as secs from time_entries where project_id = ${ids} group by task_id) te on te.task_id = t.id
    where t.project_id = ${ids} and (t.parent_id is not null or (t.deleted_at is null and ts.category not in ('done', 'canceled')))`) as unknown as
    { project_id: string; id: string; parent_id: string | null; estimate: string | null; open: boolean; secs: string }[]);

  const changes = grouped(await db.execute(sql`
    select q.project_id, q.id, q.number, to_char(q.accepted_at at time zone 'UTC', 'YYYY-MM-DD') as accepted_on, q.hours, q.total - q.tax_total as amount, q.currency,
      (select i.description from quote_items i where i.quote_id = q.id order by i.position limit 1) as line
    from quotes q join projects p on p.id = q.project_id and p.company_id = q.company_id
    where q.kind = 'change_order' and q.project_id = ${ids} and q.status = 'accepted' and q.deleted_at is null
    order by q.accepted_at, q.id`) as unknown as { project_id: string; id: string; number: string; accepted_on: string; hours: string | null; amount: string; currency: string; line: string | null }[]);

  return projects.map((p) => {
    const rows = entries.get(p.id) ?? [];
    const billable = rows.filter((r) => r.billable);
    const work: BudgetWork = {
      today, workingDays, targetDate: p.target_date?.slice(0, 10) || null, finished: p.status === 'completed' || p.status === 'archived',
      estimatesInHours: (p.unit ?? 'hours') === 'hours', hasTasks: p.has_tasks,
      left: workLeft((tasks.get(p.id) ?? []).map((t): BudgetTask => ({
        id: t.id, parentId: t.parent_id, open: t.open, estimate: t.estimate === null ? null : Number(t.estimate), logged: Number(t.secs) / 3600,
      }))),
      firstDay: billable.length ? new Date(Math.min(...billable.map((r) => new Date(r.first_at).getTime()))).toISOString().slice(0, 10) : null,
      recentHours: billable.reduce((sum, r) => sum + Number(r.recent_secs ?? 0), 0) / 3600,
      workedToday: billable.some((r) => r.of_today),
    };
    const perDay = pacePerDay(work);
    const facts: Facts = {
      work,
      entries: rows.map((r) => ({
        billable: r.billable, unrated: r.unrated, currency: r.currency, rate: Number(r.rate),
        secs: Number(r.secs), monthSecs: Number(r.month_secs ?? 0), recentSecs: Number(r.recent_secs ?? 0),
      })),
      expenses: (expenses.get(p.id) ?? []).map((e) => ({ currency: e.currency, amount: Number(e.amount), monthAmount: Number(e.month_amount ?? 0), payroll: e.payroll })),
      changes: (changes.get(p.id) ?? []).map((c): Change => ({
        quoteId: c.id, number: c.number, title: quoteLineTitle(c.line ?? ''), acceptedOn: c.accepted_on, hours: Number(c.hours ?? 0), amount: Number(c.amount), currency: c.currency,
      })),
      projectRate: p.rate !== null && Number(p.rate) > 0 ? { rate: Number(p.rate), currency: p.rate_currency! } : null,
    };
    const set = setOf(p);
    return {
      projectId: p.id, set,
      hours: hoursPart(set.hours, facts),
      money: set.money && moneyPart(set.money, facts),
      moneyWithoutPayroll: set.money && moneyPart(set.money, { ...facts, expenses: facts.expenses.filter((e) => !e.payroll) }),
      outlook: {
        openTasks: work.left.open, estimatedTasks: work.estimatesInHours ? work.left.estimated : 0, hoursLeft: work.estimatesInHours ? work.left.hours : 0,
        hoursPerWeek: perDay === null ? null : round2(perDay * workingDays.length),
      },
    };
  });
}

function grouped<T extends { project_id: string }>(rows: readonly T[]): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const r of rows) {
    const own = out.get(r.project_id);
    if (own) own.push(r); else out.set(r.project_id, [r]);
  }
  return out;
}

interface Facts { work: BudgetWork; entries: EntryGroup[]; expenses: ExpenseSum[]; changes: Change[]; projectRate: { rate: number; currency: string } | null }

const hoursIn = (rows: readonly EntryGroup[], of: 'secs' | 'monthSecs' | 'recentSecs'): number => rows.reduce((sum, r) => sum + r[of], 0) / 3600;

/** Those that raise this part: all of them, or for a monthly budget the ones of this month. The budget row itself stays as a person set it. */
const counted = (changes: readonly Change[], period: BudgetPeriod, today: string, value: (c: Change) => number): BudgetChange[] =>
  changes.filter((c) => value(c) > 0 && (period === 'total' || c.acceptedOn.slice(0, 7) === today.slice(0, 7)))
    .map((c) => ({ quoteId: c.quoteId, number: c.number, title: c.title, acceptedOn: c.acceptedOn, value: value(c) }));

function hoursPart(set: SetBudget['hours'], { work, entries, changes }: Facts): ProjectBudgetHours {
  const period = set?.period ?? 'total';
  // With nothing set there is nothing to raise.
  const added = set ? counted(changes, period, work.today, (c) => c.hours) : [];
  const secs = period === 'month' ? 'monthSecs' : 'secs';
  return {
    set: set?.hours ?? null, changes: added,
    ...budgetPart({ period, budget: set ? round2(set.hours + total(added, (c) => c.value)) : null, used: hoursIn(entries.filter((r) => r.billable), secs), perHour: { estimates: 1, pace: 1 } }, work),
    notBillable: round2(hoursIn(entries.filter((r) => !r.billable), secs)),
  };
}

function moneyPart({ amount, currency, period }: NonNullable<SetBudget['money']>, { work, entries, expenses, changes, projectRate }: Facts): ProjectBudgetMoney {
  const secs = period === 'month' ? 'monthSecs' : 'secs';
  const billable = entries.filter((r) => r.billable);
  const rated = billable.filter((r) => !r.unrated);
  const mine = rated.filter((r) => r.currency === currency);
  /** What an hour in this currency was worth on average; those agreed at 0 are free on purpose. */
  const average = (of: 'secs' | 'recentSecs'): number | null => {
    const hours = hoursIn(mine, of);
    return hours > 0 ? mine.reduce((sum, r) => sum + (r[of] / 3600) * r.rate, 0) / hours : null;
  };
  const byRate = projectRate?.currency === currency ? projectRate.rate : null;
  const sofar = average('secs') ?? byRate;
  const perHour = { estimates: sofar, pace: average('recentSecs') ?? sofar };

  const spent = (e: ExpenseSum): number => (period === 'month' ? e.monthAmount : e.amount);
  const rates = mine.filter((r) => r[secs] > 0)
    .map((r) => ({ rate: r.rate, hours: round2(r[secs] / 3600), amount: round2((r[secs] / 3600) * r.rate) })).sort((a, b) => b.amount - a.amount || b.rate - a.rate);
  const workValue = total(rates, (r) => r.amount);
  const ownExpenses = total(expenses.filter((e) => e.currency === currency), spent);
  const others = new Map<string, number>();
  for (const r of rated) if (r.currency !== currency) others.set(r.currency!, (others.get(r.currency!) ?? 0) + (r[secs] / 3600) * r.rate);
  for (const e of expenses) if (e.currency !== currency) others.set(e.currency, (others.get(e.currency) ?? 0) + spent(e));

  const raisedBy = counted(changes.filter((c) => c.currency === currency), period, work.today, (c) => c.amount);
  const elsewhere = changes.filter((c) => c.currency !== currency);
  const part = budgetPart({ period, budget: round2(amount + total(raisedBy, (c) => c.value)), used: workValue + ownExpenses, perHour }, work);
  const ratePerHour = part.basis && perHour[part.basis];
  return {
    ...part, currency, set: amount, changes: raisedBy,
    otherChanges: counted(elsewhere, period, work.today, (c) => c.amount).map((c) => ({ ...c, currency: elsewhere.find((e) => e.quoteId === c.quoteId)!.currency })),
    work: workValue, expenses: ownExpenses, rates,
    ratePerHour: ratePerHour === null ? null : round2(ratePerHour),
    unratedHours: round2(hoursIn(billable.filter((r) => r.unrated), secs)),
    notBillable: round2(hoursIn(entries.filter((r) => !r.billable), secs)),
    otherCurrencies: [...others].map(([c, n]) => ({ currency: c, amount: round2(n) })).filter((o) => o.amount !== 0).sort((a, b) => a.currency.localeCompare(b.currency)),
  };
}

/** Labour, by the currency people are paid in: for the period of the money, else of the hours. */
async function labourCosts(projectId: string, set: SetBudget, now: Date): Promise<{ currency: string; amount: number }[]> {
  const { db } = getDb();
  const today = budgetDay(now, (await workCalendar(db, now)).today);
  const period = set.money?.period ?? set.hours?.period ?? 'total';
  const rows = await db.execute(sql`
    select cost.currency, sum(te.duration_seconds/3600.0 * cost.rate) as amount
    from time_entries te ${costPieces(await workspaceCurrency())}
    where cost.rate > 0 and te.project_id = ${projectId}
      ${period === 'month' ? sql`and te.started_at >= ${from(`${today.slice(0, 7)}-01`)} and te.started_at < ${from(addDays(today, 1))}` : sql``}
    group by 1 order by 1`) as unknown as { currency: string; amount: string }[];
  return rows.map((r) => ({ currency: r.currency, amount: round2(Number(r.amount)) }));
}

/* ─────────────────────────── Reading and setting ─────────────────────────── */

async function assertTeam(actor: Actor, projectId: string, role: 'viewer' | 'admin'): Promise<void> {
  if (isGuest(actor)) throw err.notFound('Not found');
  await assertProject(actor, projectId, role);
}

export async function readBudget(actor: Actor, projectId: string, now = new Date()): Promise<ProjectBudgetView> {
  await assertTeam(actor, projectId, 'viewer');
  const [b] = await loadBudgets(getDb().db, now, [projectId]);
  const { set, hours, outlook } = b!;
  const money = seesPayroll(actor) ? b!.money : b!.moneyWithoutPayroll;
  const view: ProjectBudgetView = { projectId, rev: revOf(seenBy(actor, set)), hours, outlook };
  if (!seesMoney(actor)) return view;
  view.money = money;
  if (money && await payrollHidden(actor, 'expense')) view.payrollHidden = true;
  if (!actor.access.permissions.has('finance.read_costs')) return view;
  view.costs = await labourCosts(projectId, set, now);
  const [cost, another] = view.costs;
  if (!money) return view;
  const sameCurrency = cost && !another && cost.currency === money.currency;
  const { margin, marginPercent } = computeProfitability({ revenue: money.work, laborCost: cost?.amount ?? 0, expenseCost: 0 });
  view.margin = sameCurrency && money.work > 0 ? { amount: margin, percent: marginPercent, currency: money.currency } : null;
  return view;
}

/**
 * Leaves what the call does not name: a person who sets the hours and may not
 * see the money neither drops it nor hears that it is there.
 */
export async function setBudget(actor: Actor, projectId: string, input: ProjectBudgetChange): Promise<ProjectBudgetView> {
  await assertTeam(actor, projectId, 'admin');
  if (input.amount !== undefined && !seesMoney(actor)) throw err.forbidden('Missing permission finance.read', 'finance.read');
  await change(actor, projectId, input.rev, (set) => {
    const namesPart = input.amount !== undefined || input.hours !== undefined;
    const forMoney = seesMoney(actor) && (input.amount !== undefined || !namesPart);
    const forHours = input.hours !== undefined || !namesPart;
    const seen = seenBy(actor, set);
    const next = { ...set };
    if (forMoney) {
      const amount = input.amount === undefined ? set.money?.amount : input.amount;
      const currency = input.currency ?? set.money?.currency;
      if (amount != null && !currency) throw err.validation('An amount needs its currency, such as EUR', { field: 'currency' });
      next.money = amount == null ? null : { amount, currency: currency!, period: input.period ?? set.money?.period ?? set.hours?.period ?? 'total' };
    }
    if (forHours) {
      const hours = input.hours === undefined ? set.hours?.hours : input.hours;
      next.hours = hours == null ? null : { hours, period: input.period ?? seen.hours?.period ?? seen.money?.period ?? 'total' };
    }
    return next;
  });
  return readBudget(actor, projectId);
}

/** Takes away what the person can see of it. There being nothing is no error: they cannot be told of money that stays. */
export async function removeBudget(actor: Actor, projectId: string, rev?: string): Promise<void> {
  await assertTeam(actor, projectId, 'admin');
  await change(actor, projectId, rev, (set) => ({ hours: null, money: seesMoney(actor) ? null : set.money }));
}

async function change(actor: Actor, projectId: string, rev: string | null | undefined, edit: (set: SetBudget) => SetBudget): Promise<void> {
  const { projectBudgets, projects } = schema;
  await getDb().db.transaction(async (tx) => {
    // The project's row is what two first budgets wait on: there is no budget to lock yet.
    await tx.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId)).for('update');
    const [row] = await tx.select().from(projectBudgets).where(eq(projectBudgets.projectId, projectId));
    const before = setOf(row);
    if (rev !== undefined && rev !== revOf(seenBy(actor, before))) throw err.conflict('The budget was changed by someone else', seenBy(actor, before));
    const after = edit(before);
    if (JSON.stringify(after) === JSON.stringify(before)) return;

    if (!after.money && !after.hours) await tx.delete(projectBudgets).where(eq(projectBudgets.projectId, projectId));
    else {
      const period = after.money?.period ?? after.hours!.period;
      const values = {
        period, amount: after.money ? String(after.money.amount) : null, currency: after.money?.currency ?? null,
        hours: after.hours ? String(after.hours.hours) : null, hoursPeriod: after.hours && after.hours.period !== period ? after.hours.period : null,
      };
      await tx.insert(projectBudgets).values({ projectId, ...values, createdBy: actor.userId }).onConflictDoUpdate({ target: projectBudgets.projectId, set: values });
    }

    // Two trails: the project's team reads the first, only finance.read the second (core/activity).
    const by = { entityId: projectId, actorId: actor.userId, actorType: actor.actorType };
    const action = (part: unknown) => (part ? 'budget_set' : 'budget_removed');
    if (JSON.stringify(after.hours) !== JSON.stringify(before.hours)) {
      await writeActivity(tx, { ...by, entityType: 'project', action: action(after.hours), before: { budgetHours: before.hours }, after: { budgetHours: after.hours } });
    }
    if (JSON.stringify(after.money) !== JSON.stringify(before.money)) {
      await writeActivity(tx, { ...by, entityType: 'project_budget', action: action(after.money), before: { budgetMoney: before.money }, after: { budgetMoney: after.money } });
    }
  });
}
