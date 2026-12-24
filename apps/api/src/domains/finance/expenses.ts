/**
 * Expenses (PRD §11.7): the log of what the workspace spent, with a category
 * and optionally the project and the client it was for. Each one is mirrored
 * in the ledger, and the row, its ledger entry and its activity commit
 * together: a change locks the row first, so two at once run one after the
 * other and the entry is reversed and posted again exactly once for each.
 */
import { getDb, schema, eq, and, isNull, isNotNull, desc, inArray, gte, lte, sql } from '@ordi/db';
import { ulid } from 'ulid';
import type { ExpenseInput } from '@ordi/shared';
import type { Actor } from '../../context';
import { err } from '../../lib/errors';
import { accessibleProjectIds, assertLiveProject } from '../../core/access';
import { assertAttachable } from '../../core/file-access';
import { writeActivity } from '../../core/activity';
import * as ledger from './ledger.service';
import type { DbOrTx } from './ledger.service';
import { categoryNamed, isHiddenPayroll, onPayrollBooks, payrollHidden, seesPayroll, withoutPayroll } from './payroll';

type ExpenseRow = typeof schema.expenses.$inferSelect;
type Refs = Pick<Partial<ExpenseInput>, 'categoryId' | 'projectId' | 'companyId'>;

/** The category filter's value for expenses that have none. */
const NO_CATEGORY = 'none';

export interface ExpenseFilters { id?: string; projectId?: string; companyId?: string; categoryId?: string; from?: string; to?: string }

/**
 * Every matching expense, newest first, with the names of what it is for. A
 * project the reader cannot open keeps its id, as on invoices, and no name.
 * Payroll is left out for a reader who may not see it (payroll.ts).
 */
export async function listExpenses(actor: Actor, f: ExpenseFilters) {
  const { db } = getDb();
  const reachable = await accessibleProjectIds(actor);
  const rows = await db.select({
    expense: schema.expenses, categoryName: schema.expenseCategories.name, projectName: schema.projects.name, companyName: schema.companies.name,
  }).from(schema.expenses)
    .leftJoin(schema.expenseCategories, eq(schema.expenseCategories.id, schema.expenses.categoryId))
    .leftJoin(schema.projects, and(eq(schema.projects.id, schema.expenses.projectId), reachable.length ? inArray(schema.projects.id, reachable) : sql`false`))
    .leftJoin(schema.companies, eq(schema.companies.id, schema.expenses.companyId))
    .where(and(
      isNull(schema.expenses.deletedAt),
      withoutPayroll(actor, 'expense', schema.expenses.id),
      f.id ? eq(schema.expenses.id, f.id) : undefined,
      f.projectId ? eq(schema.expenses.projectId, f.projectId) : undefined,
      f.companyId ? eq(schema.expenses.companyId, f.companyId) : undefined,
      f.categoryId === NO_CATEGORY ? isNull(schema.expenses.categoryId) : f.categoryId ? eq(schema.expenses.categoryId, f.categoryId) : undefined,
      f.from ? gte(schema.expenses.date, f.from) : undefined,
      f.to ? lte(schema.expenses.date, f.to) : undefined,
    )).orderBy(desc(schema.expenses.date), desc(schema.expenses.id));
  return rows.map(({ expense, ...names }) => ({ ...expense, ...names }));
}

/** The list as the screen reads it, saying whether payroll was left out of it. */
export async function expensesPage(actor: Actor, f: ExpenseFilters) {
  const [data, hidden] = await Promise.all([listExpenses(actor, f), payrollHidden(actor, 'expense')]);
  return { data, payrollHidden: hidden };
}

/**
 * What an expense newly names has to exist: a deleted project or client takes
 * no new costs, and a project closed to the person reads as one not there.
 */
async function assertRefs(tx: DbOrTx, actor: Actor, next: Refs, before?: ExpenseRow): Promise<void> {
  if (next.projectId && next.projectId !== before?.projectId) {
    if (!(await accessibleProjectIds(actor)).includes(next.projectId)) throw err.notFound('Project not found');
    await assertLiveProject(next.projectId, tx);
  }
  if (next.companyId && next.companyId !== before?.companyId) {
    const [company] = await tx.select({ id: schema.companies.id }).from(schema.companies)
      .where(and(eq(schema.companies.id, next.companyId), isNull(schema.companies.deletedAt)));
    if (!company) throw err.notFound('Company not found');
  }
  if (next.categoryId && next.categoryId !== before?.categoryId) {
    const [category] = await tx.select({ id: schema.expenseCategories.id }).from(schema.expenseCategories)
      .where(eq(schema.expenseCategories.id, next.categoryId));
    if (!category) throw err.notFound('Expense category not found');
  }
}

/** The expense, locked until the transaction ends. Payroll the person may not see is not there for them. */
async function lockExpense(tx: DbOrTx, actor: Actor, id: string): Promise<ExpenseRow> {
  const [row] = await tx.select().from(schema.expenses)
    .where(and(eq(schema.expenses.id, id), isNull(schema.expenses.deletedAt))).for('update');
  if (!row || await isHiddenPayroll(actor, 'expense', id, tx)) throw err.notFound('Expense not found');
  return row;
}

export async function createExpense(actor: Actor, input: ExpenseInput): Promise<string> {
  // Everyone with finance.read opens an expense's receipt: only a file of the
  // caller's own upload may be named, or any attachment id read as a receipt.
  await assertAttachable(actor, input.attachmentId);
  const id = ulid();
  await getDb().db.transaction(async (tx) => {
    await assertRefs(tx, actor, input);
    const [row] = await tx.insert(schema.expenses).values({
      id, companyId: input.companyId ?? null, projectId: input.projectId ?? null, categoryId: input.categoryId ?? null,
      amount: String(input.amount), currency: input.currency, date: input.date, description: input.description,
      attachmentId: input.attachmentId ?? null, billable: input.billable, markup: String(input.markup), createdBy: actor.userId,
    }).returning();
    await ledger.postExpense(actor, row!, tx);
    await writeActivity(tx, { entityType: 'expense', entityId: id, action: 'created', after: input, actorId: actor.userId, actorType: actor.actorType });
  });
  return id;
}

/** What the ledger entry is made of; a change to any of these posts it again. */
const POSTED = ['amount', 'currency', 'date', 'categoryId', 'projectId', 'companyId'] as const;

export async function updateExpense(actor: Actor, id: string, input: Partial<ExpenseInput>) {
  const { db } = getDb();
  if (input.attachmentId) {
    // The receipt it names already is fine; a new one has to be the caller's own upload.
    const [now] = await db.select({ attachmentId: schema.expenses.attachmentId }).from(schema.expenses)
      .where(and(eq(schema.expenses.id, id), withoutPayroll(actor, 'expense', schema.expenses.id)));
    await assertAttachable(actor, input.attachmentId, now?.attachmentId);
  }
  await db.transaction(async (tx) => {
    const before = await lockExpense(tx, actor, id);
    await assertRefs(tx, actor, input, before);
    const { amount, markup, ...rest } = input;
    const patch: Partial<ExpenseRow> = Object.fromEntries(Object.entries({
      ...rest, amount: amount === undefined ? undefined : String(amount), markup: markup === undefined ? undefined : String(markup),
    }).filter(([, v]) => v !== undefined));
    if (!Object.keys(patch).length) return;
    const [after] = await tx.update(schema.expenses).set(patch).where(eq(schema.expenses.id, id)).returning();
    // Compared as stored: "120" written over "120.00" is no change.
    if (POSTED.some((k) => after![k] !== before[k])) await ledger.repostExpense(actor, after!, tx);
    else if (after!.description !== before.description) await ledger.describeExpense(after!, tx);
    // Both sides with the same fields, or the log shows every untouched one as cleared.
    const sent = (row: ExpenseRow) => Object.fromEntries((Object.keys(patch) as (keyof ExpenseRow)[]).map((k) => [k, row[k]]));
    await writeActivity(tx, { entityType: 'expense', entityId: id, action: 'updated', before: sent(before), after: sent(after!), actorId: actor.userId, actorType: actor.actorType });
  });
  // Moved to a payroll category, it is out of this person's sight from now on.
  return (await listExpenses(actor, { id }))[0] ?? { id, payrollHidden: !seesPayroll(actor) };
}

export async function deleteExpense(actor: Actor, id: string): Promise<void> {
  await getDb().db.transaction(async (tx) => {
    await lockExpense(tx, actor, id);
    await tx.update(schema.expenses).set({ deletedAt: new Date() }).where(eq(schema.expenses.id, id));
    await ledger.reverseExpense(actor, id, tx);
    await writeActivity(tx, { entityType: 'expense', entityId: id, action: 'deleted', actorId: actor.userId, actorType: actor.actorType });
  });
}

// ─── Categories ──────────────────────────────────────────────────────────────
/** `payroll`: what is filed here is shown only to those who may see costs. */
export async function listExpenseCategories() {
  const rows = await getDb().db.select({ category: schema.expenseCategories, payroll: onPayrollBooks(schema.expenseCategories.accountId) })
    .from(schema.expenseCategories).orderBy(schema.expenseCategories.name);
  return rows.map(({ category, payroll }) => ({ ...category, payroll }));
}

/**
 * Renaming a payroll category, booking it elsewhere or deleting it would show
 * its amounts to people without access to costs, so it takes that access.
 */
async function assertMayChangeCategory(actor: Actor, id: string | null): Promise<void> {
  if (!id || seesPayroll(actor)) return;
  const [category] = await getDb().db.select({ payroll: onPayrollBooks(schema.expenseCategories.accountId) })
    .from(schema.expenseCategories).where(eq(schema.expenseCategories.id, id));
  if (category?.payroll) throw err.forbidden('This category is for payroll. Changing it requires finance.read_costs', 'finance.read_costs');
}

/** The category of this name in any case, the oldest when there are several. */
export async function categoryIdByName(name: string | null, db: DbOrTx = getDb().db): Promise<string | null> {
  if (!name?.trim()) return null;
  const [row] = await db.select({ id: schema.expenseCategories.id }).from(schema.expenseCategories)
    .where(sql`${schema.expenseCategories.id} = ${categoryNamed(name)}`);
  return row?.id ?? null;
}

export async function createExpenseCategory(input: { name: string; accountId?: string | null }): Promise<string> {
  if (await categoryIdByName(input.name)) throw err.domain('There is already a category with this name');
  const id = ulid();
  await getDb().db.insert(schema.expenseCategories).values({ id, name: input.name, accountId: input.accountId ?? null });
  return id;
}

export async function updateExpenseCategory(actor: Actor, id: string, input: { name?: string; accountId?: string | null }) {
  const { db } = getDb();
  await assertMayChangeCategory(actor, id);
  // An older category given the name of a payroll one would take its subscriptions over.
  if (input.name !== undefined) await assertMayChangeCategory(actor, await categoryIdByName(input.name));
  const [before] = await db.select().from(schema.expenseCategories).where(eq(schema.expenseCategories.id, id));
  if (!before) throw err.notFound('Expense category not found');
  const patch: Record<string, unknown> = {};
  if (input.name !== undefined) patch.name = input.name;
  if (input.accountId !== undefined) patch.accountId = input.accountId;
  if (Object.keys(patch).length) await db.update(schema.expenseCategories).set(patch).where(eq(schema.expenseCategories.id, id));
  const [after] = await db.select().from(schema.expenseCategories).where(eq(schema.expenseCategories.id, id));
  return after;
}

/** Refused while an expense is in it: the expense would lose its category without anyone saying so. */
export async function deleteExpenseCategory(actor: Actor, id: string): Promise<void> {
  await assertMayChangeCategory(actor, id);
  await getDb().db.transaction(async (tx) => {
    // Locked: an expense being put in this category waits, then finds it gone.
    await tx.select({ id: schema.expenseCategories.id }).from(schema.expenseCategories).where(eq(schema.expenseCategories.id, id)).for('update');
    const inUse = await tx.$count(schema.expenses, and(eq(schema.expenses.categoryId, id), isNull(schema.expenses.deletedAt)));
    if (inUse) throw err.domain('This category has expenses. Move them to another one first', { expenses: inUse });
    await tx.update(schema.expenses).set({ categoryId: null }).where(and(eq(schema.expenses.categoryId, id), isNotNull(schema.expenses.deletedAt)));
    await tx.delete(schema.expenseCategories).where(eq(schema.expenseCategories.id, id));
  });
}
