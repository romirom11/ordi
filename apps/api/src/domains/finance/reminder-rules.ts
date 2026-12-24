/**
 * When clients are reminded to pay (PRD §11.6): the rules kept in Settings →
 * Finance, and the letter they send. The daily job that sends it is
 * runReminders (workers/scheduled.ts).
 */
import { getDb, schema, eq, and, ne } from '@ordi/db';
import { documentDate, documentMoney } from '@ordi/shared';
import { ulid } from 'ulid';
import { emailConfigured } from '../../lib/email';
import { loadBranding, tr, type EmailLocale } from '../../lib/email-templates';
import { err } from '../../lib/errors';
import type { DbOrTx } from './ledger.service';

const { reminderRules } = schema;

export async function listReminderRules() {
  const data = await getDb().db.select().from(reminderRules).orderBy(reminderRules.offsetDays, reminderRules.id);
  return { data, mailConfigured: await emailConfigured('invoices') };
}

/** Only one letter goes out a day, so a second rule for the same day would never write. */
async function assertDayFree(offsetDays: number, exceptId = '', db: DbOrTx = getDb().db): Promise<void> {
  const [taken] = await db.select({ id: reminderRules.id }).from(reminderRules)
    .where(and(eq(reminderRules.offsetDays, offsetDays), ne(reminderRules.id, exceptId))).limit(1);
  if (taken) throw err.domain('There is already a reminder for this day', { code: 'reminder_day_taken', id: taken.id });
}

export async function createReminderRule(input: { offsetDays: number; templateId?: string | null; active?: boolean }): Promise<string> {
  await assertDayFree(input.offsetDays);
  const id = ulid();
  await getDb().db.insert(reminderRules).values({ id, offsetDays: input.offsetDays, templateId: input.templateId ?? null, active: input.active ?? true });
  return id;
}

export async function updateReminderRule(id: string, input: { offsetDays?: number; templateId?: string | null; active?: boolean; expectedUpdatedAt?: string }): Promise<void> {
  await getDb().db.transaction(async (tx) => {
    const [before] = await tx.select().from(reminderRules).where(eq(reminderRules.id, id)).for('update');
    if (!before) throw err.notFound('Reminder rule not found');
    // A trigger moves updated_at on with every change, so it serves as the rule's version.
    if (input.expectedUpdatedAt && Date.parse(input.expectedUpdatedAt) !== before.updatedAt.getTime()) {
      throw err.conflict('The reminder rule changed since then', before);
    }
    if (input.offsetDays !== undefined && input.offsetDays !== before.offsetDays) await assertDayFree(input.offsetDays, id, tx);
    await tx.update(reminderRules).set({
      offsetDays: input.offsetDays ?? before.offsetDays, active: input.active ?? before.active,
      templateId: input.templateId === undefined ? before.templateId : input.templateId,
    }).where(eq(reminderRules.id, id));
  });
}

export async function deleteReminderRule(id: string): Promise<void> {
  const gone = await getDb().db.delete(reminderRules).where(eq(reminderRules.id, id)).returning({ id: reminderRules.id });
  if (!gone.length) throw err.notFound('Reminder rule not found');
}

/** The words of a reminder. The job and the preview in Settings both take them from here. */
export function reminderText(
  locale: EmailLocale,
  vars: { number: string; workspace: string; amount: string; total: string; dueDate: string },
  { overdue, partly }: { overdue: boolean; partly: boolean },
) {
  return {
    subject: tr(locale, overdue ? 'reminder.subjectOverdue' : 'reminder.subject', vars),
    heading: tr(locale, 'reminder.heading', vars),
    body: tr(locale, `reminder.${partly ? 'rest' : 'body'}${overdue ? 'Overdue' : ''}`, vars),
    button: tr(locale, 'reminder.cta'),
    note: tr(locale, 'reminder.thanks'),
  };
}

/** What a client would read, in both invoice languages, for a made-up invoice. */
export async function reminderPreview() {
  const { workspaceName } = await loadBranding();
  const year = new Date().getUTCFullYear();
  const letters = (locale: EmailLocale) => {
    const amount = documentMoney(1200, 'EUR', locale);
    const vars = { number: `INV-${year}-0042`, workspace: workspaceName, amount, total: amount, dueDate: documentDate(`${year}-06-15`, locale) };
    return {
      before: reminderText(locale, vars, { overdue: false, partly: false }),
      after: reminderText(locale, vars, { overdue: true, partly: false }),
    };
  };
  return { en: letters('en'), uk: letters('uk') };
}
