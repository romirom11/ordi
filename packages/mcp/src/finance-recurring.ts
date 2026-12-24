/**
 * Recurring invoices for agents: what Finance → Invoices → Recurring does,
 * with the same permissions.
 *
 * A running rule with auto-send emails the client later, on its own. So under
 * the confirm policy a call waits for a person whenever it leaves such a rule
 * running: creating one, turning auto-send on, resuming one, or changing what
 * it will send. That is the line the API draws for finance.send. Leaving
 * drafts, pausing and turning auto-send off run at once.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { RECURRING_FREQUENCIES, changedRecurringLines, findTaxRate, type RecurringLine } from '@ordi/shared';
import type { OrdiClient } from './client';
import { wrap } from './format';
import { apiPath } from './paths';
import { proposeCall, type ConfirmPolicy } from './proposals';

interface TaxRate { id: string; name: string; ratePercent: string | number }
interface Rule {
  id: string; companyId: string; companyName: string; billingEmail: string | null; projectId: string | null; projectName: string | null;
  frequency: string; nextIssueDate: string; endDate: string | null; status: string; autoSend: boolean;
  currency: string; language: string; total: number; itemsTemplate: RecurringLine[];
  lastInvoice: { id: string; number: string; status: string; issueDate: string } | null; version: number;
}

const items = z.array(z.object({
  description: z.string().min(1), quantity: z.number().min(0).optional().describe('1 when left out'), unitPrice: z.number().describe('Before tax'),
})).min(1);
const taxRate = z.string().describe('The tax on every line: a tax rate\'s name, percent or id');
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD');

export function registerRecurringInvoiceTools(server: McpServer, client: OrdiClient, opts: { confirm?: ConfirmPolicy } = {}): void {
  const { confirm } = opts;
  const taxRates = async () => (await client.get<{ data: TaxRate[] }>('/tax-rates')).data;

  async function resolveTaxRate(ref: string): Promise<string> {
    const rates = await taxRates();
    const hit = findTaxRate(rates, ref);
    if (hit) return hit.id;
    throw new Error(`No tax rate "${ref}". ${rates.length ? `There are: ${rates.map((r) => `${r.name} (${Number(r.ratePercent)}%)`).join(', ')}.` : 'The workspace has none.'}`);
  }

  function view(r: Rule, rates: TaxRate[]) {
    const nameOf = (id: string) => rates.find((x) => x.id === id)?.name ?? id;
    return {
      id: r.id, companyId: r.companyId, client: r.companyName, projectId: r.projectId, project: r.projectName,
      status: r.status, frequency: r.frequency, nextIssueDate: r.nextIssueDate, endDate: r.endDate,
      total: r.total, currency: r.currency, language: r.language,
      items: r.itemsTemplate.map((l) => ({ description: l.description, quantity: l.quantity, unitPrice: l.unitPrice, ...(l.taxRateId ? { taxRate: nameOf(l.taxRateId) } : {}) })),
      autoSend: r.autoSend, sendsTo: r.billingEmail, lastInvoice: r.lastInvoice,
    };
  }
  /**
   * The rule after a write. The write is done by now, so a failed read is no
   * failure of the call: told so, an agent would create the same rule again.
   */
  async function readBack(id: string, done: 'created' | 'updated') {
    try {
      return view(await client.get<Rule>(apiPath`/recurring-invoices/${id}`), await taxRates());
    } catch (e) {
      return { id, [done]: true, note: `It was ${done}; only reading it back failed: ${e instanceof Error ? e.message : String(e)}. Do not repeat the call.` };
    }
  }

  server.tool('list_recurring_invoices', 'The rules that make invoices on a schedule: client, project, lines, total of one invoice, frequency, next date, status, the invoice made last, and whether the invoice is emailed (autoSend, to sendsTo) or left as a draft. mailConfigured false means nothing can be emailed.', {},
    () => wrap(async () => {
      const [res, rates] = await Promise.all([client.get<{ data: Rule[]; mailConfigured: boolean }>('/recurring-invoices'), taxRates()]);
      return { mailConfigured: res.mailConfigured, recurringInvoices: res.data.map((r) => view(r, rates)) };
    }));

  server.tool('create_recurring_invoice', 'Make an invoice for a client on a schedule. Each one is due by the client\'s payment terms and is left as a draft. With autoSend ordi emails it to the client\'s billing address on the day, with nobody checking it first.', {
    companyId: z.string(),
    projectId: z.string().optional(),
    items,
    taxRate: taxRate.optional(),
    frequency: z.enum(RECURRING_FREQUENCIES),
    nextIssueDate: date.describe('The first invoice date'),
    endDate: date.optional().describe('No invoices after this day'),
    currency: z.string().length(3),
    language: z.enum(['uk', 'en']).optional().describe('The language of the invoice and its email; en when left out'),
    autoSend: z.boolean().optional().describe('Email every invoice to the client; false when left out'),
  }, ({ items: lines, taxRate: rate, ...rest }) => wrap(async () => {
    const taxRateId = rate ? await resolveTaxRate(rate) : null;
    const { id } = await client.post<{ id: string }>('/recurring-invoices', { ...rest, itemsTemplate: lines.map((l) => ({ ...l, quantity: l.quantity ?? 1, taxRateId })) });
    return readBack(id, 'created');
  }));

  server.tool('update_recurring_invoice', 'Change, pause or resume a recurring invoice. Only what you pass changes; items replaces all lines. Resumed without a nextIssueDate, it goes on from today and the pause is not billed. Invoices already made stay as they are.', {
    recurringInvoiceId: z.string(),
    status: z.enum(['active', 'paused']).optional().describe('paused stops it, active resumes it'),
    projectId: z.string().nullable().optional().describe('null for no project'),
    items: items.optional(),
    taxRate: taxRate.nullable().optional().describe('The tax on every line: a tax rate\'s name, percent or id; null for no tax. Left out with new items, they keep the rate all lines had'),
    frequency: z.enum(RECURRING_FREQUENCIES).optional(),
    nextIssueDate: date.optional(),
    endDate: date.nullable().optional().describe('null for no end'),
    currency: z.string().length(3).optional(),
    language: z.enum(['uk', 'en']).optional(),
    autoSend: z.boolean().optional().describe('true: ordi emails every invoice to the client\'s billing address with nobody checking it first'),
    version: z.number().int().optional().describe('Leave out: ordi sets it when a change waits for approval'),
  }, (input) => wrap(async () => {
    const { recurringInvoiceId, items: lines, taxRate: rate, ...rest } = input;
    const current = await client.get<Rule>(apiPath`/recurring-invoices/${recurringInvoiceId}`);
    let itemsTemplate: RecurringLine[] | undefined;
    if (lines || rate !== undefined) {
      const changed = changedRecurringLines(current.itemsTemplate, { items: lines, taxRateId: rate ? await resolveTaxRate(rate) : rate as null | undefined });
      if (!changed) throw new Error('The lines had different tax rates. Pass taxRate for the new ones (null for no tax).');
      itemsTemplate = changed;
    }
    const sends = (input.autoSend ?? current.autoSend) && (input.status ?? current.status) === 'active';
    // Tied to the rule as it was read: what was judged harmless, or what the
    // person approves, must not land on a rule changed in between.
    const { version } = current;
    if (input.version !== undefined && input.version !== version) {
      throw new Error('[conflict] The recurring invoice changed since then. Read it again with list_recurring_invoices and decide on what it is now.');
    }
    if (confirm && sends) return proposeCall(confirm, { tool: 'update_recurring_invoice', arguments: { ...input, version }, target: recurringInvoiceId });
    await client.patch(apiPath`/recurring-invoices/${recurringInvoiceId}`, { ...rest, version, ...(itemsTemplate ? { itemsTemplate } : {}) });
    return readBack(recurringInvoiceId, 'updated');
  }));

  server.tool('delete_recurring_invoice', 'Delete a recurring invoice: no more invoices are made from it, and those already made stay. To stop it for a while, pause it with update_recurring_invoice.', { recurringInvoiceId: z.string() },
    ({ recurringInvoiceId }) => wrap(() => client.del(apiPath`/recurring-invoices/${recurringInvoiceId}`)));
}
