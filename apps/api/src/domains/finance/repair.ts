/**
 * Puts right what older versions left in the records. The bugs are fixed, but
 * the rows they wrote stay as they were, so the ledger and the unbilled hours
 * can still be off:
 *
 * - an invoice paid or credited while it was a draft never got its issue
 *   entry: the ledger shows the money, but not that it was owed or earned;
 * - a payment or a credit note that never reached the ledger;
 * - an invoice deleted after it was sent stayed in the ledger as owed;
 * - editing a draft made from hours replaced its lines, and the hours went on
 *   pointing at the old ones: billed for ever, on no invoice.
 *
 * Documents, amounts and dates never change: missing ledger entries are
 * added, entries of deleted invoices are reversed, hours are released. Safe
 * while the app runs, and safe to run twice.
 *
 * What the records cannot settle is only reported, for a person to decide:
 * a deleted invoice that had been paid, a payment in another currency than
 * its invoice with no rate kept, and hours whose line is gone. Those may have
 * been billed under another line; the invoice named beside them is a guess
 * from the moment they were billed.
 */
import { getDb, sql } from '@ordi/db';
import { entryCurrency } from '../time/billing';
import * as ledger from './ledger.service';

const SYSTEM: ledger.By = { userId: null, actorType: 'system' };

export interface RepairItem { id: string; invoice: string; amount: number; currency: string }
export interface StuckHours { group: string; project: string; name: string; invoice: string | null; from: string; to: string; hours: number; amount: number; currency: string }
export interface RepairReport {
  issueEntries: RepairItem[];
  paymentEntries: RepairItem[];
  creditNoteEntries: RepairItem[];
  deletedInvoices: RepairItem[];
  /** Released: the invoice their line is on is canceled or deleted, or their group was named. */
  released: StuckHours[];
  /** Left alone, for a person to look at. */
  hoursToCheck: StuckHours[];
  deletedPaid: RepairItem[];
  otherCurrencyPayments: (RepairItem & { invoiceCurrency: string })[];
}

/**
 * The document is on the books. Migration 0004 booked canceled invoices with
 * their reversal beside them and left both posted: that pair is settled.
 */
const booked = (type: string, id: ReturnType<typeof sql>) => sql`exists (
  select 1 from ledger_transactions lt where lt.source_type = ${type} and lt.source_id = ${id} and lt.status = 'posted'
    and not exists (select 1 from ledger_transactions rv where rv.source_type = 'reversal' and rv.source_id = lt.id))`;

const standing = sql`(i.deleted_at is null and i.status not in ('draft', 'canceled'))`;
/**
 * The invoice was issued. One that was never sent counts while there is money
 * on it: older versions kept "paid" on a draft whose only payment was deleted.
 */
const issued = sql`(${standing} and (i.sent_at is not null or i.status in ('sent', 'viewed')
  or exists (select 1 from payments ip where ip.invoice_id = i.id) or exists (select 1 from credit_notes ic where ic.invoice_id = i.id)))`;

/**
 * `releaseHours` names groups as the report does, `WEB:INV-2026-0004` or
 * `WEB:none`: their hours go back to unbilled whatever the records say.
 */
export async function repairFinance(opts: { apply: boolean; releaseHours?: string[] }): Promise<RepairReport> {
  const { db } = getDb();
  return db.transaction(async (tx) => {
    // The same lock every payment, credit note and cancellation takes on its invoice.
    if (opts.apply) await tx.execute(sql`select id from invoices order by id for update`);
    const rows = async (query: ReturnType<typeof sql>) => (await tx.execute(query)) as unknown as Record<string, any>[];
    const item = (r: Record<string, any>): RepairItem => ({ id: r.id, invoice: r.number, amount: Number(r.amount), currency: r.currency });

    const issues = await rows(sql`
      select i.*, i.total as amount, coalesce(to_char(i.sent_at, 'YYYY-MM-DD'), i.issue_date) as issued_on
      from invoices i where ${issued} and i.total > 0 and not ${booked('invoice', sql`i.id`)} order by i.issue_date, i.id`);
    const payments = await rows(sql`
      select p.*, i.number, i.project_id, i.company_id
      from payments p join invoices i on i.id = p.invoice_id
      where ${standing} and p.amount > 0 and p.currency = i.currency and not ${booked('payment', sql`p.id`)} order by p.date, p.id`);
    const notes = await rows(sql`
      select n.id, n.amount, n.date, n.invoice_id, i.currency, i.number, i.project_id, i.company_id, i.income_account_id
      from credit_notes n join invoices i on i.id = n.invoice_id
      where ${standing} and n.amount > 0 and not ${booked('credit_note', sql`n.id`)} order by n.date, n.id`);
    const otherCurrency = await rows(sql`
      select p.id, p.amount, p.currency, i.number, i.currency as invoice_currency from payments p join invoices i on i.id = p.invoice_id
      where ${standing} and p.currency <> i.currency order by p.date, p.id`);
    const gone = await rows(sql`
      select i.id, i.number, i.total as amount, i.currency, exists (select 1 from payments p where p.invoice_id = i.id) as paid,
        ${booked('invoice', sql`i.id`)} as invoice_booked,
        coalesce((select array_agg(n.id) from credit_notes n where n.invoice_id = i.id and ${booked('credit_note', sql`n.id`)}), '{}') as notes
      from invoices i where i.deleted_at is not null order by i.id`);
    const owed = gone.filter((i) => i.invoice_booked || i.notes.length);
    // The money came in and the invoice is gone: only a person knows whether it was given back.
    const deleted = owed.filter((i) => !i.paid);
    const deletedPaid = owed.filter((i) => i.paid);

    // Hours on a line that is gone, or on an invoice that is. An invoice made
    // from hours stamps them as it is created, which hints at whose they were;
    // an edit of the entry since then can point at another one.
    const hours = await rows(sql`
      select te.id, te.duration_seconds, to_char(te.started_at, 'YYYY-MM-DD') as day, coalesce(te.hourly_rate, 0) as rate, ${entryCurrency} as currency,
        p.key, p.name, coalesce(own.number, made.number) as invoice, coalesce(own.off, false) as off
      from time_entries te
      join projects p on p.id = te.project_id
      left join invoice_items ii on ii.id = te.invoice_item_id
      left join lateral (
        select i.number, (i.deleted_at is not null or i.status = 'canceled') as off from invoices i where i.id = ii.invoice_id) own on true
      left join lateral (
        select i.number from invoices i
        where ii.id is null and i.source = 'time' and i.company_id = p.company_id
          and (exists (select 1 from invoice_source_projects sp where sp.invoice_id = i.id and sp.project_id = p.id)
            or not exists (select 1 from invoice_source_projects sp where sp.invoice_id = i.id))
          and abs(extract(epoch from i.created_at - te.updated_at)) < 60
        order by abs(extract(epoch from i.created_at - te.updated_at)) limit 1) made on true
      where te.invoice_item_id is not null and (ii.id is null or own.off)
      order by p.key, te.started_at`);
    const named = new Set((opts.releaseHours ?? []).map((k) => k.trim().toUpperCase()));
    const free = hours.filter((h) => h.off || named.has(groupOf(h).toUpperCase()));

    if (opts.apply) {
      for (const i of issues) {
        await ledger.postInvoiceSent(SYSTEM, { id: i.id, number: i.number, total: i.total, currency: i.currency, issueDate: i.issue_date, projectId: i.project_id, companyId: i.company_id, incomeAccountId: i.income_account_id }, tx, i.issued_on);
      }
      for (const p of payments) {
        await ledger.postPayment(SYSTEM, {
          id: p.id, amount: Number(p.amount), currency: p.currency, date: p.date,
          received: p.received_currency ? { amount: Number(p.received_amount), currency: p.received_currency } : null,
        }, { number: p.number, projectId: p.project_id, companyId: p.company_id }, tx);
      }
      for (const n of notes) {
        await ledger.postCreditNote(SYSTEM, { id: n.id, amount: Number(n.amount), date: n.date }, { id: n.invoice_id, number: n.number, currency: n.currency, projectId: n.project_id, companyId: n.company_id, incomeAccountId: n.income_account_id }, tx);
      }
      for (const i of deleted) {
        if (i.invoice_booked) await ledger.reverseInvoice(SYSTEM, { id: i.id, number: i.number }, 'deleted', tx);
        for (const note of i.notes) await ledger.reverseCreditNote(SYSTEM, note, i.number, tx);
      }
      if (free.length) {
        await tx.execute(sql`update time_entries set invoice_item_id = null where id in (${sql.join(free.map((h) => sql`${h.id}`), sql`, `)})`);
      }
    }

    return {
      issueEntries: issues.map(item), paymentEntries: payments.map(item), creditNoteEntries: notes.map(item), deletedInvoices: deleted.map(item),
      released: byGroup(free), hoursToCheck: byGroup(hours.filter((h) => !free.includes(h))), deletedPaid: deletedPaid.map(item),
      otherCurrencyPayments: otherCurrency.map((p) => ({ ...item(p), invoiceCurrency: p.invoice_currency })),
    };
  });
}

const groupOf = (h: Record<string, any>) => `${h.key}:${h.invoice ?? 'none'}`;

/** One line per project, invoice and currency: rates in two currencies are never added up. */
function byGroup(hours: Record<string, any>[]): StuckHours[] {
  const groups = new Map<string, StuckHours>();
  for (const h of hours) {
    const key = `${groupOf(h)}|${h.currency}`;
    const g = groups.get(key) ?? { group: groupOf(h), project: h.key, name: h.name, invoice: h.invoice ?? null, from: h.day, to: h.day, hours: 0, amount: 0, currency: h.currency };
    g.hours += Number(h.duration_seconds) / 3600;
    g.amount += (Number(h.duration_seconds) / 3600) * Number(h.rate);
    if (h.day < g.from) g.from = h.day;
    if (h.day > g.to) g.to = h.day;
    groups.set(key, g);
  }
  return [...groups.values()].map((g) => ({ ...g, hours: Math.round(g.hours * 100) / 100, amount: Math.round(g.amount * 100) / 100 }));
}
