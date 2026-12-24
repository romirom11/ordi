/** A payment reminder a person or their agent sends: what it would say, and the send. Same endpoints and permissions as the invoice page. */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { OrdiClient } from './client';
import { wrap } from './format';
import { apiPath } from './paths';

export function registerInvoiceReminderTools(server: McpServer, client: OrdiClient): void {
  server.tool('preview_invoice_reminder', 'The payment reminder send_invoice_reminder would send about an overdue invoice, without sending it: the address, the subject and text in the invoice\'s language, what is still owed, when the last reminder went out, and whether one can go out now. `rev` stands for this letter: send_invoice_reminder needs it.',
    { invoiceId: z.string() }, ({ invoiceId }) => wrap(() => client.get(apiPath`/invoices/${invoiceId}/reminder-preview`)));

  server.tool('send_invoice_reminder', 'Email the client a reminder that an overdue invoice is unpaid, to the company\'s billing address, with what is still owed and a link to the invoice. The email cannot be recalled, so confirm with the person first. Read preview_invoice_reminder right before: it gives rev, expectedTo and expectedOwed. '
    + 'Refused when the letter is no longer the previewed one, when the invoice is not overdue or is paid, and within 3 days of the last reminder.', {
    invoiceId: z.string(),
    rev: z.string().describe('rev from preview_invoice_reminder'),
    expectedTo: z.string().describe('The address (to) from preview_invoice_reminder. The person approving the call sees it'),
    expectedOwed: z.number().describe('The amount (owed) from preview_invoice_reminder. The person approving the call sees it'),
    subject: z.string().optional().describe('Left out: ordi\'s own'),
    body: z.string().optional().describe('Plain text in the invoice\'s language. The request that follows the amount owed and stands above the link. Left out: ordi\'s own'),
  }, ({ invoiceId, ...letter }) => wrap(() => client.post(apiPath`/invoices/${invoiceId}/remind`, letter)));
}
