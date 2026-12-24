/**
 * Recurring invoices (PRD §11.5): the daily job that turns a due rule into an
 * invoice, with the client's payment terms and the lines' taxes, and emails
 * it when the rule says so.
 */
import { getDb, schema, eq, and, lt, lte, isNull } from '@ordi/db';
import { ulid } from 'ulid';
import { notInDeletedProject } from '../../core/access';
import { appLink } from '../../lib/email-templates';
import { logger } from '../../lib/logger';
import type { By } from './ledger.service';
import { advanceRecurringDate } from './schedule';
import { createInvoice, sendInvoice } from './service';

type Rule = typeof schema.recurringInvoices.$inferSelect;
const WORKER: By = { userId: null, actorType: 'system' };

function addDays(date: string, days: number): string {
  const d = new Date(date + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** One invoice per due rule and run; a rule several periods behind catches up over the next runs. */
export async function runRecurringInvoices(): Promise<void> {
  const { db } = getDb();
  const today = new Date().toISOString().slice(0, 10);
  const due = await db.select({ id: schema.recurringInvoices.id }).from(schema.recurringInvoices)
    .innerJoin(schema.companies, eq(schema.companies.id, schema.recurringInvoices.companyId))
    // Rules of a deleted client or project wait, untouched: a restore picks them up again.
    .where(and(eq(schema.recurringInvoices.status, 'active'), lte(schema.recurringInvoices.nextIssueDate, today),
      isNull(schema.companies.deletedAt), notInDeletedProject(schema.recurringInvoices.projectId)));
  await reportInterruptedSends();
  for (const { id } of due) {
    let rule: Rule | undefined;
    try {
      const made = await db.transaction(async (tx) => {
        // Locked and read again: a second worker, or a person saving the rule
        // right now, goes first, and what they changed counts.
        [rule] = await tx.select().from(schema.recurringInvoices)
          .where(and(eq(schema.recurringInvoices.id, id), eq(schema.recurringInvoices.status, 'active'), lte(schema.recurringInvoices.nextIssueDate, today)))
          .for('update');
        return rule ? await issueDue(tx, rule, today) : null;
      });
      if (made && rule!.autoSend) await autoSend(rule!, made);
    } catch (e) {
      // One rule that cannot run (its project no longer bills a client) does not hold up the others.
      logger.error({ err: e, recurringInvoiceId: id }, 'recurring invoice failed');
    }
  }
}

async function issueDue(tx: Parameters<Parameters<ReturnType<typeof getDb>['db']['transaction']>[0]>[0], rule: Rule, today: string): Promise<string | null> {
  const ended = (date: string) => !!rule.endDate && date > rule.endDate;
  if (ended(rule.nextIssueDate)) {
    await tx.update(schema.recurringInvoices).set({ status: 'ended' }).where(eq(schema.recurringInvoices.id, rule.id));
    return null;
  }
  const [company] = await tx.select({ terms: schema.companies.paymentTermsDays }).from(schema.companies).where(eq(schema.companies.id, rule.companyId));
  const items = (rule.itemsTemplate as { description: string; quantity: number; unitPrice: number; taxRateId?: string | null }[])
    .map(({ description, quantity, unitPrice, taxRateId }) => ({ description, quantity, unitPrice, taxRateId: taxRateId ?? null }));
  // A project that went to another client since is not this one's any more: the invoice is still owed, without it.
  const [project] = rule.projectId
    ? await tx.select({ companyId: schema.projects.companyId }).from(schema.projects).where(eq(schema.projects.id, rule.projectId))
    : [];
  const moved = !!project?.companyId && project.companyId !== rule.companyId;
  const invoiceId = await createInvoice(WORKER, {
    companyId: rule.companyId, projectId: moved ? null : rule.projectId, currency: rule.currency, language: rule.language,
    issueDate: today, dueDate: addDays(today, company?.terms ?? 14), items,
  }, { source: 'recurring', tx });
  const next = advanceRecurringDate(rule.nextIssueDate, rule.frequency);
  await tx.update(schema.recurringInvoices).set({
    nextIssueDate: next, ...(ended(next) ? { status: 'ended' } : {}), sendingInvoiceId: rule.autoSend ? invoiceId : null,
    lastInvoiceId: invoiceId,
  }).where(eq(schema.recurringInvoices.id, rule.id));
  return invoiceId;
}

/**
 * Email it the way a person would: the PDF, the ledger entry and the sent
 * status come with the send. When it cannot go out the invoice stays a draft
 * and those who send invoices hear why.
 */
async function autoSend(rule: Rule, invoiceId: string): Promise<void> {
  try {
    await sendInvoice(WORKER, invoiceId, {});
  } catch (e) {
    logger.warn({ err: e, invoiceId, recurringInvoiceId: rule.id }, 'recurring invoice left as a draft: it could not be emailed');
    await notifyNotSent(invoiceId, e instanceof Error ? e.message : String(e));
  }
  await getDb().db.update(schema.recurringInvoices).set({ sendingInvoiceId: null }).where(eq(schema.recurringInvoices.id, rule.id));
}

/**
 * A restart in the middle of a send leaves a draft nobody hears about. It is
 * reported, not sent again: the mail may have gone out just before.
 */
async function reportInterruptedSends(): Promise<void> {
  const { db } = getDb();
  const cut = await db.update(schema.recurringInvoices).set({ sendingInvoiceId: null })
    .from(schema.invoices)
    .where(and(eq(schema.invoices.id, schema.recurringInvoices.sendingInvoiceId), lt(schema.invoices.createdAt, new Date(Date.now() - 3600_000))))
    .returning({ invoiceId: schema.invoices.id, status: schema.invoices.status });
  for (const { invoiceId, status } of cut) {
    if (status === 'draft') await notifyNotSent(invoiceId, 'The server restarted while it was being sent. Check whether the client got it');
  }
}

async function notifyNotSent(invoiceId: string, reason: string): Promise<void> {
  const { db } = getDb();
  const [inv] = await db.select({ number: schema.invoices.number }).from(schema.invoices).where(eq(schema.invoices.id, invoiceId));
  const people = await db.selectDistinct({ userId: schema.users.id }).from(schema.users)
    .innerJoin(schema.rolePermissions, eq(schema.rolePermissions.roleId, schema.users.roleId))
    .where(and(eq(schema.rolePermissions.permission, 'finance.send'), eq(schema.users.isActive, true), eq(schema.users.actorType, 'user')));
  if (!people.length) return;
  await db.insert(schema.notifications).values(people.map(({ userId }) => ({
    id: ulid(), userId, type: 'invoice.auto_send_failed' as const, dedupeKey: `invoice:${invoiceId}:auto_send_failed:${userId}`, entityRef: inv?.number ?? null,
    payload: { invoiceId, reason, link: appLink(`/finance/invoices/${invoiceId}`) },
  }))).onConflictDoNothing();
}
