/**
 * Money by month (PRD §11.9): what came in, what went out, and what clients
 * owed when the month ended, one row per month and currency.
 *
 * Read from the documents, by the rules the dashboard uses, so the two agree:
 * payments and issued invoices come from revenue.ts. Only money recorded by
 * hand has no document but its ledger entry; a voided one is left out
 * together with its reversal.
 */
import { getDb, sql } from '@ordi/db';
import { addMonthsIso } from '@ordi/shared';
import type { Actor } from '../../context';
import { hasPerm } from '../../core/rbac';
import { SYS } from './ledger.service';
import { isIssued, receivedPayments } from './revenue';

export const PAYROLL = '5000';
/** The longest table: a mistyped year must not draw thousands of rows. */
const MAX_MONTHS = 240;

export interface MonthMoney {
  month: string;
  currency: string;
  /** payments + otherIncome */
  moneyIn: number;
  payments: number;
  otherIncome: number;
  moneyOut: number;
  difference: number;
  /** By clients, at the end of the month, or of the period when that ends sooner. */
  owed: number;
}

export interface MoneyByMonth {
  period: { from: string; to: string };
  /** Those with money in the period, the one with most documents first. */
  currencies: { currency: string; documents: number }[];
  months: MonthMoney[];
  /** Payroll was recorded in the period, and the caller may not see costs: it is not in moneyOut. */
  payrollHidden: boolean;
}

const monthOf = (day: string) => day.slice(0, 7);
const addMonths = (month: string, n: number) => monthOf(addMonthsIso(`${month}-01`, n));
const lastDay = (month: string) => {
  const d = new Date(`${addMonths(month, 1)}-01T00:00:00Z`);
  d.setUTCDate(0);
  return d.toISOString().slice(0, 10);
};
const later = (a: string, b: string) => (a > b ? a : b);
const sooner = (a: string, b: string) => (a < b ? a : b);

/** Money that moved, and what counts as a document: date, currency, payment, income, expense, payroll. */
function moves(p: { from: string; to: string }) {
  return sql`
    select date, currency, amount as payment, 0::numeric as income, 0::numeric as expense, false as payroll from (${receivedPayments(p)}) r
    union all
    select e.date, e.currency, 0, 0, e.amount, coalesce(c.account_id in (select id from payroll), false)
    from expenses e left join expense_categories c on c.id = e.category_id
    where e.deleted_at is null and e.date >= ${p.from} and e.date <= ${p.to}
    union all
    -- By hand: income or a cost against a bank account. Against receivables no money has moved yet.
    select t.date, l.currency, 0,
      sum(case when a.type <> 'revenue' then 0 when l.direction = 'credit' then l.amount else -l.amount end),
      sum(case when a.type <> 'expense' then 0 when l.direction = 'debit' then l.amount else -l.amount end),
      a.id in (select id from payroll)
    from ledger_transactions t join ledger_postings l on l.transaction_id = t.id join accounts a on a.id = l.account_id
    where t.status = 'posted' and t.source_type in ('income', 'manual') and a.type in ('revenue', 'expense')
      and t.date >= ${p.from} and t.date <= ${p.to}
      and exists (
        select 1 from ledger_postings m join accounts b on b.id = m.account_id
        where m.transaction_id = t.id and m.currency = l.currency and b.type = 'asset' and b.code is distinct from ${SYS.receivable})
    group by t.id, t.date, l.currency, a.id
    union all
    select i.issue_date, i.currency, 0, 0, 0, false from invoices i
    where ${isIssued} and i.issue_date >= ${p.from} and i.issue_date <= ${p.to}`;
}

/**
 * What changed in the debt of clients: an invoice adds its total on its issue
 * date, payments and credit notes take off what they settle, in the invoice's
 * currency. Money that came before the issue date counts from that date, and
 * an invoice settled past its total leaves no negative debt.
 */
function debts(to: string) {
  return sql`
    with due as (select i.id, i.currency, i.total, i.issue_date from invoices i where ${isIssued} and i.issue_date <= ${to}),
    settled as (
      select d.currency, d.total, greatest(s.date, d.issue_date) as date, s.amount,
        sum(s.amount) over (partition by d.id order by greatest(s.date, d.issue_date), s.id rows unbounded preceding) as so_far
      from due d join (
        select id, invoice_id, date, amount from payments
        union all select id, invoice_id, date, amount from credit_notes) s on s.invoice_id = d.id)
    select substring(date, 1, 7) as month, currency, sum(amount) as amount from (
      select issue_date as date, currency, total as amount from due
      union all
      select date, currency, least(total, so_far - amount) - least(total, so_far) from settled where date <= ${to}
    ) d group by 1, 2`;
}

export async function moneyByMonth(actor: Actor, q: { from?: string; to?: string }): Promise<MoneyByMonth> {
  const { db } = getDb();
  const thisMonth = monthOf(new Date().toISOString());
  const to = q.to ?? later(lastDay(thisMonth), q.from ?? '');
  const from = q.from ?? `${addMonths(monthOf(sooner(to, lastDay(thisMonth))), -11)}-01`;
  const seesPayroll = hasPerm(actor, 'finance.read_costs') || hasPerm(actor, 'people.read_compensation');

  // One snapshot: a payment recorded in between must not be in one half only.
  const [flows, debt] = await db.transaction(async (tx) => [
    await tx.execute(sql`
      with recursive payroll as (
        select id from accounts where code = ${PAYROLL}
        union select a.id from accounts a join payroll p on a.parent_id = p.id)
      select substring(date, 1, 7) as month, currency, payroll, count(*) as documents,
        sum(payment) as payments, sum(income) as income, sum(expense) as expenses
      from (${moves({ from, to })}) m group by 1, 2, 3`) as any[],
    await tx.execute(debts(to)) as any[],
  ], { isolationLevel: 'repeatable read', accessMode: 'read only' });

  const seen = flows.filter((r) => seesPayroll || !r.payroll);
  const activity = [...seen, ...debt].map((r) => r.month as string);
  // Up to today, or to what is already dated later.
  const end = sooner(monthOf(to), sooner(activity.reduce(later, thisMonth), addMonths(thisMonth, 12)));
  // From the first month asked for, with money in it or not. "All time" asks
  // for more months than the table holds: it starts at the first record, a
  // year back at the least.
  const earliest = addMonths(end, 1 - MAX_MONTHS);
  const start = monthOf(from) >= earliest ? monthOf(from) : later(earliest, sooner(activity.reduce(sooner, end), addMonths(end, -11)));

  const documents = new Map<string, number>();
  for (const r of seen) documents.set(r.currency, (documents.get(r.currency) ?? 0) + Number(r.documents));
  // Money owed since before the period is money too.
  for (const r of debt) if (!documents.has(r.currency)) documents.set(r.currency, 0);

  const cents = (rows: any[], field: string) => rows.reduce((sum, r) => sum + Math.round(Number(r[field]) * 100), 0) as number;
  const months: MonthMoney[] = [];
  for (const currency of documents.keys()) {
    const [money, owing] = [seen, debt].map((rows) => rows.filter((r) => r.currency === currency)) as [any[], any[]];
    let owed = cents(owing.filter((r) => r.month < start), 'amount');
    let any = documents.get(currency)! > 0 || owed !== 0;
    const rows: MonthMoney[] = [];
    for (let month = start; month <= end; month = addMonths(month, 1)) {
      const [here, change] = [money, owing].map((list) => list.filter((r) => r.month === month)) as [any[], any[]];
      owed += cents(change, 'amount');
      any ||= owed !== 0;
      const [payments, income, out] = [cents(here, 'payments'), cents(here, 'income'), cents(here, 'expenses')];
      rows.push({
        month, currency, moneyIn: (payments + income) / 100, payments: payments / 100, otherIncome: income / 100,
        moneyOut: out / 100, difference: (payments + income - out) / 100, owed: owed / 100,
      });
    }
    // Only invoices settled before the period: nothing to say about this currency.
    if (any) months.push(...rows); else documents.delete(currency);
  }

  return {
    period: { from, to },
    currencies: [...documents].map(([currency, n]) => ({ currency, documents: n }))
      .sort((a, b) => b.documents - a.documents || a.currency.localeCompare(b.currency)),
    months: months.sort((a, b) => a.month.localeCompare(b.month) || a.currency.localeCompare(b.currency)),
    payrollHidden: flows.some((r) => r.payroll && !seesPayroll),
  };
}
