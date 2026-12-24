/**
 * What the work earns and costs (PRD §11.10): per project, per client, and
 * labour per person. ordi has no exchange rates, so every figure is kept in
 * the currency it was agreed in: a project billed in USD and worked on for a
 * UAH salary has an amount in each, never one sum of both.
 */
import { getDb, schema, eq, and, isNull, sql, desc } from '@ordi/db';
import { computeProfitability, utilization, type Profitability } from '@ordi/shared';
import { entryCurrency } from '../time/billing';
import { isIssued, revenueInvoices } from './revenue';
import * as ledger from './ledger.service';

interface Period { from: string; to: string; toEnd: string }
interface Fact { projectId: string | null; companyId: string | null; currency: string; amount: number }
interface Sums { revenue: number; laborCost: number; expenseCost: number }

/** One currency of a project or client. */
export type CurrencyProfit = Profitability & { currency: string; laborCost: number; expenseCost: number };

const round2 = (n: number) => Math.round(n * 100) / 100;

const facts = (rows: unknown): Fact[] => (rows as any[]).map((r) => ({
  projectId: r.project_id, companyId: r.company_id ?? null, currency: r.currency, amount: Number(r.amount),
}));

export async function workspaceCurrency(): Promise<string> {
  const { db } = getDb();
  const [ws] = await db.select({ currency: schema.workspaceSettings.defaultCurrency }).from(schema.workspaceSettings).limit(1);
  return ws?.currency ?? 'USD';
}

/**
 * The cost of an hour in up to two currencies: the salary's, and the
 * overhead's where it is another one. Entries `te` with a cost in either.
 */
export const costPieces = (home: string) => sql`
  cross join lateral (values
    (te.cost_rate, coalesce(te.cost_currency, ${home})),
    (te.overhead_rate, te.overhead_currency)
  ) as cost(rate, currency)`;

async function loadFacts(p: Period, home: string) {
  const { db } = getDb();
  const [labor, billable, invoiced, expenses, direct, covered] = await Promise.all([
    db.execute(sql`
      select te.project_id, cost.currency, sum(te.duration_seconds/3600.0 * cost.rate) as amount
      from time_entries te ${costPieces(home)}
      where cost.rate > 0 and te.started_at >= ${p.from} and te.started_at < ${p.toEnd}
      group by 1, 2`),
    db.execute(sql`
      select te.project_id, ${entryCurrency} as currency, sum(te.duration_seconds/3600.0 * te.hourly_rate) as amount
      from time_entries te
      where te.billable and te.hourly_rate > 0 and te.started_at >= ${p.from} and te.started_at < ${p.toEnd}
      group by 1, 2`),
    db.execute(sql`
      select project_id, company_id, currency, sum(amount) as amount from (${revenueInvoices(p)}) r
      group by 1, 2, 3`),
    db.execute(sql`
      select project_id, company_id, currency, sum(amount) as amount
      from expenses where deleted_at is null and date >= ${p.from} and date <= ${p.to}
      group by 1, 2, 3`),
    ledger.directRevenue(p),
    // Projects an invoice of the period is for, also one across several of them (which names none).
    db.execute(sql`
      select i.project_id from invoices i where i.project_id is not null and ${isIssued} and i.issue_date >= ${p.from} and i.issue_date <= ${p.to}
      union
      select sp.project_id from invoice_source_projects sp join invoices i on i.id = sp.invoice_id
      where ${isIssued} and i.issue_date >= ${p.from} and i.issue_date <= ${p.to}`),
  ]);
  return { labor: facts(labor), billable: facts(billable), invoiced: facts(invoiced), expenses: facts(expenses), direct, covered: new Set((covered as any[]).map((r) => r.project_id as string)) };
}
type Facts = Awaited<ReturnType<typeof loadFacts>>;

class Tally {
  private readonly byCurrency = new Map<string, Sums>();
  add(kind: keyof Sums, rows: { currency: string; amount: number }[]): this {
    for (const r of rows) {
      const s = this.byCurrency.get(r.currency) ?? { revenue: 0, laborCost: 0, expenseCost: 0 };
      s[kind] += r.amount;
      this.byCurrency.set(r.currency, s);
    }
    return this;
  }
  /** The workspace's currency first, then the biggest revenue. */
  amounts(home: string): CurrencyProfit[] {
    return [...this.byCurrency]
      .map(([currency, s]) => ({ currency, ...computeProfitability(s), laborCost: round2(s.laborCost), expenseCost: round2(s.expenseCost) }))
      .filter((a) => a.revenue !== 0 || a.cost !== 0)
      .sort((a, b) => Number(b.currency === home) - Number(a.currency === home) || b.revenue - a.revenue || a.currency.localeCompare(b.currency));
  }
}

/**
 * `amounts` per currency, and the plain fields older clients read, which hold
 * a number only when there is a single currency.
 */
function profitRow(amounts: CurrencyProfit[], home: string) {
  if (amounts.length > 1) {
    return { currency: null, revenue: null, cost: null, margin: null, marginPercent: null, laborCost: null, expenseCost: null, amounts };
  }
  const [only] = amounts;
  return { ...(only ?? { currency: home, ...computeProfitability({ revenue: 0, laborCost: 0, expenseCost: 0 }), laborCost: 0, expenseCost: 0 }), amounts };
}

interface ProjectRow { id: string; name: string; companyId: string | null; typeId: string; typeName: string; revenueSource: string }

/**
 * Revenue depends on the project type's revenueSource (PRD §5.4):
 *   none           → pure cost, zero revenue
 *   client_billing → invoiced (or billable value while nothing is invoiced yet)
 *   direct         → net credits on revenue accounts in the ledger (manual
 *                    income and other direct postings attributed to the project)
 */
function projectRevenue(p: ProjectRow, f: Facts): { currency: string; amount: number }[] {
  if (p.revenueSource === 'none') return [];
  if (p.revenueSource === 'direct') return f.direct.filter((r) => r.projectId === p.id);
  const invoiced = f.invoiced.filter((r) => r.projectId === p.id);
  return invoiced.length ? invoiced : f.billable.filter((r) => r.projectId === p.id);
}

function projectTally(p: ProjectRow, f: Facts): Tally {
  return new Tally()
    .add('revenue', projectRevenue(p, f))
    .add('laborCost', f.labor.filter((r) => r.projectId === p.id))
    .add('expenseCost', f.expenses.filter((r) => r.projectId === p.id));
}

/**
 * A client is all of its projects plus what names only the client: an invoice
 * for hours on several projects, an expense made for it.
 */
function clientTally(projects: ProjectRow[], companyId: string, f: Facts): Tally {
  const mine = new Set(projects.map((p) => p.id));
  const tally = new Tally().add('revenue', f.invoiced.filter((r) => r.companyId === companyId));
  for (const p of projects) {
    // Every invoice counts once, for the client it was made out to; a project
    // adds only what no invoice covers: direct income, or work not yet billed.
    if (p.revenueSource === 'direct') tally.add('revenue', f.direct.filter((r) => r.projectId === p.id));
    else if (p.revenueSource === 'client_billing' && !f.covered.has(p.id)) tally.add('revenue', f.billable.filter((r) => r.projectId === p.id));
    tally.add('laborCost', f.labor.filter((r) => r.projectId === p.id));
  }
  return tally.add('expenseCost', f.expenses.filter((r) => (r.projectId ? mine.has(r.projectId) : r.companyId === companyId)));
}

/** Rows whose main currency is the same are together, the best margin first: margins in two currencies do not compare. */
function byMargin(a: { amounts: CurrencyProfit[] }, b: { amounts: CurrencyProfit[] }): number {
  const [x, y] = [a.amounts[0], b.amounts[0]];
  if (!x || !y) return Number(!x) - Number(!y);
  return x.currency.localeCompare(y.currency) || y.margin - x.margin;
}

export async function profitability(params: { scope: 'project' | 'client' | 'labor'; from?: string; to?: string; projectId?: string; companyId?: string }) {
  const { db } = getDb();
  const from = params.from ?? '0001-01-01';
  const to = params.to ?? '9999-12-31';
  const period: Period = { from, to, toEnd: to + 'T23:59:59.999Z' };
  const home = await workspaceCurrency();
  const head = { scope: params.scope, from: params.from ?? null, to: params.to ?? null };
  if (params.scope === 'labor') return { ...head, ...(await labor(period, home, params.from && params.to ? { from: params.from } : null)) };

  const projects: ProjectRow[] = await db.select({
    id: schema.projects.id, name: schema.projects.name, companyId: schema.projects.companyId,
    typeId: schema.projectTypes.id, typeName: schema.projectTypes.name, revenueSource: schema.projectTypes.revenueSource,
  }).from(schema.projects)
    .innerJoin(schema.projectTypes, eq(schema.projects.projectTypeId, schema.projectTypes.id))
    .where(and(
      isNull(schema.projects.deletedAt),
      params.scope === 'project' && params.projectId ? eq(schema.projects.id, params.projectId) : undefined,
      params.companyId ? eq(schema.projects.companyId, params.companyId) : undefined,
    ));
  const f = await loadFacts(period, home);

  if (params.scope === 'project') {
    const rows = projects.map((p) => ({ projectId: p.id, name: p.name, typeId: p.typeId, typeName: p.typeName, ...profitRow(projectTally(p, f).amounts(home), home) }));
    return { ...head, rows };
  }

  const companies = await db.select({ id: schema.companies.id, name: schema.companies.name }).from(schema.companies).where(and(
    isNull(schema.companies.deletedAt),
    params.companyId ? eq(schema.companies.id, params.companyId) : undefined,
  ));
  const rows = [];
  for (const c of companies) {
    const own = projects.filter((p) => p.companyId === c.id);
    const amounts = clientTally(own, c.id, f).amounts(home);
    if (own.length || amounts.length) rows.push({ companyId: c.id, companyName: c.name, ...profitRow(amounts, home) });
  }
  return { ...head, rows: rows.sort(byMargin) };
}

/** Labour cost by person, billable and not, and how much of the available time was billable. */
async function labor(p: Period, home: string, bounded: { from: string } | null) {
  const { db } = getDb();
  const [ohs] = await db.select().from(schema.overheadSettings).orderBy(desc(schema.overheadSettings.effectiveFrom)).limit(1);
  const hoursPerWeek = ohs ? Number(ohs.workingHoursPerWeek) : 40;
  const weeks = bounded ? Math.max(1, (Date.parse(p.toEnd) - Date.parse(bounded.from)) / (7 * 86400000)) : 0;
  const availableHours = round2(hoursPerWeek * weeks);

  const hours = await db.execute(sql`
    select te.user_id, u.name as user_name,
      coalesce(sum(te.duration_seconds),0)/3600.0 as total_hours,
      coalesce(sum(te.duration_seconds) filter (where te.billable),0)/3600.0 as billable_hours
    from time_entries te join users u on u.id = te.user_id
    where te.started_at >= ${p.from} and te.started_at < ${p.toEnd}
    group by te.user_id, u.name
    order by total_hours desc, u.name`) as any[];
  const costs = await db.execute(sql`
    select te.user_id, cost.currency,
      sum(te.duration_seconds/3600.0 * cost.rate) as labor_cost,
      coalesce(sum(te.duration_seconds/3600.0 * cost.rate) filter (where te.billable),0) as billable_cost
    from time_entries te ${costPieces(home)}
    where cost.rate > 0 and te.started_at >= ${p.from} and te.started_at < ${p.toEnd}
    group by 1, 2
    order by labor_cost desc`) as any[];

  return {
    availableHoursPerPerson: availableHours,
    rows: hours.map((r: any) => {
      const amounts = costs.filter((c: any) => c.user_id === r.user_id).map((c: any) => ({
        currency: c.currency as string,
        laborCost: round2(Number(c.labor_cost)),
        billableCost: round2(Number(c.billable_cost)),
        nonBillableCost: round2(Number(c.labor_cost) - Number(c.billable_cost)),
      }));
      const single = amounts.length > 1
        ? { currency: null, laborCost: null, billableCost: null, nonBillableCost: null }
        : amounts[0] ?? { currency: home, laborCost: 0, billableCost: 0, nonBillableCost: 0 };
      return {
        userId: r.user_id,
        userName: r.user_name,
        totalHours: round2(Number(r.total_hours)),
        billableHours: round2(Number(r.billable_hours)),
        nonBillableHours: round2(Number(r.total_hours) - Number(r.billable_hours)),
        ...single,
        amounts,
        utilization: utilization(Number(r.billable_hours), availableHours),
      };
    }),
  };
}
