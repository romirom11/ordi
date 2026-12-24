/**
 * What counts as payroll, in one place (PRD §11.9). The amounts are for those
 * who may see costs (finance.read_costs): to everyone else with finance.read
 * the entries are not there, and every total and balance is counted without
 * them, or the difference would give the amount away.
 *
 * An entry is payroll by where it is booked, never by its words:
 * - the payroll accounts: PAYROLL_ROOTS and every account under them;
 * - a liability that a standing entry on one of those also touches, such as
 *   "Salaries payable": paying it is paying salaries. One step, no further.
 *
 * Each set below is a subquery of ids, so lists are filtered in SQL and their
 * limits stay right.
 */
import { getDb, sql, type SQL, type SQLWrapper } from '@ordi/db';
import type { Actor } from '../../context';
import { hasPerm } from '../../core/rbac';
import type { DbOrTx } from './ledger.service';

/** The accounts pay is booked on. By id as well as by code: the code can be edited, on this account or onto another. */
export const PAYROLL_ROOTS: readonly { id: string; code: string }[] = [
  { id: 'ACC000000000PAYROLL0000000', code: '5000' },
];

export const seesPayroll = (actor: Actor): boolean => hasPerm(actor, 'finance.read_costs');

const list = (values: string[]): SQL => sql.join(values.map((v) => sql`${v}`), sql`, `);

const payrollAccounts = sql`(
  with recursive payroll as (
    select id from accounts where id in (${list(PAYROLL_ROOTS.map((r) => r.id))}) or code in (${list(PAYROLL_ROOTS.map((r) => r.code))})
    union select a.id from accounts a join payroll p on a.parent_id = p.id)
  select id from payroll)`;

/** The payroll accounts and the liabilities pay is owed on. */
const payrollBooks = sql`(
  select id from ${payrollAccounts} pa
  union
  select lp.account_id from ledger_postings lp
    join accounts la on la.id = lp.account_id and la.type = 'liability'
    join ledger_transactions lt on lt.id = lp.transaction_id and lt.status = 'posted' and lt.source_type is distinct from 'reversal'
  where exists (select 1 from ledger_postings pp where pp.transaction_id = lt.id and pp.account_id in ${payrollAccounts}))`;

/** Expenses with an entry on the payroll books: the last one, which stands unless the expense is deleted, or any they ever had. */
const bookedExpenses = (entries: 'last' | 'any') => sql`
  select et.source_id as id from ledger_transactions et join ledger_postings ep on ep.transaction_id = et.id
  where et.source_type = 'expense' and et.source_id is not null and ep.account_id in ${payrollBooks}
    ${entries === 'any' ? sql`` : sql`and not exists (
      select 1 from ledger_transactions ne where ne.source_type = 'expense' and ne.source_id = et.source_id and ne.created_at > et.created_at)`}`;

/** Expenses filed under payroll. The entry counts too: the category may have been given another account since. */
const filedExpenses = sql`
  select fe.id from expenses fe join expense_categories fc on fc.id = fe.category_id where fc.account_id in ${payrollBooks}`;

/** Expenses that are payroll now. One moved to another category is not, though its old entry stays payroll. */
export const payrollExpenses = sql`(${filedExpenses} union ${bookedExpenses('last')})`;

/** Expenses that are or were payroll: their activity may name what they were then. */
const payrollExpenseTrails = sql`(${filedExpenses} union ${bookedExpenses('any')})`;

/**
 * Ledger entries on the payroll books, whole, whatever else they hold; every
 * entry of an expense that is payroll now, also one voided on another account,
 * which still has the amount and the name; and the reversals of all of them.
 */
export const payrollTransactions = sql`(
  with hidden as (
    select hp.transaction_id as id from ledger_postings hp where hp.account_id in ${payrollBooks}
    union
    select ht.id from ledger_transactions ht where ht.source_type = 'expense' and ht.source_id in ${payrollExpenses})
  select id from hidden
  union
  select rt.id from ledger_transactions rt join hidden on hidden.id = rt.source_id where rt.source_type = 'reversal')`;

/** What a pasted name can have around it: trim() alone takes only spaces off. */
const BLANKS = ' \t\n\r\u00a0';

/** The expense category a name stands for: of this name in any case, the oldest when there are several. */
export const categoryNamed = (name: SQLWrapper | string): SQL => sql`(
  select nc.id from expense_categories nc where lower(btrim(nc.name, ${BLANKS})) = lower(btrim(${name}, ${BLANKS})) order by nc.id limit 1)`;

/** Subscriptions whose expenses go to a payroll category: found by the name, as the nightly job does. */
export const payrollSubscriptions = sql`(
  select rp.id from recurring_payments rp join expense_categories rc on rc.id = ${categoryNamed(sql`rp.category`)}
  where rc.account_id in ${payrollBooks})`;

/** Subscriptions that are or were payroll, by the categories their activity names. */
const payrollSubscriptionTrails = sql`(
  select ps.id from ${payrollSubscriptions} ps
  union
  select al.entity_id from activity_log al
    cross join lateral (values (al.diff->'category'->>'from'), (al.diff->'category'->>'to')) was(category)
    join expense_categories wc on wc.id = ${categoryNamed(sql`was.category`)}
  where al.entity_type = 'recurring_payment' and wc.account_id in ${payrollBooks})`;

const SETS = { expense: payrollExpenses, ledger_transaction: payrollTransactions, recurring_payment: payrollSubscriptions };
type Kind = keyof typeof SETS;

/**
 * A condition that leaves payroll out for an actor who may not see it; none
 * for one who may. Not `not in`: over a long ledger Postgres compares that row
 * by row, and this it joins.
 */
export function withoutPayroll(actor: Actor, kind: Kind, id: SQLWrapper): SQL | undefined {
  return seesPayroll(actor) ? undefined : sql`not exists (select 1 from ${SETS[kind]} hidden_payroll where hidden_payroll.id = ${id})`;
}

/** Whether a record is payroll the actor may not see: to them it is not there. */
export async function isHiddenPayroll(actor: Actor, kind: Kind, id: string, db: DbOrTx = getDb().db): Promise<boolean> {
  return !seesPayroll(actor) && isPayroll(kind, id, db);
}

/** Whether a record is payroll, whoever asks: a messenger names none of it to anybody. */
export async function isPayroll(kind: Kind, id: string, db: DbOrTx = getDb().db): Promise<boolean> {
  return (await db.execute(sql`select 1 where ${id} in ${SETS[kind]}`)).length > 0;
}

/**
 * Whether the workspace has payroll of this kind that the actor is not shown.
 * Whatever they filter by: a flag that followed the filters would tell on
 * which day, or on which project, somebody is paid.
 */
export async function payrollHidden(actor: Actor, kind: Kind): Promise<boolean> {
  return !seesPayroll(actor) && hasPayroll(kind);
}

/** Whether the workspace has any payroll of this kind. */
export async function hasPayroll(kind: Kind, db: Pick<DbOrTx, 'execute'> = getDb().db): Promise<boolean> {
  const any = {
    ledger_transaction: sql`select 1 from ${payrollTransactions} x`,
    expense: sql`select 1 from expenses x where x.deleted_at is null and x.id in ${payrollExpenses}`,
    recurring_payment: sql`select 1 from recurring_payments x where x.deleted_at is null and x.id in ${payrollSubscriptions}`,
  }[kind];
  return (await db.execute(sql`${any} limit 1`)).length > 0;
}

/** Activity without the records that are payroll, for an actor who may not see it. */
export async function dropPayrollActivity<T extends { entityType: string; entityId: string }>(actor: Actor, rows: T[]): Promise<T[]> {
  if (seesPayroll(actor)) return rows;
  const trails: Record<string, SQL> = { ...SETS, expense: payrollExpenseTrails, recurring_payment: payrollSubscriptionTrails };
  const hidden = new Set<string>();
  for (const [type, set] of Object.entries(trails)) {
    const ids = [...new Set(rows.filter((r) => r.entityType === type).map((r) => r.entityId))];
    if (!ids.length) continue;
    const found = await getDb().db.execute(sql`select x.id from ${set} x where x.id in (${list(ids)})`) as unknown as { id: string }[];
    for (const { id } of found) hidden.add(`${type}:${id}`);
  }
  return rows.filter((r) => !hidden.has(`${r.entityType}:${r.entityId}`));
}

/** Whether pay is booked on this account: one of the payroll accounts, not a liability it is owed on. */
export async function isPayrollAccount(id: string): Promise<boolean> {
  return (await getDb().db.execute(sql`select 1 where ${id} in ${payrollAccounts}`)).length > 0;
}

/** Whether what is filed in this category, given by its id or name, is payroll. */
export async function isPayrollCategory(idOrName: string): Promise<boolean> {
  return (await getDb().db.execute(sql`
    select 1 from expense_categories c where (c.id = ${idOrName} or c.id = ${categoryNamed(idOrName)}) and c.account_id in ${payrollBooks}`)).length > 0;
}

/** Whether what is filed in a category on this account is payroll. */
export const onPayrollBooks = (accountId: SQLWrapper): SQL<boolean> => sql<boolean>`coalesce(${accountId} in ${payrollBooks}, false)`;
