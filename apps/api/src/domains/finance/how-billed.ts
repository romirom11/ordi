/**
 * How a client's work is billed, read from what was invoiced before: ordi has
 * no field for it. Unbilled hours (time/billing.ts) are those an invoice
 * *could* take. This says which of them nobody forgot, because a retainer, an
 * agreed price or an invoice written by hand pays for them.
 *
 * It decides only whether to mention hours (suggestions). What an invoice
 * bills is never decided here.
 */
import { sql } from '@ordi/db';
import type { DbOrTx } from './ledger.service';
import { isLiveInvoice } from './live-invoice';
import type { UnbilledRow } from './time-invoice';
import { isRated } from './time-invoice';

type Reader = Pick<DbOrTx, 'execute'>;

/**
 * An accepted change order says nothing of how its project is billed: it is an
 * extra with a price of its own, beside hours or a fixed price alike. Nor does
 * the invoice made from it. The hours it pays for are not unbilled at all.
 */
const ofChange = sql`exists (select 1 from quotes cq where cq.kind = 'change_order' and (cq.id = i.quote_id or cq.converted_invoice_id = i.id))`;

/** Days hours were billed by the hour, first and last: when the work was done, not when it was invoiced. */
interface Billed { first: string | null; last: string | null }
interface ProjectFacts extends Billed { id: string; has_rate: boolean; timed: boolean; quoted: boolean }
interface ClientFacts extends Billed { id: string; quoted: boolean }
interface Timed { company_id: string; currency: string; id: string; mid_month: boolean }
interface ByHand { id: string; company_id: string; project_id: string | null; number: string; source: string; on: string; after: string | null }
interface Retainer { company_id: string; project_id: string | null; from: string; to: string | null }

export interface LooseInvoice { id: string; number: string; issueDate: string }

export interface HowBilled {
  /** Whether something other than an hourly invoice pays for this hour, so it is not one somebody forgot. */
  paidOtherwise(row: UnbilledRow): boolean;
  /** Whether the client's last invoice from time in this currency went out in the middle of the month it bills. */
  duringMonth(companyId: string, currency: string): boolean;
  /** The id of that invoice. */
  lastTimeInvoice(companyId: string, currency: string): string | null;
  /**
   * The newest invoice written by hand that names no project and may already
   * bill some of these days: only a person can tell. One from before the
   * hourly billing that followed it does not count.
   */
  looseInvoice(companyId: string, days: readonly string[]): LooseInvoice | null;
}

/**
 * Hours of a retainer's first days still go out on the last hourly invoice:
 * that is the switch itself, not work billed next to the retainer.
 */
const SWITCH_DAYS = 7;

const monthOf = (day: string): string => day.slice(0, 7);
const daysAfter = (day: string, n: number): string => new Date(Date.parse(day) + n * 86_400_000).toISOString().slice(0, 10);

function groupBy<T>(rows: readonly T[], keyOf: (row: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const r of rows) {
    const key = keyOf(r);
    const own = groups.get(key);
    if (own) own.push(r); else groups.set(key, [r]);
  }
  return groups;
}

export async function howBilled(db: Reader, projectIds: readonly string[], companyIds: readonly string[]): Promise<HowBilled> {
  const ids = (list: readonly string[]) => sql`any(${sql.param([...list])}::text[])`;
  const billedHours = await db.execute(sql`
    select te.project_id, p.company_id, to_char(min(te.started_at at time zone 'UTC'), 'YYYY-MM-DD') as first, to_char(max(te.started_at at time zone 'UTC'), 'YYYY-MM-DD') as last
    from invoices i join invoice_items ii on ii.invoice_id = i.id join time_entries te on te.invoice_item_id = ii.id join projects p on p.id = te.project_id
    where i.company_id = ${ids(companyIds)} and i.source = 'time' and ${isLiveInvoice}
    group by te.project_id, p.company_id`) as unknown as { project_id: string; company_id: string; first: string; last: string }[];
  const billedOf = (rows: readonly { first: string; last: string }[] = []): Billed => ({
    first: rows.map((r) => r.first).sort()[0] ?? null, last: rows.map((r) => r.last).sort().at(-1) ?? null,
  });
  const billedByProject = groupBy(billedHours, (r) => r.project_id);
  const billedByClient = groupBy(billedHours, (r) => r.company_id);

  const projects = new Map((await db.execute(sql`
    select p.id,
      exists (select 1 from project_rates pr where pr.project_id = p.id) as has_rate,
      exists (select 1 from invoice_source_projects sp join invoices i on i.id = sp.invoice_id
        where sp.project_id = p.id and i.source = 'time' and ${isLiveInvoice}) as timed,
      (exists (select 1 from quotes q where q.project_id = p.id and q.kind = 'quote' and q.deleted_at is null and q.accepted_at is not null)
        or exists (select 1 from invoices i where i.project_id = p.id and i.source = 'quote' and ${isLiveInvoice} and not ${ofChange})) as quoted
    from projects p where p.id = ${ids(projectIds)}`) as unknown as Omit<ProjectFacts, keyof Billed>[])
    .map((p): [string, ProjectFacts] => [p.id, { ...p, ...billedOf(billedByProject.get(p.id)) }]));

  const clients = new Map((await db.execute(sql`
    select c.id, exists (select 1 from quotes q where q.company_id = c.id and q.project_id is null and q.kind = 'quote' and q.deleted_at is null and q.accepted_at is not null) as quoted
    from companies c where c.id = ${ids(companyIds)}`) as unknown as Omit<ClientFacts, keyof Billed>[])
    .map((c): [string, ClientFacts] => [c.id, { ...c, ...billedOf(billedByClient.get(c.id)) }]));

  const timed = new Map((await db.execute(sql`
    select t.company_id, t.currency, t.id,
      -- More than a week before the end of the month its hours are in: the last days of a month are its closing.
      coalesce((select to_char(max(te.started_at at time zone 'UTC'), 'YYYY-MM') = left(t.issue_date, 7) from time_entries te
          join invoice_items ii on ii.id = te.invoice_item_id where ii.invoice_id = t.id)
        and t.issue_date::date < date_trunc('month', t.issue_date::date) + interval '1 month' - interval '7 days', false) as mid_month
    from (select distinct on (i.company_id, i.currency) i.id, i.company_id, i.currency, i.issue_date from invoices i
      where i.company_id = ${ids(companyIds)} and i.source = 'time' and ${isLiveInvoice}
      order by i.company_id, i.currency, i.created_at desc, i.id desc) t`) as unknown as Timed[]).map((t) => [`${t.company_id}:${t.currency}`, t]));

  // Each with the last day billed by the hour before it, of its project or of its client: what it may bill comes after that.
  const byHand = groupBy(await db.execute(sql`
    select i.id, i.company_id, i.project_id, i.number, i.source, i.issue_date as "on",
      (select to_char(max(te.started_at at time zone 'UTC'), 'YYYY-MM-DD') from invoices h join invoice_items ii on ii.invoice_id = h.id join time_entries te on te.invoice_item_id = ii.id
        where h.company_id = i.company_id and h.source = 'time' and h.deleted_at is null and h.status <> 'canceled'
          and (i.project_id is null or te.project_id = i.project_id) and te.started_at < (i.issue_date::date + interval '1 day') at time zone 'UTC') as "after"
    from invoices i
    where i.company_id = ${ids(companyIds)} and (i.source = 'manual' or (i.source = 'quote' and i.project_id is null)) and ${isLiveInvoice} and not ${ofChange}
    order by i.issue_date desc, i.id desc`) as unknown as ByHand[], (i) => i.project_id ?? `client:${i.company_id}`);
  const mayBill = (i: ByHand, day: string): boolean => day <= i.on && (!i.after || day > i.after);

  // A rule pays from when it was made, or from its first invoice when that is dated earlier, until it stopped.
  // One deleted since leaves its invoices: they pay from the first to the end of the last one's month.
  const retainers = groupBy(await db.execute(sql`
    select r.company_id, r.project_id,
      least(to_char(r.created_at at time zone 'UTC', 'YYYY-MM-DD'), (select min(i.issue_date) from invoices i
        where i.company_id = r.company_id and i.project_id is not distinct from r.project_id and i.source = 'recurring' and i.created_at >= r.created_at and ${isLiveInvoice})) as "from",
      case when r.status = 'active' then r.end_date
        else least(r.end_date, to_char(r.updated_at at time zone 'UTC', 'YYYY-MM-DD')) end as "to"
    from recurring_invoices r where r.company_id = ${ids(companyIds)}
    union all
    select i.company_id, i.project_id, min(i.issue_date), to_char(date_trunc('month', max(i.issue_date)::date) + interval '1 month' - interval '1 day', 'YYYY-MM-DD')
    from invoices i where i.company_id = ${ids(companyIds)} and i.source = 'recurring' and ${isLiveInvoice}
      and not exists (select 1 from recurring_invoices r where r.company_id = i.company_id and r.project_id is not distinct from i.project_id and r.created_at <= i.created_at)
    group by i.company_id, i.project_id`) as unknown as Retainer[], (r) => r.project_id ?? `client:${r.company_id}`);

  const pays = (r: Retainer, row: UnbilledRow, p: ProjectFacts, c: ClientFacts): boolean => {
    if (r.to && row.day > r.to) return false;
    const settled = daysAfter(r.from, SWITCH_DAYS);
    // Hours done since the retainer began were billed by the hour: this project is billed next to it.
    if (p.last && p.last >= settled) return false;
    // Never billed by the hour before it, so there was nothing to switch from: the older hours are not owed either.
    const first = r.project_id ? p.first : c.first;
    if (!first || first >= settled) return true;
    // Billed by the hour until the retainer began: the hours from before it are still owed.
    return monthOf(row.day) >= monthOf(r.from) && !(p.last && row.day <= p.last);
  };

  return {
    paidOtherwise(row) {
      const p = projects.get(row.project_id);
      const c = clients.get(row.company_id);
      if (!p || !c) return true;
      const ofClient = `client:${row.company_id}`;
      if ([row.project_id, ofClient].some((key) => retainers.get(key)?.some((r) => pays(r, row, p, c)))) return true;
      const named = byHand.get(row.project_id) ?? [];
      // Billed by the hour before: a quote is an extra beside it, an invoice by hand takes the hours done since.
      if (p.timed) return named.some((i) => mayBill(i, row.day));
      if (p.quoted) return true;
      // Nobody agreed an hourly rate, and what was invoiced was not hours: a fixed price.
      if (!isRated(row) && !p.has_rate) return named.length > 0 || byHand.has(ofClient) || c.quoted;
      return named.some((i) => mayBill(i, row.day));
    },
    duringMonth: (companyId, currency) => timed.get(`${companyId}:${currency}`)?.mid_month ?? false,
    lastTimeInvoice: (companyId, currency) => timed.get(`${companyId}:${currency}`)?.id ?? null,
    looseInvoice(companyId, days) {
      const found = byHand.get(`client:${companyId}`)?.find((i) => days.some((day) => mayBill(i, day)));
      return found ? { id: found.id, number: found.number, issueDate: found.on } : null;
    },
  };
}
