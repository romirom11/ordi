/** The one answer to "is there an invoice for it": what is billed, reported and converted go by the same. */
import { sql } from '@ordi/db';
import type { DbOrTx } from './ledger.service';

/** Not deleted and not canceled: a draft counts, since it is there to be sent. For a query that calls invoices `i`. */
export const isLiveInvoice = sql`(i.deleted_at is null and i.status <> 'canceled')`;

/** By either link: an invoice made over the API used to name its quote without the quote naming it. */
const ofQuote = (quote: 'q' | 'cq') => sql`(i.quote_id = ${sql.raw(quote)}.id or i.id = ${sql.raw(quote)}.converted_invoice_id)`;

/** For a query that calls quotes `q` or `cq`. */
export const hasLiveInvoice = (quote: 'q' | 'cq') => sql`exists (select 1 from invoices i where ${isLiveInvoice} and ${ofQuote(quote)})`;

/** The live invoices of quotes, the latest first. */
export async function liveInvoicesOf(quoteIds: readonly string[], db: Pick<DbOrTx, 'execute'>): Promise<{ quoteId: string; id: string; number: string }[]> {
  if (!quoteIds.length) return [];
  return await db.execute(sql`
    select q.id as "quoteId", i.id, i.number from quotes q join invoices i on ${ofQuote('q')}
    where ${isLiveInvoice} and q.id = any(${sql.param([...quoteIds])}::text[]) order by i.id desc`) as unknown as { quoteId: string; id: string; number: string }[];
}
