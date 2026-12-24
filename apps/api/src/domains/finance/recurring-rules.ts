/**
 * The rules behind recurring invoices (PRD §11.5), as people and agents keep
 * them. The daily job that makes the invoices is recurring.ts.
 */
import { getDb, schema, eq, and, asc, isNull, sql, type SQL } from '@ordi/db';
import { ulid } from 'ulid';
import { computeDocumentTotals } from '@ordi/shared';
import type { Actor } from '../../context';
import { accessibleProjectIds } from '../../core/access';
import { writeActivity } from '../../core/activity';
import { assertVersion } from '../../core/locking';
import { hasPerm } from '../../core/rbac';
import { emailConfigured } from '../../lib/email';
import { err } from '../../lib/errors';
import type { DbOrTx } from './ledger.service';
import { resumeDate } from './schedule';
import { assertClientProject, resolveTaxRates } from './service';

const { recurringInvoices, companies, projects, invoices } = schema;
interface TemplateLine { description: string; quantity: number; unitPrice: number; taxRateId?: string | null }

/**
 * Each rule with what a person needs to read it: names, where its emails go,
 * what one invoice comes to at today's tax rates, and the invoice made last.
 * Rules of a deleted client are left out; the job skips them too.
 */
async function ruleViews(actor: Actor, where?: SQL) {
  const { db } = getDb();
  const rows = await db.select({
    rule: recurringInvoices,
    companyName: companies.name, billingEmail: companies.billingEmail, paymentTermsDays: companies.paymentTermsDays,
    projectName: projects.name, projectDeletedAt: projects.deletedAt,
    invoice: { id: invoices.id, number: invoices.number, status: invoices.status, issueDate: invoices.issueDate },
  }).from(recurringInvoices)
    .innerJoin(companies, eq(companies.id, recurringInvoices.companyId))
    .leftJoin(projects, eq(projects.id, recurringInvoices.projectId))
    .leftJoin(invoices, and(eq(invoices.id, recurringInvoices.lastInvoiceId), isNull(invoices.deletedAt)))
    .where(and(isNull(companies.deletedAt), where))
    .orderBy(sql`case ${recurringInvoices.status} when 'active' then 0 when 'paused' then 1 else 2 end`, asc(recurringInvoices.nextIssueDate), asc(recurringInvoices.id));
  const rates = await resolveTaxRates(rows.flatMap((r) => r.rule.itemsTemplate as TemplateLine[]));
  // A private project is named only to those who can open it.
  const open = new Set(await accessibleProjectIds(actor));
  return rows.map(({ rule, projectDeletedAt, projectName, invoice, ...company }) => {
    const totals = computeDocumentTotals({
      items: (rule.itemsTemplate as TemplateLine[]).map((l) => ({
        quantity: l.quantity, unitPrice: l.unitPrice, taxRatePercent: l.taxRateId ? rates.get(l.taxRateId) ?? 0 : 0,
      })),
    });
    return {
      ...rule, ...company,
      projectName: rule.projectId && open.has(rule.projectId) ? projectName : null,
      projectDeleted: !!projectDeletedAt,
      total: totals.total, lastInvoice: invoice,
    };
  });
}

export async function listRecurring(actor: Actor) {
  // Said here, since not everyone who keeps these rules can open the mail settings.
  return { data: await ruleViews(actor), mailConfigured: await emailConfigured('invoices') };
}

export async function findRecurring(actor: Actor, id: string) {
  return (await ruleViews(actor, eq(recurringInvoices.id, id)))[0] ?? null;
}

export async function getRecurring(actor: Actor, id: string) {
  const rule = await findRecurring(actor, id);
  if (!rule) throw err.notFound('Recurring invoice not found');
  return rule;
}

/** A running rule with auto-send emails clients by itself, so setting it going or changing it takes the right to send. */
function assertMaySend(actor: Actor, rule: { autoSend: boolean; status: string }): void {
  if (rule.autoSend && rule.status === 'active' && !hasPerm(actor, 'finance.send')) {
    throw err.forbidden('Sending invoices automatically needs the permission to send invoices', 'finance.send');
  }
}

/** What would only fail at night, in the job, where nobody sees it. */
async function assertLines(items: TemplateLine[], db?: DbOrTx): Promise<void> {
  const rates = await resolveTaxRates(items, db);
  if (items.some((i) => i.taxRateId && !rates.has(i.taxRateId))) throw err.validation('Unknown tax rate', { field: 'itemsTemplate' });
}

function assertEndsLater(rule: { nextIssueDate: string; endDate: string | null }): void {
  if (rule.endDate && rule.endDate < rule.nextIssueDate) {
    throw err.validation('The end date is before the next invoice, so none would be made', { field: 'endDate' });
  }
}

async function assertRuleProject(actor: Actor, projectId: string, companyId: string, db: DbOrTx): Promise<void> {
  if (!(await accessibleProjectIds(actor)).includes(projectId)) throw err.validation('Project not found', { field: 'projectId' });
  await assertClientProject(projectId, db, companyId);
}

export async function createRecurring(actor: Actor, input: any): Promise<string> {
  const { db } = getDb();
  const autoSend = input.autoSend ?? false;
  assertMaySend(actor, { autoSend, status: 'active' });
  const [company] = await db.select({ id: companies.id }).from(companies).where(and(eq(companies.id, input.companyId), isNull(companies.deletedAt)));
  if (!company) throw err.notFound('Company not found');
  if (input.projectId) await assertRuleProject(actor, input.projectId, input.companyId, db);
  assertEndsLater({ nextIssueDate: input.nextIssueDate, endDate: input.endDate ?? null });
  await assertLines(input.itemsTemplate);
  const id = ulid();
  await db.transaction(async (tx) => {
    await tx.insert(recurringInvoices).values({
      id, companyId: input.companyId, projectId: input.projectId ?? null, frequency: input.frequency,
      nextIssueDate: input.nextIssueDate, itemsTemplate: input.itemsTemplate, autoSend,
      currency: input.currency, language: input.language, endDate: input.endDate ?? null, status: 'active',
    });
    await writeActivity(tx, { entityType: 'recurring_invoice', entityId: id, action: 'created', after: input, actorId: actor.userId, actorType: actor.actorType });
  });
  return id;
}

const EDITABLE = ['projectId', 'frequency', 'nextIssueDate', 'autoSend', 'itemsTemplate', 'currency', 'language', 'endDate', 'status'] as const;

export async function updateRecurring(actor: Actor, id: string, input: any) {
  const { db } = getDb();
  await db.transaction(async (tx) => {
    // Locked: two edits at once, each harmless alone, must not add up to a rule that sends.
    const [before] = await tx.select().from(recurringInvoices).where(eq(recurringInvoices.id, id)).for('update');
    if (!before) throw err.notFound('Recurring invoice not found');
    // The job moves the version on as well: a form opened before it ran would
    // otherwise put the old date back and bill the client twice.
    assertVersion(before, input.version);
    const patch: Partial<typeof before> = {};
    for (const k of EDITABLE) if (input[k] !== undefined) (patch as Record<string, unknown>)[k] = input[k];
    const resumed = input.status === 'active' && before.status !== 'active';
    // Resumed without naming a date: the client is not billed for the pause.
    if (resumed && (input.nextIssueDate ?? before.nextIssueDate) === before.nextIssueDate) {
      patch.nextIssueDate = resumeDate(before.nextIssueDate, input.frequency ?? before.frequency);
    }
    if (!Object.keys(patch).length) return;
    const after = { ...before, ...patch };
    assertMaySend(actor, after);
    if (resumed || patch.nextIssueDate !== undefined || patch.endDate !== undefined) assertEndsLater(after);
    if (patch.itemsTemplate) await assertLines(patch.itemsTemplate as TemplateLine[], tx);
    if (patch.projectId && patch.projectId !== before.projectId) await assertRuleProject(actor, patch.projectId, before.companyId, tx);
    await tx.update(recurringInvoices).set(patch).where(eq(recurringInvoices.id, id));
    await writeActivity(tx, { entityType: 'recurring_invoice', entityId: id, action: 'updated', before: Object.fromEntries(Object.keys(patch).map((k) => [k, before[k as keyof typeof before]])), after: patch, actorId: actor.userId, actorType: actor.actorType });
  });
  return getRecurring(actor, id);
}

/** Only the rule goes: the invoices it made stay. One being made right now is finished first. */
export async function deleteRecurring(actor: Actor, id: string): Promise<void> {
  await getDb().db.transaction(async (tx) => {
    const [gone] = await tx.delete(recurringInvoices).where(eq(recurringInvoices.id, id)).returning({ companyId: recurringInvoices.companyId, nextIssueDate: recurringInvoices.nextIssueDate });
    if (!gone) throw err.notFound('Recurring invoice not found');
    await writeActivity(tx, { entityType: 'recurring_invoice', entityId: id, action: 'deleted', before: gone, actorId: actor.userId, actorType: actor.actorType });
  });
}

/** A rate a rule bills with cannot be deleted: its invoices would stop being made. */
export async function assertTaxRateUnused(taxRateId: string): Promise<void> {
  const [rule] = await getDb().db.select({ id: recurringInvoices.id }).from(recurringInvoices)
    .where(sql`${recurringInvoices.itemsTemplate} @> ${JSON.stringify([{ taxRateId }])}::jsonb`).limit(1);
  if (rule) throw err.domain('A recurring invoice uses this tax rate. Change it there first', { code: 'tax_rate_in_use' });
}
