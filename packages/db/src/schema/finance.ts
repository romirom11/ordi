import { sql } from 'drizzle-orm';
import { pgTable, text, boolean, check, integer, numeric, timestamp, jsonb, index, uniqueIndex, primaryKey } from 'drizzle-orm/pg-core';
import { pk, timestamps, createdBy, version, deletedAt, customFields, money, position } from './_shared';
import { users } from './core';
import { companies, deals } from './crm';
import { projects, tasks } from './projects';
import { accounts } from './ledger';

export const numberSequences = pgTable('number_sequences', {
  id: pk(),
  docType: text('doc_type').notNull(),
  periodKey: text('period_key').notNull(),
  lastValue: integer('last_value').notNull().default(0),
  pattern: text('pattern').notNull().default('INV-{YYYY}-{seq:4}'),
  resetPeriod: text('reset_period').notNull().default('year'),
}, (t) => ({
  docPeriodIdx: uniqueIndex('number_sequences_doc_period_idx').on(t.docType, t.periodKey),
}));

export const taxRates = pgTable('tax_rates', {
  id: pk(),
  name: text('name').notNull(),
  ratePercent: numeric('rate_percent', { precision: 6, scale: 3 }).notNull().default('0'),
  ...timestamps,
});

export const quotes = pgTable('quotes', {
  id: pk(),
  companyId: text('company_id').notNull().references(() => companies.id),
  projectId: text('project_id').references(() => projects.id),
  /** The deal it was offered for. */
  dealId: text('deal_id').references(() => deals.id, { onDelete: 'set null' }),
  number: text('number').notNull().unique(),
  status: text('status').notNull().default('draft'),
  currency: text('currency').notNull().default('USD'),
  issueDate: text('issue_date').notNull(),
  validUntil: text('valid_until'),
  language: text('language').notNull().default('en'),
  discountType: text('discount_type').notNull().default('none'),
  discountValue: money('discount_value').notNull().default('0'),
  subtotal: money('subtotal').notNull().default('0'),
  taxTotal: money('tax_total').notNull().default('0'),
  total: money('total').notNull().default('0'),
  notes: text('notes').notNull().default(''),
  terms: text('terms').notNull().default(''),
  publicToken: text('public_token').notNull().unique(),
  acceptedAt: timestamp('accepted_at', { withTimezone: true }),
  /** The version of the text the client accepted on the public page; null when a teammate recorded it. */
  acceptedVersion: integer('accepted_version'),
  /** The address whose emailed code confirmed it; null when there was no mail server to send one. */
  acceptedEmail: text('accepted_email'),
  declineComment: text('decline_comment'),
  convertedInvoiceId: text('converted_invoice_id'),
  /**
   * quote | change_order. A change order is a quote for an extra to a running
   * project; the columns below are its own and null on any other quote.
   */
  kind: text('kind').notNull().default('quote'),
  /** The work it adds. It raises the project's hours budget once accepted. */
  hours: numeric('hours', { precision: 10, scale: 2 }),
  /** Whether the client reads the hours: the page, the PDF. */
  showHours: boolean('show_hours').notNull().default(false),
  /** Calendar days the project's end moves by. */
  deadlineDays: integer('deadline_days'),
  /** The project's end it was accepted with; while it waits, the end is worked out from the project's. */
  newEndDate: text('new_end_date'),
  /** What becomes tasks of the project. The client never sees it. */
  tasks: jsonb('tasks').$type<{ title: string; hours: number | null }[]>(),
  /** The client's request it answers, internal. No FK: scopes.ts already points here. */
  requestId: text('request_id'),
  /** When its tasks and the new end reached the project; null while they have not. */
  appliedAt: timestamp('applied_at', { withTimezone: true }),
  /** The project's end before and after it was applied. */
  movedEnd: jsonb('moved_end').$type<{ from: string; to: string }>(),
  customFields: customFields(),
  createdBy: createdBy(),
  ...timestamps,
  version: version(),
  deletedAt: deletedAt(),
}, (t) => ({
  companyIdx: index('quotes_company_idx').on(t.companyId),
  statusIdx: index('quotes_status_idx').on(t.status),
  dealIdx: index('quotes_deal_idx').on(t.dealId),
  changeIdx: index('quotes_change_order_idx').on(t.projectId).where(sql`kind = 'change_order'`),
  requestIdx: index('quotes_request_idx').on(t.requestId).where(sql`request_id is not null`),
  kindCheck: check('quotes_kind_check', sql`${t.kind} in ('quote', 'change_order')`),
  changeCheck: check('quotes_change_order_check', sql`${t.kind} = 'quote' or ${t.projectId} is not null`),
}));

/** The tasks an accepted change order brought to its project. Not a column on the task: task rows go whole to the project's guests. */
export const changeOrderTasks = pgTable('change_order_tasks', {
  taskId: text('task_id').primaryKey().references(() => tasks.id, { onDelete: 'cascade' }),
  quoteId: text('quote_id').notNull().references(() => quotes.id, { onDelete: 'cascade' }),
}, (t) => ({
  quoteIdx: index('change_order_tasks_quote_idx').on(t.quoteId),
}));

/**
 * What a project may cost: money in one currency, hours, or both, for the
 * whole of it or for each month. A record of its own, not columns on the
 * project: every read of a project is open to people who may not see money.
 */
export const projectBudgets = pgTable('project_budgets', {
  projectId: text('project_id').primaryKey().references(() => projects.id, { onDelete: 'cascade' }),
  period: text('period').notNull().default('total'), // total | month
  amount: money('amount'),
  currency: text('currency'),
  hours: numeric('hours', { precision: 10, scale: 2 }),
  /** Set when the hours are for another period than the money. Who may not see the money can then change their period and never touch it. */
  hoursPeriod: text('hours_period'),
  createdBy: createdBy(),
  ...timestamps,
  version: version(),
}, (t) => ({
  periodCheck: check('project_budgets_period_check', sql`${t.period} in ('total', 'month')`),
  hoursPeriodCheck: check('project_budgets_hours_period_check', sql`${t.hoursPeriod} in ('total', 'month')`),
  someCheck: check('project_budgets_some_check', sql`${t.amount} is not null or ${t.hours} is not null`),
  currencyCheck: check('project_budgets_currency_check', sql`(${t.amount} is null) = (${t.currency} is null)`),
  positiveCheck: check('project_budgets_positive_check', sql`coalesce(${t.amount}, 1) > 0 and coalesce(${t.hours}, 1) > 0`),
}));

export const quoteItems = pgTable('quote_items', {
  id: pk(),
  quoteId: text('quote_id').notNull().references(() => quotes.id, { onDelete: 'cascade' }),
  description: text('description').notNull(),
  quantity: numeric('quantity').notNull().default('1'),
  unitPrice: money('unit_price').notNull().default('0'),
  taxRateId: text('tax_rate_id').references(() => taxRates.id),
  amount: money('amount').notNull().default('0'),
  position: position(),
});

/**
 * The codes emailed to a client who accepts a quote online (PRD §11.2). Rows
 * outlive the code: the limits on how many are sent are counted on them.
 */
export const decisionCodes = pgTable('decision_codes', {
  id: pk(),
  quoteId: text('quote_id').notNull().references(() => quotes.id, { onDelete: 'cascade' }),
  /** The version the client was reading: the code accepts that text and no other. */
  quoteVersion: integer('quote_version').notNull(),
  email: text('email').notNull(),
  /** An HMAC; the code itself is only in the email. */
  codeHash: text('code_hash').notNull(),
  /** An HMAC of the asker's IP, as on intake requests. */
  requesterKey: text('requester_key').notNull(),
  tries: integer('tries').notNull().default(0),
  /** What became of its email: sending, sent or failed. The team reads it when the client is stuck. */
  state: text('state').notNull().default('sending'),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  usedAt: timestamp('used_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  quoteIdx: index('decision_codes_quote_idx').on(t.quoteId),
  createdIdx: index('decision_codes_created_idx').on(t.createdAt),
}));

export const invoices = pgTable('invoices', {
  id: pk(),
  companyId: text('company_id').notNull().references(() => companies.id),
  projectId: text('project_id').references(() => projects.id),
  quoteId: text('quote_id').references(() => quotes.id),
  number: text('number').notNull().unique(),
  status: text('status').notNull().default('draft'),
  currency: text('currency').notNull().default('USD'),
  issueDate: text('issue_date').notNull(),
  /** Optional: an invoice without a payment deadline is never overdue and prints no due date. */
  dueDate: text('due_date'),
  language: text('language').notNull().default('en'),
  discountType: text('discount_type').notNull().default('none'),
  discountValue: money('discount_value').notNull().default('0'),
  discountBeforeTax: boolean('discount_before_tax').notNull().default(true),
  subtotal: money('subtotal').notNull().default('0'),
  taxTotal: money('tax_total').notNull().default('0'),
  total: money('total').notNull().default('0'),
  amountPaid: money('amount_paid').notNull().default('0'),
  notes: text('notes').notNull().default(''),
  terms: text('terms').notNull().default(''),
  /** The payment account (an id in Settings → Invoices); null → the first account in the currency paid in. */
  paymentAccountId: text('payment_account_id'),
  /** The account's details as they were when the invoice was sent; null while a draft reads them live. */
  paymentDetails: text('payment_details'),
  /** Set when the client pays the equivalent in another currency, at exchange_rate units of it per unit of `currency`. */
  paymentCurrency: text('payment_currency'),
  exchangeRate: numeric('exchange_rate'),
  publicToken: text('public_token').notNull().unique(),
  sentAt: timestamp('sent_at', { withTimezone: true }),
  viewedAt: timestamp('viewed_at', { withTimezone: true }),
  remindersPaused: boolean('reminders_paused').notNull().default(false),
  /** The income account it posts to when issued; null → the system one, code 4000. */
  incomeAccountId: text('income_account_id').references(() => accounts.id, { onDelete: 'set null' }),
  /**
   * When invoice.overdue was published for the overdue spell the invoice is
   * in, or null (plan 2026-11-28-001, U7). Set by the daily overdue sweep,
   * which publishes once per spell; cleared when the invoice stops being
   * overdue, its due date changes or a payment is recorded on it – the next
   * spell is news again.
   */
  overdueAnnouncedAt: timestamp('overdue_announced_at', { withTimezone: true }),
  source: text('source').notNull().default('manual'), // manual | time | quote | recurring
  customFields: customFields(),
  createdBy: createdBy(),
  ...timestamps,
  version: version(),
  deletedAt: deletedAt(),
}, (t) => ({
  companyIdx: index('invoices_company_idx').on(t.companyId),
  statusIdx: index('invoices_status_idx').on(t.status),
  dueIdx: index('invoices_due_idx').on(t.dueDate),
}));

/**
 * The projects an invoice's time was billed from, recorded when it is made. An
 * invoice from time across several projects is filed under none, and its time
 * entries can let go of it (cancelling unlinks them, editing the lines
 * replaces them): this is what still tells whose work it bills – which decides,
 * for one, whether its payment may be announced in the shared Slack channel.
 * Kept out of the invoice row so no invoice read hands out the ids of projects
 * the reader cannot open. No FK on the project: a record outlives it.
 */
export const invoiceSourceProjects = pgTable('invoice_source_projects', {
  invoiceId: text('invoice_id').notNull().references(() => invoices.id, { onDelete: 'cascade' }),
  projectId: text('project_id').notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.invoiceId, t.projectId] }),
}));

export const invoiceItems = pgTable('invoice_items', {
  id: pk(),
  invoiceId: text('invoice_id').notNull().references(() => invoices.id, { onDelete: 'cascade' }),
  description: text('description').notNull(),
  quantity: numeric('quantity').notNull().default('1'),
  unitPrice: money('unit_price').notNull().default('0'),
  taxRateId: text('tax_rate_id').references(() => taxRates.id),
  amount: money('amount').notNull().default('0'),
  position: position(),
  source: text('source').notNull().default('manual'), // manual | time | quote
});

export const payments = pgTable('payments', {
  id: pk(),
  invoiceId: text('invoice_id').notNull().references(() => invoices.id, { onDelete: 'cascade' }),
  /** What it settles, in the invoice's currency. */
  amount: money('amount').notNull(),
  currency: text('currency').notNull().default('USD'),
  /** What reached the bank when the client paid in another currency; null when it is `amount` itself. */
  receivedAmount: money('received_amount'),
  receivedCurrency: text('received_currency'),
  date: text('date').notNull(),
  method: text('method').notNull().default('bank'),
  reference: text('reference').notNull().default(''),
  notes: text('notes').notNull().default(''),
  createdBy: createdBy(),
  ...timestamps,
});

export const creditNotes = pgTable('credit_notes', {
  id: pk(),
  invoiceId: text('invoice_id').notNull().references(() => invoices.id, { onDelete: 'cascade' }),
  amount: money('amount').notNull(),
  reason: text('reason').notNull(),
  date: text('date').notNull(),
  createdBy: createdBy(),
  ...timestamps,
});

export const recurringInvoices = pgTable('recurring_invoices', {
  id: pk(),
  companyId: text('company_id').notNull().references(() => companies.id, { onDelete: 'cascade' }),
  projectId: text('project_id').references(() => projects.id),
  frequency: text('frequency').notNull(),
  nextIssueDate: text('next_issue_date').notNull(),
  itemsTemplate: jsonb('items_template').notNull().default([]),
  autoSend: boolean('auto_send').notNull().default(false),
  currency: text('currency').notNull().default('USD'),
  /** The language its invoices are written and emailed in. */
  language: text('language').notNull().default('en'),
  /** The invoice being emailed right now: set with the invoice, cleared once it went out or was given up on, so a restart in between is noticed. */
  sendingInvoiceId: text('sending_invoice_id'),
  /** The invoice it made last. */
  lastInvoiceId: text('last_invoice_id').references(() => invoices.id, { onDelete: 'set null' }),
  endDate: text('end_date'),
  status: text('status').notNull().default('active'),
  ...timestamps,
  version: version(),
});

export const expenseCategories = pgTable('expense_categories', {
  id: pk(),
  name: text('name').notNull(),
  // Ledger mapping: expenses in this category post to this expense account
  // (falls back to the system "Other expenses" account when unset).
  accountId: text('account_id').references(() => accounts.id),
  ...timestamps,
});

export const expenses = pgTable('expenses', {
  id: pk(),
  companyId: text('company_id').references(() => companies.id),
  projectId: text('project_id').references(() => projects.id),
  categoryId: text('category_id').references(() => expenseCategories.id),
  amount: money('amount').notNull(),
  currency: text('currency').notNull().default('USD'),
  date: text('date').notNull(),
  description: text('description').notNull().default(''),
  attachmentId: text('attachment_id'),
  billable: boolean('billable').notNull().default(false),
  markup: numeric('markup').notNull().default('0'),
  createdBy: createdBy(),
  ...timestamps,
  deletedAt: deletedAt(),
}, (t) => ({
  projectIdx: index('expenses_project_idx').on(t.projectId),
}));

/**
 * Recurring payments / subscriptions (vendor bills the workspace pays regularly).
 * A daily job advances next_date by `interval` and optionally materialises an
 * expense row. Amount stored as string (numeric). Soft-deleted + optimistic version.
 */
export const recurringPayments = pgTable('recurring_payments', {
  id: pk(),
  name: text('name').notNull(),
  vendor: text('vendor'),
  companyId: text('company_id').references(() => companies.id),
  amount: money('amount').notNull(),
  currency: text('currency').notNull().default('USD'),
  interval: text('interval').notNull(), // weekly | monthly | quarterly | yearly
  nextDate: text('next_date').notNull(),
  category: text('category'),
  notes: text('notes'),
  isActive: boolean('is_active').notNull().default(true),
  autoCreateExpense: boolean('auto_create_expense').notNull().default(false),
  lastCreatedAt: timestamp('last_created_at', { withTimezone: true }),
  createdBy: createdBy(),
  ...timestamps,
  version: version(),
  deletedAt: deletedAt(),
}, (t) => ({
  activeIdx: index('recurring_payments_active_idx').on(t.isActive),
  nextDateIdx: index('recurring_payments_next_date_idx').on(t.nextDate),
}));

export const reminderRules = pgTable('reminder_rules', {
  id: pk(),
  offsetDays: integer('offset_days').notNull(),
  templateId: text('template_id'),
  active: boolean('active').notNull().default(true),
  ...timestamps,
});

export const emailTemplates = pgTable('email_templates', {
  id: pk(),
  type: text('type').notNull(),
  subject: text('subject').notNull(),
  body: text('body').notNull(),
  ...timestamps,
});

export const reminderLog = pgTable('reminder_log', {
  id: pk(),
  invoiceId: text('invoice_id').notNull().references(() => invoices.id, { onDelete: 'cascade' }),
  ruleId: text('rule_id').notNull(),
  sentAt: timestamp('sent_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  dedupeIdx: uniqueIndex('reminder_log_dedupe_idx').on(t.invoiceId, t.ruleId),
}));
