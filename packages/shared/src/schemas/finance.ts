import { z } from 'zod';
import { idSchema, customFieldsSchema } from './common';
import { dateOnlySchema } from './crm';
import { scopeInputSchema } from './scope';
import { numberPatternProblem, type NumberPatternProblem } from '../calc/numbering';
import { PAYMENT_METHODS, RECURRING_FREQUENCIES, DISCOUNT_TYPES, DOC_LANGUAGES } from '../constants';

export const lineItemInputSchema = z.object({
  /** On an edit: the line this replaces, so the hours billed on it stay with it. */
  id: idSchema.optional(),
  description: z.string().min(1),
  quantity: z.number().min(0).default(1),
  unitPrice: z.number().default(0),
  taxRateId: idSchema.nullable().optional(),
  /** Left out: the line's place in the list. */
  position: z.number().optional(),
});

export const quoteInputSchema = z.object({
  companyId: idSchema,
  projectId: idSchema.nullable().optional(),
  /** The deal it is offered for: one of the same client. */
  dealId: idSchema.nullable().optional(),
  currency: z.string().length(3).default('USD'),
  issueDate: z.string(),
  validUntil: z.string().nullable().optional(),
  language: z.enum(DOC_LANGUAGES).default('en'),
  discountType: z.enum(DISCOUNT_TYPES).default('none'),
  discountValue: z.number().min(0).default(0),
  /** Omitted → the workspace's default notes/terms (Settings → Invoices). */
  notes: z.string().optional(),
  terms: z.string().optional(),
  items: z.array(lineItemInputSchema).default([]),
  /** What the client gets and does not get. null: the quote says nothing of it. */
  scope: scopeInputSchema.nullable().optional(),
  customFields: customFieldsSchema.optional(),
});
export const quoteUpdateSchema = quoteInputSchema.partial().extend({ version: z.number().int().optional() });

export const invoiceInputSchema = z.object({
  companyId: idSchema,
  projectId: idSchema.nullable().optional(),
  quoteId: idSchema.nullable().optional(),
  currency: z.string().length(3).default('USD'),
  issueDate: z.string(),
  /** Optional: without a deadline the invoice is never overdue and prints no due date. */
  dueDate: z.string().nullable().optional(),
  language: z.enum(DOC_LANGUAGES).default('en'),
  discountType: z.enum(DISCOUNT_TYPES).default('none'),
  discountValue: z.number().min(0).default(0),
  discountBeforeTax: z.boolean().default(true),
  /** Omitted → the workspace's default notes/terms (Settings → Invoices). */
  notes: z.string().optional(),
  terms: z.string().optional(),
  /** The account it is paid to (Settings → Invoices); null → the first account in the currency paid in. */
  paymentAccountId: z.string().min(1).max(40).nullable().optional(),
  /**
   * Set when the client pays the equivalent in another currency (a USD
   * invoice paid in UAH): that currency, and how many of its units one unit
   * of the invoice currency is worth. Both or neither.
   */
  paymentCurrency: z.string().length(3).nullable().optional(),
  exchangeRate: z.number().positive().max(1_000_000).nullable().optional(),
  /** Its category: the income account it posts to when issued; null → "Client billing", code 4000. Fixed once issued. */
  incomeAccountId: idSchema.nullable().optional(),
  items: z.array(lineItemInputSchema).default([]),
  customFields: customFieldsSchema.optional(),
});
export const invoiceUpdateSchema = invoiceInputSchema.partial().extend({
  version: z.number().int().optional(),
  /** Payment reminders about this invoice are off. */
  remindersPaused: z.boolean().optional(),
});

export const sendDocumentSchema = z.object({
  to: z.string().email().optional(),
  subject: z.string().optional(),
  body: z.string().optional(),
  /** Mail sender to send from (Settings → Email); the invoice default when omitted. */
  senderId: z.string().min(1).optional(),
});

/**
 * A payment settles an invoice in the invoice's own currency. When the client
 * pays the equivalent in another one, either name that currency here and the
 * invoice's rate converts it, or give the amount settled plus what `received`
 * holds (the bank's rate that day differed). Any other currency is refused.
 */
export const paymentInputSchema = z.object({
  amount: z.number().positive(),
  received: z.object({ amount: z.number().positive(), currency: z.string().length(3) }).nullable().optional(),
  currency: z.string().length(3),
  date: dateOnlySchema,
  method: z.enum(PAYMENT_METHODS).default('bank'),
  reference: z.string().default(''),
  notes: z.string().default(''),
});

/**
 * A correction of a payment: what is left out stays. An amount is read as when
 * recording one, with `currency` the invoice's own unless it says otherwise.
 */
export const paymentUpdateSchema = paymentInputSchema.partial();

export const creditNoteInputSchema = z.object({
  amount: z.number().positive(),
  reason: z.string().min(1),
  date: dateOnlySchema,
});

/** Which unbilled hours to bill, and how. Without `from` or `to` the period is open at that end. */
const timeInvoiceSelectionSchema = z.object({
  companyId: idSchema,
  from: dateOnlySchema.optional(),
  to: dateOnlySchema.optional(),
  projectIds: z.array(idSchema).min(1),
  grouping: z.enum(['task', 'user', 'single']).default('task'),
  /** Needed when the hours' rates are in several currencies: only those in this one are billed. */
  currency: z.string().length(3).optional(),
  /** Hours with no rate stay unbilled; true puts them on the invoice at a price of 0. */
  includeUnrated: z.boolean().optional(),
});
export type TimeInvoiceSelection = z.infer<typeof timeInvoiceSelectionSchema>;

export const invoiceFromTimeSchema = timeInvoiceSelectionSchema.extend({
  /**
   * The total and the hours the preview showed: what changed since then is
   * refused rather than billed unseen. The hours catch what a total cannot,
   * time billed at 0.
   */
  expectedTotal: z.number().optional(),
  expectedHours: z.number().optional(),
  /** The preview's `rev`: the lines themselves, which the total and the hours do not tell apart. */
  expectedRev: z.string().max(64).optional(),
});
export type InvoiceFromTimeInput = z.infer<typeof invoiceFromTimeSchema>;

/** The same selection read from a query string: ids separated by commas, none for every project of the client. */
export const invoiceFromTimePreviewSchema = timeInvoiceSelectionSchema.extend({
  projectIds: z.string().transform((ids) => ids.split(',').filter(Boolean)).optional(),
  includeUnrated: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
});

/** A date a schedule steps on from: a real day, and not so far back that a slip of the pen means hundreds of missed periods. */
const scheduleDate = dateOnlySchema.refine((d) => d >= '2000-01-01', 'Date is too far in the past');

export const recurringInvoiceInputSchema = z.object({
  companyId: idSchema,
  projectId: idSchema.nullable().optional(),
  frequency: z.enum(RECURRING_FREQUENCIES),
  nextIssueDate: scheduleDate,
  autoSend: z.boolean().default(false),
  itemsTemplate: z.array(lineItemInputSchema).min(1),
  endDate: scheduleDate.nullable().optional(),
  currency: z.string().length(3).default('USD'),
  language: z.enum(DOC_LANGUAGES).default('en'),
});

export const recurringInvoiceUpdateSchema = recurringInvoiceInputSchema.omit({ companyId: true }).partial().extend({
  version: z.number().int().optional(),
  /** Pause and resume; the worker ends a template past its end date. */
  status: z.enum(['active', 'paused']).optional(),
});

export const expenseInputSchema = z.object({
  companyId: idSchema.nullable().optional(),
  projectId: idSchema.nullable().optional(),
  categoryId: idSchema.nullable().optional(),
  amount: z.number().positive(),
  currency: z.string().length(3).default('USD'),
  date: dateOnlySchema,
  description: z.string().default(''),
  attachmentId: idSchema.nullable().optional(),
  billable: z.boolean().default(false),
  markup: z.number().min(0).default(0),
});
export type ExpenseInput = z.infer<typeof expenseInputSchema>;

export const expenseCategoryInputSchema = z.object({
  name: z.string().trim().min(1),
  accountId: idSchema.nullable().optional(),
});
export const expenseCategoryUpdateSchema = expenseCategoryInputSchema.partial();

/** Recurring payment / subscription the workspace pays regularly. */
export const RECURRING_PAYMENT_INTERVALS = ['weekly', 'monthly', 'quarterly', 'yearly'] as const;
export const recurringPaymentInputSchema = z.object({
  name: z.string().min(1),
  vendor: z.string().nullable().optional(),
  companyId: idSchema.nullable().optional(),
  amount: z.number().positive(),
  currency: z.string().length(3).default('USD'),
  interval: z.enum(RECURRING_PAYMENT_INTERVALS),
  nextDate: scheduleDate,
  category: z.string().nullable().optional(),
  notes: z.string().nullable().optional(),
  isActive: z.boolean().default(true),
  autoCreateExpense: z.boolean().default(false),
});
export const recurringPaymentUpdateSchema = recurringPaymentInputSchema.partial().extend({
  version: z.number().int().optional(),
});

export const taxRateInputSchema = z.object({
  name: z.string().min(1),
  ratePercent: z.number().min(0).max(100),
});

/** A payment reminder a person sends: the letter they were shown, and their own words in it. */
export const invoiceReminderSchema = z.object({
  /** The preview's `rev`: who it goes to, what is owed, since when and every word of it. A reminder that would differ is refused. */
  rev: z.string().min(1).max(64),
  /** Their own subject and request; ordi's, by how late the invoice is, when omitted. The amount stands above them and cannot be changed. */
  subject: z.string().trim().max(500).optional(),
  body: z.string().trim().max(20_000).optional(),
  /** The address and the amount in words a person can read, for an approval to show. Refused when they are not the ones it would have. */
  expectedTo: z.string().max(320).optional(),
  expectedOwed: z.number().optional(),
});
export type InvoiceReminderInput = z.infer<typeof invoiceReminderSchema>;

export const reminderRuleInputSchema = z.object({
  /** Days from the due date: negative before it, 0 on it. */
  offsetDays: z.number().int().min(-365).max(365),
  templateId: idSchema.nullable().optional(),
  active: z.boolean().default(true),
});

export const reminderRuleUpdateSchema = reminderRuleInputSchema.partial().extend({
  /** The rule's updatedAt as it was read: refused when it has changed since. */
  expectedUpdatedAt: z.string().datetime().optional(),
});

export const emailTemplateInputSchema = z.object({
  type: z.string().min(1),
  subject: z.string().min(1),
  body: z.string().min(1),
});

const NUMBER_PATTERN_MESSAGES: Record<NumberPatternProblem, string> = {
  no_seq: 'The pattern needs {seq}, or {seq:4} for a count of four digits',
  unknown_token: 'The pattern knows {YYYY}, {YY}, {MM}, {seq} and {seq:1} to {seq:9}',
  no_year: 'A count that starts over every year needs {YYYY} or {YY} in the pattern',
  too_long: 'The pattern is longer than 40 characters',
  bad_character: 'The pattern cannot have quotes, backslashes or line breaks',
};
export const numberSequenceInputSchema = z.object({
  docType: z.enum(['invoice', 'quote']),
  pattern: z.string().min(1),
  resetPeriod: z.enum(['none', 'year']).default('year'),
  /** The count the next document takes; without it the count goes on. */
  nextValue: z.number().int().min(1).max(99_999_999).optional(),
}).superRefine((v, ctx) => {
  const problem = numberPatternProblem(v.pattern, v.resetPeriod);
  if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['pattern'], message: NUMBER_PATTERN_MESSAGES[problem] });
});
export type NumberSequenceInput = z.infer<typeof numberSequenceInputSchema>;

/** A teammate records that the client agreed; the note says how, e.g. "by phone". */
export const quoteAcceptedSchema = z.object({ note: z.string().trim().max(500).optional() });

export const publicQuoteDecisionSchema = z.object({
  decision: z.enum(['accept', 'decline']),
  comment: z.string().default(''),
  /** The quote's version the client was reading; an answer to an older one, or without it, is refused. */
  version: z.number().int().optional(),
  /** The emailed code an acceptance is confirmed with; typed or pasted, with or without spaces. */
  code: z.string().max(40).transform((v) => v.replace(/\s/g, '')).optional(),
});

/** Ask for that code: which of the masked addresses, and the version being read. */
export const publicQuoteCodeSchema = z.object({
  address: z.string().max(100),
  version: z.number().int().optional(),
});

export const profitabilityQuerySchema = z.object({
  scope: z.enum(['project', 'client', 'labor']).default('project'),
  from: z.string().optional(),
  to: z.string().optional(),
  projectId: idSchema.optional(),
  companyId: idSchema.optional(),
});

/** Left out: the last 12 months, this one included. */
export const moneyByMonthQuerySchema = z.object({ from: dateOnlySchema.optional(), to: dateOnlySchema.optional() })
  .refine((q) => !q.from || !q.to || q.from <= q.to, { message: 'from must not be after to', path: ['from'] });

// ─── Ledger (double-entry core) ────────────────────────────────────────────────
export const ACCOUNT_TYPES = ['asset', 'liability', 'equity', 'revenue', 'expense'] as const;
export type AccountType = (typeof ACCOUNT_TYPES)[number];
export const LEDGER_SOURCE_TYPES = ['invoice', 'payment', 'credit_note', 'expense', 'income', 'manual', 'reversal'] as const;

const dateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD');

export const accountInputSchema = z.object({
  name: z.string().min(1),
  type: z.enum(ACCOUNT_TYPES),
  code: z.string().nullable().optional(),
  currency: z.string().length(3).nullable().optional(),
  parentId: idSchema.nullable().optional(),
  position: z.number().int().optional(),
});
export const accountUpdateSchema = z.object({
  name: z.string().min(1).optional(),
  code: z.string().nullable().optional(),
  currency: z.string().length(3).nullable().optional(),
  parentId: idSchema.nullable().optional(),
  archived: z.boolean().optional(),
  position: z.number().int().optional(),
});

export const ledgerPostingInputSchema = z.object({
  accountId: idSchema,
  direction: z.enum(['debit', 'credit']),
  amount: z.number().positive(),
  currency: z.string().length(3).optional(),
});

/** Manual journal entry – the service enforces balance (Σdebit == Σcredit). */
export const ledgerTransactionInputSchema = z.object({
  date: dateOnly,
  description: z.string().default(''),
  projectId: idSchema.nullable().optional(),
  companyId: idSchema.nullable().optional(),
  postings: z.array(ledgerPostingInputSchema).min(2),
});

/** Manual income document – a convenience wrapper over a ledger transaction. */
export const incomeInputSchema = z.object({
  date: dateOnly,
  amount: z.number().positive(),
  currency: z.string().length(3).default('USD'),
  accountId: idSchema.optional(), // revenue account; defaults to "Product revenue"
  projectId: idSchema.nullable().optional(),
  companyId: idSchema.nullable().optional(),
  description: z.string().default(''),
});

export const ledgerTransactionsQuerySchema = z.object({
  accountId: idSchema.optional(),
  projectId: idSchema.optional(),
  sourceType: z.enum(LEDGER_SOURCE_TYPES).optional(),
  from: dateOnly.optional(),
  to: dateOnly.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
