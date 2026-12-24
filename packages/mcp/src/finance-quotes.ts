/** Quotes for agents: everything the quote page does, over the same endpoints and with the same permissions. */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { DISCOUNT_TYPES, DOC_LANGUAGES, QUOTE_STATUSES, invoicePath, quotePath } from '@ordi/shared';
import type { OrdiClient } from './client';
import { wrap } from './format';
import { apiPath, queryOf } from './paths';

interface QuoteLine { description: string; quantity: string | number; unitPrice: string | number; taxRateId: string | null }
interface Quote extends Record<string, unknown> { id: string; version: number; items: QuoteLine[]; customFields: Record<string, unknown> | null }
interface TaxRate { id: string; name: string; ratePercent: string | number }
interface Line { description: string; quantity: number; unitPrice: number; taxRate?: string | null }

/** The version is what update_quote hands back, so it stays in the answer. */
const KEEP = { keep: ['version'] } as const;

const quoteId = z.string().describe('The quote\'s id (see list_quotes)');
const line = z.object({
  description: z.string(), quantity: z.number(), unitPrice: z.number(),
  taxRate: z.string().nullable().optional().describe('This line\'s own tax rate, by name or id; null for none'),
});
/** What a new quote and an edit both take. */
const details = {
  validUntil: z.string().nullable().optional().describe('Last day the client can accept it, YYYY-MM-DD'),
  projectId: z.string().nullable().optional().describe('The client project it is for'),
  dealId: z.string().nullable().optional().describe('The deal it is offered for (list_deals), one of the same client; the project set up from that deal then starts with this quote'),
  language: z.enum(DOC_LANGUAGES).optional().describe('Language of the PDF, the email and the public page'),
  discountType: z.enum(DISCOUNT_TYPES).optional().describe('percent or fixed, taken off before tax'),
  discountValue: z.number().min(0).optional().describe('The percentage, or the amount in the quote\'s currency'),
  taxRate: z.string().nullable().optional().describe('Tax rate for every line that names none, by its name in ordi or its id, e.g. VAT; null for no tax'),
  notes: z.string().optional(),
  terms: z.string().optional(),
  customFields: z.record(z.string(), z.unknown()).optional().describe('Keyed by custom field key (see list_custom_fields)'),
};

/** The quote as an agent reads it: where it opens, and none of the internal columns. */
function view({ publicToken: _token, convertedInvoiceId: _converted, createdBy: _author, ...quote }: Quote) {
  return { ...quote, url: quotePath(quote.id) };
}

export function registerQuoteTools(server: McpServer, client: OrdiClient): void {
  const read = (id: string) => client.get<Quote>(apiPath`/quotes/${id}`);

  /** Tax rates by name or id, read once per call and only when one is named. */
  function rates() {
    let list: Promise<TaxRate[]> | undefined;
    return async (wanted: string | null | undefined): Promise<string | null> => {
      if (!wanted) return null;
      const all = await (list ??= client.get<{ data: TaxRate[] }>('/tax-rates').then((r) => r.data));
      const name = wanted.trim().toLowerCase();
      const found = all.some((r) => r.id === wanted) ? all.filter((r) => r.id === wanted) : all.filter((r) => r.name.trim().toLowerCase() === name);
      if (found.length === 1) return found[0]!.id;
      const known = all.map((r) => `${r.name} (${Number(r.ratePercent)}%, id ${r.id})`).join(', ') || 'none yet';
      throw new Error(`${found.length ? 'Several tax rates are' : 'No tax rate is'} called "${wanted}". Tax rates: ${known}`);
    };
  }

  server.tool('list_quotes', 'List quotes, newest first – the way to obtain quoteId. Paged: pass the returned nextCursor to continue.', {
    status: z.enum(QUOTE_STATUSES).optional(),
    companyId: z.string().optional(),
    projectId: z.string().optional(),
    dealId: z.string().optional(),
    number: z.string().optional().describe('Part of the quote\'s number'),
    limit: z.number().int().min(1).max(200).optional().describe('Defaults to 50'),
    cursor: z.string().optional().describe('nextCursor from a previous call'),
  }, ({ number, ...params }) => wrap(async () => {
    const res = await client.get<{ data: Quote[]; nextCursor: string | null }>(apiPath`/quotes${queryOf({ ...params, q: number })}`);
    return {
      data: res.data.map((q) => ({
        id: q.id, number: q.number, status: q.status, companyId: q.companyId, companyName: q.companyName, projectId: q.projectId, dealId: q.dealId,
        currency: q.currency, total: q.total, issueDate: q.issueDate, validUntil: q.validUntil, invoiceId: q.convertedInvoiceId, url: quotePath(q.id),
      })),
      nextCursor: res.nextCursor,
    };
  }));

  server.tool('get_quote', 'Read a quote: its lines, totals, dates, wording, version, the emails it went out in, the client\'s answer and how it was accepted (by an emailed code, from the link alone or recorded by a teammate) or, while it is open, what became of the last code they asked for, the public link (once sent) and the invoice made from it.', {
    quoteId,
    emailPreview: z.boolean().optional().describe('Also return the email send_quote would send and the senders it can go from; needs the finance.send permission'),
  }, ({ quoteId: id, emailPreview }) => wrap(async () => {
    const [quote, email] = await Promise.all([read(id), emailPreview ? client.get(apiPath`/quotes/${id}/send-preview`) : undefined]);
    return { ...view(quote), ...(email ? { email } : {}) };
  }, KEEP));

  server.tool('create_quote', 'Create a draft quote for a CRM company. It is not sent to anyone.', {
    companyId: z.string(), issueDate: z.string(), items: z.array(line),
    currency: z.string().length(3).optional().describe('Defaults to USD'),
    ...details,
  }, ({ items, taxRate, ...body }) => wrap(async () => {
    const rate = rates();
    const { id } = await client.post<{ id: string }>('/quotes', { ...body, items: await lines(items, rate, taxRate) });
    return { id, url: quotePath(id) };
  }));

  server.tool('update_quote', 'Edit a quote. Only what you pass changes. A draft changes freely; once it is sent its items, tax, currency and discount are fixed, and an accepted, declined or expired quote cannot be edited at all.', {
    quoteId,
    issueDate: z.string().optional(),
    currency: z.string().length(3).optional(),
    items: z.array(line).optional().describe('Replaces all the lines, so pass every one. A line that names no tax rate keeps the rate the quote\'s lines share'),
    ...details,
    customFields: z.record(z.string(), z.unknown()).optional().describe('Merged by key'),
    version: z.number().int().optional().describe('The version from get_quote: refused if the quote changed since'),
  }, ({ quoteId: id, items, taxRate, customFields, version, ...body }) => wrap(async () => {
    const patch: Record<string, unknown> = { ...body, version };
    if (items || taxRate !== undefined || customFields) {
      const now = await read(id);
      patch.version = version ?? now.version;
      if (customFields) patch.customFields = { ...now.customFields, ...customFields };
      if (items) {
        // Dropping the tax because a line did not repeat it would change what the client is asked for.
        const shared = [...new Set(now.items.map((i) => i.taxRateId))];
        if (taxRate === undefined && shared.length > 1 && items.some((i) => i.taxRate === undefined)) {
          throw new Error('This quote\'s lines have different tax rates. Name taxRate on every line, or one for the whole quote.');
        }
        patch.items = await lines(items, rates(), taxRate === undefined ? shared[0] : taxRate);
      } else if (taxRate !== undefined) {
        const taxRateId = await rates()(taxRate);
        patch.items = now.items.map((i) => ({ description: i.description, quantity: Number(i.quantity), unitPrice: Number(i.unitPrice), taxRateId }));
      }
    }
    return view(await client.patch<Quote>(apiPath`/quotes/${id}`, patch));
  }, KEEP));

  server.tool('send_quote', 'Email a quote, with its PDF and the link where the client accepts or declines it, to the client company\'s billing address or the one you name. A draft becomes sent and its amounts are fixed. The email cannot be recalled, so confirm with the person first. Refused for an accepted, declined or expired quote.', {
    quoteId,
    to: z.string().email().optional().describe('Defaults to the company\'s billing email'),
    subject: z.string().optional().describe('Defaults to the standard subject in the quote\'s language'),
    message: z.string().optional().describe('Text of the email; defaults to the standard one'),
    senderId: z.string().optional().describe('Mail sender to send from (see get_quote with emailPreview)'),
  }, ({ quoteId: id, message, ...mail }) => wrap(async () => view(await client.post<Quote>(apiPath`/quotes/${id}/send`, { ...mail, body: message })), KEEP));

  server.tool('mark_quote_sent', 'Mark a draft quote as sent without emailing anything: for one the client already has another way, such as a messenger or paper. Its amounts are fixed and its public link opens. To email it, use send_quote.', { quoteId },
    ({ quoteId: id }) => wrap(async () => view(await client.post<Quote>(apiPath`/quotes/${id}/mark-sent`, {})), KEEP));

  server.tool('mark_quote_accepted', 'Record that the client agreed to a sent quote some other way than on its public page, such as by phone or in a meeting. It is shown as recorded by you, not as the client\'s own answer, and cannot be undone, so confirm with the person that the client agreed. Refused for a draft, declined or expired quote. No invoice is made; for that, use convert_quote_to_invoice.', {
    quoteId,
    note: z.string().max(500).optional().describe('How the client agreed, e.g. by phone; kept with the quote'),
  }, ({ quoteId: id, note }) => wrap(async () => view(await client.post<Quote>(apiPath`/quotes/${id}/mark-accepted`, { note })), KEEP));

  server.tool('convert_quote_to_invoice', 'Create a draft invoice from a quote the client agreed to, with the same items, tax, discount, currency, project and wording, dated today and due by the client\'s payment terms. A quote still waiting for an answer is marked as accepted, which cannot be undone, so confirm with the person that the client agreed. Refused for a draft, declined or expired quote, and for one that already has an invoice. Nothing is sent.', { quoteId },
    ({ quoteId: id }) => wrap(async () => {
      const { id: invoiceId } = await client.post<{ id: string }>(apiPath`/quotes/${id}/convert`, {});
      return { invoiceId, url: invoicePath(invoiceId) };
    }));

  server.tool('delete_quote', 'Delete a quote. Its public link stops working; an invoice made from it stays.', { quoteId },
    ({ quoteId: id }) => wrap(() => client.del(apiPath`/quotes/${id}`)));
}

/** The API's lines: each with its own rate, else the one for the whole quote. */
async function lines(items: Line[], rate: (wanted: string | null | undefined) => Promise<string | null>, fallback: string | null | undefined) {
  return Promise.all(items.map(async ({ taxRate, ...item }) => ({ ...item, taxRateId: await rate(taxRate === undefined ? fallback : taxRate) })));
}
