import { Hono } from 'hono';
import { z } from 'zod';
import {
  invoiceInputSchema, invoiceUpdateSchema, sendDocumentSchema, invoiceReminderSchema, paymentInputSchema, paymentUpdateSchema, creditNoteInputSchema,
  invoiceFromTimeSchema, invoiceFromTimePreviewSchema, quoteInputSchema, quoteUpdateSchema, quoteAcceptedSchema, recurringInvoiceInputSchema, recurringInvoiceUpdateSchema,
  recurringPaymentInputSchema, recurringPaymentUpdateSchema,
  expenseInputSchema, expenseCategoryInputSchema, expenseCategoryUpdateSchema, taxRateInputSchema, reminderRuleInputSchema, reminderRuleUpdateSchema,
  QUOTE_KINDS, changeTextInputSchema, emailTemplateInputSchema, numberSequenceInputSchema, profitabilityQuerySchema, moneyByMonthQuerySchema,
} from '@ordi/shared';
import type { AppEnv } from '../../context';
import { requireAuth, requireSession, currentActor } from '../../core/auth';
import { guard, guardAll, hasPerm } from '../../core/rbac';
import { err } from '../../lib/errors';
import { contentDisposition, idPage, pageById } from '../../lib/http';
import * as svc from './service';
import * as change from './change-draft';
import * as expenses from './expenses';
import { moneyByMonth } from './months';
import { reminderPreview, sendReminder } from './payment-reminder';
import { listReminders } from './reminder-letters';
import { previewTimeInvoice } from './time-invoice';
import * as quotes from './quotes';
import { profitability } from './profitability';
import * as recurring from './recurring-rules';
import * as reminders from './reminder-rules';
import { listNumberSequences, updateNumberSequence } from './numbering';
import { ledgerRoutes } from './ledger.routes';

/** Node Buffer → ArrayBuffer (a BodyInit Hono accepts) for PDF responses. */
function toArrayBuffer(b: Buffer): ArrayBuffer {
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
}

export function financeRoutes() {
  const app = new Hono<AppEnv>();
  app.use('*', requireAuth);

  // Double-entry ledger: /ledger/accounts, /ledger/transactions, /income
  app.route('/', ledgerRoutes());

  // ── Invoices ──
  app.get('/invoices', guard('finance.read'), async (c) => {
    const { limit, cursor } = idPage(c, 50, 200);
    const rows = await svc.listInvoices({
      status: c.req.query('status'), companyId: c.req.query('companyId'), projectId: c.req.query('projectId'),
      from: c.req.query('from'), to: c.req.query('to'), q: c.req.query('q'), cursor, limit,
    });
    return c.json(pageById(rows, limit));
  });

  app.post('/invoices', guard('finance.write'), async (c) => {
    const body = invoiceInputSchema.parse(await c.req.json());
    const id = body.quoteId
      ? await quotes.createInvoiceForQuote(currentActor(c), body.quoteId, body)
      : await svc.createInvoiceFor(currentActor(c), body);
    return c.json({ id }, 201);
  });

  app.post('/invoices/from-time', guard('finance.write'), async (c) => {
    const body = invoiceFromTimeSchema.parse(await c.req.json());
    return c.json(await svc.invoiceFromTime(currentActor(c), body), 201);
  });

  // What the same selection would make: the exact lines and total, before anything is created.
  app.get('/invoices/from-time/preview', guard('finance.read'), async (c) => {
    const sel = invoiceFromTimePreviewSchema.parse(c.req.query());
    const actor = currentActor(c);
    // Who worked how long is for those who read everyone's time, or who bill it.
    if (sel.grouping === 'user' && !hasPerm(actor, 'time.read_all') && !hasPerm(actor, 'finance.write')) throw err.forbidden('Missing permission time.read_all', 'time.read_all');
    return c.json(await previewTimeInvoice(actor, sel));
  });

  app.get('/invoices/:id', guard('finance.read'), async (c) => {
    const id = c.req.param('id');
    // Every payment reminder the client was sent, by a rule or by a person.
    return c.json({ ...(await svc.getInvoiceFor(currentActor(c), id)), reminders: (await listReminders(id)).map(({ id: letterId, at, to, byHand }) => ({ id: letterId, at, to, byHand })) });
  });

  app.patch('/invoices/:id', guard('finance.write'), async (c) => {
    const body = invoiceUpdateSchema.parse(await c.req.json());
    return c.json(await svc.updateInvoice(currentActor(c), c.req.param('id'), body));
  });

  // What the Send dialog confirms: mail configured?, from, to, subject, body.
  app.get('/invoices/:id/send-preview', guard('finance.send'), async (c) =>
    c.json(await svc.invoiceSendPreview(c.req.param('id'))));

  app.post('/invoices/:id/send', guard('finance.send'), async (c) => {
    const body = sendDocumentSchema.parse(await c.req.json().catch(() => ({})));
    return c.json(await svc.sendInvoice(currentActor(c), c.req.param('id'), body));
  });

  // The reminder ordi would write about an overdue invoice, to whom, and why it cannot go out when it cannot.
  app.get('/invoices/:id/reminder-preview', guardAll('finance.read', 'finance.send'), async (c) =>
    c.json(await reminderPreview(c.req.param('id'))));

  app.post('/invoices/:id/remind', guardAll('finance.read', 'finance.send'), async (c) => {
    const body = invoiceReminderSchema.parse(await c.req.json().catch(() => { throw err.validation('The body is not JSON'); }));
    return c.json(await sendReminder(currentActor(c), c.req.param('id'), body));
  });

  // Sent some other way (a messenger, paper, no mail server): issued without an email.
  app.post('/invoices/:id/mark-sent', guard('finance.send'), async (c) =>
    c.json(await svc.markInvoiceSent(currentActor(c), c.req.param('id'))));

  app.post('/invoices/:id/cancel', guard('finance.write'), async (c) =>
    c.json(await svc.cancelInvoice(currentActor(c), c.req.param('id'))));

  app.post('/invoices/:id/duplicate', guard('finance.write'), async (c) => {
    const id = await svc.duplicateInvoice(currentActor(c), c.req.param('id'));
    return c.json({ id }, 201);
  });

  app.get('/invoices/:id/pdf', guard('finance.read'), async (c) => {
    const { buffer, number } = await svc.getInvoicePdfBuffer(c.req.param('id'));
    c.header('Content-Type', 'application/pdf');
    c.header('Content-Disposition', contentDisposition('inline', `${number}.pdf`));
    return c.body(toArrayBuffer(buffer));
  });

  app.delete('/invoices/:id', guard('finance.delete'), async (c) => {
    await svc.softDeleteInvoice(currentActor(c), c.req.param('id'));
    return c.json({ ok: true });
  });

  // ── Payments ──
  app.get('/invoices/:id/payments', guard('finance.read'), async (c) =>
    c.json({ data: await svc.listPayments(c.req.param('id')) }));

  app.post('/invoices/:id/payments', guard('finance.payments'), async (c) => {
    const body = paymentInputSchema.parse(await c.req.json());
    const id = await svc.recordPayment(currentActor(c), c.req.param('id'), body);
    return c.json({ id }, 201);
  });

  app.patch('/payments/:id', guard('finance.payments'), async (c) => {
    const body = paymentUpdateSchema.parse(await c.req.json());
    return c.json(await svc.updatePayment(currentActor(c), c.req.param('id'), body));
  });

  app.delete('/payments/:id', guard('finance.payments'), async (c) => {
    await svc.deletePayment(currentActor(c), c.req.param('id'));
    return c.json({ ok: true });
  });

  // ── Credit notes ──
  app.get('/invoices/:id/credit-notes', guard('finance.read'), async (c) =>
    c.json({ data: await svc.listCreditNotes(c.req.param('id')) }));

  app.post('/invoices/:id/credit-notes', guard('finance.payments'), async (c) => {
    const body = creditNoteInputSchema.parse(await c.req.json());
    const id = await svc.createCreditNote(currentActor(c), c.req.param('id'), body);
    return c.json({ id }, 201);
  });

  app.delete('/credit-notes/:id', guard('finance.payments'), async (c) => {
    await svc.deleteCreditNote(currentActor(c), c.req.param('id'));
    return c.json({ ok: true });
  });

  // ── Quotes ──
  app.get('/quotes', guard('finance.read'), async (c) => {
    const { limit, cursor } = idPage(c, 50, 200);
    const kind = z.enum([...QUOTE_KINDS, 'all']).default('quote').parse(c.req.query('kind'));
    const rows = await quotes.listQuotes({
      kind, status: c.req.query('status'), companyId: c.req.query('companyId'), projectId: c.req.query('projectId'), dealId: c.req.query('dealId'), q: c.req.query('q'), cursor, limit,
    });
    return c.json(pageById(rows, limit));
  });

  app.post('/quotes', guard('finance.write'), async (c) => {
    const body = quoteInputSchema.parse(await c.req.json());
    const id = await quotes.createQuote(currentActor(c), body);
    return c.json({ id }, 201);
  });

  // ── Preparing a change order (plan 2026-12-24-005, U4) ──
  app.get('/quotes/change-draft', guardAll('finance.read', 'finance.write'), async (c) => {
    const { projectId, requestId } = z.object({ projectId: z.string().min(1), requestId: z.string().min(1).optional() }).parse(c.req.query());
    return c.json(await change.changeDraft(currentActor(c), projectId, requestId));
  });
  // The text by the person's assistant: a turn that has no tools and saves nothing.
  app.post('/quotes/change-texts', guardAll('finance.write', 'assistant.use'), requireSession, async (c) =>
    c.json(await change.writeChangeText(currentActor(c), changeTextInputSchema.parse(await c.req.json())), 201));
  app.get('/quotes/change-texts/:id', guard('assistant.use'), requireSession, async (c) => c.json(await change.changeText(currentActor(c), c.req.param('id'))));
  app.post('/quotes/change-texts/:id/stop', guard('assistant.use'), requireSession, async (c) => c.json(await change.stopChangeText(currentActor(c), c.req.param('id'))));

  app.get('/quotes/:id', guard('finance.read'), async (c) => c.json(await quotes.getQuoteFor(currentActor(c), c.req.param('id'))));

  app.patch('/quotes/:id', guard('finance.write'), async (c) => {
    const body = quoteUpdateSchema.parse(await c.req.json());
    return c.json(await quotes.updateQuote(currentActor(c), c.req.param('id'), body));
  });

  // What the Send dialog confirms, as for an invoice.
  app.get('/quotes/:id/send-preview', guard('finance.send'), async (c) =>
    c.json(await quotes.quoteSendPreview(c.req.param('id'))));

  app.post('/quotes/:id/send', guard('finance.send'), async (c) => {
    const body = sendDocumentSchema.parse(await c.req.json().catch(() => ({})));
    return c.json(await quotes.sendQuote(currentActor(c), c.req.param('id'), body));
  });

  app.post('/quotes/:id/mark-sent', guard('finance.send'), async (c) =>
    c.json(await quotes.markQuoteSent(currentActor(c), c.req.param('id'))));

  app.post('/quotes/:id/mark-accepted', guard('finance.write'), async (c) => {
    const { note } = quoteAcceptedSchema.parse(await c.req.json().catch(() => ({})));
    return c.json(await quotes.markQuoteAccepted(currentActor(c), c.req.param('id'), note));
  });

  app.post('/quotes/:id/convert', guard('finance.write'), async (c) => {
    const id = await quotes.convertQuote(currentActor(c), c.req.param('id'));
    return c.json({ id }, 201);
  });

  app.get('/quotes/:id/pdf', guard('finance.read'), async (c) => {
    const { buffer, number } = await quotes.getQuotePdfBuffer(c.req.param('id'));
    c.header('Content-Type', 'application/pdf');
    c.header('Content-Disposition', contentDisposition('inline', `${number}.pdf`));
    return c.body(toArrayBuffer(buffer));
  });

  app.delete('/quotes/:id', guard('finance.delete'), async (c) => {
    await quotes.softDeleteQuote(currentActor(c), c.req.param('id'));
    return c.json({ ok: true });
  });

  // ── Recurring invoices ──
  app.get('/recurring-invoices', guard('finance.read'), async (c) =>
    c.json(await recurring.listRecurring(currentActor(c))));

  app.get('/recurring-invoices/:id', guard('finance.read'), async (c) =>
    c.json(await recurring.getRecurring(currentActor(c), c.req.param('id'))));

  app.post('/recurring-invoices', guard('finance.write'), async (c) => {
    const body = recurringInvoiceInputSchema.parse(await c.req.json());
    const id = await recurring.createRecurring(currentActor(c), body);
    return c.json({ id }, 201);
  });

  app.patch('/recurring-invoices/:id', guard('finance.write'), async (c) => {
    const body = recurringInvoiceUpdateSchema.parse(await c.req.json());
    return c.json(await recurring.updateRecurring(currentActor(c), c.req.param('id'), body));
  });

  app.delete('/recurring-invoices/:id', guard('finance.write'), async (c) => {
    await recurring.deleteRecurring(currentActor(c), c.req.param('id'));
    return c.json({ ok: true });
  });

  // ── Recurring payments / subscriptions ──
  app.get('/recurring-payments/summary', guard('finance.read'), async (c) =>
    c.json(await svc.recurringPaymentsSummary()));

  app.get('/recurring-payments', guard('finance.read'), async (c) =>
    c.json({ data: await svc.listRecurringPayments({ active: c.req.query('active') }) }));

  app.post('/recurring-payments', guard('finance.write'), async (c) => {
    const body = recurringPaymentInputSchema.parse(await c.req.json());
    const id = await svc.createRecurringPayment(currentActor(c), body);
    return c.json({ id }, 201);
  });

  app.patch('/recurring-payments/:id', guard('finance.write'), async (c) => {
    const body = recurringPaymentUpdateSchema.parse(await c.req.json());
    return c.json(await svc.updateRecurringPayment(currentActor(c), c.req.param('id'), body));
  });

  app.delete('/recurring-payments/:id', guard('finance.write'), async (c) => {
    await svc.deleteRecurringPayment(currentActor(c), c.req.param('id'));
    return c.json({ ok: true });
  });

  // ── Expenses ──
  app.get('/expenses', guard('finance.read'), async (c) => {
    const actor = currentActor(c);
    const filters = {
      projectId: c.req.query('projectId'), companyId: c.req.query('companyId'), categoryId: c.req.query('categoryId'),
      from: c.req.query('from'), to: c.req.query('to'),
    };
    if (actor.restriction) return c.json(await expenses.listExpensesWithoutPayroll(actor, filters));
    return c.json({ data: await expenses.listExpenses(actor, filters) });
  });

  app.post('/expenses', guard('finance.write'), async (c) => {
    const body = expenseInputSchema.parse(await c.req.json());
    const id = await expenses.createExpense(currentActor(c), body);
    return c.json({ id }, 201);
  });

  app.patch('/expenses/:id', guard('finance.write'), async (c) => {
    const body = expenseInputSchema.partial().parse(await c.req.json());
    return c.json(await expenses.updateExpense(currentActor(c), c.req.param('id'), body));
  });

  app.delete('/expenses/:id', guard('finance.write'), async (c) => {
    await expenses.deleteExpense(currentActor(c), c.req.param('id'));
    return c.json({ ok: true });
  });

  // ── Expense categories ──
  app.get('/expense-categories', guard('finance.read'), async (c) =>
    c.json({ data: await expenses.listExpenseCategories() }));

  app.post('/expense-categories', guard('finance.settings'), async (c) => {
    const body = expenseCategoryInputSchema.parse(await c.req.json());
    const id = await expenses.createExpenseCategory(body);
    return c.json({ id }, 201);
  });

  app.patch('/expense-categories/:id', guard('finance.settings'), async (c) => {
    const body = expenseCategoryUpdateSchema.parse(await c.req.json());
    return c.json(await expenses.updateExpenseCategory(c.req.param('id'), body));
  });

  app.delete('/expense-categories/:id', guard('finance.settings'), async (c) => {
    await expenses.deleteExpenseCategory(c.req.param('id'));
    return c.json({ ok: true });
  });

  // ── Settings: tax rates ── (read allowed for finance.read so document creators see the picker)
  app.get('/tax-rates', guard('finance.read'), async (c) => c.json({ data: await svc.listTaxRates() }));

  app.post('/tax-rates', guard('finance.settings'), async (c) => {
    const body = taxRateInputSchema.parse(await c.req.json());
    const id = await svc.createTaxRate(body);
    return c.json({ id }, 201);
  });

  app.patch('/tax-rates/:id', guard('finance.settings'), async (c) => {
    const body = taxRateInputSchema.partial().parse(await c.req.json());
    await svc.updateTaxRate(c.req.param('id'), body);
    return c.json({ ok: true });
  });

  app.delete('/tax-rates/:id', guard('finance.settings'), async (c) => {
    await recurring.assertTaxRateUnused(c.req.param('id'));
    await svc.deleteTaxRate(c.req.param('id'));
    return c.json({ ok: true });
  });

  // ── Settings: reminder rules ──
  app.get('/reminder-rules', guard('finance.settings'), async (c) => c.json(await reminders.listReminderRules()));

  app.get('/reminder-rules/preview', guard('finance.settings'), async (c) => c.json(await reminders.reminderPreview()));

  app.post('/reminder-rules', guard('finance.settings'), async (c) => {
    const body = reminderRuleInputSchema.parse(await c.req.json());
    const id = await reminders.createReminderRule(body);
    return c.json({ id }, 201);
  });

  app.patch('/reminder-rules/:id', guard('finance.settings'), async (c) => {
    const body = reminderRuleUpdateSchema.parse(await c.req.json());
    await reminders.updateReminderRule(c.req.param('id'), body);
    return c.json({ ok: true });
  });

  app.delete('/reminder-rules/:id', guard('finance.settings'), async (c) => {
    await reminders.deleteReminderRule(c.req.param('id'));
    return c.json({ ok: true });
  });

  // ── Settings: email templates ──
  app.get('/email-templates', guard('finance.settings'), async (c) => c.json({ data: await svc.listEmailTemplates() }));

  app.post('/email-templates', guard('finance.settings'), async (c) => {
    const body = emailTemplateInputSchema.parse(await c.req.json());
    const id = await svc.createEmailTemplate(body);
    return c.json({ id }, 201);
  });

  app.patch('/email-templates/:id', guard('finance.settings'), async (c) => {
    const body = emailTemplateInputSchema.partial().parse(await c.req.json());
    await svc.updateEmailTemplate(c.req.param('id'), body);
    return c.json({ ok: true });
  });

  app.delete('/email-templates/:id', guard('finance.settings'), async (c) => {
    await svc.deleteEmailTemplate(c.req.param('id'));
    return c.json({ ok: true });
  });

  // ── Settings: number sequences ──
  app.get('/number-sequences', guard('finance.settings'), async (c) => c.json({ data: await listNumberSequences() }));

  app.patch('/number-sequences', guard('finance.settings'), async (c) => {
    const body = numberSequenceInputSchema.parse(await c.req.json());
    return c.json({ data: await updateNumberSequence(body) });
  });

  // ── Finance dashboard ──
  app.get('/finance/dashboard', guard('finance.read'), async (c) =>
    c.json(await svc.financeDashboard({ from: c.req.query('from'), to: c.req.query('to') })));

  app.get('/finance/months', guard('finance.read'), async (c) =>
    c.json(await moneyByMonth(currentActor(c), moneyByMonthQuerySchema.parse({ from: c.req.query('from'), to: c.req.query('to') }))));

  // ── Profitability (cost visibility) ──
  app.get('/finance/profitability', guard('finance.read_costs'), async (c) => {
    const q = profitabilityQuerySchema.parse({
      scope: c.req.query('scope'), from: c.req.query('from'), to: c.req.query('to'),
      projectId: c.req.query('projectId'), companyId: c.req.query('companyId'),
    });
    return c.json(await profitability(q));
  });

  return app;
}
