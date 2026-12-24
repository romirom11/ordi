/**
 * A payment reminder a person sends (PRD §11.6), next to the ones the reminder
 * rules send by themselves (workers/scheduled.ts runReminders). Both ask for
 * what is still owed, leave through the same outbox and are written to
 * reminder_log, so they never write to a client within the same days
 * (reminder-letters.ts).
 *
 * What the letter would say is worked out by `reminderLetter` alone: for the
 * dialog, for a suggestion and for the send. `letterRev` stands for it, and a
 * send has to name the one it was shown.
 */
import { createHash } from 'node:crypto';
import { getDb, schema, eq, and, desc } from '@ordi/db';
import { ulid } from 'ulid';
import type { InvoiceReminderInput } from '@ordi/shared';
import type { Actor } from '../../context';
import { writeActivity } from '../../core/activity';
import { err } from '../../lib/errors';
import { appLink, asLocale, loadBranding, renderEmail, tr, type Branding, type EmailLocale } from '../../lib/email-templates';
import { pickSender, runtimeConfig } from '../../lib/runtime-config';
import { enqueueEmail } from '../../workers/email-delivery';
import type { DbOrTx } from './ledger.service';
import { BY_HAND, listReminders, OPEN_INVOICE_STATUSES, owedOn, QUIET_DAYS } from './reminder-letters';
import { formatDate, formatMoney } from './service';

const DAY_MS = 86_400_000;
const daysLate = (dueDate: string, today: string): number => Math.round((Date.parse(today) - Date.parse(dueDate)) / DAY_MS);

/** The mail sender of an invoice's most recent send, from the activity log. */
export async function lastInvoiceSenderId(invoiceId: string, db: DbOrTx): Promise<string | null> {
  const [row] = await db.select({ diff: schema.activityLog.diff }).from(schema.activityLog)
    .where(and(eq(schema.activityLog.entityType, 'invoice'), eq(schema.activityLog.entityId, invoiceId), eq(schema.activityLog.action, 'sent')))
    .orderBy(desc(schema.activityLog.createdAt))
    .limit(1);
  // Per-field diff: { senderId: { from: null, to: '<id>' } }.
  const senderId = (row?.diff as { senderId?: { to?: unknown } } | undefined)?.senderId?.to;
  return typeof senderId === 'string' ? senderId : null;
}

/* ─────────────────────────── The letter ─────────────────────────── */

export interface ReminderFacts {
  number: string;
  /** The invoice's own language: the client reads it. */
  language: string;
  dueDate: string;
  currency: string;
  total: number;
  owed: number;
}

export interface ReminderLetter {
  subject: string;
  /** Opens the letter: the invoice, what is owed on it and since when, always as it is when the letter goes out. */
  owedLine: string;
  /** The request, which a person may rewrite. */
  body: string;
  button: string;
  note: string;
}

/** The letter as ordi would write it: by how late the invoice is, in its language, with no figure in the words a person may edit. */
export function reminderLetter(f: ReminderFacts, today: string): ReminderLetter {
  const locale: EmailLocale = asLocale(f.language);
  const late = daysLate(f.dueDate, today);
  const tone = late > 30 ? 'veryLate' : late > 14 ? 'late' : 'early';
  const vars = {
    number: f.number, dueDate: formatDate(f.dueDate, locale), amount: formatMoney(f.owed, f.currency), total: formatMoney(f.total, f.currency),
  };
  return {
    subject: tr(locale, `reminder.${tone}.subject`, vars),
    owedLine: tr(locale, f.owed < f.total ? 'reminder.owedRest' : 'reminder.owed', vars),
    body: tr(locale, `reminder.${tone}.body`, vars),
    button: tr(locale, 'reminder.cta'),
    note: tr(locale, 'reminder.thanks'),
  };
}

/** The email itself, with the person's words in place of ordi's request when they wrote their own. */
function renderReminder(letter: ReminderLetter, f: { language: string; publicToken: string }, branding: Branding, body = letter.body) {
  const locale = asLocale(f.language);
  return renderEmail({
    locale, branding,
    heading: tr(locale, 'reminder.heading'),
    paragraphs: [letter.owedLine, ...body.split(/\n+/).map((p) => p.trim()).filter(Boolean)],
    cta: { label: letter.button, url: appLink(`/i/${f.publicToken}`) },
    note: letter.note,
  });
}

/** Stands for one letter to one address about one debt: any of them different, and it is another. */
export function letterRev(letter: ReminderLetter, f: ReminderFacts & { to: string; publicToken: string }, branding: Branding): string {
  const { html, text } = renderReminder(letter, f, branding);
  return createHash('sha256').update(JSON.stringify([f.to, f.owed, f.currency, f.dueDate, letter.subject, html, text])).digest('hex').slice(0, 16);
}

/* ─────────────────────────── Sending ─────────────────────────── */

type Blocked = 'not_overdue' | 'no_email' | 'mail_not_configured' | 'reminded_recently';

const REFUSAL: Record<Blocked, string> = {
  not_overdue: 'Only a sent invoice that is past its due date and not fully paid can be reminded about',
  no_email: 'The client has no billing email. Add it on the company page first',
  mail_not_configured: 'Outgoing email is not configured – add a sender in Settings → Email first',
  reminded_recently: `A reminder about this invoice went out in the last ${QUIET_DAYS} days. Give the client time to answer`,
};

/** Everything a reminder about this invoice rests on, as it is now. `lock` holds the invoice until the transaction ends. */
async function readReminder(db: DbOrTx, id: string, branding: Branding, now: Date, lock = false) {
  const query = db.select().from(schema.invoices).where(eq(schema.invoices.id, id));
  const [inv] = lock ? await query.for('update') : await query;
  if (!inv || inv.deletedAt) throw err.notFound('Invoice not found');
  const [company] = await db.select({ email: schema.companies.billingEmail }).from(schema.companies).where(eq(schema.companies.id, inv.companyId));
  const [owed, [last], cfg, usualSender] = [await owedOn(db, id), await listReminders(id, db), await runtimeConfig(), await lastInvoiceSenderId(id, db)];
  const today = now.toISOString().slice(0, 10);
  const to = company?.email?.trim() ?? '';
  // From the address the invoice went out from, as the rules' reminders do.
  const sender = pickSender(cfg, usualSender, 'invoices');
  const blocked: Blocked | null = !OPEN_INVOICE_STATUSES.includes(inv.status) || !inv.dueDate || inv.dueDate >= today || !(owed >= 0.005) ? 'not_overdue'
    : !to ? 'no_email'
    : !sender?.smtp.host ? 'mail_not_configured'
    : last && now.getTime() - last.at.getTime() < QUIET_DAYS * DAY_MS ? 'reminded_recently' : null;
  const facts = { number: inv.number, language: inv.language, dueDate: inv.dueDate ?? today, currency: inv.currency, total: Number(inv.total), owed };
  const letter = reminderLetter(facts, today);
  const rev = blocked ? null : letterRev(letter, { ...facts, to, publicToken: inv.publicToken }, branding);
  return { inv, to, owed, dueDate: facts.dueDate, last: last ?? null, sender, blocked, letter, rev };
}

/** What sending a reminder now would send, to whom, and why it cannot be sent when it cannot. */
export async function reminderPreview(id: string, now = new Date()) {
  const { inv, to, owed, last, sender, blocked, letter, rev } = await readReminder(getDb().db, id, await loadBranding(), now);
  return {
    /** Send it back: a letter that would no longer be this one is refused. */
    rev,
    to: to || null, from: sender?.smtp.host ? sender.smtp.from : null, ...letter,
    owed, currency: inv.currency, language: inv.language, lastReminder: last && { at: last.at, byHand: last.byHand },
    /** Whether the reminder rules leave this invoice alone. A person may still write. */
    remindersPaused: inv.remindersPaused,
    canSend: !blocked, blocked, reason: blocked && REFUSAL[blocked],
  };
}

/**
 * Queue one reminder. The invoice is locked, so a payment recorded a moment
 * ago is in the amount, and the second of two clicks finds the first one's
 * letter and is refused.
 */
export async function sendReminder(actor: Actor, id: string, input: InvoiceReminderInput, now = new Date()) {
  const branding = await loadBranding();
  return getDb().db.transaction(async (tx) => {
    const { inv, to, owed, dueDate, sender, blocked, letter, rev } = await readReminder(tx, id, branding, now, true);
    if (blocked) throw err.domain(REFUSAL[blocked], { code: blocked });
    if (input.rev !== rev
      || (input.expectedOwed !== undefined && Math.abs(input.expectedOwed - owed) >= 0.005)
      || (input.expectedTo !== undefined && input.expectedTo.trim() !== to)) {
      throw err.domain('This is not the reminder that was previewed: the invoice, the client or the letter changed. Look at it again before sending it', { code: 'preview_changed', owed, to });
    }
    const subject = input.subject?.replace(/\s+/g, ' ') || letter.subject;
    const { html, text } = renderReminder(letter, inv, branding, input.body || letter.body);
    const logId = ulid();
    const ruleId = `${BY_HAND}${logId}`;
    await tx.insert(schema.reminderLog).values({ id: logId, invoiceId: id, ruleId, sentAt: now });
    await enqueueEmail({
      idempotencyKey: `invoice-reminder:${id}:${ruleId}:${logId}`, reminderOf: { invoiceId: id, owed, currency: inv.currency, dueDate },
      senderId: sender!.id, to, subject, body: text, html,
    }, tx);
    await writeActivity(tx, { entityType: 'invoice', entityId: id, action: 'reminded', after: { to, subject }, actorId: actor.userId, actorType: actor.actorType });
    return { invoiceId: id, number: inv.number, to, subject, owed, currency: inv.currency, queued: true };
  });
}
