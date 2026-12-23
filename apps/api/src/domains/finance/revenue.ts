/**
 * What counts as invoiced money, in one place: the dashboard, the client page
 * and profitability must agree. An invoice counts once it is issued, on its
 * issue date. A draft is not a claim on anyone and a canceled invoice no
 * longer is one. A credit note takes its amount back on its own date.
 */
import { sql, type SQL } from '@ordi/db';

/** Issued and still standing: for a query that calls invoices `i`. */
export const isIssued = sql`(i.deleted_at is null and i.status not in ('draft', 'canceled'))`;

/** Invoices and, as negative amounts, credit notes dated in the period: project_id, company_id, currency, amount, credited. */
export function revenueInvoices(p: { from: string; to: string }): SQL {
  return sql`
    select i.project_id, i.company_id, i.currency, i.total as amount, 0::numeric as credited
    from invoices i where ${isIssued} and i.issue_date >= ${p.from} and i.issue_date <= ${p.to}
    union all
    select i.project_id, i.company_id, i.currency, -cn.amount, cn.amount
    from credit_notes cn join invoices i on i.id = cn.invoice_id
    where ${isIssued} and cn.date >= ${p.from} and cn.date <= ${p.to}`;
}

/**
 * What clients paid in the period, by the day the money came, whenever the
 * invoice was issued, and in the currency that came: a USD invoice paid in UAH
 * brought UAH. A canceled invoice's payment did come in. Columns: date, currency, amount.
 */
export function receivedPayments(p: { from: string; to: string }): SQL {
  return sql`
    select p.date, coalesce(p.received_currency, i.currency) as currency, coalesce(p.received_amount, p.amount) as amount
    from payments p join invoices i on i.id = p.invoice_id
    where i.deleted_at is null and p.date >= ${p.from} and p.date <= ${p.to}`;
}
