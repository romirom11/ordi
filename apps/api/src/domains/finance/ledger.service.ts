/**
 * Double-entry ledger core (internal money representation).
 *
 * Documents (invoices, payments, expenses, manual income) remain the user-facing
 * records; every economic event they produce is mirrored here as a balanced
 * ledger transaction. Invariant enforced on every write: a transaction has at
 * least two postings and, in every currency it touches, Σ debit == Σ credit
 * (2dp). There is no conversion: amounts in different currencies never meet.
 *
 * Correction model: money is never edited in place – a mirrored `reversal`
 * transaction negates the original, and the original is flagged status='void'.
 * Balance/revenue queries therefore sum over ALL transactions (reversals net
 * out); `void` is a journal display flag, not a filter.
 */
import { getDb, schema, eq, and, or, sql, desc, inArray } from '@ordi/db';
import { ulid } from 'ulid';
import type { AccountType } from '@ordi/shared';
import type { Actor } from '../../context';
import { err } from '../../lib/errors';
import { writeActivity } from '../../core/activity';
import { isHiddenPayroll, isPayrollAccount, payrollHidden, seesPayroll, withoutPayroll } from './payroll';

/** The default connection or a transaction: a document and its mirror commit together. */
type Db = ReturnType<typeof getDb>['db'];
export type DbOrTx = Db | Parameters<Parameters<Db['transaction']>[0]>[0];

/** Who did it: a person, an agent, or (no user) a scheduled job. */
export type By = { userId: string | null; actorType: Actor['actorType'] };

// ─── system chart of accounts (ids match migration 0004 + seed-baseline) ─────
export const SYSTEM_ACCOUNTS = [
  { id: 'ACC000000000BANK0000000000', code: '1000', name: 'Bank', type: 'asset', position: 0 },
  { id: 'ACC000000000RECEIVABLE0000', code: '1100', name: 'Accounts receivable', type: 'asset', position: 1 },
  { id: 'ACC000000000OPENING0000000', code: '3000', name: 'Opening balance', type: 'equity', position: 0 },
  // The clearing account between two currencies: created the first time a
  // client pays an invoice in a currency other than its own (postPayment).
  { id: 'ACC000000000EXCHANGE000000', code: '3900', name: 'Currency exchange', type: 'equity', position: 9 },
  { id: 'ACC000000000CLIENTBILLING0', code: '4000', name: 'Client billing', type: 'revenue', position: 0 },
  { id: 'ACC000000000PRODUCTREV0000', code: '4100', name: 'Product revenue', type: 'revenue', position: 1 },
  { id: 'ACC000000000OTHERINCOME000', code: '4900', name: 'Other income', type: 'revenue', position: 2 },
  { id: 'ACC000000000PAYROLL0000000', code: '5000', name: 'Payroll', type: 'expense', position: 0 },
  { id: 'ACC000000000SOFTWARE000000', code: '5100', name: 'Software & subscriptions', type: 'expense', position: 1 },
  { id: 'ACC000000000CONTRACTORS000', code: '5200', name: 'Contractors', type: 'expense', position: 2 },
  { id: 'ACC000000000OTHEREXPENSES0', code: '5900', name: 'Other expenses', type: 'expense', position: 3 },
] as const;

export const SYS = {
  bank: '1000',
  exchange: '3900',
  receivable: '1100',
  clientBilling: '4000',
  productRevenue: '4100',
  otherExpenses: '5900',
} as const;

/** Resolve a system account by code, creating it if missing (idempotent by code). */
export async function systemAccount(code: string, db: DbOrTx = getDb().db) {
  const [existing] = await db.select().from(schema.accounts).where(eq(schema.accounts.code, code));
  if (existing) return existing;
  const seed = SYSTEM_ACCOUNTS.find((a) => a.code === code);
  if (!seed) throw err.domain(`Unknown system account code ${code}`);
  await db.insert(schema.accounts)
    .values({ id: seed.id, code: seed.code, name: seed.name, type: seed.type, isSystem: true, position: seed.position })
    .onConflictDoNothing();
  const [row] = await db.select().from(schema.accounts).where(eq(schema.accounts.code, code));
  return row!;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
function today(): string {
  return new Date().toISOString().slice(0, 10);
}

// ─── transaction core ─────────────────────────────────────────────────────────
export interface PostingInput {
  accountId: string;
  direction: 'debit' | 'credit';
  amount: number;
  currency?: string;
}
interface TransactionInput {
  date: string;
  description?: string;
  sourceType?: string | null;
  sourceId?: string | null;
  projectId?: string | null;
  companyId?: string | null;
  postings: PostingInput[];
}

async function defaultCurrency(db: DbOrTx): Promise<string> {
  const [ws] = await db.select({ cur: schema.workspaceSettings.defaultCurrency }).from(schema.workspaceSettings).limit(1);
  return ws?.cur ?? 'USD';
}

/**
 * Insert a balanced ledger transaction. Violations of the double-entry
 * invariant are a 422 (`domain_rule`), never silently corrected.
 */
export async function createTransaction(actor: By | null, input: TransactionInput, db: DbOrTx = getDb().db): Promise<string> {
  const postings = input.postings ?? [];
  if (postings.length < 2) throw err.domain('A ledger transaction needs at least two postings');
  if (postings.some((p) => !(p.amount > 0))) throw err.domain('Posting amounts must be positive');

  const baseCur = await defaultCurrency(db);
  // FX would plug in here: look up the rate document-currency → base currency
  // for input.date. Until then exchange_rate is a placeholder 1 and amount_base
  // repeats amount in the posting's own currency: read `amount`, per currency.
  const rows = postings.map((p) => ({
    id: ulid(),
    accountId: p.accountId,
    direction: p.direction,
    amount: round2(p.amount),
    currency: p.currency ?? baseCur,
    exchangeRate: '1',
    amountBase: round2(p.amount),
  }));

  // Each currency balances on its own: 100 UAH against 100 USD is not a balanced entry.
  for (const currency of new Set(rows.map((r) => r.currency))) {
    const cents = (direction: 'debit' | 'credit') => rows
      .filter((r) => r.currency === currency && r.direction === direction)
      .reduce((sum, r) => sum + Math.round(r.amount * 100), 0);
    const [debit, credit] = [cents('debit'), cents('credit')];
    if (debit !== credit) {
      throw err.domain(`Transaction is not balanced: debits and credits in ${currency} must be equal`, {
        currency, debitTotal: debit / 100, creditTotal: credit / 100,
      });
    }
  }

  const accountIds = [...new Set(rows.map((r) => r.accountId))];
  const found = await db.select({ id: schema.accounts.id }).from(schema.accounts).where(inArray(schema.accounts.id, accountIds));
  if (found.length !== accountIds.length) throw err.validation('Unknown account in postings');

  const id = ulid();
  await db.insert(schema.ledgerTransactions).values({
    id,
    date: input.date,
    description: input.description ?? '',
    status: 'posted',
    sourceType: input.sourceType ?? null,
    sourceId: input.sourceId ?? null,
    projectId: input.projectId ?? null,
    companyId: input.companyId ?? null,
    createdBy: actor?.userId ?? null,
  });
  await db.insert(schema.ledgerPostings).values(rows.map((r) => ({
    id: r.id, transactionId: id, accountId: r.accountId, direction: r.direction,
    amount: String(r.amount), currency: r.currency, exchangeRate: r.exchangeRate, amountBase: String(r.amountBase),
  })));
  return id;
}

/** The still-posted transaction mirroring a document, if any. */
async function postedSourceTx(sourceType: string, sourceId: string, db: DbOrTx) {
  const [tx] = await db.select().from(schema.ledgerTransactions).where(and(
    eq(schema.ledgerTransactions.sourceType, sourceType),
    eq(schema.ledgerTransactions.sourceId, sourceId),
    eq(schema.ledgerTransactions.status, 'posted'),
  ));
  return tx ?? null;
}

/**
 * Negate a posted transaction: create a mirrored `reversal` and flag the
 * original `void`. Sums over all transactions therefore net to zero.
 */
async function reverseTransaction(actor: By | null, tx: typeof schema.ledgerTransactions.$inferSelect, description: string, db: DbOrTx = getDb().db): Promise<string> {
  const postings = await db.select().from(schema.ledgerPostings).where(eq(schema.ledgerPostings.transactionId, tx.id));
  const id = ulid();
  await db.insert(schema.ledgerTransactions).values({
    id, date: tx.date, description, status: 'posted', sourceType: 'reversal', sourceId: tx.id,
    projectId: tx.projectId, companyId: tx.companyId, createdBy: actor?.userId ?? null,
  });
  await db.insert(schema.ledgerPostings).values(postings.map((p) => ({
    id: ulid(), transactionId: id, accountId: p.accountId,
    direction: p.direction === 'debit' ? 'credit' : 'debit',
    amount: p.amount, currency: p.currency, exchangeRate: p.exchangeRate, amountBase: p.amountBase,
  })));
  await db.update(schema.ledgerTransactions).set({ status: 'void' }).where(eq(schema.ledgerTransactions.id, tx.id));
  return id;
}

/** Reverse whatever posted transaction mirrors (sourceType, sourceId). No-op when none. */
export async function reverseSource(actor: By | null, sourceType: string, sourceId: string, description: string, db: DbOrTx = getDb().db): Promise<string | null> {
  const tx = await postedSourceTx(sourceType, sourceId, db);
  if (!tx) return null;
  return reverseTransaction(actor, tx, description, db);
}

// ─── document hooks (accrual-light) ───────────────────────────────────────────
interface InvoiceLike { id: string; number: string; total: string; currency: string; issueDate: string; projectId: string | null; companyId: string | null; incomeAccountId?: string | null }

/**
 * The income account an invoice is booked on: the one its issue entry used,
 * and before that its category, or the default one. Everything that takes the
 * income back goes by this, so a category renamed or swapped later leaves no
 * account with income another one lost. Null only when there is no default yet.
 */
export async function invoiceIncomeAccount(inv: { id: string; incomeAccountId: string | null }, db: DbOrTx = getDb().db) {
  const [booked] = await db.select({ id: schema.ledgerPostings.accountId }).from(schema.ledgerPostings)
    .innerJoin(schema.ledgerTransactions, eq(schema.ledgerTransactions.id, schema.ledgerPostings.transactionId))
    .where(and(eq(schema.ledgerTransactions.sourceType, 'invoice'), eq(schema.ledgerTransactions.sourceId, inv.id), eq(schema.ledgerPostings.direction, 'credit')))
    .limit(1);
  const id = booked?.id ?? inv.incomeAccountId;
  const [account] = await db.select().from(schema.accounts).where(id ? eq(schema.accounts.id, id) : eq(schema.accounts.code, SYS.clientBilling));
  return account ?? null;
}

/** Invoice first issued (sent, or marked as sent) → debit Accounts receivable / credit its category, Client billing by default. */
export async function postInvoiceSent(actor: By | null, inv: InvoiceLike, db: DbOrTx = getDb().db, date = today()): Promise<void> {
  const total = Number(inv.total);
  if (!(total > 0)) return;
  if (await postedSourceTx('invoice', inv.id, db)) return; // idempotent
  const ar = await systemAccount(SYS.receivable, db);
  const revenueId = inv.incomeAccountId ?? (await systemAccount(SYS.clientBilling, db)).id;
  await createTransaction(actor, {
    date,
    description: `Invoice ${inv.number}`,
    sourceType: 'invoice', sourceId: inv.id, projectId: inv.projectId, companyId: inv.companyId,
    postings: [
      { accountId: ar.id, direction: 'debit', amount: total, currency: inv.currency },
      { accountId: revenueId, direction: 'credit', amount: total, currency: inv.currency },
    ],
  }, db);
}

/** Issued invoice canceled or deleted → mirrored reversal frees the receivable. */
export async function reverseInvoice(actor: By | null, inv: { id: string; number: string }, reason: 'canceled' | 'deleted', db: DbOrTx = getDb().db): Promise<void> {
  await reverseSource(actor, 'invoice', inv.id, `Reversal – invoice ${inv.number} ${reason}`, db);
}

/**
 * Payment recorded → debit Bank / credit Accounts receivable. A client paying
 * the equivalent in another currency settles the receivable in the invoice's
 * currency while the bank gets another one: the two legs meet on the Currency
 * exchange account, so each currency balances on its own and nothing is
 * booked at 1:1.
 */
export async function postPayment(
  actor: By | null,
  payment: { id: string; amount: number; currency: string; date: string; received?: { amount: number; currency: string } | null },
  inv: { number: string; projectId: string | null; companyId: string | null },
  db: DbOrTx = getDb().db,
): Promise<void> {
  if (!(payment.amount > 0)) return;
  if (await postedSourceTx('payment', payment.id, db)) return;
  const bank = await systemAccount(SYS.bank, db);
  const ar = await systemAccount(SYS.receivable, db);
  const got = payment.received && payment.received.currency !== payment.currency ? payment.received : null;
  const postings: PostingInput[] = [
    { accountId: bank.id, direction: 'debit', amount: got?.amount ?? payment.amount, currency: got?.currency ?? payment.currency },
    { accountId: ar.id, direction: 'credit', amount: payment.amount, currency: payment.currency },
  ];
  if (got) {
    const exchange = await systemAccount(SYS.exchange, db);
    postings.push(
      { accountId: exchange.id, direction: 'credit', amount: got.amount, currency: got.currency },
      { accountId: exchange.id, direction: 'debit', amount: payment.amount, currency: payment.currency },
    );
  }
  await createTransaction(actor, {
    date: payment.date,
    description: `Payment – invoice ${inv.number}`,
    sourceType: 'payment', sourceId: payment.id, projectId: inv.projectId, companyId: inv.companyId,
    postings,
  }, db);
}

/** Payment corrected → the entry it had is reversed and the corrected one posted. */
export async function repostPayment(actor: Actor | null, payment: Parameters<typeof postPayment>[1], inv: Parameters<typeof postPayment>[2], db: DbOrTx): Promise<void> {
  await reverseSource(actor, 'payment', payment.id, `Reversal – payment on invoice ${inv.number} corrected`, db);
  await postPayment(actor, payment, inv, db);
}

/**
 * An invoice filed under another project takes its standing entries along:
 * whose work the money is for changes, not the money, so nothing is reversed.
 * A voided entry and its reversal stay together where they were and add up to
 * nothing there.
 */
export async function moveInvoiceToProject(invoiceId: string, projectId: string | null, db: DbOrTx): Promise<void> {
  const t = schema.ledgerTransactions;
  await db.update(t).set({ projectId }).where(and(eq(t.status, 'posted'), or(
    and(eq(t.sourceType, 'invoice'), eq(t.sourceId, invoiceId)),
    and(eq(t.sourceType, 'payment'), inArray(t.sourceId, db.select({ id: schema.payments.id }).from(schema.payments).where(eq(schema.payments.invoiceId, invoiceId)))),
    and(eq(t.sourceType, 'credit_note'), inArray(t.sourceId, db.select({ id: schema.creditNotes.id }).from(schema.creditNotes).where(eq(schema.creditNotes.invoiceId, invoiceId)))),
  )));
}

/** Payment deleted → mirrored reversal restores the receivable. */
export async function reversePayment(actor: By | null, paymentId: string, invoiceNumber: string, db: DbOrTx = getDb().db): Promise<void> {
  await reverseSource(actor, 'payment', paymentId, `Reversal – payment on invoice ${invoiceNumber} deleted`, db);
}

/** Credit note → debit the income account the invoice was booked on / credit Accounts receivable: less is owed, less was earned. */
export async function postCreditNote(
  actor: By | null,
  note: { id: string; amount: number; date: string },
  inv: { id: string; number: string; currency: string; projectId: string | null; companyId: string | null; incomeAccountId: string | null },
  db: DbOrTx = getDb().db,
): Promise<void> {
  if (!(note.amount > 0)) return;
  if (await postedSourceTx('credit_note', note.id, db)) return;
  const revenue = await invoiceIncomeAccount(inv, db) ?? await systemAccount(SYS.clientBilling, db);
  const ar = await systemAccount(SYS.receivable, db);
  await createTransaction(actor, {
    date: note.date,
    description: `Credit note – invoice ${inv.number}`,
    sourceType: 'credit_note', sourceId: note.id, projectId: inv.projectId, companyId: inv.companyId,
    postings: [
      { accountId: revenue.id, direction: 'debit', amount: note.amount, currency: inv.currency },
      { accountId: ar.id, direction: 'credit', amount: note.amount, currency: inv.currency },
    ],
  }, db);
}

/** Credit note deleted, or its whole invoice canceled → mirrored reversal. */
export async function reverseCreditNote(actor: By | null, creditNoteId: string, invoiceNumber: string, db: DbOrTx = getDb().db): Promise<void> {
  await reverseSource(actor, 'credit_note', creditNoteId, `Reversal – credit note on invoice ${invoiceNumber}`, db);
}

interface ExpenseLike { id: string; amount: string; currency: string; date: string; description: string; categoryId: string | null; projectId: string | null; companyId: string | null }

/** Resolve the expense account mapped to a category (fallback: "Other expenses"). */
async function expenseAccountFor(categoryId: string | null, db: DbOrTx): Promise<string> {
  if (categoryId) {
    const [cat] = await db.select({ accountId: schema.expenseCategories.accountId })
      .from(schema.expenseCategories).where(eq(schema.expenseCategories.id, categoryId));
    if (cat?.accountId) return cat.accountId;
  }
  return (await systemAccount(SYS.otherExpenses, db)).id;
}

/** Expense created → debit its mapped expense account / credit Bank. */
export async function postExpense(actor: Actor | null, exp: ExpenseLike, db: DbOrTx = getDb().db): Promise<void> {
  const amount = Number(exp.amount);
  if (!(amount > 0)) return;
  if (await postedSourceTx('expense', exp.id, db)) return;
  const accountId = await expenseAccountFor(exp.categoryId, db);
  const bank = await systemAccount(SYS.bank, db);
  await createTransaction(actor, {
    date: exp.date,
    description: exp.description || 'Expense',
    sourceType: 'expense', sourceId: exp.id, projectId: exp.projectId, companyId: exp.companyId,
    postings: [
      { accountId, direction: 'debit', amount, currency: exp.currency },
      { accountId: bank.id, direction: 'credit', amount, currency: exp.currency },
    ],
  }, db);
}

/** Expense (soft-)deleted → mirrored reversal. */
export async function reverseExpense(actor: Actor | null, expenseId: string, db: DbOrTx = getDb().db): Promise<void> {
  await reverseSource(actor, 'expense', expenseId, 'Reversal – expense deleted', db);
}

/** Only the wording changed: no money moved, so the entry is renamed and not posted again. */
export async function describeExpense(exp: { id: string; description: string }, db: DbOrTx = getDb().db): Promise<void> {
  const tx = await postedSourceTx('expense', exp.id, db);
  if (tx) await db.update(schema.ledgerTransactions).set({ description: exp.description || 'Expense' }).where(eq(schema.ledgerTransactions.id, tx.id));
}

/** Money-relevant expense edit → reverse the old posting, post the new state. */
export async function repostExpense(actor: Actor | null, exp: ExpenseLike, db: DbOrTx = getDb().db): Promise<void> {
  await reverseSource(actor, 'expense', exp.id, 'Reversal – expense updated', db);
  await postExpense(actor, exp, db);
}

/** Manual income document → debit Bank / credit a revenue account. */
export async function postIncome(actor: Actor, input: {
  date: string; amount: number; currency: string; accountId?: string;
  projectId?: string | null; companyId?: string | null; description?: string;
}): Promise<string> {
  const { db } = getDb();
  let account;
  if (input.accountId) {
    [account] = await db.select().from(schema.accounts).where(eq(schema.accounts.id, input.accountId));
    if (!account) throw err.notFound('Account not found');
    if (account.type !== 'revenue') throw err.domain('Income must be posted to a revenue account', { accountId: account.id });
    if (account.archived) throw err.domain('Cannot post income to an archived account');
  } else {
    account = await systemAccount(SYS.productRevenue);
  }
  const bank = await systemAccount(SYS.bank);
  const id = await createTransaction(actor, {
    date: input.date,
    description: input.description || 'Income',
    sourceType: 'income', sourceId: null, projectId: input.projectId ?? null, companyId: input.companyId ?? null,
    postings: [
      { accountId: bank.id, direction: 'debit', amount: input.amount, currency: input.currency },
      { accountId: account.id, direction: 'credit', amount: input.amount, currency: input.currency },
    ],
  });
  await writeActivity(db, { entityType: 'ledger_transaction', entityId: id, action: 'created', after: { sourceType: 'income', amount: input.amount, accountId: account.id }, actorId: actor.userId, actorType: actor.actorType });
  return id;
}

// ─── manual journal + void ────────────────────────────────────────────────────
export async function createManualTransaction(actor: Actor, input: {
  date: string; description?: string; projectId?: string | null; companyId?: string | null; postings: PostingInput[];
}): Promise<string> {
  const { db } = getDb();
  const id = await createTransaction(actor, { ...input, sourceType: 'manual', sourceId: null });
  await writeActivity(db, { entityType: 'ledger_transaction', entityId: id, action: 'created', after: { sourceType: 'manual', postings: input.postings.length }, actorId: actor.userId, actorType: actor.actorType });
  return id;
}

/** Void a manual/income transaction: mirrored reversal + status flag. */
export async function voidTransaction(actor: Actor, id: string): Promise<{ reversalId: string }> {
  const { db } = getDb();
  const [tx] = await db.select().from(schema.ledgerTransactions).where(eq(schema.ledgerTransactions.id, id));
  if (!tx || await isHiddenPayroll(actor, 'ledger_transaction', id)) throw err.notFound('Transaction not found');
  if (tx.status !== 'posted') throw err.domain('Transaction is already void');
  if (tx.sourceType && !['manual', 'income'].includes(tx.sourceType)) {
    throw err.domain('This entry mirrors a document – cancel or delete the document instead', { sourceType: tx.sourceType });
  }
  const reversalId = await reverseTransaction(actor, tx, `Reversal – ${tx.description || 'entry'} voided`);
  await writeActivity(db, { entityType: 'ledger_transaction', entityId: id, action: 'voided', after: { reversalId }, actorId: actor.userId, actorType: actor.actorType });
  return { reversalId };
}

// ─── accounts CRUD ────────────────────────────────────────────────────────────
const TYPE_ORDER: Record<string, number> = { asset: 0, liability: 1, equity: 2, revenue: 3, expense: 4 };

/** Flat list ordered as a tree: type → roots (position, code) → their children. */
export async function listAccounts() {
  const { db } = getDb();
  const rows = await db.select().from(schema.accounts);
  const counts = await db.select({
    accountId: schema.ledgerPostings.accountId,
    n: sql<number>`count(*)`,
  }).from(schema.ledgerPostings).groupBy(schema.ledgerPostings.accountId);
  const countMap = new Map(counts.map((c) => [c.accountId, Number(c.n)]));

  const byParent = new Map<string | null, typeof rows>();
  for (const r of rows) {
    const key = r.parentId && rows.some((x) => x.id === r.parentId) ? r.parentId : null;
    const list = byParent.get(key) ?? [];
    list.push(r);
    byParent.set(key, list);
  }
  const cmp = (a: (typeof rows)[number], b: (typeof rows)[number]) =>
    (TYPE_ORDER[a.type] ?? 9) - (TYPE_ORDER[b.type] ?? 9) || a.position - b.position || (a.code ?? '').localeCompare(b.code ?? '') || a.name.localeCompare(b.name);
  const out: Array<(typeof rows)[number] & { depth: number; postingCount: number }> = [];
  const walk = (parentId: string | null, depth: number) => {
    for (const r of (byParent.get(parentId) ?? []).sort(cmp)) {
      out.push({ ...r, depth, postingCount: countMap.get(r.id) ?? 0 });
      walk(r.id, depth + 1);
    }
  };
  walk(null, 0);
  return out;
}

export async function createAccount(actor: Actor, input: {
  name: string; type: AccountType; code?: string | null; currency?: string | null; parentId?: string | null; position?: number;
}): Promise<string> {
  const { db } = getDb();
  if (input.parentId) {
    const [parent] = await db.select().from(schema.accounts).where(eq(schema.accounts.id, input.parentId));
    if (!parent) throw err.validation('Parent account not found');
    if (parent.type !== input.type) throw err.domain('A sub-account must have the same type as its parent');
  }
  const id = ulid();
  await db.insert(schema.accounts).values({
    id, name: input.name, type: input.type, code: input.code ?? null,
    currency: input.currency ?? null, parentId: input.parentId ?? null, position: input.position ?? 0,
  });
  await writeActivity(db, { entityType: 'account', entityId: id, action: 'created', after: input, actorId: actor.userId, actorType: actor.actorType });
  return id;
}

export async function updateAccount(actor: Actor, id: string, input: {
  name?: string; code?: string | null; currency?: string | null; parentId?: string | null; archived?: boolean; position?: number;
}) {
  const { db } = getDb();
  const [before] = await db.select().from(schema.accounts).where(eq(schema.accounts.id, id));
  if (!before) throw err.notFound('Account not found');
  if (before.isSystem && (input.archived !== undefined || input.parentId !== undefined)) {
    throw err.domain('System accounts can be renamed but not archived or re-parented');
  }
  if (input.parentId) {
    if (input.parentId === id) throw err.domain('An account cannot be its own parent');
    const [parent] = await db.select().from(schema.accounts).where(eq(schema.accounts.id, input.parentId));
    if (!parent) throw err.validation('Parent account not found');
    if (parent.type !== before.type) throw err.domain('A sub-account must have the same type as its parent');
  }
  // Taken from under Payroll, or without its code, its entries would show to people without access to costs.
  const moved = (['parentId', 'code'] as const).some((k) => input[k] !== undefined && input[k] !== before[k]);
  if (moved && !seesPayroll(actor) && await isPayrollAccount(id)) {
    throw err.forbidden('This account is for payroll. Changing its code or parent requires finance.read_costs', 'finance.read_costs');
  }
  const patch: Record<string, unknown> = {};
  for (const k of ['name', 'code', 'currency', 'parentId', 'archived', 'position'] as const) {
    if (input[k] !== undefined) patch[k] = input[k];
  }
  if (Object.keys(patch).length) await db.update(schema.accounts).set(patch).where(eq(schema.accounts.id, id));
  await writeActivity(db, { entityType: 'account', entityId: id, action: 'updated', before, after: patch, actorId: actor.userId, actorType: actor.actorType });
  const [after] = await db.select().from(schema.accounts).where(eq(schema.accounts.id, id));
  return after;
}

export async function deleteAccount(actor: Actor, id: string): Promise<void> {
  const { db } = getDb();
  const [acc] = await db.select().from(schema.accounts).where(eq(schema.accounts.id, id));
  if (!acc) throw err.notFound('Account not found');
  if (acc.isSystem) throw err.domain('System accounts cannot be deleted');
  const [{ n: postings }] = await db.select({ n: sql<number>`count(*)` }).from(schema.ledgerPostings).where(eq(schema.ledgerPostings.accountId, id)) as any[];
  if (Number(postings) > 0) throw err.domain('Account has ledger entries – archive it instead');
  const [{ n: children }] = await db.select({ n: sql<number>`count(*)` }).from(schema.accounts).where(eq(schema.accounts.parentId, id)) as any[];
  if (Number(children) > 0) throw err.domain('Account has sub-accounts – move or delete them first');
  await db.delete(schema.accounts).where(eq(schema.accounts.id, id));
  await writeActivity(db, { entityType: 'account', entityId: id, action: 'deleted', before: { name: acc.name }, actorId: actor.userId, actorType: actor.actorType });
}

/**
 * Sign-adjusted balance per currency: assets/expenses grow with debits, the
 * rest with credits. `balance` is the one number older clients read; it is
 * null when the account holds more than one currency. Payroll is not in the
 * balance, of the bank either, for a reader who may not see it.
 */
export async function accountBalance(actor: Actor, id: string, params: { from?: string; to?: string }): Promise<{ accountId: string; balance: number | null; balances: { currency: string; balance: number }[]; payrollHidden: boolean }> {
  const { db } = getDb();
  const [acc] = await db.select().from(schema.accounts).where(eq(schema.accounts.id, id));
  if (!acc) throw err.notFound('Account not found');
  const shown = withoutPayroll(actor, 'ledger_transaction', sql`t.id`);
  const debitPositive = acc.type === 'asset' || acc.type === 'expense';
  const rows = await db.execute(sql`
    select p.currency, sum(case when p.direction = 'debit' then p.amount else -p.amount end) as net
    from ledger_postings p
    join ledger_transactions t on t.id = p.transaction_id
    where p.account_id = ${id}
      ${params.from ? sql`and t.date >= ${params.from}` : sql``}
      ${params.to ? sql`and t.date <= ${params.to}` : sql``}
      ${shown ? sql`and ${shown}` : sql``}
    group by p.currency order by p.currency
  `) as any[];
  const balances = rows.map((r) => ({ currency: r.currency as string, balance: round2(debitPositive ? Number(r.net) : -Number(r.net)) }))
    .filter((b) => b.balance !== 0);
  return {
    accountId: id, balance: balances.length > 1 ? null : balances[0]?.balance ?? 0, balances,
    payrollHidden: await payrollHidden(actor, 'ledger_transaction'),
  };
}

// ─── journal ──────────────────────────────────────────────────────────────────
export async function listTransactions(actor: Actor, params: {
  accountId?: string; projectId?: string; sourceType?: string; from?: string; to?: string; limit: number;
}) {
  const { db } = getDb();
  const filters = and(
    withoutPayroll(actor, 'ledger_transaction', schema.ledgerTransactions.id),
    params.projectId ? eq(schema.ledgerTransactions.projectId, params.projectId) : undefined,
    params.sourceType ? eq(schema.ledgerTransactions.sourceType, params.sourceType) : undefined,
    params.from ? sql`${schema.ledgerTransactions.date} >= ${params.from}` : undefined,
    params.to ? sql`${schema.ledgerTransactions.date} <= ${params.to}` : undefined,
    params.accountId
      ? sql`exists (select 1 from ledger_postings lp where lp.transaction_id = ${schema.ledgerTransactions.id} and lp.account_id = ${params.accountId})`
      : undefined,
  );
  const txs = await db.select().from(schema.ledgerTransactions).where(filters)
    .orderBy(desc(schema.ledgerTransactions.date), desc(schema.ledgerTransactions.id))
    .limit(params.limit + 1);
  const ids = txs.map((t) => t.id);
  const postings = ids.length
    ? await db.select({
        id: schema.ledgerPostings.id,
        transactionId: schema.ledgerPostings.transactionId,
        accountId: schema.ledgerPostings.accountId,
        accountName: schema.accounts.name,
        accountType: schema.accounts.type,
        direction: schema.ledgerPostings.direction,
        amount: schema.ledgerPostings.amount,
        currency: schema.ledgerPostings.currency,
        amountBase: schema.ledgerPostings.amountBase,
      }).from(schema.ledgerPostings)
        .innerJoin(schema.accounts, eq(schema.accounts.id, schema.ledgerPostings.accountId))
        .where(inArray(schema.ledgerPostings.transactionId, ids))
    : [];
  const byTx = new Map<string, typeof postings>();
  for (const p of postings) {
    const list = byTx.get(p.transactionId) ?? [];
    list.push(p);
    byTx.set(p.transactionId, list);
  }
  return txs.map((t) => ({ ...t, postings: byTx.get(t.id) ?? [] }));
}

/**
 * Direct revenue per project and currency in the period: net credits to
 * revenue-type accounts across all of its ledger transactions (reversals net
 * out).
 */
export async function directRevenue(p: { from: string; to: string }): Promise<{ projectId: string; currency: string; amount: number }[]> {
  const { db } = getDb();
  const rows = await db.execute(sql`
    select t.project_id, p.currency, sum(case when p.direction = 'credit' then p.amount else -p.amount end) as amount
    from ledger_postings p
    join ledger_transactions t on t.id = p.transaction_id
    join accounts a on a.id = p.account_id
    where a.type = 'revenue' and t.project_id is not null and t.date >= ${p.from} and t.date <= ${p.to}
    group by 1, 2`) as any[];
  return rows.map((r) => ({ projectId: r.project_id, currency: r.currency, amount: Number(r.amount) }));
}
