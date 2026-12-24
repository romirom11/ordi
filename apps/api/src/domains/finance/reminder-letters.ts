/**
 * The payment reminders a client was sent, read from the mail outbox, and
 * whether one that still waits there is true (PRD §11.6). reminder_log only
 * says which rules are done for the present due date; what went out is told
 * by the letters themselves, whatever became of the log.
 */
import { getDb, schema, eq, sql } from '@ordi/db';
import type { DbOrTx } from './ledger.service';

type Reader = Pick<DbOrTx, 'execute'>;

/** Invoices a client still owes on: what can fall overdue. */
export const OPEN_INVOICE_STATUSES = ['sent', 'viewed', 'partially_paid'];

/** After one reminder, by a rule or by hand, a person sends no other for this many days. */
export const QUIET_DAYS = 3;

/** reminder_log takes one row per invoice and rule: a letter by hand is a rule of its own, used once. */
export const BY_HAND = 'by-hand:';

/** What is still owed on an invoice `i`: its total without what was paid and credited. */
export const owedAmount = sql`(i.total - i.amount_paid - coalesce((select sum(cn.amount) from credit_notes cn where cn.invoice_id = i.id), 0))`;

export async function owedOn(db: Reader, invoiceId: string): Promise<number> {
  const [row] = await db.execute(sql`select ${owedAmount} as owed from invoices i where i.id = ${invoiceId}`) as unknown as { owed: string }[];
  return Math.round(Number(row?.owed ?? 0) * 100) / 100;
}

/** Whether a letter `d` reached the client or is on its way: not one every retry failed on, nor one held back. */
export const isUnderway = sql`d.status in ('pending', 'sending', 'sent')`;
export const isByHand = sql`(d.idempotency_key like ${`invoice-reminder:%:${BY_HAND}%`})`;

export interface SentReminder {
  id: string;
  at: Date;
  to: string;
  byHand: boolean;
  /** The due date it was about; null for a letter from before this was kept. */
  dueDate: string | null;
  /** Its reminder_log row, or null for a letter from before rules had one of their own. */
  logId: string | null;
}

/** Every reminder the client was sent about this invoice, the newest first. */
export async function listReminders(invoiceId: string, db: Reader = getDb().db): Promise<SentReminder[]> {
  const rows = await db.execute(sql`
    select d.id, d.created_at, d."to", d.idempotency_key, d.stated->>'dueDate' as due_date, ${isByHand} as by_hand from email_deliveries d
    where d.invoice_id = ${invoiceId} and ${isUnderway} order by d.created_at desc, d.id desc`) as unknown as { id: string; created_at: string; to: string; idempotency_key: string; due_date: string | null; by_hand: boolean }[];
  return rows.map((r) => ({
    id: r.id, at: new Date(r.created_at), to: r.to, byHand: r.by_hand, dueDate: r.due_date, logId: r.idempotency_key.split(':').slice(3).at(-1) ?? null,
  }));
}

/** Why a queued reminder was held back; kept as the delivery's last_error. */
export const HELD_BACK = ['deleted', 'canceled', 'paid', 'due_date_changed', 'address_changed', 'amount_changed', 'paused'] as const;
export type HeldBack = typeof HELD_BACK[number];

export interface QueuedReminder {
  key: string;
  invoiceId: string;
  to: string;
  stated: { owed: number; currency: string; dueDate: string } | null;
}

/**
 * Whether what a queued reminder says is still so, asked right before each
 * attempt: retries go on for most of a day, and the client may have paid
 * since. Null means it may go.
 */
export async function whyHeldBack(letter: QueuedReminder): Promise<HeldBack | null> {
  const { db } = getDb();
  const [inv] = await db.select().from(schema.invoices).where(eq(schema.invoices.id, letter.invoiceId));
  if (!inv || inv.deletedAt) return 'deleted';
  if (inv.status === 'canceled') return 'canceled';
  const owed = await owedOn(db, inv.id);
  if (!OPEN_INVOICE_STATUSES.includes(inv.status) || !(owed >= 0.005)) return 'paid';
  const byHand = letter.key.split(':')[2] === BY_HAND.slice(0, -1);
  // Paused stops the rules; what a person sent themselves still goes.
  if (inv.remindersPaused && !byHand) return 'paused';
  if (letter.stated && letter.stated.dueDate !== inv.dueDate) return 'due_date_changed';
  const [company] = await db.select({ email: schema.companies.billingEmail }).from(schema.companies).where(eq(schema.companies.id, inv.companyId));
  if ((company?.email?.trim() ?? '') !== letter.to.trim()) return 'address_changed';
  if (letter.stated && (letter.stated.currency !== inv.currency || Math.abs(letter.stated.owed - owed) >= 0.005)) return 'amount_changed';
  return null;
}

/**
 * A rule whose letter was held back is still to write: it does so on the next
 * daily run, with what is true by then. runReminders decides whether there is
 * anything left to say.
 */
export async function reopenRule(letter: Pick<QueuedReminder, 'key'>): Promise<void> {
  const [, , rule, logId] = letter.key.split(':');
  if (`${rule}:` === BY_HAND || !logId) return;
  await getDb().db.delete(schema.reminderLog).where(eq(schema.reminderLog.id, logId));
}
