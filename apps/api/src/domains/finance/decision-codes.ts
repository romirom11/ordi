/**
 * The code a client confirms an online acceptance with (PRD §11.2): a link
 * can be forwarded, so accepting takes six digits emailed to an address the
 * client already has in ordi. Works for anything stored as a quote.
 * Without a mail server there is no code, and the link alone decides.
 *
 * Whoever holds the link sees masked addresses only, and every refusal here
 * is worded for them: no address, and nothing the mail server said.
 */
import { randomInt } from 'node:crypto';
import { getDb, schema, eq, and, asc, desc, gt, isNull, lt, ne, or, sql } from '@ordi/db';
import { ulid } from 'ulid';
import { quotedProject } from '@ordi/shared';
import { z } from 'zod';
import { env } from '../../env';
import { hmacSha256, hmacSha256Matches } from '../../lib/crypto';
import { emailConfigured, sendEmailNow } from '../../lib/email';
import { asLocale, loadBranding, renderEmail, tr } from '../../lib/email-templates';
import { err } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { pickSender, runtimeConfig } from '../../lib/runtime-config';
import { changeForClient } from './change-orders';
import type { DbOrTx } from './ledger.service';
import { formatMoney } from './service';

type QuoteRow = typeof schema.quotes.$inferSelect;

const CODE_MINUTES = 10;
const CODE_TRIES = 5;
/** Codes sent. Per quote also by the day: 15 codes of 5 tries are 75 guesses in a million. */
const PER_QUOTE_HOUR = 5;
const PER_QUOTE_DAY = 15;
/** Over all quotes, so nobody's inbox can be flooded. */
const PER_ADDRESS_HOUR = 10;
const PER_REQUESTER_HOUR = 20;

/** The quote, locked, while the client may still answer the text they read. */
export async function lockForAnswer(tx: DbOrTx, id: string, version: number | undefined): Promise<QuoteRow> {
  const [q] = await tx.select().from(schema.quotes).where(and(eq(schema.quotes.id, id), isNull(schema.quotes.deletedAt))).for('update');
  if (!q) throw err.notFound();
  if (!['sent', 'viewed'].includes(q.status)) throw err.domain('Quote is not open for a decision', { code: 'quote_closed' });
  // Dates and terms can change after the send. An answer that does not say which text it is to is refused as well.
  if (q.version !== version) throw err.conflict('The quote may have changed since this page was opened. Read it again before answering', { code: 'quote_changed' });
  return q;
}

/** The emails a quote went out in, latest first: to whom, and from which sender. Older records name neither. */
async function sentIn(quoteId: string, db: DbOrTx) {
  const rows = await db.select({ diff: schema.activityLog.diff }).from(schema.activityLog)
    .where(and(eq(schema.activityLog.entityType, 'quote'), eq(schema.activityLog.entityId, quoteId), eq(schema.activityLog.action, 'sent')))
    .orderBy(desc(schema.activityLog.createdAt));
  // Per-field diff: { to: { from: null, to: '<address>' } }.
  return rows.map((r) => {
    const diff = (r.diff ?? {}) as Record<string, { to?: unknown } | undefined>;
    const text = (field: string) => { const v = diff[field]?.to; return typeof v === 'string' ? v : null; };
    return { to: text('to'), from: text('from'), senderId: text('senderId') };
  });
}

const isEmail = (v: string): boolean => z.string().email().safeParse(v).success;

interface ClientAddress { id: string; email: string; masked: string }

/** anna@client.com → a***@client.com. A one-letter name is hidden whole. */
function mask(email: string, last = false): string {
  const at = email.lastIndexOf('@');
  const name = email.slice(0, at);
  return `${name.length > 1 ? name[0] : ''}***${last && name.length > 2 ? name.at(-1) : ''}${email.slice(at)}`;
}

/**
 * Where a code may go, likeliest first: where the quote was sent, the billing
 * email, the contacts. The id is what the public page gets instead of the
 * address, and means nothing on another quote.
 */
async function clientAddresses(q: Pick<QuoteRow, 'id' | 'companyId'>, db: DbOrTx = getDb().db): Promise<ClientAddress[]> {
  const sends = await sentIn(q.id, db);
  const [company] = await db.select({ email: schema.companies.billingEmail }).from(schema.companies).where(eq(schema.companies.id, q.companyId));
  const contacts = await db.select({ email: schema.contacts.email }).from(schema.contacts)
    .where(and(eq(schema.contacts.companyId, q.companyId), isNull(schema.contacts.deletedAt)))
    .orderBy(desc(schema.contacts.isPrimary), asc(schema.contacts.id));
  const known = [...sends.map((s) => s.to), company?.email, ...contacts.map((c) => c.email)]
    .flatMap((v) => (v ? [v.trim().toLowerCase()] : [])).filter(isEmail);
  const emails = [...new Set(known)];
  return emails.map((email) => ({
    id: hmacSha256(env.authSecret, `decision-address:${q.id}:${email}`).slice(0, 32),
    email,
    // Two that look the same show their last letter too, or the client could not tell them apart.
    masked: mask(email, emails.some((other) => other !== email && mask(other) === mask(email))),
  }));
}

/** How the client can accept online, as the public page may know it. */
export async function acceptance(q: Pick<QuoteRow, 'id' | 'companyId'>) {
  if (!(await emailConfigured('invoices'))) return { code: false, addresses: [] };
  const addresses = await clientAddresses(q);
  return { code: true, addresses: addresses.map(({ id, masked }) => ({ id, masked })) };
}

/** `ordi <hello@studio.com>` → hello@studio.com; null when nobody reads what is sent there. */
function answerable(address: string | null | undefined): string | null {
  const email = (/<([^<>]+)>\s*$/.exec(address ?? '')?.[1] ?? address ?? '').trim();
  return isEmail(email) && !/^(no|do-?not)-?reply/i.test(email) ? email : null;
}

/**
 * Where the client can ask about the quote: where their reply to its email
 * would go, else the workspace's own email. The client has seen both, in that
 * email and on the quote itself, so the page tells nothing new. Without a
 * quote (the client's page, when none was sent) it is the latter.
 */
export async function questionsTo(quoteId: string | null, legalEmail: string | null | undefined): Promise<string | null> {
  const last = quoteId ? (await sentIn(quoteId, getDb().db))[0] : undefined;
  const sender = last?.senderId ? (await runtimeConfig()).senders.find((s) => s.id === last.senderId) : undefined;
  // Settings changed since: the reply-to of another address is not the one in their inbox.
  const replyTo = sender && sender.smtp.from === last?.from ? sender.replyTo : null;
  return answerable(replyTo) ?? answerable(last?.from) ?? answerable(legalEmail);
}

/** For the team, while nobody has accepted: what became of the last code the client asked for. */
export async function lastCode(quoteId: string) {
  const c = schema.decisionCodes;
  const [row] = await getDb().db.select({ at: c.createdAt, email: c.email, state: c.state, wrongTries: c.tries }).from(c)
    .where(and(eq(c.quoteId, quoteId), ne(c.state, 'sending'))).orderBy(desc(c.createdAt), desc(c.id)).limit(1);
  return row ? { at: row.at, email: row.email, sent: row.state === 'sent', wrongTries: row.wrongTries } : null;
}

/** Counted on the stored codes, so the limits survive a restart. One answer for all of them: it must not tell which. */
async function assertCodeRate(tx: DbOrTx, quoteId: string, email: string, requesterKey: string): Promise<void> {
  const c = schema.decisionCodes;
  const lastHour = sql`${c.createdAt} > now() - interval '1 hour'`;
  const n = (where: ReturnType<typeof sql>) => sql<number>`count(*) filter (where ${where})`.mapWith(Number);
  const [sent] = await tx.select({
    quoteDay: n(sql`${c.quoteId} = ${quoteId}`),
    quoteHour: n(sql`${c.quoteId} = ${quoteId} and ${lastHour}`),
    addressHour: n(sql`${c.email} = ${email} and ${lastHour}`),
    requesterHour: n(sql`${c.requesterKey} = ${requesterKey} and ${lastHour}`),
  }).from(c).where(and(
    gt(c.createdAt, sql`now() - interval '1 day'`),
    or(eq(c.quoteId, quoteId), eq(c.email, email), eq(c.requesterKey, requesterKey)),
  ));
  if (sent!.quoteDay >= PER_QUOTE_DAY || sent!.quoteHour >= PER_QUOTE_HOUR || sent!.addressHour >= PER_ADDRESS_HOUR || sent!.requesterHour >= PER_REQUESTER_HOUR) {
    throw err.rateLimited();
  }
}

/** Bound to its row, and by it to the quote, the version and the address. */
const signed = (rowId: string, code: string): string => `decision-code:${rowId}:${code}`;

const live = (quoteId: string) => and(
  eq(schema.decisionCodes.quoteId, quoteId), isNull(schema.decisionCodes.usedAt), gt(schema.decisionCodes.expiresAt, new Date()),
);

/** Email a code to one of the client's addresses. Once it is sent, the one before it stops working. */
export async function sendDecisionCode(quoteId: string, input: { address: string; version?: number; ip: string }): Promise<void> {
  // From the address the quote came from.
  const sender = pickSender(await runtimeConfig(), (await sentIn(quoteId, getDb().db))[0]?.senderId, 'invoices');
  if (!sender?.smtp.host) throw err.domain('No code is needed', { code: 'code_not_needed' });
  const requesterKey = hmacSha256(env.authSecret, `decision-code:${input.ip}`);
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const { id, q, email } = await getDb().db.transaction(async (tx) => {
    const quote = await lockForAnswer(tx, quoteId, input.version);
    const address = (await clientAddresses(quote, tx)).find((a) => a.id === input.address);
    if (!address) throw err.validation('Unknown address', { code: 'unknown_address' });
    await assertCodeRate(tx, quoteId, address.email, requesterKey);
    const rowId = ulid();
    // Counted from now on, but good for nothing until its email is out.
    await tx.insert(schema.decisionCodes).values({
      id: rowId, quoteId, quoteVersion: quote.version, email: address.email, requesterKey,
      codeHash: hmacSha256(env.authSecret, signed(rowId, code)),
      expiresAt: new Date(),
    });
    return { id: rowId, q: quote, email: address.email };
  });

  const [branding, change] = await Promise.all([loadBranding(), changeForClient(q)]);
  const locale = asLocale(q.language);
  const vars = { code, number: q.number, workspace: branding.workspaceName, amount: formatMoney(q.total, q.currency), project: quotedProject(change?.project, locale) };
  const text = change ? 'changeCode' : 'quoteCode';
  const rendered = renderEmail({ locale, branding, heading: code, paragraphs: [tr(locale, `${text}.body`, vars)], note: tr(locale, 'quoteCode.note') });
  try {
    // Sent here and now, as the client waits for it, but with the quote no longer locked.
    await sendEmailNow({ to: email, senderId: sender.id, subject: tr(locale, `${text}.subject`, vars), body: rendered.text, html: rendered.html });
  } catch (e) {
    logger.error({ err: e, quoteId }, 'decision code not sent');
    await getDb().db.update(schema.decisionCodes).set({ state: 'failed' }).where(eq(schema.decisionCodes.id, id));
    throw err.domain('The email with the code could not be sent', { code: 'code_not_sent' });
  }
  await getDb().db.transaction(async (tx) => {
    // Locked, so that of two sent at once only one is left working.
    await tx.select({ id: schema.quotes.id }).from(schema.quotes).where(eq(schema.quotes.id, quoteId)).for('update');
    await tx.update(schema.decisionCodes).set({ expiresAt: new Date() }).where(live(quoteId));
    await tx.update(schema.decisionCodes).set({ state: 'sent', expiresAt: new Date(Date.now() + CODE_MINUTES * 60_000) }).where(eq(schema.decisionCodes.id, id));
  });
}

export type CodeCheck = { email: string } | { refused: 'code_required' | 'code_wrong' | 'code_expired'; triesLeft?: number };

/**
 * Use the code up, in the transaction that accepts, with the quote locked: of
 * two requests with one code the second finds it used. A refusal is returned,
 * not thrown, because the wrong try has to be committed.
 */
export async function takeDecisionCode(tx: DbOrTx, q: QuoteRow, code: string | undefined): Promise<CodeCheck> {
  if (!code) return { refused: 'code_required' };
  const c = schema.decisionCodes;
  const [row] = await tx.select().from(c).where(and(live(q.id), eq(c.quoteVersion, q.version), lt(c.tries, CODE_TRIES))).orderBy(desc(c.createdAt)).limit(1);
  if (!row) return { refused: 'code_expired' };
  const tries = row.tries + 1;
  const right = hmacSha256Matches(env.authSecret, signed(row.id, code), row.codeHash);
  await tx.update(c).set(right ? { tries, usedAt: new Date() } : { tries }).where(eq(c.id, row.id));
  if (right) return { email: row.email };
  return tries < CODE_TRIES ? { refused: 'code_wrong', triesLeft: CODE_TRIES - tries } : { refused: 'code_expired' };
}

/** The limits look back one day, and the team may still ask why a client is stuck; what a code proved is on the quote. */
export async function pruneDecisionCodes(): Promise<void> {
  await getDb().db.delete(schema.decisionCodes).where(lt(schema.decisionCodes.createdAt, new Date(Date.now() - 30 * 86_400_000)));
}
