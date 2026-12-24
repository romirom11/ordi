/**
 * Invoices for agents: what the invoice list, the invoice page and its form
 * do, through the same endpoints and with the same permissions. Sending and
 * recording a payment are in server.ts.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { DISCOUNT_TYPES, DOC_LANGUAGES, INVOICE_STATUSES, PAYMENT_METHODS, dateOnlySchema } from '@ordi/shared';
import type { OrdiClient } from './client';
import { wrap } from './format';
import { apiPath, queryOf } from './paths';

type Row = Record<string, any>;

const money = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const cents = (n: number): number => Math.round(n * 100) / 100;

function invoiceSummary(inv: Row) {
  return {
    id: inv.id, number: inv.number, status: inv.status, overdue: !!inv.is_overdue,
    companyId: inv.companyId, projectId: inv.projectId ?? null,
    issueDate: inv.issueDate, dueDate: inv.dueDate ?? null, currency: inv.currency,
    total: money(inv.total), paid: money(inv.amountPaid), credited: money(inv.amountCredited) ?? 0,
    // A draft or a canceled invoice asks for nothing.
    outstanding: ['draft', 'canceled'].includes(inv.status) ? 0 : cents(Number(inv.total) - Number(inv.amountPaid ?? 0) - Number(inv.amountCredited ?? 0)),
  };
}

function invoiceView(inv: Row, publicUrl: string) {
  // The page of a draft, or of one canceled before it went out, opens for nobody.
  const hasPage = inv.publicToken && inv.status !== 'draft' && !(inv.status === 'canceled' && !inv.sentAt);
  return {
    ...invoiceSummary(inv), companyName: inv.companyName ?? null, projectName: inv.project?.name ?? null,
    category: inv.incomeAccount ? { id: inv.incomeAccount.id, name: inv.incomeAccount.name } : null,
    items: (inv.items ?? []).map((it: Row) => ({
      id: it.id, description: it.description, quantity: money(it.quantity), unitPrice: money(it.unitPrice), taxRateId: it.taxRateId ?? null, amount: money(it.amount),
    })),
    subtotal: money(inv.subtotal), taxTotal: money(inv.taxTotal), discountType: inv.discountType, discountValue: money(inv.discountValue), discountBeforeTax: inv.discountBeforeTax,
    language: inv.language, notes: inv.notes, terms: inv.terms, customFields: inv.customFields ?? {},
    paymentAccountId: inv.paymentAccountId ?? null, paymentCurrency: inv.paymentCurrency ?? null, exchangeRate: money(inv.exchangeRate),
    remindersPaused: !!inv.remindersPaused,
    payments: (inv.payments ?? []).map(paymentView),
    creditNotes: (inv.creditNotes ?? []).map((c: Row) => ({ id: c.id, amount: money(c.amount), date: c.date, reason: c.reason })),
    sentAt: inv.sentAt ?? null, viewedAt: inv.viewedAt ?? null, publicUrl: hasPage ? `${publicUrl}/i/${inv.publicToken}` : null,
  };
}

const paymentView = (p: Row) => ({
  id: p.id, amount: money(p.amount), currency: p.currency, date: p.date, method: p.method, reference: p.reference, notes: p.notes,
  received: p.receivedCurrency ? { amount: money(p.receivedAmount), currency: p.receivedCurrency } : null,
});

const item = z.object({
  id: z.string().optional().describe('On an edit: the line this replaces, from get_invoice. Hours billed on a line stay with its id'),
  description: z.string(), quantity: z.number(), unitPrice: z.number(),
  taxRateId: z.string().nullable().optional().describe('From get_invoice_options; left out: no tax'),
});

/** The fields the form has besides the client and the lines. */
const fields = {
  projectId: z.string().nullable().optional().describe('A project of this client or one without a client'),
  dueDate: dateOnlySchema.nullable().optional().describe('YYYY-MM-DD; without one it is never overdue'),
  categoryId: z.string().nullable().optional().describe('Which income it counts as, from get_invoice_options; null: the default category'),
  language: z.enum(DOC_LANGUAGES).optional().describe('Language of the PDF and the email'),
  discountType: z.enum(DISCOUNT_TYPES).optional(), discountValue: z.number().min(0).optional(),
  discountBeforeTax: z.boolean().optional(),
  notes: z.string().optional(), terms: z.string().optional(),
  paymentAccountId: z.string().nullable().optional().describe('From get_invoice_options'),
  paymentCurrency: z.string().length(3).nullable().optional().describe('When the client pays the equivalent in another currency; needs exchangeRate'),
  exchangeRate: z.number().positive().nullable().optional().describe('Units of paymentCurrency for 1 of the invoice currency'),
  customFields: z.record(z.unknown()).optional().describe('Keyed by custom field key (see list_custom_fields); null clears one'),
};

/** The API's name for a category is the income account it books to. */
const body = ({ categoryId, ...rest }: Row) => ({ ...rest, ...(categoryId !== undefined ? { incomeAccountId: categoryId } : {}) });

const invoiceId = z.string();

export function registerInvoiceTools(server: McpServer, client: OrdiClient): void {
  server.tool('list_invoices', 'List invoices, newest first, with what is paid and still owed on each. Amounts are in the invoice\'s own currency; never add up different currencies. Paged: pass nextCursor back as cursor.', {
    companyId: z.string().optional(), projectId: z.string().optional(), status: z.enum(INVOICE_STATUSES).optional(),
    from: dateOnlySchema.optional().describe('Issued on or after, YYYY-MM-DD'), to: dateOnlySchema.optional().describe('Issued on or before, YYYY-MM-DD'),
    q: z.string().optional().describe('Part of the number'), limit: z.number().int().min(1).max(200).optional(), cursor: z.string().optional(),
  }, (args) => wrap(async () => {
    const res = await client.get<{ data: Row[]; nextCursor: string | null }>(apiPath`/invoices${queryOf(args)}`);
    return { data: res.data.map(invoiceSummary), nextCursor: res.nextCursor ?? null };
  }));

  server.tool('get_invoice', 'One invoice: its lines, totals, project, category, payments and credit notes with their ids, and the link its client opens.', { invoiceId },
    (args) => wrap(async () => invoiceView(await client.get<Row>(apiPath`/invoices/${args.invoiceId}`), client.publicUrl)));

  server.tool('get_invoice_options', 'What create_invoice and update_invoice can choose from: tax rates, categories (income accounts) and the accounts invoices are paid to.', {},
    () => wrap(async () => {
      const [rates, accounts, workspace] = await Promise.all([
        client.get<{ data: Row[] }>('/tax-rates'), client.get<{ data: Row[] }>('/ledger/accounts'), client.get<Row>('/settings/workspace'),
      ]);
      return {
        taxRates: rates.data.map((r) => ({ id: r.id, name: r.name, ratePercent: money(r.ratePercent) })),
        categories: accounts.data.filter((a) => a.type === 'revenue' && !a.archived).map((a) => ({ id: a.id, name: a.name, default: a.code === '4000' })),
        paymentAccounts: ((workspace.invoiceSettings?.paymentAccounts ?? []) as Row[]).map((a) => ({ id: a.id, name: a.name, currency: a.currency })),
        defaultCurrency: workspace.defaultCurrency ?? null,
      };
    }));

  server.tool('create_invoice', 'Create a draft invoice. It goes to nobody and is not owed until send_invoice or mark_invoice_sent.', {
    companyId: z.string().describe('The client, from list_companies'),
    currency: z.string().length(3).describe('Usually the client\'s defaultCurrency'),
    issueDate: dateOnlySchema, items: z.array(item.omit({ id: true })).min(1), ...fields,
  }, (args) => wrap(() => client.post('/invoices', body(args))));

  server.tool('update_invoice', 'Change an invoice; what you leave out stays, and customFields merge by key. Lines, currency, discount and category can change only on a draft. The project, dates, wording and where it is paid can change after it is sent too.', {
    invoiceId, currency: z.string().length(3).optional(), issueDate: dateOnlySchema.optional(),
    items: z.array(item).optional().describe('Replaces all lines: send every line that stays, with its id'), ...fields,
    remindersPaused: z.boolean().optional().describe('true stops payment reminders about this invoice'),
  }, ({ invoiceId: id, ...args }) => wrap(async () => invoiceView(await client.patch<Row>(apiPath`/invoices/${id}`, body(args)), client.publicUrl)));

  server.tool('duplicate_invoice', 'Copy an invoice into a new draft with the same client, lines and terms, dated today and with as many days to pay.', { invoiceId },
    (args) => wrap(() => client.post(apiPath`/invoices/${args.invoiceId}/duplicate`)));

  server.tool('cancel_invoice', 'Cancel an unpaid or partly paid invoice for good. It stays on record, is no longer owed, and hours billed on it can be billed again. Refused for a paid one.', { invoiceId },
    (args) => wrap(async () => invoiceView(await client.post<Row>(apiPath`/invoices/${args.invoiceId}/cancel`), client.publicUrl)));

  server.tool('delete_invoice', 'Delete an invoice. Refused while it has payments. Prefer cancel_invoice for one the client already has: it keeps the record.', { invoiceId },
    (args) => wrap(() => client.del(apiPath`/invoices/${args.invoiceId}`)));

  server.tool('create_credit_note', 'Lower what a client owes on a sent invoice, in the invoice\'s currency, by no more than is outstanding. It lowers revenue too. It returns no money: a payment entered wrong is corrected with update_payment.', {
    invoiceId, amount: z.number().positive(), reason: z.string().min(1), date: dateOnlySchema,
  }, ({ invoiceId: id, ...note }) => wrap(() => client.post(apiPath`/invoices/${id}/credit-notes`, note)));

  server.tool('delete_credit_note', 'Remove a credit note added by mistake: the invoice asks for that amount again. Ids are in get_invoice.', { creditNoteId: z.string() },
    ({ creditNoteId }) => wrap(() => client.del(apiPath`/credit-notes/${creditNoteId}`)));

  server.tool('update_payment', 'Correct a payment recorded wrong; what you leave out stays. The invoice\'s status and the ledger follow. Payment ids are in get_invoice.', {
    paymentId: z.string(),
    amount: z.number().positive().optional().describe('In the invoice\'s currency, or in currency when you pass it'),
    currency: z.string().length(3).optional().describe('The invoice\'s currency (default) or its paymentCurrency, converted at the invoice\'s rate'),
    received: z.object({ amount: z.number().positive(), currency: z.string().length(3) }).nullable().optional().describe('What reached the bank in another currency; null when it was the invoice\'s own'),
    date: dateOnlySchema.optional(), method: z.enum(PAYMENT_METHODS).optional(), reference: z.string().optional(), notes: z.string().optional(),
  }, ({ paymentId, ...patch }) => wrap(async () => paymentView(await client.patch<Row>(apiPath`/payments/${paymentId}`, patch))));

  server.tool('delete_payment', 'Remove a payment that never came: the invoice asks for that amount again. To fix one entered wrong use update_payment.', { paymentId: z.string() },
    ({ paymentId }) => wrap(() => client.del(apiPath`/payments/${paymentId}`)));
}
