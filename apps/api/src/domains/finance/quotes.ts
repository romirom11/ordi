/**
 * Quotes (PRD §11.2): draft → sent → viewed → accepted, declined or expired,
 * and the invoice an agreed one becomes. The client answers on the public
 * page (public/routes.ts); everything the team does is here.
 */
import { getDb, schema, eq, and, isNull, desc, inArray, lte, or, sql } from '@ordi/db';
import { ulid } from 'ulid';
import { lineAmount, QUOTE_TRANSITIONS } from '@ordi/shared';
import type { Actor } from '../../context';
import { env } from '../../env';
import { err } from '../../lib/errors';
import { accessibleProjectIds } from '../../core/access';
import { moduleEnabled } from '../../core/modules';
import { writeActivity } from '../../core/activity';
import { publishEvent } from '../../core/events';
import { assertVersion } from '../../core/locking';
import { sendEmailNow } from '../../lib/email';
import { asLocale, loadBranding, renderEmail, tr } from '../../lib/email-templates';
import { acceptance, lastCode } from './decision-codes';
import { quoteScope, saveScope } from '../scope/scope';
import { nextNumber } from './numbering';
import { printedOf, renderQuotePdf } from './pdf';
import { moveInvoiceToProject, type DbOrTx } from './ledger.service';
import {
  addDays, assertClientProject, assertTransition, billedTo, createInvoice, deliveryError, docTotals, documentSender, documentSends, documentText,
  formatMoney, getCompanyRow, getWorkspace, insertInvoiceItems, invoiceChanged, resolveTaxRates, senderChoices, taxRateLabel, today,
  type ItemInput,
} from './service';

type QuoteRow = typeof schema.quotes.$inferSelect;

/** Statuses the client has not answered in: the quote can still be sent, and its dates and wording changed. */
const OPEN = ['draft', 'sent', 'viewed'];

export async function listQuotes(params: { status?: string; companyId?: string; projectId?: string; dealId?: string; q?: string; cursor?: { id?: string } | null; limit: number }) {
  const { db } = getDb();
  const rows = await db.select({ quote: schema.quotes, companyName: schema.companies.name }).from(schema.quotes)
    .leftJoin(schema.companies, eq(schema.companies.id, schema.quotes.companyId))
    .where(and(
      isNull(schema.quotes.deletedAt),
      params.status ? eq(schema.quotes.status, params.status) : undefined,
      params.companyId ? eq(schema.quotes.companyId, params.companyId) : undefined,
      params.projectId ? eq(schema.quotes.projectId, params.projectId) : undefined,
      params.dealId ? eq(schema.quotes.dealId, params.dealId) : undefined,
      params.q ? sql`${schema.quotes.number} ilike ${'%' + params.q + '%'}` : undefined,
      params.cursor?.id ? lte(schema.quotes.id, params.cursor.id) : undefined,
    )).orderBy(desc(schema.quotes.id)).limit(params.limit + 1);
  return rows.map((r) => ({ ...r.quote, companyName: r.companyName }));
}

const publicUrl = (q: QuoteRow): string => `${env.appUrl}/q/${q.publicToken}`;

async function getQuoteRow(id: string): Promise<QuoteRow> {
  const { db } = getDb();
  const [q] = await db.select().from(schema.quotes).where(and(eq(schema.quotes.id, id), isNull(schema.quotes.deletedAt)));
  if (!q) throw err.notFound('Quote not found');
  return q;
}

/** The quote, locked until the transaction ends: an answer, an edit and a conversion at once run one after the other. */
async function lockQuote(tx: DbOrTx, id: string): Promise<QuoteRow> {
  const [q] = await tx.select().from(schema.quotes).where(and(eq(schema.quotes.id, id), isNull(schema.quotes.deletedAt))).for('update');
  if (!q) throw err.notFound('Quote not found');
  return q;
}

async function quoteItems(quoteId: string, db: DbOrTx = getDb().db) {
  return db.select().from(schema.quoteItems).where(eq(schema.quoteItems.quoteId, quoteId)).orderBy(schema.quoteItems.position);
}

/** The invoice made from the quote; a deleted one does not count, so the quote can be converted again. */
async function invoiceOf(q: QuoteRow, db: DbOrTx = getDb().db): Promise<{ id: string; number: string } | null> {
  // By either link: an invoice made over the API used to name its quote without the quote naming it.
  const link = or(eq(schema.invoices.quoteId, q.id), q.convertedInvoiceId ? eq(schema.invoices.id, q.convertedInvoiceId) : undefined);
  const [inv] = await db.select({ id: schema.invoices.id, number: schema.invoices.number }).from(schema.invoices)
    .where(and(link, isNull(schema.invoices.deletedAt))).orderBy(desc(schema.invoices.id)).limit(1);
  return inv ?? null;
}

/** Call with the quote locked, so that two requests at once cannot both find none. */
async function assertNotInvoiced(q: QuoteRow, tx: DbOrTx): Promise<void> {
  const made = await invoiceOf(q, tx);
  if (made) throw err.domain(`This quote already became invoice ${made.number}`, { code: 'already_converted', invoiceId: made.id });
}

/** The client's own project, or one of no client. One the actor cannot open is answered like one that does not exist. */
async function assertQuotableProject(actor: Actor, projectId: string, companyId: string): Promise<void> {
  if (!(await accessibleProjectIds(actor)).includes(projectId)) throw err.validation('Project not found');
  await assertClientProject(projectId, getDb().db, companyId);
}

const canReadDeals = async (actor: Actor): Promise<boolean> => actor.access.permissions.has('deals.read') && moduleEnabled('crm');

/** A deal of the same client, for someone who may read deals. Locked before any quote is, the order createProject takes them in. */
async function assertQuotableDeal(actor: Actor, dealId: string, companyId: string, db: DbOrTx): Promise<void> {
  const [deal] = await canReadDeals(actor)
    ? await db.select({ companyId: schema.deals.companyId }).from(schema.deals)
      .where(and(eq(schema.deals.id, dealId), isNull(schema.deals.deletedAt))).for('key share')
    : [];
  if (!deal) throw err.validation('Deal not found', { field: 'dealId' });
  if (deal.companyId !== companyId) throw err.domain('This deal belongs to another client', { field: 'dealId' });
}

/** The quote with its project and its deal by name, each for a reader who may open it. */
export async function getQuoteFor(actor: Actor, id: string) {
  const q = await getQuote(id);
  const { db } = getDb();
  const [[project], [deal]] = await Promise.all([
    q.projectId && (await accessibleProjectIds(actor)).includes(q.projectId)
      ? db.select({ id: schema.projects.id, name: schema.projects.name, key: schema.projects.key }).from(schema.projects).where(eq(schema.projects.id, q.projectId))
      : [],
    q.dealId && await canReadDeals(actor)
      ? db.select({ id: schema.deals.id, title: schema.deals.title }).from(schema.deals).where(and(eq(schema.deals.id, q.dealId), isNull(schema.deals.deletedAt)))
      : [],
  ]);
  return { ...q, project: project ?? null, deal: deal ?? null };
}

export async function getQuote(id: string) {
  const { db } = getDb();
  const q = await getQuoteRow(id);
  const [items, scope, [company], sends, steps, invoice] = await Promise.all([
    quoteItems(id),
    quoteScope(id),
    db.select({ name: schema.companies.name, billingEmail: schema.companies.billingEmail, address: schema.companies.address })
      .from(schema.companies).where(eq(schema.companies.id, q.companyId)),
    documentSends('quote', id),
    db.select({ action: schema.activityLog.action, at: schema.activityLog.createdAt, actorId: schema.activityLog.actorId, actorName: schema.users.name, diff: schema.activityLog.diff }).from(schema.activityLog)
      .leftJoin(schema.users, eq(schema.users.id, schema.activityLog.actorId))
      .where(and(eq(schema.activityLog.entityType, 'quote'), eq(schema.activityLog.entityId, id), inArray(schema.activityLog.action, ['marked_sent', 'viewed', 'accepted', 'declined']))),
    invoiceOf(q),
  ]);
  const step = (action: string) => steps.find((s) => s.action === action);
  const accepted = step('accepted');
  const recordedBy = accepted?.actorId ?? null;
  const note = (accepted?.diff as { note?: { to?: unknown } } | null | undefined)?.note?.to;
  const online = ['sent', 'viewed'].includes(q.status) ? await acceptance(q) : null;
  return {
    ...q,
    companyName: company?.name ?? null,
    company: company ? billedTo(company) : null,
    taxRateLabel: await taxRateLabel(items),
    items, scope, sends, invoice,
    /** Opens for nobody while the quote is a draft, so there is no link to hand out yet. */
    publicUrl: q.status === 'draft' ? null : publicUrl(q),
    markedSentAt: step('marked_sent')?.at ?? null,
    viewedAt: step('viewed')?.at ?? null,
    declinedAt: step('declined')?.at ?? null,
    /** Who recorded the acceptance by converting the quote; null when the client accepted it online. */
    acceptedBy: recordedBy,
    acceptedByName: recordedBy ? accepted?.actorName ?? null : null,
    /** How the client agreed, in the words of the teammate who recorded it. */
    acceptedNote: typeof note === 'string' ? note : null,
    /** By a code sent to `acceptedEmail`, from the public link alone, or recorded by a teammate; null when it was accepted before answers were logged. */
    acceptedHow: q.status !== 'accepted' || !accepted ? null : recordedBy ? 'team' : q.acceptedEmail ? 'code' : 'link',
    /** What accepting on the public page takes now; no_address: a code is needed and the client has no email to send it to. */
    acceptsBy: !online ? null : !online.code ? 'link' : online.addresses.length ? 'code' : 'no_address',
    /** The last code the client asked for and did not accept with; null once the quote is closed. */
    lastCode: online ? await lastCode(id) : null,
  };
}

async function insertQuoteItems(quoteId: string, items: ItemInput[], tx: DbOrTx): Promise<void> {
  for (const [i, it] of items.entries()) {
    await tx.insert(schema.quoteItems).values({
      id: ulid(), quoteId, description: it.description, quantity: String(it.quantity),
      unitPrice: String(it.unitPrice), taxRateId: it.taxRateId ?? null,
      amount: String(lineAmount({ quantity: it.quantity, unitPrice: it.unitPrice })),
      position: String(it.position ?? (i + 1) * 1000),
    });
  }
}

export async function createQuote(actor: Actor, input: any) {
  const { db } = getDb();
  if (input.projectId) await assertQuotableProject(actor, input.projectId, input.companyId);
  await getCompanyRow(input.companyId);
  if (input.dealId) await assertQuotableDeal(actor, input.dealId, input.companyId, db);
  const items: ItemInput[] = input.items ?? [];
  const totals = docTotals(items, await resolveTaxRates(items), input.discountType, input.discountValue);
  const text = await documentText(input);
  const id = ulid();
  await db.transaction(async (tx) => {
    const number = await nextNumber('quote', tx);
    await tx.insert(schema.quotes).values({
      id, companyId: input.companyId, projectId: input.projectId ?? null, dealId: input.dealId ?? null, number, status: 'draft',
      currency: input.currency, issueDate: input.issueDate, validUntil: input.validUntil ?? null, language: input.language,
      discountType: input.discountType, discountValue: String(input.discountValue ?? 0), subtotal: String(totals.subtotal),
      taxTotal: String(totals.taxTotal), total: String(totals.total), notes: text.notes, terms: text.terms,
      publicToken: ulid(), customFields: input.customFields ?? {}, createdBy: actor.userId,
    });
    await insertQuoteItems(id, items, tx);
    if (input.scope) await saveScope(tx, { quoteId: id }, input.scope, actor.userId);
    await writeActivity(tx, { entityType: 'quote', entityId: id, action: 'created', after: { number, total: totals.total }, actorId: actor.userId, actorType: actor.actorType });
  });
  return id;
}

/**
 * What the client was offered is fixed once the quote is out, as on an
 * invoice. The edit form sends every field back, so only a value that really
 * differs is refused.
 */
function assertOfferUntouched(before: QuoteRow, input: any): void {
  const field = input.items !== undefined ? 'items'
    : input.scope !== undefined ? 'scope'
    : input.currency !== undefined && input.currency !== before.currency ? 'currency'
      : input.discountType !== undefined && input.discountType !== before.discountType ? 'discountType'
        : input.discountValue !== undefined && Number(input.discountValue) !== Number(before.discountValue) ? 'discountValue' : null;
  if (field) throw err.domain('The line items, the scope, currency and discount are fixed once a quote is sent; make a new quote to change them', { status: before.status, field });
}

export async function updateQuote(actor: Actor, id: string, input: any) {
  const { db } = getDb();
  const seen = await getQuoteRow(id);
  assertVersion(seen, input.version, seen);
  // The project it already has stays, also for someone who cannot open it.
  if (input.projectId && input.projectId !== seen.projectId) await assertQuotableProject(actor, input.projectId, seen.companyId);
  await db.transaction(async (tx) => {
    if (input.dealId && input.dealId !== seen.dealId) await assertQuotableDeal(actor, input.dealId, seen.companyId, tx);
    // An answer or a send that got in between is refused rather than written over.
    const before = await lockQuote(tx, id);
    if (before.version !== seen.version) throw err.conflict('The record was modified by someone else', before);
    if (!OPEN.includes(before.status)) throw err.domain(`This quote is ${before.status} and can no longer be changed; make a new quote instead`, { status: before.status });
    if (before.status !== 'draft') assertOfferUntouched(before, input);

    const patch: Record<string, unknown> = {};
    for (const k of ['projectId', 'dealId', 'currency', 'issueDate', 'validUntil', 'language', 'notes', 'terms', 'customFields']) {
      if (input[k] !== undefined) patch[k] = input[k];
    }
    if (before.status === 'draft' && ['items', 'discountType', 'discountValue'].some((k) => input[k] !== undefined)) {
      const items: ItemInput[] = input.items
        ?? (await quoteItems(id, tx)).map((r) => ({ description: r.description, quantity: Number(r.quantity), unitPrice: Number(r.unitPrice), taxRateId: r.taxRateId }));
      const discountType = input.discountType ?? before.discountType;
      const discountValue = input.discountValue ?? Number(before.discountValue);
      const totals = docTotals(items, await resolveTaxRates(items, tx), discountType, discountValue);
      Object.assign(patch, {
        discountType, discountValue: String(discountValue),
        subtotal: String(totals.subtotal), taxTotal: String(totals.taxTotal), total: String(totals.total),
      });
      if (input.items !== undefined) {
        await tx.delete(schema.quoteItems).where(eq(schema.quoteItems.quoteId, id));
        await insertQuoteItems(id, items, tx);
      }
    }
    if (input.scope !== undefined) {
      await saveScope(tx, { quoteId: id }, input.scope ?? { lines: [], revisions: null }, actor.userId);
      // Part of the offer: the quote's version moves with it, for a send or an answer at the same moment.
      patch.updatedAt = new Date();
    }
    if (!Object.keys(patch).length) return;
    await tx.update(schema.quotes).set(patch).where(eq(schema.quotes.id, id));
    const { updatedAt: _now, ...changed } = patch;
    await writeActivity(tx, { entityType: 'quote', entityId: id, action: 'updated', before, after: { ...changed, ...(input.scope !== undefined ? { fields: ['scope'] } : {}) }, actorId: actor.userId, actorType: actor.actorType });
  });
  return getQuote(id);
}

/** The email a quote goes out as; the preview in the Send dialog and the send itself share it. */
async function quoteMail(q: QuoteRow, company: { billingEmail: string | null }, opts: { to?: string; subject?: string; body?: string }) {
  const branding = await loadBranding();
  const locale = asLocale(q.language);
  const vars = { number: q.number, workspace: branding.workspaceName, amount: formatMoney(q.total, q.currency) };
  const paragraph = opts.body?.trim() || tr(locale, 'quote.body', vars);
  const rendered = renderEmail({
    locale,
    branding,
    heading: tr(locale, 'quote.heading', vars),
    paragraphs: [paragraph],
    cta: { label: tr(locale, 'quote.cta'), url: publicUrl(q) },
    note: tr(locale, 'quote.attached'),
  });
  return {
    to: (opts.to ?? company.billingEmail ?? '').trim(), subject: opts.subject?.trim() || tr(locale, 'quote.subject', vars),
    paragraph, link: publicUrl(q), rendered, attachment: `${q.number}.pdf`,
  };
}

/** What the Send dialog confirms before anything goes out; the same shape as an invoice's. */
export async function quoteSendPreview(id: string) {
  const q = await getQuoteRow(id);
  const mail = await quoteMail(q, await getCompanyRow(q.companyId), {});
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
    language: q.language,
    canSend: OPEN.includes(q.status),
  };
}

/** The amounts the emailed PDF states; a quote that differs in one is not the one the client got. */
const MAILED_AMOUNTS = ['currency', 'subtotal', 'taxTotal', 'total'] as const;

export async function sendQuote(actor: Actor, id: string, opts: { to?: string; subject?: string; body?: string; senderId?: string }) {
  const { db } = getDb();
  const q = await getQuoteRow(id);
  if (!OPEN.includes(q.status)) throw err.domain(`Cannot send a quote that is ${q.status}`, { status: q.status });
  const company = await getCompanyRow(q.companyId);
  // Without an address or a mail server nothing goes out, so nothing changes.
  const mail = await quoteMail(q, company, opts);
  if (!mail.to) throw err.validation('No recipient: set the company\'s billing email or enter an address', { field: 'to' });
  const sender = await documentSender(opts.senderId);
  const { buffer } = await quotePdf(q, company);

  // Mailed first, with no lock held: the mail server can take many seconds.
  try {
    await sendEmailNow({
      to: mail.to,
      senderId: sender.id,
      subject: mail.subject,
      body: mail.rendered.text,
      html: mail.rendered.html,
      attachments: [{ filename: mail.attachment, content: buffer, contentType: 'application/pdf' }],
    });
  } catch (e) {
    deliveryError(e);
  }
  const sentAt = new Date();

  const outcome = await db.transaction(async (tx) => {
    const locked = await lockQuote(tx, id);
    // A draft edited meanwhile stays a draft: its public page must not ask the
    // client to accept other amounts than the PDF they received.
    const changed = locked.status === 'draft' ? locked.version !== q.version : MAILED_AMOUNTS.some((k) => locked[k] !== q[k]);
    const answered = !OPEN.includes(locked.status);
    let status = locked.status;
    if (locked.status === 'draft' && !changed) {
      status = 'sent';
      await tx.update(schema.quotes).set({ status }).where(eq(schema.quotes.id, id));
    }
    // The mail went out either way, and the page says so.
    await writeActivity(tx, { entityType: 'quote', entityId: id, action: 'sent', before: { status: q.status }, after: { status, to: mail.to, from: sender.smtp.from, senderId: sender.id }, actorId: actor.userId, actorType: actor.actorType });
    return { changed, answered, status };
  });
  if (outcome.answered) {
    throw err.domain(`The quote became ${outcome.status} while it was being emailed: ${mail.to} received it, and it stays ${outcome.status}`, { code: 'changed_while_sending', to: mail.to, status: outcome.status });
  }
  if (outcome.changed) {
    throw err.domain(`The quote was changed while it was being emailed: ${mail.to} received the version from before the change${outcome.status === 'draft' ? ', and it is still a draft' : ''}. Check it and send it again`, { code: 'changed_while_sending', to: mail.to, status: outcome.status });
  }
  return { ...(await getQuote(id)), delivery: { to: mail.to, from: sender.smtp.from, subject: mail.subject, sentAt } };
}

/** The client got the quote some other way, or there is no mail server: it is out, with no email. */
export async function markQuoteSent(actor: Actor, id: string) {
  const { db } = getDb();
  await db.transaction(async (tx) => {
    const q = await lockQuote(tx, id);
    if (q.status !== 'draft') throw err.domain(`Only a draft can be marked as sent; this quote is ${q.status}`, { status: q.status });
    assertTransition(QUOTE_TRANSITIONS, q.status, 'sent');
    await tx.update(schema.quotes).set({ status: 'sent' }).where(eq(schema.quotes.id, id));
    await writeActivity(tx, { entityType: 'quote', entityId: id, action: 'marked_sent', before: { status: 'draft' }, after: { status: 'sent' }, actorId: actor.userId, actorType: actor.actorType });
  });
  return getQuote(id);
}

/** The client agreed some other way than on the public page: the answer is the teammate's word, under their name. */
async function recordAcceptance(tx: DbOrTx, actor: Actor, q: QuoteRow, note?: string): Promise<void> {
  assertTransition(QUOTE_TRANSITIONS, q.status, 'accepted');
  await tx.update(schema.quotes).set({ status: 'accepted', acceptedAt: new Date() }).where(eq(schema.quotes.id, q.id));
  await writeActivity(tx, { entityType: 'quote', entityId: q.id, action: 'accepted', before: { status: q.status }, after: { status: 'accepted', ...(note ? { note } : {}) }, actorId: actor.userId, actorType: actor.actorType });
  await publishEvent(tx, { type: 'quote.accepted', aggregateType: 'quote', aggregateId: q.id, payload: { ownerId: null, ref: q.number }, actorId: actor.userId, actorType: actor.actorType });
}

/** Agreed by phone, in a meeting, or by a client the emailed code does not reach. */
export async function markQuoteAccepted(actor: Actor, id: string, note?: string) {
  await getDb().db.transaction(async (tx) => {
    const q = await lockQuote(tx, id);
    // Also when the client was faster: their own answer is not written over.
    if (!['sent', 'viewed'].includes(q.status)) throw err.domain(`Only a sent quote can be marked as accepted; this quote is ${q.status}`, { status: q.status });
    await recordAcceptance(tx, actor, q, note);
  });
  return getQuote(id);
}

/**
 * The invoice for a quote the client agreed to: the same lines, taxes,
 * discount and wording, issued today and due by the client's payment terms.
 * It stays a draft until it is sent. One still waiting for an online answer
 * was agreed some other way, so converting it records the acceptance too.
 * The amounts are copied, not calculated again: a tax rate edited since does
 * not change what the client agreed to.
 */
export async function convertQuote(actor: Actor, id: string): Promise<string> {
  const { db } = getDb();
  return db.transaction(async (tx) => {
    // Pressed twice, the second request waits here and finds the first one's invoice.
    const q = await lockQuote(tx, id);
    await assertNotInvoiced(q, tx);
    if (q.status === 'draft') throw err.domain('A draft cannot become an invoice: send the quote or mark it as sent first', { status: q.status });
    if (q.status !== 'accepted') await recordAcceptance(tx, actor, q);
    const company = await getCompanyRow(q.companyId, tx);
    // A project that went to another client since the quote is not this one's any more.
    const [project] = q.projectId ? await tx.select({ companyId: schema.projects.companyId }).from(schema.projects).where(eq(schema.projects.id, q.projectId)) : [];
    const projectId = project?.companyId && project.companyId !== q.companyId ? null : q.projectId;
    const invoiceId = ulid();
    const number = await nextNumber('invoice', tx);
    await tx.insert(schema.invoices).values({
      id: invoiceId, companyId: q.companyId, projectId, quoteId: q.id, number, status: 'draft',
      currency: q.currency, issueDate: today(), dueDate: addDays(today(), company.paymentTermsDays ?? 14), language: q.language,
      discountType: q.discountType, discountValue: q.discountValue, subtotal: q.subtotal, taxTotal: q.taxTotal, total: q.total,
      notes: q.notes, terms: q.terms, publicToken: ulid(), source: 'quote', createdBy: actor.userId,
    });
    await insertInvoiceItems(invoiceId, (await quoteItems(id, tx)).map((r) => ({
      description: r.description, quantity: Number(r.quantity), unitPrice: Number(r.unitPrice), taxRateId: r.taxRateId, position: Number(r.position), source: 'quote',
    })), tx);
    await tx.update(schema.quotes).set({ convertedInvoiceId: invoiceId }).where(eq(schema.quotes.id, id));
    await writeActivity(tx, { entityType: 'invoice', entityId: invoiceId, action: 'created', after: { fromQuote: id, number }, actorId: actor.userId, actorType: actor.actorType });
    await publishEvent(tx, { type: 'invoice.created', aggregateType: 'invoice', aggregateId: invoiceId, payload: { number, source: 'quote', quoteId: id, companyId: q.companyId }, actorId: actor.userId, actorType: actor.actorType });
    return invoiceId;
  });
}

/** An invoice written by hand for a quote takes the same one place as a converted one. */
export async function createInvoiceForQuote(actor: Actor, quoteId: string, input: any): Promise<string> {
  const { db } = getDb();
  return db.transaction(async (tx) => {
    const q = await lockQuote(tx, quoteId);
    if (q.companyId !== input.companyId) throw err.validation('The quote belongs to another company', { field: 'quoteId' });
    await assertNotInvoiced(q, tx);
    // As when converting, the quote's own project goes along; any other has to be open to them.
    if (input.projectId && input.projectId !== q.projectId) await assertQuotableProject(actor, input.projectId, q.companyId);
    const invoiceId = await createInvoice(actor, { ...input, quoteId }, { tx });
    await tx.update(schema.quotes).set({ convertedInvoiceId: invoiceId }).where(eq(schema.quotes.id, quoteId));
    return invoiceId;
  });
}

/** Whether what the quote points at still holds it: a deleted deal or project lets it go. */
const heldByDeal = sql<boolean>`exists (select 1 from deals d where d.id = ${schema.quotes.dealId} and d.deleted_at is null)`;
const heldByProject = sql<boolean>`exists (select 1 from projects p where p.id = ${schema.quotes.projectId} and p.deleted_at is null)`;

/**
 * The accepted quotes a deal's project may deliver, newest first: those made
 * for the deal, else the client's that belong to no deal and no project.
 */
export async function quotesForProject(deal: { id: string; companyId: string }) {
  const { db } = getDb();
  const rows = await db.select({ quote: schema.quotes, heldByDeal }).from(schema.quotes)
    .where(and(isNull(schema.quotes.deletedAt), eq(schema.quotes.status, 'accepted'), eq(schema.quotes.companyId, deal.companyId), sql`not ${heldByProject}`))
    .orderBy(desc(schema.quotes.acceptedAt), desc(schema.quotes.id));
  const own = rows.filter((r) => r.quote.dealId === deal.id);
  const offered = (own.length ? own : rows.filter((r) => !r.heldByDeal)).map((r) => r.quote);
  const items = offered.length
    ? await db.select().from(schema.quoteItems).where(inArray(schema.quoteItems.quoteId, offered.map((q) => q.id))).orderBy(schema.quoteItems.position)
    : [];
  return offered.map((q) => ({ ...q, items: items.filter((i) => i.quoteId === q.id) }));
}

/**
 * The quote becomes a new project's (createProject), and so does the invoice
 * made from it when that has none. In the caller's transaction, after the
 * deal's lock; a quote taken meanwhile is refused. finance.read is enough
 * (plan 2026-12-24-005, U1): it says whose work the money is for and changes
 * no amount, no status and nothing the client sees.
 */
export async function giveQuoteToProject(tx: DbOrTx, actor: Actor, quoteId: string, to: { projectId: string; dealId: string | null; companyId: string | null }): Promise<void> {
  if (!(await moduleEnabled('finance'))) throw err.domain('The finance module is turned off for this workspace');
  if (!actor.access.permissions.has('finance.read')) throw err.forbidden('Missing permission finance.read', 'finance.read');
  const q = await lockQuote(tx, quoteId);
  if (q.companyId !== to.companyId) throw err.domain('The quote belongs to another client', { code: 'quote_of_another_client', field: 'quoteId' });
  if (q.status !== 'accepted') throw err.domain(`Only an accepted quote becomes a project; this one is ${q.status}`, { code: 'quote_not_accepted', status: q.status });
  const [held] = await tx.select({ byDeal: heldByDeal, byProject: heldByProject }).from(schema.quotes).where(eq(schema.quotes.id, quoteId));
  if (held!.byProject || (held!.byDeal && q.dealId !== to.dealId)) {
    throw err.domain(`Quote ${q.number} already belongs to another ${held!.byProject ? 'project' : 'deal'}`, { code: 'quote_taken', field: 'quoteId' });
  }
  await assertClientProject(to.projectId, tx, q.companyId);

  const by = { actorId: actor.userId, actorType: actor.actorType };
  const links = { projectId: to.projectId, dealId: to.dealId };
  await tx.update(schema.quotes).set(links).where(eq(schema.quotes.id, quoteId));
  await writeActivity(tx, { entityType: 'quote', entityId: quoteId, action: 'updated', before: { projectId: q.projectId, dealId: q.dealId }, after: links, ...by });

  const made = await invoiceOf(q, tx);
  if (!made) return;
  const [invoice] = await tx.select().from(schema.invoices).where(eq(schema.invoices.id, made.id)).for('update');
  const [live] = invoice!.projectId
    ? await tx.select({ id: schema.projects.id }).from(schema.projects).where(and(eq(schema.projects.id, invoice!.projectId), isNull(schema.projects.deletedAt)))
    : [];
  if (live) return;
  if (invoice!.companyId !== q.companyId) {
    throw err.domain(`Invoice ${made.number} of this quote belongs to another client`, { code: 'invoice_of_another_client', invoiceId: made.id });
  }
  // As when the invoice is edited: what was booked for it goes along, sent and paid ones too.
  await tx.update(schema.invoices).set({ projectId: to.projectId }).where(eq(schema.invoices.id, made.id));
  await moveInvoiceToProject(made.id, to.projectId, tx);
  await writeActivity(tx, { entityType: 'invoice', entityId: made.id, action: 'updated', before: { projectId: invoice!.projectId }, after: { projectId: to.projectId }, ...by });
  await invoiceChanged(tx, actor, invoice!, 'edited');
}

/** A quote as its PDF prints it, as invoiceDocument is an invoice. */
export async function quoteDocument(q: QuoteRow, company?: Awaited<ReturnType<typeof getCompanyRow>>) {
  const items = await quoteItems(q.id);
  return { doc: { ...q, taxRateName: await taxRateLabel(items), scope: await quoteScope(q.id) }, items, company: company ?? await getCompanyRow(q.companyId), issuer: printedOf(await getWorkspace()) };
}

async function quotePdf(q: QuoteRow, company?: Awaited<ReturnType<typeof getCompanyRow>>): Promise<{ buffer: Buffer; number: string }> {
  const { doc, items, issuer, ...to } = await quoteDocument(q, company);
  return { buffer: await renderQuotePdf(doc, items, to.company, issuer), number: q.number };
}

export async function getQuotePdfBuffer(id: string): Promise<{ buffer: Buffer; number: string }> {
  const q = await getQuoteRow(id);
  return quotePdf(q);
}

export async function softDeleteQuote(actor: Actor, id: string): Promise<void> {
  const { db } = getDb();
  await db.transaction(async (tx) => {
    const q = await lockQuote(tx, id);
    await tx.update(schema.quotes).set({ deletedAt: new Date() }).where(eq(schema.quotes.id, id));
    await writeActivity(tx, { entityType: 'quote', entityId: id, action: 'deleted', before: { number: q.number }, actorId: actor.userId, actorType: actor.actorType });
  });
}
