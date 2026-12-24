/** Quotes and change orders for agents: everything the quote page does, over the same endpoints and with the same permissions. */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { DISCOUNT_TYPES, DOC_LANGUAGES, QUOTE_KINDS, QUOTE_STATUSES, invoicePath, quotePath, type ChangeOrderDraft } from '@ordi/shared';
import { OrdiApiError, type OrdiClient } from './client';
import { wrap } from './format';
import { apiPath, queryOf } from './paths';
import { resolveProjectId } from './tasks';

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

/** What a change order adds to its project. */
const change = {
  hours: z.number().min(0).nullable().optional().describe('Hours the change takes. Once accepted they raise the project\'s hours budget'),
  showHours: z.boolean().optional().describe('Whether the client reads the hours; false unless the person asks for it'),
  deadlineDays: z.number().int().min(0).nullable().optional().describe('Calendar days the project\'s end date moves by; the client reads the days and the new date'),
  tasks: z.array(z.object({ title: z.string(), hours: z.number().min(0).nullable().optional() })).optional()
    .describe('What becomes tasks of the project once accepted. The client never sees them'),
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

  server.tool('list_quotes', 'List quotes, newest first: the way to obtain quoteId. A change order is a quote for an extra to a running project; it is listed only when kind asks for it. Paged: pass the returned nextCursor to continue.', {
    kind: z.enum([...QUOTE_KINDS, 'all']).optional().describe('Defaults to quote'),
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
        id: q.id, kind: q.kind, number: q.number, status: q.status, companyId: q.companyId, companyName: q.companyName, projectId: q.projectId, dealId: q.dealId,
        currency: q.currency, total: q.total, issueDate: q.issueDate, validUntil: q.validUntil, invoiceId: q.convertedInvoiceId, url: quotePath(q.id),
      })),
      nextCursor: res.nextCursor,
    };
  }));

  server.tool('get_quote', 'Read a quote: its lines, totals, dates, wording, version, the emails it went out in, the client\'s answer and how it was accepted (by an emailed code, from the link alone or recorded by a teammate) or, while it is open, what became of the last code they asked for, the public link (once sent) and the invoice made from it. For a change order also its hours, the days it adds, its tasks, the client\'s request it answers and, when it was accepted but has not reached the project, why (notApplied).', {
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

  server.tool('create_change_order', 'Create a draft change order: an extra to a running project, with its own price, that the client accepts like a quote. From a request of the client (requestId, see list_client_requests), which then counts as outside the scope, or by hand. '
    + 'description is what the client reads: say plainly and politely what will be done. Never put in it the verdict, the reason, or that something was or was not agreed before. '
    + 'price is before tax; without it, hours times the project\'s hourly rate. Do not invent hours, a price or days: ask the person. It is sent to no one; use send_quote after the person has agreed. '
    + 'Once accepted, its tasks appear in the project, the end date moves and the budget grows, by themselves. Everything else is as for a quote: get_quote, update_quote, convert_quote_to_invoice.', {
    project: z.string().describe('Project key (e.g. CONTENT) or id'),
    requestId: z.string().optional(),
    expectedVersion: z.number().int().optional().describe('The request\'s version from list_client_requests: refused if somebody has decided about it since'),
    description: z.string().min(1).describe('The first line names the work; more lines may say what the client gets'),
    price: z.number().min(0).optional(),
    ...change,
    tasks: change.tasks.describe('What becomes tasks of the project once accepted; one, named after the change, when left out. The client\'s request that has a task already gives it to the first of them. The client never sees them'),
    currency: z.string().length(3).optional().describe('Defaults to the budget\'s, else that of the project\'s quote'),
    taxRate: details.taxRate.describe('Tax rate by its name in ordi or its id; null for no tax. Defaults to the one of the project\'s quote'),
    validUntil: details.validUntil, language: details.language, notes: details.notes, terms: details.terms,
  }, ({ project, requestId, expectedVersion, description, price, currency, taxRate, tasks, ...body }) => wrap(async () => {
    const projectId = await resolveProjectId(client, project);
    const draft = await client.get<ChangeOrderDraft>(apiPath`/quotes/change-draft${queryOf({ projectId, requestId })}`);
    const inCurrency = (currency ?? draft.currency).toUpperCase();
    const rate = inCurrency === draft.currency ? draft.rate : draft.otherRate?.currency === inCurrency ? draft.otherRate.rate : null;
    const unitPrice = price ?? (body.hours && rate ? Math.round(body.hours * rate * 100) / 100 : null);
    if (unitPrice === null) throw new Error(`Pass price: ${body.hours ? `the project has no hourly rate in ${inCurrency}` : 'there are no hours to count it from'}. Ask the person if you do not know it.`);
    const title = description.trim().split('\n')[0]!.trim().slice(0, 200);
    const { id } = await client.post<{ id: string }>('/quotes', {
      ...body, kind: 'change_order', projectId, companyId: draft.company.id, requestId: requestId ?? null, requestVersion: requestId ? expectedVersion ?? draft.request?.version : undefined, issueDate: new Date().toISOString().slice(0, 10),
      currency: inCurrency, language: body.language ?? draft.language, tasks: tasks ?? [{ title, hours: body.hours ?? null }],
      items: [{ description: description.trim(), quantity: 1, unitPrice, taxRateId: taxRate === undefined ? draft.taxRateId : await rates()(taxRate) }],
    }).catch((e: unknown) => {
      if (e instanceof OrdiApiError && e.code === 'version_conflict') throw new Error(`[conflict] ${e.message}. Read it again with list_client_requests and tell the person. If they still want the change order, pass its version as expectedVersion.`);
      throw e;
    });
    return { id, price: unitPrice, currency: inCurrency, url: quotePath(id) };
  }));

  server.tool('update_quote', 'Edit a quote or a change order. Only what you pass changes. A draft changes freely; once it is sent its items, tax, currency and discount are fixed, and an accepted, declined or expired quote cannot be edited at all.', {
    quoteId,
    issueDate: z.string().optional(),
    currency: z.string().length(3).optional(),
    items: z.array(line).optional().describe('Replaces all the lines, so pass every one. A line that names no tax rate keeps the rate the quote\'s lines share'),
    ...details,
    ...change,
    hours: change.hours.describe('Change orders only, as are showHours, deadlineDays and tasks: the hours it takes'),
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
