/**
 * Finance domain services (PRD §11). The server is the sole authority for money:
 * all totals come from `computeDocumentTotals`, paid state from `computePaidState`,
 * overpayment from `wouldOverpay`, aging from `computeAging`, profitability from
 * `computeProfitability`/`utilization`. Status changes validate the transition maps.
 */
import {
  getDb, schema, eq, and, isNull, asc, desc, inArray, gte, lte, sql,
} from '@ordi/db';
import { ulid } from 'ulid';
import {
  computeDocumentTotals, computePaidState, settledAmount, wouldOverpay, computeAging, computeProfitability, utilization,
  lineAmount, addMonthsIso, INVOICE_TRANSITIONS, QUOTE_TRANSITIONS,
  paymentAccountsOf, invoicePayCurrency, invoicePaymentDetails,
  type InvoiceStatus, type QuoteStatus, type PaymentAccountSettings,
} from '@ordi/shared';
import type { Actor } from '../../context';
import { err } from '../../lib/errors';
import { assertLiveProject } from '../../core/access';
import { assertAttachable } from '../../core/file-access';
import { writeActivity } from '../../core/activity';
import { emit, publishEvent } from '../../core/events';
import { assertVersion } from '../../core/locking';
import { sendEmailNow } from '../../lib/email';
import { pickSender, runtimeConfig, type MailSender } from '../../lib/runtime-config';
import { asLocale, loadBranding, renderEmail, tr, type EmailLocale } from '../../lib/email-templates';
import { nextNumber } from '../../workers/scheduled';
import { env } from '../../env';
import { renderInvoicePdf, renderQuotePdf } from './pdf';
import { entryCurrency, isUnbilled } from '../time/billing';
import * as ledger from './ledger.service';
import type { DbOrTx } from './ledger.service';

// ─── helpers ───────────────────────────────────────────────────────────────
function today(): string {
  return new Date().toISOString().slice(0, 10);
}

interface InvoiceRow { dueDate: string | null; status: string }
export function isOverdue(inv: InvoiceRow): boolean {
  return !!inv.dueDate && inv.dueDate < today() && inv.status !== 'paid' && inv.status !== 'canceled';
}
function withOverdue<T extends InvoiceRow>(inv: T): T & { is_overdue: boolean } {
  return { ...inv, is_overdue: isOverdue(inv) };
}

function assertTransition(map: Record<string, string[]>, from: string, to: string): void {
  if (from === to) return;
  if (!map[from]?.includes(to)) throw err.domain(`Invalid status transition ${from} -> ${to}`);
}

interface ItemInput { id?: string; description: string; quantity: number; unitPrice: number; taxRateId?: string | null; position?: number; source?: string }

export async function resolveTaxRates(items: { taxRateId?: string | null }[], db: DbOrTx = getDb().db): Promise<Map<string, number>> {
  const ids = [...new Set(items.map((i) => i.taxRateId).filter((x): x is string => !!x))];
  if (!ids.length) return new Map();
  const rows = await db.select().from(schema.taxRates).where(inArray(schema.taxRates.id, ids));
  return new Map(rows.map((r) => [r.id, Number(r.ratePercent)]));
}

/**
 * How the tax row is labelled on a document: the rate's name and percentage
 * when every taxed line uses the same rate ("VAT 20%"), a plain "Tax" (null)
 * when rates are mixed, and nothing to label when no line is taxed.
 */
export async function taxRateLabel(items: { taxRateId: string | null }[]): Promise<string | null> {
  const ids = [...new Set(items.map((i) => i.taxRateId).filter((x): x is string => !!x))];
  if (ids.length !== 1) return null;
  const { db } = getDb();
  const [rate] = await db.select().from(schema.taxRates).where(eq(schema.taxRates.id, ids[0]!));
  if (!rate) return null;
  const pct = Number(rate.ratePercent);
  const pctText = `${Number.isInteger(pct) ? pct : pct.toFixed(2)}%`;
  // A rate named "VAT 20%" already says its percentage.
  return rate.name.includes(pctText) ? rate.name : `${rate.name} ${pctText}`;
}

function docTotals(items: ItemInput[], rateMap: Map<string, number>, discountType?: string, discountValue?: number, discountBeforeTax?: boolean) {
  return computeDocumentTotals({
    items: items.map((i) => ({
      quantity: i.quantity,
      unitPrice: i.unitPrice,
      taxRatePercent: i.taxRateId ? rateMap.get(i.taxRateId) ?? 0 : 0,
    })),
    discountType: (discountType as 'none' | 'percent' | 'fixed') ?? 'none',
    discountValue: discountValue ?? 0,
    discountBeforeTax: discountBeforeTax ?? true,
  });
}

async function insertInvoiceItems(invoiceId: string, items: ItemInput[], db: DbOrTx = getDb().db): Promise<string[]> {
  const ids: string[] = [];
  for (const [i, it] of items.entries()) {
    const id = ulid();
    ids.push(id);
    await db.insert(schema.invoiceItems).values({
      id, invoiceId, description: it.description, quantity: String(it.quantity),
      unitPrice: String(it.unitPrice), taxRateId: it.taxRateId ?? null,
      amount: String(lineAmount({ quantity: it.quantity, unitPrice: it.unitPrice })),
      position: String(it.position ?? (i + 1) * 1000), source: it.source ?? 'manual',
    });
  }
  return ids;
}

async function insertQuoteItems(quoteId: string, items: ItemInput[], db: DbOrTx = getDb().db): Promise<string[]> {
  const ids: string[] = [];
  for (const [i, it] of items.entries()) {
    const id = ulid();
    ids.push(id);
    await db.insert(schema.quoteItems).values({
      id, quoteId, description: it.description, quantity: String(it.quantity),
      unitPrice: String(it.unitPrice), taxRateId: it.taxRateId ?? null,
      amount: String(lineAmount({ quantity: it.quantity, unitPrice: it.unitPrice })),
      position: String(it.position ?? (i + 1) * 1000),
    });
  }
  return ids;
}

/** Invoices/quotes may only attach to projects whose type bills a client (PRD §5.4). */
async function assertClientProject(projectId: string): Promise<void> {
  const { db } = getDb();
  const [p] = await db.select({ revenueSource: schema.projectTypes.revenueSource, typeName: schema.projectTypes.name })
    .from(schema.projects)
    .innerJoin(schema.projectTypes, eq(schema.projects.projectTypeId, schema.projectTypes.id))
    .where(and(eq(schema.projects.id, projectId), isNull(schema.projects.deletedAt)));
  if (!p) throw err.validation('Project not found');
  if (p.revenueSource !== 'client_billing') {
    throw err.domain(`An invoice cannot be attached to a "${p.typeName}" project – its type does not bill a client (PRD §5.4)`, { projectId });
  }
}

async function getWorkspace(db: DbOrTx = getDb().db) {
  const [ws] = await db.select().from(schema.workspaceSettings).limit(1);
  return ws ?? null;
}

/**
 * The notes/terms a new document starts with when the caller sent none
 * (Settings → Invoices → defaults). An explicit empty string still wins: it
 * is the caller saying "this one has no terms".
 */
async function documentText(input: { notes?: string; terms?: string }): Promise<{ notes: string; terms: string }> {
  if (input.notes !== undefined && input.terms !== undefined) return { notes: input.notes, terms: input.terms };
  const ws = await getWorkspace();
  const settings = (ws?.invoiceSettings ?? {}) as { defaultNotes?: string | null; defaultTerms?: string | null };
  return {
    notes: input.notes ?? settings.defaultNotes ?? '',
    terms: input.terms ?? settings.defaultTerms ?? '',
  };
}

interface PaymentTerms {
  currency: string;
  paymentAccountId: string | null;
  paymentCurrency: string | null;
  exchangeRate: string | null;
}

/**
 * Where an invoice is paid and in what currency, checked as one: a client
 * paying the equivalent in another currency needs a positive rate and a
 * currency that is not the invoice's own, and a named account has to exist in
 * the currency the client pays in. `explicit` lists the fields the caller sent;
 * a stored account or payment currency the caller did not touch is dropped,
 * not refused, when a currency change leaves it pointing the wrong way.
 */
async function resolvePaymentTerms(terms: PaymentTerms, explicit: { account: boolean; payment: boolean }): Promise<PaymentTerms> {
  const out = { ...terms };
  if (out.paymentCurrency === out.currency) {
    if (explicit.payment) throw err.validation('The client already pays in the invoice currency – choose another currency or turn off the equivalent', { field: 'paymentCurrency' });
    out.paymentCurrency = null;
  }
  if (!out.paymentCurrency) out.exchangeRate = null;
  else if (!(Number(out.exchangeRate) > 0)) {
    throw err.validation('Enter the exchange rate the client pays the equivalent at', { field: 'exchangeRate' });
  }
  if (out.paymentAccountId) {
    const ws = await getWorkspace();
    const account = paymentAccountsOf(ws?.invoiceSettings as PaymentAccountSettings).find((a) => a.id === out.paymentAccountId);
    const payCurrency = invoicePayCurrency(out);
    if (!account || account.currency !== payCurrency) {
      if (explicit.account) {
        throw err.validation(
          account ? `That account takes ${account.currency}, but the client pays in ${payCurrency}` : 'Unknown payment account',
          { field: 'paymentAccountId' },
        );
      }
      out.paymentAccountId = null;
    }
  }
  return out;
}

/** The payment details an invoice prints right now, read from the live settings. */
async function livePaymentDetails(terms: PaymentTerms, db: DbOrTx = getDb().db): Promise<string | null> {
  const ws = await getWorkspace(db);
  return invoicePaymentDetails({ ...terms, paymentDetails: null }, ws?.invoiceSettings as PaymentAccountSettings);
}

async function getCompanyRow(id: string) {
  const { db } = getDb();
  const [company] = await db.select().from(schema.companies).where(eq(schema.companies.id, id));
  if (!company) throw err.notFound('Company not found');
  return company;
}

// ─── Invoices ──────────────────────────────────────────────────────────────
export async function listInvoices(params: {
  status?: string; companyId?: string; projectId?: string; from?: string; to?: string; q?: string; limit: number;
}) {
  const { db } = getDb();
  const rows = await db.select().from(schema.invoices).where(and(
    isNull(schema.invoices.deletedAt),
    params.status ? eq(schema.invoices.status, params.status) : undefined,
    params.companyId ? eq(schema.invoices.companyId, params.companyId) : undefined,
    params.projectId ? eq(schema.invoices.projectId, params.projectId) : undefined,
    params.from ? gte(schema.invoices.issueDate, params.from) : undefined,
    params.to ? lte(schema.invoices.issueDate, params.to) : undefined,
    params.q ? sql`${schema.invoices.number} ilike ${'%' + params.q + '%'}` : undefined,
  )).orderBy(desc(schema.invoices.createdAt)).limit(params.limit + 1);
  const credited = await creditedByInvoice(rows.map((r) => r.id));
  return rows.map((r) => ({ ...withOverdue(r), amountCredited: credited.get(r.id) ?? 0 }));
}

/**
 * Σ credit notes per invoice. amount_paid carries cash only, so every balance
 * shown anywhere is total − amountPaid − amountCredited.
 */
export async function creditedByInvoice(ids: string[]): Promise<Map<string, number>> {
  if (!ids.length) return new Map();
  const { db } = getDb();
  const rows = await db.select({
    invoiceId: schema.creditNotes.invoiceId,
    amount: sql<string>`coalesce(sum(${schema.creditNotes.amount}), 0)`,
  }).from(schema.creditNotes).where(inArray(schema.creditNotes.invoiceId, ids)).groupBy(schema.creditNotes.invoiceId);
  return new Map(rows.map((r) => [r.invoiceId, Number(r.amount)]));
}

export async function invoiceCredited(id: string): Promise<number> {
  return (await creditedByInvoice([id])).get(id) ?? 0;
}

export async function getInvoiceRow(id: string) {
  const { db } = getDb();
  const [inv] = await db.select().from(schema.invoices)
    .where(and(eq(schema.invoices.id, id), isNull(schema.invoices.deletedAt)));
  if (!inv) throw err.notFound('Invoice not found');
  return inv;
}

/**
 * The invoice, locked until the transaction ends. Everything that moves its
 * balance or status reads it through here first, so two requests at once run
 * one after the other and the second sees what the first settled.
 */
async function lockInvoice(tx: DbOrTx, id: string) {
  const [inv] = await tx.select().from(schema.invoices)
    .where(and(eq(schema.invoices.id, id), isNull(schema.invoices.deletedAt)))
    .for('update');
  if (!inv) throw err.notFound('Invoice not found');
  return inv;
}

export async function getInvoice(id: string) {
  const { db } = getDb();
  const inv = await getInvoiceRow(id);
  const [items, pays, credits, company, sendRows] = await Promise.all([
    db.select().from(schema.invoiceItems).where(eq(schema.invoiceItems.invoiceId, id)).orderBy(schema.invoiceItems.position),
    db.select().from(schema.payments).where(eq(schema.payments.invoiceId, id)).orderBy(desc(schema.payments.date)),
    db.select().from(schema.creditNotes).where(eq(schema.creditNotes.invoiceId, id)).orderBy(desc(schema.creditNotes.date)),
    db.select({ name: schema.companies.name, billingEmail: schema.companies.billingEmail, address: schema.companies.address })
      .from(schema.companies).where(eq(schema.companies.id, inv.companyId)),
    // Every send, from the activity log: who was mailed and when. The page
    // shows these instead of a bare "sent" flag, so a wrong address is visible.
    db.select({ createdAt: schema.activityLog.createdAt, diff: schema.activityLog.diff, actorId: schema.activityLog.actorId })
      .from(schema.activityLog)
      .where(and(eq(schema.activityLog.entityType, 'invoice'), eq(schema.activityLog.entityId, id), eq(schema.activityLog.action, 'sent')))
      .orderBy(desc(schema.activityLog.createdAt)),
  ]);
  const sends = sendRows.map((r) => {
    // The diff is per field, { field: { from: old, to: new } }: the address
    // mailed is `to`'s new value, the sender's From address `from`'s.
    const diff = (r.diff ?? {}) as { to?: { to?: unknown }; from?: { to?: unknown } };
    return {
      at: r.createdAt,
      to: typeof diff.to?.to === 'string' ? diff.to.to : null,
      from: typeof diff.from?.to === 'string' ? diff.from.to : null,
      actorId: r.actorId,
    };
  });
  // companyName mirrors the list endpoint so the detail header can name the
  // client; `company` carries its billing requisites for the "Bill to" block,
  // so the finance page needs no CRM permission to show them.
  const billing = (company[0]?.address ?? {}) as { legalName?: string | null; taxId?: string | null; address?: string | null };
  return {
    ...withOverdue(inv), companyName: company[0]?.name ?? null,
    amountCredited: Math.round(credits.reduce((sum, cn) => sum + Number(cn.amount), 0) * 100) / 100,
    taxRateLabel: await taxRateLabel(items),
    company: company[0] ? { name: company[0].name, billingEmail: company[0].billingEmail, legalName: billing.legalName ?? null, taxId: billing.taxId ?? null, address: billing.address ?? null } : null,
    items, payments: pays, creditNotes: credits, sends,
  };
}

export async function createInvoice(actor: Actor, input: any) {
  const { db } = getDb();
  if (input.projectId) await assertClientProject(input.projectId);
  await getCompanyRow(input.companyId);
  const items: ItemInput[] = input.items ?? [];
  const rateMap = await resolveTaxRates(items);
  const totals = docTotals(items, rateMap, input.discountType, input.discountValue, input.discountBeforeTax);
  const pay = await resolvePaymentTerms({
    currency: input.currency,
    paymentAccountId: input.paymentAccountId ?? null,
    paymentCurrency: input.paymentCurrency ?? null,
    exchangeRate: input.exchangeRate != null ? String(input.exchangeRate) : null,
  }, { account: input.paymentAccountId != null, payment: input.paymentCurrency != null });
  const id = ulid();
  const text = await documentText(input);
  await db.transaction(async (tx) => {
    const number = await nextNumber('invoice', tx);
    await tx.insert(schema.invoices).values({
      id, companyId: input.companyId, projectId: input.projectId ?? null, quoteId: input.quoteId ?? null,
      number, status: 'draft', currency: input.currency, issueDate: input.issueDate, dueDate: input.dueDate ?? null,
      paymentAccountId: pay.paymentAccountId, paymentCurrency: pay.paymentCurrency, exchangeRate: pay.exchangeRate,
      language: input.language, discountType: input.discountType, discountValue: String(input.discountValue ?? 0),
      discountBeforeTax: input.discountBeforeTax ?? true, subtotal: String(totals.subtotal),
      taxTotal: String(totals.taxTotal), total: String(totals.total), notes: text.notes, terms: text.terms,
      publicToken: ulid(), source: 'manual', customFields: input.customFields ?? {}, createdBy: actor.userId,
    });
    await insertInvoiceItems(id, items, tx);
    await writeActivity(tx, { entityType: 'invoice', entityId: id, action: 'created', after: { number, total: totals.total }, actorId: actor.userId, actorType: actor.actorType });
    await publishEvent(tx, { type: 'invoice.created', aggregateType: 'invoice', aggregateId: id, payload: { number, companyId: input.companyId }, actorId: actor.userId, actorType: actor.actorType });
  });
  return id;
}

export async function updateInvoice(actor: Actor, id: string, input: any) {
  const { db } = getDb();
  const before = await getInvoiceRow(id);
  assertVersion(before, input.version, withOverdue(before));
  const itemsChanged = input.items !== undefined;
  if (itemsChanged && before.status !== 'draft') {
    throw err.domain('Items are immutable after an invoice is sent; cancel and duplicate instead', { status: before.status });
  }
  if (before.status !== 'draft') assertAmountsUntouched(before, input);
  if (input.projectId) await assertClientProject(input.projectId);

  const patch: Record<string, unknown> = {};
  for (const k of ['projectId', 'currency', 'issueDate', 'dueDate', 'language', 'notes', 'terms', 'customFields']) {
    if (input[k] !== undefined) patch[k] = input[k];
  }

  // Where it is paid and in what currency. A sent invoice re-freezes the
  // details it prints, so the client sees the account it was moved to.
  if (['currency', 'paymentAccountId', 'paymentCurrency', 'exchangeRate'].some((k) => input[k] !== undefined)) {
    const pay = await resolvePaymentTerms({
      currency: input.currency ?? before.currency,
      paymentAccountId: input.paymentAccountId !== undefined ? input.paymentAccountId : before.paymentAccountId,
      paymentCurrency: input.paymentCurrency !== undefined ? input.paymentCurrency : before.paymentCurrency,
      exchangeRate: input.exchangeRate !== undefined ? (input.exchangeRate != null ? String(input.exchangeRate) : null) : before.exchangeRate,
    }, { account: input.paymentAccountId != null, payment: input.paymentCurrency != null });
    patch.paymentAccountId = pay.paymentAccountId;
    patch.paymentCurrency = pay.paymentCurrency;
    patch.exchangeRate = pay.exchangeRate;
    if (before.status !== 'draft') patch.paymentDetails = await livePaymentDetails(pay);
  }

  // Recompute totals when items or any discount field changed: only a draft's amounts move.
  const discountChanged = before.status === 'draft' && ['discountType', 'discountValue', 'discountBeforeTax'].some((k) => input[k] !== undefined);
  if (itemsChanged || discountChanged) {
    const items: ItemInput[] = itemsChanged
      ? input.items
      : (await db.select().from(schema.invoiceItems).where(eq(schema.invoiceItems.invoiceId, id))).map((r) => ({
          description: r.description, quantity: Number(r.quantity), unitPrice: Number(r.unitPrice), taxRateId: r.taxRateId, position: Number(r.position),
        }));
    const discountType = input.discountType ?? before.discountType;
    const discountValue = input.discountValue ?? Number(before.discountValue);
    const discountBeforeTax = input.discountBeforeTax ?? before.discountBeforeTax;
    const rateMap = await resolveTaxRates(items);
    const totals = docTotals(items, rateMap, discountType, discountValue, discountBeforeTax);
    patch.discountType = discountType;
    patch.discountValue = String(discountValue);
    patch.discountBeforeTax = discountBeforeTax;
    patch.subtotal = String(totals.subtotal);
    patch.taxTotal = String(totals.taxTotal);
    patch.total = String(totals.total);
  }

  // A new due date ends the overdue spell announced for the old one (scheduled.ts runOverdueInvoices).
  const overdueReset = 'dueDate' in patch && patch.dueDate !== before.dueDate ? { overdueAnnouncedAt: null } : {};
  await db.transaction(async (tx) => {
    // Everything above was read before the lock: an invoice sent, paid or
    // edited in between is refused rather than written over.
    const locked = await lockInvoice(tx, id);
    if (locked.version !== before.version) throw err.conflict('The record was modified by someone else', withOverdue(locked));
    if (itemsChanged) {
      await replaceInvoiceItems(tx, id, input.items);
    }
    await tx.update(schema.invoices).set({ ...patch, ...overdueReset }).where(eq(schema.invoices.id, id));
    await writeActivity(tx, { entityType: 'invoice', entityId: id, action: 'updated', before, after: patch, actorId: actor.userId, actorType: actor.actorType });
  });
  return getInvoice(id);
}

type InvoiceItemRow = typeof schema.invoiceItems.$inferSelect;

/**
 * Which line of the draft each new line is, or undefined for an added one: by
 * its id, else (a client that knows only the texts) the same text, quantity
 * and price, else the same text. Two lines can share a text, one per rate:
 * when that leaves it open whose hours a line bills, the caller has to say.
 */
function matchInvoiceItems(before: InvoiceItemRow[], items: ItemInput[]): { matched: (InvoiceItemRow | undefined)[]; left: InvoiceItemRow[] } {
  const left = [...before];
  const matched: (InvoiceItemRow | undefined)[] = items.map(() => undefined);
  const claim = (same: (old: InvoiceItemRow, it: ItemInput) => boolean, only: (it: ItemInput) => boolean) => {
    for (const [i, it] of items.entries()) {
      if (matched[i] || !only(it)) continue;
      const found = left.findIndex((old) => same(old, it));
      if (found >= 0) matched[i] = left.splice(found, 1)[0];
    }
  };
  claim((old, it) => old.id === it.id, (it) => !!it.id);
  const sameText = (old: InvoiceItemRow, it: ItemInput) => old.description === it.description;
  claim((old, it) => sameText(old, it) && Number(old.quantity) === it.quantity && Number(old.unitPrice) === it.unitPrice, (it) => !it.id);
  for (const [i, it] of items.entries()) {
    if (matched[i] || it.id) continue;
    const alike = left.filter((old) => sameText(old, it));
    if (alike.length > 1 && alike.some((old) => old.source === 'time')) {
      throw err.validation(`Several lines are called "${it.description}" and bill different hours: send the id of each line you keep`, { field: 'items', code: 'ambiguous_line' });
    }
  }
  claim(sameText, (it) => !it.id);
  return { matched, left };
}

/**
 * A draft's new lines. One that is still there keeps its row, and with it the
 * hours it bills; a line taken off lets its hours go back to unbilled (PRD
 * §10.3).
 */
async function replaceInvoiceItems(tx: DbOrTx, invoiceId: string, items: ItemInput[]): Promise<void> {
  const before = await tx.select().from(schema.invoiceItems).where(eq(schema.invoiceItems.invoiceId, invoiceId)).orderBy(schema.invoiceItems.position);
  const { matched, left } = matchInvoiceItems(before, items);
  for (const [i, it] of items.entries()) {
    const position = it.position ?? (i + 1) * 1000;
    const old = matched[i];
    if (!old) {
      await insertInvoiceItems(invoiceId, [{ ...it, position }], tx);
      continue;
    }
    await tx.update(schema.invoiceItems).set({
      description: it.description, quantity: String(it.quantity), unitPrice: String(it.unitPrice), taxRateId: it.taxRateId ?? null,
      amount: String(lineAmount({ quantity: it.quantity, unitPrice: it.unitPrice })), position: String(position),
    }).where(eq(schema.invoiceItems.id, old.id));
  }
  if (!left.length) return;
  const gone = left.map((old) => old.id);
  await tx.update(schema.timeEntries).set({ invoiceItemId: null }).where(inArray(schema.timeEntries.invoiceItemId, gone));
  await tx.delete(schema.invoiceItems).where(inArray(schema.invoiceItems.id, gone));
}

/**
 * What an issued invoice asks for is fixed: its receivable is booked and the
 * client has the document. The edit form sends every field back, so only a
 * value that really differs is refused.
 */
function assertAmountsUntouched(before: typeof schema.invoices.$inferSelect, input: any): void {
  const changed = [
    input.currency !== undefined && input.currency !== before.currency && 'currency',
    input.discountType !== undefined && input.discountType !== before.discountType && 'discountType',
    input.discountValue !== undefined && Number(input.discountValue) !== Number(before.discountValue) && 'discountValue',
    input.discountBeforeTax !== undefined && input.discountBeforeTax !== before.discountBeforeTax && 'discountBeforeTax',
  ].filter((f): f is string => !!f);
  if (changed.length) {
    throw err.domain('The currency and discount are fixed once an invoice is sent; add a credit note, or cancel and duplicate it', { status: before.status, field: changed[0] });
  }
}

/**
 * The email an invoice goes out as: recipient (an explicit address, else the
 * company's billing email), subject and body in the invoice's language, the
 * public link and the PDF name. Shared by the send itself and the preview the
 * confirmation dialog shows, so what the user confirms is what is sent.
 */
async function invoiceMail(inv: typeof schema.invoices.$inferSelect, company: { billingEmail: string | null }, opts: { to?: string; subject?: string; body?: string }) {
  const branding = await loadBranding();
  const locale = asLocale(inv.language);
  const vars = {
    number: inv.number, workspace: branding.workspaceName,
    amount: formatMoney(inv.total, inv.currency),
    dueDate: inv.dueDate ? formatDate(inv.dueDate, locale) : '',
  };
  const link = `${env.appUrl}/i/${inv.publicToken}`;
  const paragraph = opts.body?.trim() || tr(locale, inv.dueDate ? 'invoice.body' : 'invoice.bodyNoDue', vars);
  const subject = opts.subject?.trim() || tr(locale, 'invoice.subject', vars);
  const rendered = renderEmail({
    locale,
    branding,
    heading: tr(locale, 'invoice.heading', vars),
    paragraphs: [paragraph],
    cta: { label: tr(locale, 'invoice.cta'), url: link },
    note: tr(locale, 'invoice.attached'),
  });
  return { to: (opts.to ?? company.billingEmail ?? '').trim(), subject, paragraph, link, rendered, attachment: `${inv.number}.pdf` };
}

/** The senders a Send dialog can offer: id, label and From address, nothing secret. */
async function senderChoices() {
  const cfg = await runtimeConfig();
  const fallback = pickSender(cfg, null, 'invoices');
  return {
    sender: fallback,
    senders: cfg.senders.map((s) => ({ id: s.id, name: s.name, from: s.smtp.from })),
  };
}

/**
 * The sender a document goes out through: the one picked in the dialog, else
 * the invoice default. A picked id that does not exist is refused rather than
 * silently swapped for another address.
 */
async function documentSender(senderId?: string): Promise<MailSender> {
  const cfg = await runtimeConfig();
  if (senderId && !cfg.senders.some((s) => s.id === senderId)) throw err.validation('Unknown mail sender', { field: 'senderId' });
  const sender = pickSender(cfg, senderId, 'invoices');
  if (!sender?.smtp.host) throw err.domain('Outgoing email is not configured – add a sender in Settings → Email first', { code: 'email_not_configured' });
  return sender;
}

/** What the Send dialog shows before anything goes out: is mail configured, from whom, to whom, with which subject and body. */
export async function invoiceSendPreview(id: string) {
  const inv = await getInvoiceRow(id);
  const company = await getCompanyRow(inv.companyId);
  const mail = await invoiceMail(inv, company, {});
  const { sender, senders } = await senderChoices();
  return {
    mailConfigured: !!sender?.smtp.host,
    from: sender?.smtp.host ? sender.smtp.from : null,
    senderId: sender?.id ?? null,
    senders,
    to: mail.to || null,
    subject: mail.subject,
    body: mail.paragraph,
    link: mail.link,
    attachment: mail.attachment,
    language: inv.language,
    canSend: inv.status !== 'paid' && inv.status !== 'canceled',
  };
}

/** Turn a transport failure into the domain error the UI shows verbatim, never a 500. */
function deliveryError(e: unknown): never {
  const error = e instanceof Error ? e : new Error(String(e));
  const code = (error as NodeJS.ErrnoException).code;
  throw err.domain(`Email delivery failed: ${code ? `${code} – ` : ''}${error.message}`, { code: code ?? null });
}

/** The amounts the emailed PDF states; an invoice that differs in one is not the one the client got. */
const MAILED_AMOUNTS = ['currency', 'subtotal', 'taxTotal', 'total', 'paymentCurrency', 'exchangeRate'] as const;

export async function sendInvoice(actor: Actor, id: string, opts: { to?: string; subject?: string; body?: string; senderId?: string }) {
  const { db } = getDb();
  const inv = await getInvoiceRow(id);
  if (inv.status === 'paid' || inv.status === 'canceled') throw err.domain(`Cannot send a ${inv.status} invoice`);
  const company = await getCompanyRow(inv.companyId);
  const workspace = await getWorkspace();

  // Sending is the action: without an address or a mail server there is
  // nothing to do, and marking the invoice "sent" would be a lie the client
  // never receives. Both are refused before anything changes.
  const mail = await invoiceMail(inv, company, opts);
  if (!mail.to) throw err.validation('No recipient: set the company\'s billing email or enter an address', { field: 'to' });
  const sender = await documentSender(opts.senderId);

  const items = await db.select().from(schema.invoiceItems).where(eq(schema.invoiceItems.invoiceId, id)).orderBy(schema.invoiceItems.position);
  const pdf = await renderInvoicePdf({ ...inv, amountCredited: await invoiceCredited(inv.id), taxRateName: await taxRateLabel(items) }, items, company, workspace);

  // Send first: marking the invoice "sent" before delivery succeeds would leave
  // the status lying about reality whenever SMTP fails. No lock is held while
  // the mail server answers: it can take many seconds.
  try {
    await sendEmailNow({
      to: mail.to,
      senderId: sender.id,
      subject: mail.subject,
      body: mail.rendered.text,
      html: mail.rendered.html,
      attachments: [{ filename: mail.attachment, content: pdf, contentType: 'application/pdf' }],
    });
  } catch (e) {
    deliveryError(e);
  }
  const sentAt = new Date();

  const outcome = await db.transaction(async (tx) => {
    const locked = await lockInvoice(tx, id);
    // Edited or canceled while the mail was on its way: the client got something
    // else, so a draft is not issued (the receivable would differ from the PDF)
    // and nobody is told the invoice was sent. A view or a payment meanwhile
    // changes neither the amounts nor what the client has.
    const changed = locked.status === 'canceled'
      || (locked.status === 'draft' ? locked.version !== inv.version : MAILED_AMOUNTS.some((k) => locked[k] !== inv[k]));
    if (locked.status === 'draft' && !changed) await issueInvoice(tx, actor, locked, sentAt);
    // The mail went out either way, and the page says so. The sender is
    // recorded with it: payment reminders follow up from the same address.
    await writeActivity(tx, { entityType: 'invoice', entityId: id, action: 'sent', before: { status: inv.status }, after: { status: locked.status === 'draft' && !changed ? 'sent' : locked.status, to: mail.to, from: sender.smtp.from, senderId: sender.id }, actorId: actor.userId, actorType: actor.actorType });
    if (!changed) await publishEvent(tx, { type: 'invoice.sent', aggregateType: 'invoice', aggregateId: id, payload: { number: inv.number, companyId: inv.companyId, to: mail.to }, actorId: actor.userId, actorType: actor.actorType });
    return { changed, status: locked.status };
  });
  if (outcome.changed) {
    throw err.domain(`The invoice was changed while it was being emailed: ${mail.to} received the version from before the change, and it is ${outcome.status === 'draft' ? 'still a draft' : `now ${outcome.status}`}. Check it${outcome.status === 'canceled' ? '' : ' and send it again'}`, { code: 'changed_while_sending', to: mail.to });
  }
  return { ...(await getInvoice(id)), delivery: { to: mail.to, from: sender.smtp.from, subject: mail.subject, sentAt } };
}

/**
 * A draft becomes a claim on the client: status, date, the payment details it
 * was issued with (a later edit of the account in Settings does not rewrite an
 * invoice already out) and the receivable in the ledger, all or nothing.
 */
export async function issueInvoice(tx: DbOrTx, actor: Actor | null, inv: typeof schema.invoices.$inferSelect, sentAt: Date): Promise<void> {
  assertTransition(INVOICE_TRANSITIONS, inv.status, 'sent');
  const paymentDetails = inv.paymentDetails ?? await livePaymentDetails(inv, tx);
  await tx.update(schema.invoices).set({ status: 'sent', sentAt, paymentDetails }).where(eq(schema.invoices.id, inv.id));
  await ledger.postInvoiceSent(actor, inv, tx);
}

/**
 * The invoice reached the client some other way – a messenger, a portal,
 * paper – or the workspace has no mail server. Same effect as a send, with no
 * email: it is due, counts as revenue and can be paid.
 */
export async function markInvoiceSent(actor: Actor, id: string) {
  const { db } = getDb();
  await db.transaction(async (tx) => {
    const inv = await lockInvoice(tx, id);
    if (inv.status !== 'draft') throw err.domain(`Only a draft can be marked as sent; this invoice is ${inv.status}`, { status: inv.status });
    await issueInvoice(tx, actor, inv, new Date());
    await writeActivity(tx, { entityType: 'invoice', entityId: id, action: 'marked_sent', before: { status: 'draft' }, after: { status: 'sent' }, actorId: actor.userId, actorType: actor.actorType });
    await publishEvent(tx, { type: 'invoice.sent', aggregateType: 'invoice', aggregateId: id, payload: { number: inv.number, companyId: inv.companyId }, actorId: actor.userId, actorType: actor.actorType });
  });
  return getInvoice(id);
}

/** Time billed on the invoice becomes billable again (PRD §10.3). */
async function releaseInvoiceTime(tx: DbOrTx, invoiceId: string): Promise<void> {
  const itemRows = await tx.select({ id: schema.invoiceItems.id }).from(schema.invoiceItems).where(eq(schema.invoiceItems.invoiceId, invoiceId));
  const itemIds = itemRows.map((r) => r.id);
  if (itemIds.length) await tx.update(schema.timeEntries).set({ invoiceItemId: null }).where(inArray(schema.timeEntries.invoiceItemId, itemIds));
}

/** Take an invoice that is off the books, with its credit notes, back out of the ledger. No-op for a draft. */
async function reverseInvoicePostings(tx: DbOrTx, actor: Actor, inv: { id: string; number: string }, reason: 'canceled' | 'deleted'): Promise<void> {
  await ledger.reverseInvoice(actor, inv, reason, tx);
  const notes = await tx.select({ id: schema.creditNotes.id }).from(schema.creditNotes).where(eq(schema.creditNotes.invoiceId, inv.id));
  for (const n of notes) await ledger.reverseCreditNote(actor, n.id, inv.number, tx);
}

export async function cancelInvoice(actor: Actor, id: string) {
  const { db } = getDb();
  await db.transaction(async (tx) => {
    const inv = await lockInvoice(tx, id);
    assertTransition(INVOICE_TRANSITIONS, inv.status, 'canceled');
    await tx.update(schema.invoices).set({ status: 'canceled' }).where(eq(schema.invoices.id, id));
    await releaseInvoiceTime(tx, id);
    await reverseInvoicePostings(tx, actor, inv, 'canceled');
    await writeActivity(tx, { entityType: 'invoice', entityId: id, action: 'canceled', before: { status: inv.status }, after: { status: 'canceled' }, actorId: actor.userId, actorType: actor.actorType });
  });
  return getInvoice(id);
}

export async function duplicateInvoice(actor: Actor, id: string) {
  const { db } = getDb();
  const src = await getInvoiceRow(id);
  const items = await db.select().from(schema.invoiceItems).where(eq(schema.invoiceItems.invoiceId, id)).orderBy(schema.invoiceItems.position);
  const newId = ulid();
  const number = await nextNumber('invoice');
  await db.insert(schema.invoices).values({
    id: newId, companyId: src.companyId, projectId: src.projectId, quoteId: null, number, status: 'draft',
    currency: src.currency, issueDate: today(), dueDate: src.dueDate, language: src.language,
    paymentAccountId: src.paymentAccountId, paymentCurrency: src.paymentCurrency, exchangeRate: src.exchangeRate,
    discountType: src.discountType, discountValue: src.discountValue, discountBeforeTax: src.discountBeforeTax,
    subtotal: src.subtotal, taxTotal: src.taxTotal, total: src.total, notes: src.notes, terms: src.terms,
    publicToken: ulid(), source: 'manual', customFields: src.customFields, createdBy: actor.userId,
  });
  await insertInvoiceItems(newId, items.map((r) => ({
    description: r.description, quantity: Number(r.quantity), unitPrice: Number(r.unitPrice), taxRateId: r.taxRateId, position: Number(r.position), source: 'manual',
  })));
  // The copy bills the same work: it keeps where that came from.
  const sources = await db.select({ projectId: schema.invoiceSourceProjects.projectId }).from(schema.invoiceSourceProjects)
    .where(eq(schema.invoiceSourceProjects.invoiceId, id));
  if (sources.length) {
    await db.insert(schema.invoiceSourceProjects).values(sources.map((r) => ({ invoiceId: newId, projectId: r.projectId }))).onConflictDoNothing();
  }
  await writeActivity(db, { entityType: 'invoice', entityId: newId, action: 'created', after: { duplicatedFrom: id, number }, actorId: actor.userId, actorType: actor.actorType });
  return newId;
}

export async function getInvoicePdfBuffer(id: string): Promise<{ buffer: Buffer; number: string }> {
  const { db } = getDb();
  const inv = await getInvoiceRow(id);
  const company = await getCompanyRow(inv.companyId);
  const workspace = await getWorkspace();
  const items = await db.select().from(schema.invoiceItems).where(eq(schema.invoiceItems.invoiceId, id)).orderBy(schema.invoiceItems.position);
  return { buffer: await renderInvoicePdf({ ...inv, amountCredited: await invoiceCredited(inv.id), taxRateName: await taxRateLabel(items) }, items, company, workspace), number: inv.number };
}

export async function softDeleteInvoice(actor: Actor, id: string) {
  const { db } = getDb();
  await db.transaction(async (tx) => {
    const inv = await lockInvoice(tx, id);
    const [paid] = await tx.select({ id: schema.payments.id }).from(schema.payments).where(eq(schema.payments.invoiceId, id)).limit(1);
    // The money came in: deleting the invoice would leave it in the bank with nothing to explain it.
    if (paid) throw err.domain('This invoice has payments. Delete them first, or cancel the invoice instead', { code: 'has_payments' });
    await tx.update(schema.invoices).set({ deletedAt: new Date() }).where(eq(schema.invoices.id, id));
    await releaseInvoiceTime(tx, id);
    await reverseInvoicePostings(tx, actor, inv, 'deleted');
    await writeActivity(tx, { entityType: 'invoice', entityId: id, action: 'deleted', before: { number: inv.number }, actorId: actor.userId, actorType: actor.actorType });
  });
}

// ─── Invoice from time (PRD §10.3) ───────────────────────────────────────────
interface TimeInvoiceInput {
  companyId: string; from: string; to: string; projectIds: string[]; grouping: 'task' | 'user' | 'single'; currency?: string;
}
interface UnbilledRow {
  id: string; task_id: string; project_id: string; user_id: string; duration_seconds: number;
  hourly_rate: string; currency: string; task_title: string; user_name: string;
}

/** The unbilled hours of the selection, locked: a request billing the same ones waits, then finds them taken. */
async function lockUnbilledTime(tx: DbOrTx, input: TimeInvoiceInput): Promise<UnbilledRow[]> {
  // Restrict to the company's projects whose type bills a client.
  const projRows = await tx.select({ id: schema.projects.id })
    .from(schema.projects)
    .innerJoin(schema.projectTypes, eq(schema.projects.projectTypeId, schema.projectTypes.id))
    .where(and(inArray(schema.projects.id, input.projectIds), eq(schema.projects.companyId, input.companyId), eq(schema.projectTypes.revenueSource, 'client_billing'), isNull(schema.projects.deletedAt)));
  if (!projRows.length) throw err.validation('No client projects for this company in the selection');
  return await tx.execute(sql`
    select te.id, te.task_id, te.project_id, te.user_id, te.duration_seconds, te.hourly_rate, ${entryCurrency} as currency,
           t.title as task_title, u.name as user_name
    from time_entries te
    join tasks t on t.id = te.task_id
    join users u on u.id = te.user_id
    where te.project_id in (${sql.join(projRows.map((p) => sql`${p.id}`), sql`, `)})
      and te.billable = true and te.invoice_item_id is null
      and te.started_at >= ${input.from} and te.started_at < ${input.to + 'T23:59:59.999Z'}
    order by te.started_at, te.id
    for update of te`) as unknown as UnbilledRow[];
}

/** The invoice lines hours make, each with the entries it bills: grouped as asked, and by rate, so a line keeps one unit price. */
function timeLines(rows: UnbilledRow[], input: Pick<TimeInvoiceInput, 'grouping' | 'from' | 'to'>): { item: ItemInput; entryIds: string[] }[] {
  const groups = new Map<string, { description: string; seconds: number; rate: number; entryIds: string[] }>();
  for (const r of rows) {
    const rate = Number(r.hourly_rate);
    const [dimKey, description] = input.grouping === 'user' ? [`u:${r.user_id}`, `${r.user_name} – time`]
      : input.grouping === 'single' ? ['single', `Billable time ${input.from} – ${input.to}`]
      : [`t:${r.task_id}`, r.task_title];
    const key = `${dimKey}|${rate}`;
    const g = groups.get(key) ?? { description, seconds: 0, rate, entryIds: [] };
    g.seconds += Number(r.duration_seconds); g.entryIds.push(r.id);
    groups.set(key, g);
  }
  return [...groups.values()].map((g) => ({
    item: { description: g.description, quantity: round2(g.seconds / 3600), unitPrice: g.rate, taxRateId: null, source: 'time' },
    entryIds: g.entryIds,
  }));
}

/**
 * The hours one invoice can bill: an invoice has one currency, so hours whose
 * rates are in several need the caller to say which. Hours with no rate go
 * with any of them.
 */
function timeInOneCurrency(rows: UnbilledRow[], input: TimeInvoiceInput, fallback: string): { rows: UnbilledRow[]; currency: string } {
  const rated = (currency: string) => rows.filter((r) => Number(r.hourly_rate) > 0 && r.currency === currency);
  const found = [...new Set(rows.filter((r) => Number(r.hourly_rate) > 0).map((r) => r.currency))].sort();
  const picked = input.currency ?? (found.length > 1 ? undefined : found[0] ?? fallback);
  if (!picked) {
    // The totals the invoices would have, so they are worked out the same way.
    const amounts = Object.fromEntries(found.map((c) => [c, docTotals(timeLines(rated(c), input).map((l) => l.item), new Map()).total]));
    throw err.domain(`These hours are billed in ${found.join(' and ')}. Choose one currency: each gets an invoice of its own`, { code: 'several_currencies', amounts });
  }
  const billed = rows.filter((r) => !(Number(r.hourly_rate) > 0) || r.currency === picked);
  if (!billed.length) throw err.domain(`No unbilled billable time in ${picked} in this period`);
  return { rows: billed, currency: picked };
}

export async function invoiceFromTime(actor: Actor, input: TimeInvoiceInput) {
  const { db } = getDb();
  const company = await getCompanyRow(input.companyId);
  const text = await documentText({});
  const fallback = company.defaultCurrency ?? (await getWorkspace())?.defaultCurrency ?? 'USD';
  const id = ulid();
  await db.transaction(async (tx) => {
    const unbilled = await lockUnbilledTime(tx, input);
    if (!unbilled.length) throw err.domain('No unbilled billable time entries in this period');
    const { rows, currency } = timeInOneCurrency(unbilled, input, fallback);

    const lines = timeLines(rows, input);
    const items = lines.map((l) => l.item);
    const totals = docTotals(items, new Map());

    const billedFrom = [...new Set(rows.map((r) => r.project_id))];
    const number = await nextNumber('invoice', tx);
    await tx.insert(schema.invoices).values({
      id, companyId: input.companyId, projectId: billedFrom.length === 1 ? billedFrom[0] : null, number,
      status: 'draft', currency, issueDate: today(), dueDate: addDays(today(), company.paymentTermsDays ?? 14),
      subtotal: String(totals.subtotal), taxTotal: String(totals.taxTotal), total: String(totals.total),
      notes: text.notes, terms: text.terms,
      publicToken: ulid(), source: 'time', createdBy: actor.userId,
    });
    const itemIds = await insertInvoiceItems(id, items, tx);
    // Whose time this bills, kept past the entries' links (see invoiceSourceProjects).
    await tx.insert(schema.invoiceSourceProjects).values(billedFrom.map((projectId) => ({ invoiceId: id, projectId }))).onConflictDoNothing();
    for (const [i, l] of lines.entries()) {
      await tx.update(schema.timeEntries).set({ invoiceItemId: itemIds[i]! }).where(inArray(schema.timeEntries.id, l.entryIds));
    }
    await writeActivity(tx, { entityType: 'invoice', entityId: id, action: 'created', after: { number, source: 'time', total: totals.total }, actorId: actor.userId, actorType: actor.actorType });
    await publishEvent(tx, { type: 'invoice.created', aggregateType: 'invoice', aggregateId: id, payload: { number, source: 'time', companyId: input.companyId }, actorId: actor.userId, actorType: actor.actorType });
  });
  return id;
}

// ─── Payments ────────────────────────────────────────────────────────────────
async function settlement(db: DbOrTx, invoiceId: string): Promise<{ payments: number[]; creditNotes: number[] }> {
  const pays = await db.select({ amount: schema.payments.amount }).from(schema.payments).where(eq(schema.payments.invoiceId, invoiceId));
  const credits = await db.select({ amount: schema.creditNotes.amount }).from(schema.creditNotes).where(eq(schema.creditNotes.invoiceId, invoiceId));
  return { payments: pays.map((p) => Number(p.amount)), creditNotes: credits.map((c) => Number(c.amount)) };
}

/** Recompute amount_paid + status from current payments & credit notes. `inv` is the locked row. */
async function reconcileInvoice(tx: DbOrTx, inv: typeof schema.invoices.$inferSelect): Promise<{ status: string; amountPaid: number; isFullyPaid: boolean }> {
  const { payments, creditNotes } = await settlement(tx, inv.id);
  const state = computePaidState({ total: Number(inv.total), payments, creditNotes });
  let status: string;
  if (inv.status === 'canceled') status = 'canceled';
  else if (state.isFullyPaid) status = 'paid';
  else if (state.isPartiallyPaid) status = 'partially_paid';
  // Nothing settles it any more: back to what it was before the money. An
  // invoice that never went out (paid as a draft, before drafts refused
  // payments) is a draft again, not "paid" with nothing paid.
  else if (!inv.sentAt) status = 'draft';
  else status = inv.viewedAt ? 'viewed' : 'sent';
  await tx.update(schema.invoices).set({ amountPaid: String(state.amountPaid), status }).where(eq(schema.invoices.id, inv.id));
  return { status, amountPaid: state.amountPaid, isFullyPaid: state.isFullyPaid };
}

/** Only an issued invoice has a balance to settle. */
function assertSettleable(inv: { status: string }, what: 'payment' | 'credit note'): void {
  if (inv.status === 'draft') {
    throw err.domain(what === 'payment'
      ? 'This invoice is still a draft. Send it or mark it as sent before recording a payment'
      : 'This invoice is still a draft. Edit it instead of adding a credit note', { status: inv.status });
  }
  if (inv.status === 'canceled') throw err.domain(`Cannot record a ${what} on a canceled invoice`, { status: inv.status });
}

export async function listPayments(invoiceId: string) {
  const { db } = getDb();
  await getInvoiceRow(invoiceId);
  return db.select().from(schema.payments).where(eq(schema.payments.invoiceId, invoiceId)).orderBy(desc(schema.payments.date));
}

interface PaymentInput {
  amount: number; currency: string; date: string; method: string; reference?: string; notes?: string;
  received?: { amount: number; currency: string } | null;
}

/**
 * How much of the invoice a payment settles, in the invoice's currency, and
 * what arrived when that was another currency. A payment is never taken at
 * face value across currencies: 100 UAH is not 100 USD.
 */
function settledBy(inv: typeof schema.invoices.$inferSelect, input: PaymentInput, outstanding: number): { amount: number; received: { amount: number; currency: string } | null } {
  const rate = Number(inv.exchangeRate);
  if (input.currency === inv.currency) {
    const received = input.received && input.received.currency !== inv.currency ? input.received : null;
    if (received && received.currency !== inv.paymentCurrency) {
      throw err.validation(`Set ${received.currency} as the currency the client pays in, with its rate, on the invoice first`, { field: 'received' });
    }
    return { amount: round2(input.amount), received: received && { ...received, amount: round2(received.amount) } };
  }
  if (input.currency !== inv.paymentCurrency || !(rate > 0)) {
    throw err.validation(
      inv.paymentCurrency
        ? `This invoice is in ${inv.currency} and paid in ${inv.paymentCurrency}. Record the payment in one of those`
        : `This invoice is in ${inv.currency}. Record the amount it settles in ${inv.currency}, or set the currency the client pays in and its rate on the invoice`,
      { field: 'currency' },
    );
  }
  const amount = settledAmount(input.amount, rate, outstanding);
  if (!(amount > 0)) throw err.validation('That amount is worth less than a cent of the invoice', { field: 'amount' });
  return { amount, received: { amount: round2(input.amount), currency: input.currency } };
}

export async function recordPayment(actor: Actor, invoiceId: string, input: PaymentInput) {
  const { db } = getDb();
  const id = ulid();
  await db.transaction(async (tx) => {
    const inv = await lockInvoice(tx, invoiceId);
    assertSettleable(inv, 'payment');
    const { payments, creditNotes } = await settlement(tx, invoiceId);
    const { outstanding } = computePaidState({ total: Number(inv.total), payments, creditNotes });
    const { amount, received } = settledBy(inv, input, outstanding);
    if (!(amount > 0)) throw err.validation('The amount is less than a cent', { field: 'amount' });
    if (wouldOverpay({ total: Number(inv.total), existingPayments: payments, existingCreditNotes: creditNotes, newAmount: amount })) {
      throw err.domain('Payment would overpay the invoice', { total: Number(inv.total), outstanding });
    }
    await tx.insert(schema.payments).values({
      id, invoiceId, amount: String(amount), currency: inv.currency, date: input.date,
      receivedAmount: received ? String(received.amount) : null, receivedCurrency: received?.currency ?? null,
      method: input.method, reference: input.reference ?? '', notes: input.notes ?? '', createdBy: actor.userId,
    });
    const rec = await reconcileInvoice(tx, inv);
    // A payment ends the overdue spell: one still owed past its due date is overdue anew.
    await tx.update(schema.invoices).set({ overdueAnnouncedAt: null }).where(eq(schema.invoices.id, invoiceId));
    // Ledger mirror: cash in → debit Bank / credit Accounts receivable.
    await ledger.postPayment(actor, { id, amount, currency: inv.currency, date: input.date, received }, inv, tx);
    await writeActivity(tx, { entityType: 'invoice', entityId: invoiceId, action: 'payment_recorded', after: { paymentId: id, amount, status: rec.status }, actorId: actor.userId, actorType: actor.actorType });
    await publishEvent(tx, { type: 'payment.recorded', aggregateType: 'payment', aggregateId: id, payload: { invoiceId, amount, number: inv.number }, actorId: actor.userId, actorType: actor.actorType });
    if (rec.isFullyPaid) {
      await publishEvent(tx, { type: 'invoice.paid', aggregateType: 'invoice', aggregateId: invoiceId, payload: { number: inv.number, companyId: inv.companyId }, actorId: actor.userId, actorType: actor.actorType });
    }
  });
  return id;
}

export async function deletePayment(actor: Actor, paymentId: string) {
  const { db } = getDb();
  await db.transaction(async (tx) => {
    const [found] = await tx.select({ invoiceId: schema.payments.invoiceId }).from(schema.payments).where(eq(schema.payments.id, paymentId));
    if (!found) throw err.notFound('Payment not found');
    const inv = await lockInvoice(tx, found.invoiceId);
    const [pay] = await tx.delete(schema.payments).where(eq(schema.payments.id, paymentId)).returning();
    if (!pay) throw err.notFound('Payment not found');
    const rec = await reconcileInvoice(tx, inv);
    // Ledger mirror: deleting a payment reverses its Bank/AR posting.
    await ledger.reversePayment(actor, paymentId, inv.number, tx);
    await writeActivity(tx, { entityType: 'invoice', entityId: pay.invoiceId, action: 'payment_deleted', before: { paymentId, amount: pay.amount }, after: { status: rec.status }, actorId: actor.userId, actorType: actor.actorType });
  });
}

// ─── Credit notes ─────────────────────────────────────────────────────────────
export async function listCreditNotes(invoiceId: string) {
  const { db } = getDb();
  await getInvoiceRow(invoiceId);
  return db.select().from(schema.creditNotes).where(eq(schema.creditNotes.invoiceId, invoiceId)).orderBy(desc(schema.creditNotes.date));
}

export async function createCreditNote(actor: Actor, invoiceId: string, raw: { amount: number; reason: string; date: string }) {
  const { db } = getDb();
  // Cents are settled once, before anything is checked, stored or booked.
  const input = { ...raw, amount: round2(raw.amount) };
  if (!(input.amount > 0)) throw err.validation('The amount is less than a cent', { field: 'amount' });
  const id = ulid();
  await db.transaction(async (tx) => {
    const inv = await lockInvoice(tx, invoiceId);
    assertSettleable(inv, 'credit note');
    const { payments, creditNotes } = await settlement(tx, invoiceId);
    if (wouldOverpay({ total: Number(inv.total), existingPayments: payments, existingCreditNotes: creditNotes, newAmount: input.amount })) {
      throw err.domain('Credit note would exceed the invoice balance', { total: Number(inv.total) });
    }
    await tx.insert(schema.creditNotes).values({
      id, invoiceId, amount: String(input.amount), reason: input.reason, date: input.date, createdBy: actor.userId,
    });
    const rec = await reconcileInvoice(tx, inv);
    // Ledger mirror: the client owes less and we earned less.
    await ledger.postCreditNote(actor, { id, amount: input.amount, date: input.date }, inv, tx);
    await writeActivity(tx, { entityType: 'invoice', entityId: invoiceId, action: 'credit_note_created', after: { creditNoteId: id, amount: input.amount, status: rec.status }, actorId: actor.userId, actorType: actor.actorType });
    if (rec.isFullyPaid) {
      await publishEvent(tx, { type: 'invoice.paid', aggregateType: 'invoice', aggregateId: invoiceId, payload: { number: inv.number, companyId: inv.companyId, viaCreditNote: true }, actorId: actor.userId, actorType: actor.actorType });
    }
  });
  return id;
}

/** Take back a credit note issued by mistake: the balance and the ledger return to what they were. */
export async function deleteCreditNote(actor: Actor, creditNoteId: string) {
  const { db } = getDb();
  await db.transaction(async (tx) => {
    const [found] = await tx.select({ invoiceId: schema.creditNotes.invoiceId }).from(schema.creditNotes).where(eq(schema.creditNotes.id, creditNoteId));
    if (!found) throw err.notFound('Credit note not found');
    const inv = await lockInvoice(tx, found.invoiceId);
    const [note] = await tx.delete(schema.creditNotes).where(eq(schema.creditNotes.id, creditNoteId)).returning();
    if (!note) throw err.notFound('Credit note not found');
    const rec = await reconcileInvoice(tx, inv);
    await ledger.reverseCreditNote(actor, creditNoteId, inv.number, tx);
    await writeActivity(tx, { entityType: 'invoice', entityId: note.invoiceId, action: 'credit_note_deleted', before: { creditNoteId, amount: note.amount }, after: { status: rec.status }, actorId: actor.userId, actorType: actor.actorType });
  });
}

// ─── Quotes ────────────────────────────────────────────────────────────────
export async function listQuotes(params: { status?: string; companyId?: string; projectId?: string; limit: number }) {
  const { db } = getDb();
  return db.select().from(schema.quotes).where(and(
    isNull(schema.quotes.deletedAt),
    params.status ? eq(schema.quotes.status, params.status) : undefined,
    params.companyId ? eq(schema.quotes.companyId, params.companyId) : undefined,
    params.projectId ? eq(schema.quotes.projectId, params.projectId) : undefined,
  )).orderBy(desc(schema.quotes.createdAt)).limit(params.limit + 1);
}

export async function getQuoteRow(id: string) {
  const { db } = getDb();
  const [q] = await db.select().from(schema.quotes).where(and(eq(schema.quotes.id, id), isNull(schema.quotes.deletedAt)));
  if (!q) throw err.notFound('Quote not found');
  return q;
}

export async function getQuote(id: string) {
  const { db } = getDb();
  const q = await getQuoteRow(id);
  const items = await db.select().from(schema.quoteItems).where(eq(schema.quoteItems.quoteId, id)).orderBy(schema.quoteItems.position);
  return { ...q, items };
}

export async function createQuote(actor: Actor, input: any) {
  const { db } = getDb();
  if (input.projectId) await assertClientProject(input.projectId);
  await getCompanyRow(input.companyId);
  const items: ItemInput[] = input.items ?? [];
  const rateMap = await resolveTaxRates(items);
  const totals = docTotals(items, rateMap, input.discountType, input.discountValue, input.discountBeforeTax);
  const id = ulid();
  const number = await nextNumber('quote');
  const text = await documentText(input);
  await db.insert(schema.quotes).values({
    id, companyId: input.companyId, projectId: input.projectId ?? null, number, status: 'draft',
    currency: input.currency, issueDate: input.issueDate, validUntil: input.validUntil ?? null, language: input.language,
    discountType: input.discountType, discountValue: String(input.discountValue ?? 0), subtotal: String(totals.subtotal),
    taxTotal: String(totals.taxTotal), total: String(totals.total), notes: text.notes, terms: text.terms,
    publicToken: ulid(), customFields: input.customFields ?? {}, createdBy: actor.userId,
  });
  await insertQuoteItems(id, items);
  await writeActivity(db, { entityType: 'quote', entityId: id, action: 'created', after: { number, total: totals.total }, actorId: actor.userId, actorType: actor.actorType });
  return id;
}

export async function updateQuote(actor: Actor, id: string, input: any) {
  const { db } = getDb();
  const before = await getQuoteRow(id);
  assertVersion(before, input.version, before);
  if (before.status !== 'draft') throw err.domain('A quote is not editable after it has been sent; duplicate it instead', { status: before.status });
  if (input.projectId) await assertClientProject(input.projectId);

  const patch: Record<string, unknown> = {};
  for (const k of ['projectId', 'currency', 'issueDate', 'validUntil', 'language', 'notes', 'terms', 'customFields']) {
    if (input[k] !== undefined) patch[k] = input[k];
  }
  const itemsChanged = input.items !== undefined;
  const discountChanged = ['discountType', 'discountValue'].some((k) => input[k] !== undefined);
  if (itemsChanged || discountChanged) {
    const items: ItemInput[] = itemsChanged
      ? input.items
      : (await db.select().from(schema.quoteItems).where(eq(schema.quoteItems.quoteId, id))).map((r) => ({
          description: r.description, quantity: Number(r.quantity), unitPrice: Number(r.unitPrice), taxRateId: r.taxRateId, position: Number(r.position),
        }));
    const discountType = input.discountType ?? before.discountType;
    const discountValue = input.discountValue ?? Number(before.discountValue);
    const rateMap = await resolveTaxRates(items);
    const totals = docTotals(items, rateMap, discountType, discountValue, true);
    patch.discountType = discountType;
    patch.discountValue = String(discountValue);
    patch.subtotal = String(totals.subtotal);
    patch.taxTotal = String(totals.taxTotal);
    patch.total = String(totals.total);
    if (itemsChanged) {
      await db.delete(schema.quoteItems).where(eq(schema.quoteItems.quoteId, id));
      await insertQuoteItems(id, items);
    }
  }
  await db.update(schema.quotes).set(patch).where(and(eq(schema.quotes.id, id), eq(schema.quotes.version, before.version)));
  await writeActivity(db, { entityType: 'quote', entityId: id, action: 'updated', before, after: patch, actorId: actor.userId, actorType: actor.actorType });
  return getQuote(id);
}

export async function sendQuote(actor: Actor, id: string, opts: { to?: string; subject?: string; body?: string; senderId?: string }) {
  const { db } = getDb();
  const q = await getQuoteRow(id);
  if (['accepted', 'declined', 'expired'].includes(q.status)) throw err.domain(`Cannot send a ${q.status} quote`);
  const company = await getCompanyRow(q.companyId);
  const workspace = await getWorkspace();
  const items = await db.select().from(schema.quoteItems).where(eq(schema.quoteItems.quoteId, id)).orderBy(schema.quoteItems.position);
  const pdf = await renderQuotePdf({ ...q, taxRateName: await taxRateLabel(items) }, items, company, workspace);

  const isFirstSend = q.status === 'draft';
  if (isFirstSend) assertTransition(QUOTE_TRANSITIONS, q.status, 'sent');

  const to = (opts.to ?? company.billingEmail ?? '').trim();
  if (!to) throw err.validation('No recipient: set the company\'s billing email or enter an address', { field: 'to' });
  const sender = await documentSender(opts.senderId);
  const link = `${env.appUrl}/q/${q.publicToken}`;
  const branding = await loadBranding();
  const locale = asLocale(q.language);
  const vars = { number: q.number, workspace: branding.workspaceName, amount: formatMoney(q.total, q.currency) };
  const rendered = renderEmail({
    locale,
    branding,
    heading: tr(locale, 'quote.heading', vars),
    paragraphs: [opts.body?.trim() || tr(locale, 'quote.body', vars)],
    cta: { label: tr(locale, 'quote.cta'), url: link },
    note: tr(locale, 'quote.attached'),
  });
  const subject = opts.subject?.trim() || tr(locale, 'quote.subject', vars);
  try {
    await sendEmailNow({
      to,
      senderId: sender.id,
      subject,
      body: rendered.text,
      html: rendered.html,
      attachments: [{ filename: `${q.number}.pdf`, content: pdf, contentType: 'application/pdf' }],
    });
  } catch (e) {
    deliveryError(e);
  }

  if (isFirstSend) {
    await db.update(schema.quotes).set({ status: 'sent' }).where(and(eq(schema.quotes.id, id), eq(schema.quotes.version, q.version)));
  }
  await writeActivity(db, { entityType: 'quote', entityId: id, action: 'sent', before: { status: q.status }, after: { status: 'sent', to, from: sender.smtp.from, senderId: sender.id }, actorId: actor.userId, actorType: actor.actorType });
  return getQuote(id);
}

export async function convertQuote(actor: Actor, id: string) {
  const { db } = getDb();
  const q = await getQuoteRow(id);
  if (q.convertedInvoiceId) throw err.domain('Quote already converted', { invoiceId: q.convertedInvoiceId });
  const items = await db.select().from(schema.quoteItems).where(eq(schema.quoteItems.quoteId, id)).orderBy(schema.quoteItems.position);
  const company = await getCompanyRow(q.companyId);
  const invoiceId = ulid();
  const number = await nextNumber('invoice');
  const dueDate = addDays(today(), company.paymentTermsDays ?? 14);
  await db.insert(schema.invoices).values({
    id: invoiceId, companyId: q.companyId, projectId: q.projectId, quoteId: q.id, number, status: 'draft',
    currency: q.currency, issueDate: today(), dueDate, language: q.language, discountType: q.discountType,
    discountValue: q.discountValue, subtotal: q.subtotal, taxTotal: q.taxTotal, total: q.total,
    notes: q.notes, terms: q.terms, publicToken: ulid(), source: 'quote', createdBy: actor.userId,
  });
  await insertInvoiceItems(invoiceId, items.map((r) => ({
    description: r.description, quantity: Number(r.quantity), unitPrice: Number(r.unitPrice), taxRateId: r.taxRateId, position: Number(r.position), source: 'quote',
  })));
  await db.update(schema.quotes).set({ convertedInvoiceId: invoiceId }).where(eq(schema.quotes.id, id));
  await writeActivity(db, { entityType: 'invoice', entityId: invoiceId, action: 'created', after: { fromQuote: id, number }, actorId: actor.userId, actorType: actor.actorType });
  await emit({ type: 'invoice.created', aggregateType: 'invoice', aggregateId: invoiceId, payload: { number, source: 'quote', quoteId: id, companyId: q.companyId }, actorId: actor.userId, actorType: actor.actorType });
  return invoiceId;
}

export async function getQuotePdfBuffer(id: string): Promise<{ buffer: Buffer; number: string }> {
  const { db } = getDb();
  const q = await getQuoteRow(id);
  const company = await getCompanyRow(q.companyId);
  const workspace = await getWorkspace();
  const items = await db.select().from(schema.quoteItems).where(eq(schema.quoteItems.quoteId, id)).orderBy(schema.quoteItems.position);
  return { buffer: await renderQuotePdf({ ...q, taxRateName: await taxRateLabel(items) }, items, company, workspace), number: q.number };
}

export async function softDeleteQuote(actor: Actor, id: string) {
  const { db } = getDb();
  await getQuoteRow(id);
  await db.update(schema.quotes).set({ deletedAt: new Date() }).where(eq(schema.quotes.id, id));
  await writeActivity(db, { entityType: 'quote', entityId: id, action: 'deleted', actorId: actor.userId, actorType: actor.actorType });
}

// ─── Recurring invoices ───────────────────────────────────────────────────────
export async function listRecurring() {
  const { db } = getDb();
  return db.select().from(schema.recurringInvoices).orderBy(desc(schema.recurringInvoices.createdAt));
}

export async function createRecurring(actor: Actor, input: any) {
  const { db } = getDb();
  if (input.projectId) await assertClientProject(input.projectId);
  await getCompanyRow(input.companyId);
  const id = ulid();
  await db.insert(schema.recurringInvoices).values({
    id, companyId: input.companyId, projectId: input.projectId ?? null, frequency: input.frequency,
    nextIssueDate: input.nextIssueDate, itemsTemplate: input.itemsTemplate ?? [], autoSend: input.autoSend ?? false,
    currency: input.currency, endDate: input.endDate ?? null, status: 'active',
  });
  await writeActivity(db, { entityType: 'recurring_invoice', entityId: id, action: 'created', after: input, actorId: actor.userId, actorType: actor.actorType });
  return id;
}

export async function updateRecurring(actor: Actor, id: string, input: any) {
  const { db } = getDb();
  const [before] = await db.select().from(schema.recurringInvoices).where(eq(schema.recurringInvoices.id, id));
  if (!before) throw err.notFound('Recurring invoice not found');
  const patch: Record<string, unknown> = {};
  for (const k of ['frequency', 'nextIssueDate', 'autoSend', 'itemsTemplate', 'currency', 'endDate', 'status']) {
    if (input[k] !== undefined) patch[k] = input[k];
  }
  await db.update(schema.recurringInvoices).set(patch).where(eq(schema.recurringInvoices.id, id));
  await writeActivity(db, { entityType: 'recurring_invoice', entityId: id, action: 'updated', before, after: patch, actorId: actor.userId, actorType: actor.actorType });
  return { ...before, ...patch };
}

export async function deleteRecurring(actor: Actor, id: string) {
  const { db } = getDb();
  await db.delete(schema.recurringInvoices).where(eq(schema.recurringInvoices.id, id));
  await writeActivity(db, { entityType: 'recurring_invoice', entityId: id, action: 'deleted', actorId: actor.userId, actorType: actor.actorType });
}

// ─── Recurring payments / subscriptions ─────────────────────────────────────
/** Advance a YYYY-MM-DD date by one recurring-payment interval (UTC). */
export function advanceRecurringDate(date: string, interval: string): string {
  if (interval === 'monthly') return addMonthsIso(date, 1);
  if (interval === 'quarterly') return addMonthsIso(date, 3);
  if (interval === 'yearly') return addMonthsIso(date, 12);
  const d = new Date(date + 'T00:00:00Z');
  if (interval === 'weekly') d.setUTCDate(d.getUTCDate() + 7);
  return d.toISOString().slice(0, 10);
}

/** Per-interval monthly-equivalent factor for summary normalization. */
function monthlyFactor(interval: string): number {
  switch (interval) {
    case 'weekly': return 52 / 12;
    case 'monthly': return 1;
    case 'quarterly': return 1 / 3;
    case 'yearly': return 1 / 12;
    default: return 1;
  }
}

export async function listRecurringPayments(params: { active?: string }) {
  const { db } = getDb();
  const activeFilter = params.active === undefined
    ? undefined
    : eq(schema.recurringPayments.isActive, params.active === 'true' || params.active === '1');
  return db.select().from(schema.recurringPayments).where(and(
    isNull(schema.recurringPayments.deletedAt),
    activeFilter,
  )).orderBy(asc(schema.recurringPayments.nextDate));
}

async function loadRecurringPayment(id: string) {
  const { db } = getDb();
  const [row] = await db.select().from(schema.recurringPayments)
    .where(and(eq(schema.recurringPayments.id, id), isNull(schema.recurringPayments.deletedAt)));
  if (!row) throw err.notFound('Recurring payment not found');
  return row;
}

export async function createRecurringPayment(actor: Actor, input: any): Promise<string> {
  const { db } = getDb();
  const id = ulid();
  await db.insert(schema.recurringPayments).values({
    id,
    name: input.name,
    vendor: input.vendor ?? null,
    companyId: input.companyId ?? null,
    amount: String(input.amount),
    currency: input.currency ?? 'USD',
    interval: input.interval,
    nextDate: input.nextDate,
    category: input.category ?? null,
    notes: input.notes ?? null,
    isActive: input.isActive ?? true,
    autoCreateExpense: input.autoCreateExpense ?? false,
    createdBy: actor.userId,
  });
  await writeActivity(db, { entityType: 'recurring_payment', entityId: id, action: 'created', after: input, actorId: actor.userId, actorType: actor.actorType });
  return id;
}

export async function updateRecurringPayment(actor: Actor, id: string, input: any) {
  const { db } = getDb();
  const before = await loadRecurringPayment(id);
  assertVersion(before, input.version, before);
  const patch: Record<string, unknown> = {};
  for (const k of ['name', 'vendor', 'companyId', 'currency', 'interval', 'nextDate', 'category', 'notes', 'isActive', 'autoCreateExpense']) {
    if (input[k] !== undefined) patch[k] = input[k];
  }
  if (input.amount !== undefined) patch.amount = String(input.amount);
  await db.update(schema.recurringPayments).set(patch)
    .where(and(eq(schema.recurringPayments.id, id), eq(schema.recurringPayments.version, before.version)));
  await writeActivity(db, { entityType: 'recurring_payment', entityId: id, action: 'updated', before, after: patch, actorId: actor.userId, actorType: actor.actorType });
  return loadRecurringPayment(id);
}

export async function deleteRecurringPayment(actor: Actor, id: string) {
  const { db } = getDb();
  await loadRecurringPayment(id);
  await db.update(schema.recurringPayments).set({ deletedAt: new Date() }).where(eq(schema.recurringPayments.id, id));
  await writeActivity(db, { entityType: 'recurring_payment', entityId: id, action: 'deleted', actorId: actor.userId, actorType: actor.actorType });
}

/** Monthly-normalized totals per currency + upcoming payments in the next 30 days. */
export async function recurringPaymentsSummary() {
  const { db } = getDb();
  const rows = await db.select().from(schema.recurringPayments).where(and(
    isNull(schema.recurringPayments.deletedAt),
    eq(schema.recurringPayments.isActive, true),
  ));
  const monthlyTotal: Record<string, number> = {};
  for (const r of rows) {
    const amt = Number(r.amount) * monthlyFactor(r.interval);
    monthlyTotal[r.currency] = Math.round(((monthlyTotal[r.currency] ?? 0) + amt) * 100) / 100;
  }
  const now = new Date();
  const horizon = new Date(now.getTime());
  horizon.setUTCDate(horizon.getUTCDate() + 30);
  const todayStr = now.toISOString().slice(0, 10);
  const horizonStr = horizon.toISOString().slice(0, 10);
  const upcoming = rows
    .filter((r) => r.nextDate >= todayStr && r.nextDate <= horizonStr)
    .sort((a, b) => a.nextDate.localeCompare(b.nextDate))
    .map((r) => ({ id: r.id, name: r.name, amount: Number(r.amount), currency: r.currency, date: r.nextDate }));
  return { monthlyTotal, upcoming };
}

// ─── Expenses ─────────────────────────────────────────────────────────────────
export async function listExpenses(params: { projectId?: string; companyId?: string }) {
  const { db } = getDb();
  return db.select().from(schema.expenses).where(and(
    isNull(schema.expenses.deletedAt),
    params.projectId ? eq(schema.expenses.projectId, params.projectId) : undefined,
    params.companyId ? eq(schema.expenses.companyId, params.companyId) : undefined,
  )).orderBy(desc(schema.expenses.date));
}

export async function createExpense(actor: Actor, input: any) {
  if (input.projectId) await assertLiveProject(input.projectId);
  // Everyone with finance.read opens an expense's receipt: only a file of the
  // caller's own upload may be named, or any attachment id read as a receipt.
  await assertAttachable(actor, input.attachmentId);
  const { db } = getDb();
  const id = ulid();
  await db.insert(schema.expenses).values({
    id, companyId: input.companyId ?? null, projectId: input.projectId ?? null, categoryId: input.categoryId ?? null,
    amount: String(input.amount), currency: input.currency, date: input.date, description: input.description ?? '',
    attachmentId: input.attachmentId ?? null, billable: input.billable ?? false, markup: String(input.markup ?? 0), createdBy: actor.userId,
  });
  // Ledger mirror: debit the category's expense account / credit Bank.
  await ledger.postExpense(actor, {
    id, amount: String(input.amount), currency: input.currency, date: input.date,
    description: input.description ?? '', categoryId: input.categoryId ?? null,
    projectId: input.projectId ?? null, companyId: input.companyId ?? null,
  });
  await writeActivity(db, { entityType: 'expense', entityId: id, action: 'created', after: input, actorId: actor.userId, actorType: actor.actorType });
  return id;
}

export async function updateExpense(actor: Actor, id: string, input: any) {
  const { db } = getDb();
  const [before] = await db.select().from(schema.expenses).where(and(eq(schema.expenses.id, id), isNull(schema.expenses.deletedAt)));
  if (!before) throw err.notFound('Expense not found');
  // The receipt it names already is fine; a new one has to be the caller's own upload.
  if (input.attachmentId !== undefined) await assertAttachable(actor, input.attachmentId, before.attachmentId);
  const patch: Record<string, unknown> = {};
  for (const k of ['companyId', 'projectId', 'categoryId', 'currency', 'date', 'description', 'attachmentId', 'billable']) {
    if (input[k] !== undefined) patch[k] = input[k];
  }
  if (input.amount !== undefined) patch.amount = String(input.amount);
  if (input.markup !== undefined) patch.markup = String(input.markup);
  await db.update(schema.expenses).set(patch).where(eq(schema.expenses.id, id));
  // Ledger mirror: money-relevant edits reverse the old posting and re-post.
  const after = { ...before, ...patch } as typeof before;
  const moneyChanged = (['amount', 'currency', 'date', 'categoryId', 'projectId', 'companyId'] as const)
    .some((k) => patch[k] !== undefined && patch[k] !== before[k]);
  if (moneyChanged) {
    await ledger.repostExpense(actor, {
      id, amount: String(after.amount), currency: after.currency, date: after.date,
      description: after.description ?? '', categoryId: after.categoryId, projectId: after.projectId, companyId: after.companyId,
    });
  }
  await writeActivity(db, { entityType: 'expense', entityId: id, action: 'updated', before, after: patch, actorId: actor.userId, actorType: actor.actorType });
  return { ...before, ...patch };
}

export async function deleteExpense(actor: Actor, id: string) {
  const { db } = getDb();
  await db.update(schema.expenses).set({ deletedAt: new Date() }).where(eq(schema.expenses.id, id));
  // Ledger mirror: soft delete reverses the expense posting.
  await ledger.reverseExpense(actor, id);
  await writeActivity(db, { entityType: 'expense', entityId: id, action: 'deleted', actorId: actor.userId, actorType: actor.actorType });
}

export async function listExpenseCategories() {
  const { db } = getDb();
  return db.select().from(schema.expenseCategories).orderBy(schema.expenseCategories.name);
}
export async function createExpenseCategory(input: any) {
  const { db } = getDb();
  const id = ulid();
  await db.insert(schema.expenseCategories).values({ id, name: input.name, accountId: input.accountId ?? null });
  return id;
}
export async function updateExpenseCategory(id: string, input: any) {
  const { db } = getDb();
  const [before] = await db.select().from(schema.expenseCategories).where(eq(schema.expenseCategories.id, id));
  if (!before) throw err.notFound('Expense category not found');
  const patch: Record<string, unknown> = {};
  if (input.name !== undefined) patch.name = input.name;
  if (input.accountId !== undefined) patch.accountId = input.accountId;
  if (Object.keys(patch).length) await db.update(schema.expenseCategories).set(patch).where(eq(schema.expenseCategories.id, id));
  const [after] = await db.select().from(schema.expenseCategories).where(eq(schema.expenseCategories.id, id));
  return after;
}
export async function deleteExpenseCategory(id: string) {
  const { db } = getDb();
  await db.delete(schema.expenseCategories).where(eq(schema.expenseCategories.id, id));
}

// ─── Settings: tax rates / reminders / email templates / number sequences ──────
export async function listTaxRates() {
  const { db } = getDb();
  return db.select().from(schema.taxRates).orderBy(schema.taxRates.name);
}
export async function createTaxRate(input: any) {
  const { db } = getDb();
  const id = ulid();
  await db.insert(schema.taxRates).values({ id, name: input.name, ratePercent: String(input.ratePercent) });
  return id;
}
export async function updateTaxRate(id: string, input: any) {
  const { db } = getDb();
  const patch: Record<string, unknown> = {};
  if (input.name !== undefined) patch.name = input.name;
  if (input.ratePercent !== undefined) patch.ratePercent = String(input.ratePercent);
  await db.update(schema.taxRates).set(patch).where(eq(schema.taxRates.id, id));
}
export async function deleteTaxRate(id: string) {
  const { db } = getDb();
  await db.delete(schema.taxRates).where(eq(schema.taxRates.id, id));
}

export async function listReminderRules() {
  const { db } = getDb();
  return db.select().from(schema.reminderRules).orderBy(schema.reminderRules.offsetDays);
}
export async function createReminderRule(input: any) {
  const { db } = getDb();
  const id = ulid();
  await db.insert(schema.reminderRules).values({ id, offsetDays: input.offsetDays, templateId: input.templateId ?? null, active: input.active ?? true });
  return id;
}
export async function updateReminderRule(id: string, input: any) {
  const { db } = getDb();
  const patch: Record<string, unknown> = {};
  for (const k of ['offsetDays', 'templateId', 'active']) if (input[k] !== undefined) patch[k] = input[k];
  await db.update(schema.reminderRules).set(patch).where(eq(schema.reminderRules.id, id));
}
export async function deleteReminderRule(id: string) {
  const { db } = getDb();
  await db.delete(schema.reminderRules).where(eq(schema.reminderRules.id, id));
}

export async function listEmailTemplates() {
  const { db } = getDb();
  return db.select().from(schema.emailTemplates).orderBy(schema.emailTemplates.type);
}
export async function createEmailTemplate(input: any) {
  const { db } = getDb();
  const id = ulid();
  await db.insert(schema.emailTemplates).values({ id, type: input.type, subject: input.subject, body: input.body });
  return id;
}
export async function updateEmailTemplate(id: string, input: any) {
  const { db } = getDb();
  const patch: Record<string, unknown> = {};
  for (const k of ['type', 'subject', 'body']) if (input[k] !== undefined) patch[k] = input[k];
  await db.update(schema.emailTemplates).set(patch).where(eq(schema.emailTemplates.id, id));
}
export async function deleteEmailTemplate(id: string) {
  const { db } = getDb();
  await db.delete(schema.emailTemplates).where(eq(schema.emailTemplates.id, id));
}

export async function listNumberSequences() {
  const { db } = getDb();
  return db.select().from(schema.numberSequences).orderBy(schema.numberSequences.docType);
}
export async function updateNumberSequence(input: any) {
  const { db } = getDb();
  // Update the pattern/reset for the current period's sequence (or all periods of a docType).
  await db.update(schema.numberSequences)
    .set({ pattern: input.pattern, resetPeriod: input.resetPeriod })
    .where(eq(schema.numberSequences.docType, input.docType));
  return listNumberSequences();
}

// ─── Finance dashboard (PRD §11.9) ─────────────────────────────────────────────
export async function financeDashboard(params: { from?: string; to?: string }) {
  const { db } = getDb();
  const asOf = today();
  const from = params.from ?? asOf.slice(0, 4) + '-01-01';
  const to = params.to ?? asOf;

  // Open invoices (unpaid, not draft/canceled) with outstanding net of credit notes.
  const openRows = await db.execute(sql`
    select i.id, i.number, i.company_id, c.name as company_name, i.currency, i.due_date,
      (i.total - i.amount_paid - coalesce((select sum(cn.amount) from credit_notes cn where cn.invoice_id = i.id),0)) as outstanding
    from invoices i join companies c on c.id = i.company_id
    where i.deleted_at is null and i.status in ('sent','viewed','partially_paid')
  `) as any[];
  const open = openRows
    .map((r) => ({ id: r.id, number: r.number, companyId: r.company_id, companyName: r.company_name, currency: r.currency, dueDate: r.due_date, outstanding: Number(r.outstanding) }))
    .filter((r) => r.outstanding > 0);

  const receivablesTotal: Record<string, number> = {};
  for (const r of open) receivablesTotal[r.currency] = round2((receivablesTotal[r.currency] ?? 0) + r.outstanding);

  // An invoice without a due date is open but never overdue: it counts in the
  // receivables total, sits in the current bucket and has no expected-payment day.
  const dated = open.filter((r): r is typeof r & { dueDate: string } => !!r.dueDate);
  const aging = computeAging(open.map((r) => ({ currency: r.currency, outstanding: r.outstanding, dueDate: r.dueDate ?? asOf })), asOf);

  // Invoiced / paid within the period (by issue date).
  const period = await db.execute(sql`
    select currency, coalesce(sum(total),0) as invoiced, coalesce(sum(amount_paid),0) as paid
    from invoices where deleted_at is null and status <> 'canceled' and issue_date >= ${from} and issue_date <= ${to}
    group by currency`) as any[];

  const overdue = dated.filter((r) => r.dueDate < asOf).sort((a, b) => a.dueDate.localeCompare(b.dueDate));

  // Expected payments grouped by due date.
  const expectedMap = new Map<string, Record<string, number>>();
  for (const r of dated) {
    const bucket: Record<string, number> = expectedMap.get(r.dueDate) ?? {};
    bucket[r.currency] = round2((bucket[r.currency] ?? 0) + r.outstanding);
    expectedMap.set(r.dueDate, bucket);
  }
  const expectedPayments = [...expectedMap.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([dueDate, byCurrency]) => ({ dueDate, byCurrency }));

  // Top debtors.
  const debtorMap = new Map<string, { companyId: string; companyName: string; byCurrency: Record<string, number> }>();
  for (const r of open) {
    const d: { companyId: string; companyName: string; byCurrency: Record<string, number> } =
      debtorMap.get(r.companyId) ?? { companyId: r.companyId, companyName: r.companyName, byCurrency: {} };
    d.byCurrency[r.currency] = round2((d.byCurrency[r.currency] ?? 0) + r.outstanding);
    debtorMap.set(r.companyId, d);
  }
  const topDebtors = [...debtorMap.values()]
    .sort((a, b) => Object.values(b.byCurrency).reduce((s, v) => s + v, 0) - Object.values(a.byCurrency).reduce((s, v) => s + v, 0))
    .slice(0, 10);

  const [unbilled] = await db.execute(sql`
    select coalesce(sum(duration_seconds),0)/3600.0 as hours
    from time_entries te where ${isUnbilled}`) as any[];

  return {
    asOf,
    period: { from, to },
    receivables: { total: receivablesTotal, aging },
    invoicedPaid: period.map((r: any) => ({ currency: r.currency, invoiced: Number(r.invoiced), paid: Number(r.paid) })),
    overdue,
    expectedPayments,
    topDebtors,
    unbilledBillableHours: round2(Number(unbilled?.hours ?? 0)),
  };
}

// ─── Profitability (PRD §11.10) ────────────────────────────────────────────────
export async function profitability(params: { scope: 'project' | 'client' | 'labor'; from?: string; to?: string; projectId?: string; companyId?: string }) {
  const { db } = getDb();
  const from = params.from ?? '0001-01-01';
  const to = params.to ?? '9999-12-31';
  const toEnd = to + 'T23:59:59.999Z';

  if (params.scope === 'project') {
    const projects = await db.select({
      id: schema.projects.id, name: schema.projects.name,
      typeId: schema.projectTypes.id, typeName: schema.projectTypes.name, revenueSource: schema.projectTypes.revenueSource,
    }).from(schema.projects)
      .innerJoin(schema.projectTypes, eq(schema.projects.projectTypeId, schema.projectTypes.id))
      .where(and(
        isNull(schema.projects.deletedAt),
        params.projectId ? eq(schema.projects.id, params.projectId) : undefined,
        params.companyId ? eq(schema.projects.companyId, params.companyId) : undefined,
      ));
    const out = [];
    for (const p of projects) {
      out.push(await projectProfit(p, from, to, toEnd));
    }
    return { scope: 'project', from: params.from ?? null, to: params.to ?? null, rows: out };
  }

  if (params.scope === 'client') {
    const companies = await db.select().from(schema.companies).where(and(
      isNull(schema.companies.deletedAt),
      params.companyId ? eq(schema.companies.id, params.companyId) : undefined,
    ));
    const rows = [];
    for (const c of companies) {
      const projs = await db.select({
        id: schema.projects.id, name: schema.projects.name,
        typeId: schema.projectTypes.id, typeName: schema.projectTypes.name, revenueSource: schema.projectTypes.revenueSource,
      }).from(schema.projects)
        .innerJoin(schema.projectTypes, eq(schema.projects.projectTypeId, schema.projectTypes.id))
        .where(and(eq(schema.projects.companyId, c.id), isNull(schema.projects.deletedAt)));
      if (!projs.length) continue;
      let revenue = 0, laborCost = 0, expenseCost = 0;
      for (const p of projs) {
        const pr = await projectProfit(p, from, to, toEnd);
        revenue += pr.revenue; laborCost += pr.laborCost; expenseCost += pr.expenseCost;
      }
      rows.push({ companyId: c.id, companyName: c.name, ...computeProfitability({ revenue, laborCost, expenseCost }) });
    }
    rows.sort((a, b) => b.margin - a.margin);
    return { scope: 'client', from: params.from ?? null, to: params.to ?? null, rows };
  }

  // labor scope: cost by employee + billable/non-billable money + utilization.
  const [ohs] = await db.select().from(schema.overheadSettings).orderBy(desc(schema.overheadSettings.effectiveFrom)).limit(1);
  const hoursPerWeek = ohs ? Number(ohs.workingHoursPerWeek) : 40;
  const weeks = params.from && params.to ? Math.max(1, (Date.parse(toEnd) - Date.parse(from)) / (7 * 86400000)) : 0;
  const availableHours = round2(hoursPerWeek * weeks);

  const rows = await db.execute(sql`
    select te.user_id, u.name as user_name,
      coalesce(sum(te.duration_seconds),0)/3600.0 as total_hours,
      coalesce(sum(te.duration_seconds) filter (where te.billable),0)/3600.0 as billable_hours,
      coalesce(sum(te.duration_seconds) filter (where not te.billable),0)/3600.0 as nonbillable_hours,
      coalesce(sum(te.duration_seconds/3600.0 * te.cost_rate),0) as labor_cost,
      coalesce(sum(te.duration_seconds/3600.0 * te.cost_rate) filter (where te.billable),0) as billable_cost,
      coalesce(sum(te.duration_seconds/3600.0 * te.cost_rate) filter (where not te.billable),0) as nonbillable_cost
    from time_entries te join users u on u.id = te.user_id
    where te.started_at >= ${from} and te.started_at < ${toEnd}
    group by te.user_id, u.name
    order by labor_cost desc`) as any[];

  return {
    scope: 'labor',
    from: params.from ?? null,
    to: params.to ?? null,
    availableHoursPerPerson: availableHours,
    rows: rows.map((r: any) => ({
      userId: r.user_id,
      userName: r.user_name,
      totalHours: round2(Number(r.total_hours)),
      billableHours: round2(Number(r.billable_hours)),
      nonBillableHours: round2(Number(r.nonbillable_hours)),
      laborCost: round2(Number(r.labor_cost)),
      billableCost: round2(Number(r.billable_cost)),
      nonBillableCost: round2(Number(r.nonbillable_cost)),
      utilization: utilization(Number(r.billable_hours), availableHours),
    })),
  };
}

async function projectProfit(
  p: { id: string; name: string; typeId: string; typeName: string; revenueSource: string },
  from: string, to: string, toEnd: string,
) {
  const { db } = getDb();
  const projectId = p.id;
  // Labor cost & billable value from time entries in the period.
  const [t] = await db.execute(sql`
    select coalesce(sum(duration_seconds/3600.0 * cost_rate),0) as labor_cost,
           coalesce(sum(duration_seconds/3600.0 * hourly_rate) filter (where billable),0) as billable_value
    from time_entries where project_id = ${projectId} and started_at >= ${from} and started_at < ${toEnd}`) as any[];
  // Invoiced revenue (issued within period, not canceled).
  const [inv] = await db.execute(sql`
    select coalesce(sum(total),0) as invoiced
    from invoices where project_id = ${projectId} and deleted_at is null and status <> 'canceled' and issue_date >= ${from} and issue_date <= ${to}`) as any[];
  // Expense cost (base amount of all project expenses in period).
  const [ex] = await db.execute(sql`
    select coalesce(sum(amount),0) as expense_cost
    from expenses where project_id = ${projectId} and deleted_at is null and date >= ${from} and date <= ${to}`) as any[];

  const laborCost = Number(t?.labor_cost ?? 0);
  const expenseCost = Number(ex?.expense_cost ?? 0);
  const invoiced = Number(inv?.invoiced ?? 0);
  const billableValue = Number(t?.billable_value ?? 0);
  // Revenue depends on the project type's revenueSource (PRD §5.4):
  //   none           → pure cost, zero revenue
  //   client_billing → invoiced (or billable value while nothing is invoiced yet)
  //   direct         → net credits on revenue accounts in the ledger (manual
  //                    income and other direct postings attributed to the project)
  let revenue: number;
  if (p.revenueSource === 'none') revenue = 0;
  else if (p.revenueSource === 'direct') revenue = await ledger.projectDirectRevenue(projectId, from, to);
  else revenue = invoiced > 0 ? invoiced : billableValue;
  const profit = computeProfitability({ revenue, laborCost, expenseCost });
  return {
    projectId, name: p.name, typeId: p.typeId, typeName: p.typeName,
    ...profit, laborCost: round2(laborCost), expenseCost: round2(expenseCost),
  };
}

// ─── misc helpers ─────────────────────────────────────────────────────────────
function addDays(date: string, days: number): string {
  const d = new Date(date + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
function round2(n: number): number {
  return Math.round(n * 100) / 100;
}


/** Money for email copy – Intl with a plain fallback for odd currency codes. */
function formatMoney(amount: string | number | null, currency: string | null): string {
  const value = Number(amount ?? 0);
  const code = currency || 'USD';
  try {
    return new Intl.NumberFormat('en', { style: 'currency', currency: code }).format(value);
  } catch {
    return `${value.toFixed(2)} ${code}`;
  }
}

function formatDate(date: string, locale: EmailLocale): string {
  const d = new Date(date);
  if (Number.isNaN(d.getTime())) return date;
  return d.toLocaleDateString(locale === 'uk' ? 'uk-UA' : 'en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
}
