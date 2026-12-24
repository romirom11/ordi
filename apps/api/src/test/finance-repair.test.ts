/** What the repair adds, reverses and releases, and what it leaves for a person to look at. */
import { beforeAll, describe, expect, it } from 'vitest';
import { getDb, schema, eq, sql } from '@ordi/db';
import { json, reqAs, resetDb, seedRolesAndUsers } from './helpers';
import { seedChartOfAccounts } from '../seed-baseline';
import { repairFinance } from '../domains/finance/repair';

let owner: ReturnType<typeof reqAs>;
let ownerId: string;
let companyId: string;
const ids: Record<string, string> = {};

const invoice = async (unitPrice: number, issue = true) => {
  const { id } = await json(owner.post('/invoices', { companyId, issueDate: '2026-10-05', items: [{ description: 'Work', quantity: 1, unitPrice }] }));
  if (issue) await owner.post(`/invoices/${id}/mark-sent`);
  return id as string;
};
/** What the ledger says on one account, in debits minus credits. */
const balance = async (code: string) => Number(((await getDb().db.execute(sql`
  select coalesce(sum(case when lp.direction = 'debit' then lp.amount else -lp.amount end), 0) as v
  from ledger_postings lp join accounts a on a.id = lp.account_id where a.code = ${code}`)) as any)[0].v);
const entry = async (id: string, itemId: string) => {
  const { db } = getDb();
  await db.insert(schema.timeEntries).values({
    id, userId: ownerId, projectId: ids.project!, taskId: ids.task!, startedAt: new Date('2026-10-10T09:00:00Z'), durationSeconds: 7200, billable: true,
    hourlyRate: '50', rateCurrency: 'USD', invoiceItemId: itemId,
  });
};

beforeAll(async () => {
  await resetDb();
  const { db } = getDb();
  await seedChartOfAccounts(db);
  const users = await seedRolesAndUsers();
  owner = reqAs(users.owner!.cookie); ownerId = users.owner!.userId;
  companyId = (await json(owner.post('/companies', { name: 'Acme', status: 'active' }))).id;
  const [type] = await db.select().from(schema.projectTypes).where(eq(schema.projectTypes.revenueSource, 'client_billing'));
  ids.project = (await json(owner.post('/projects', { name: 'Site', key: 'SITE', companyId, projectTypeId: type?.id }))).id;
  ids.task = (await json(owner.post('/tasks', { projectId: ids.project, title: 'Build' }))).id;
  expect(ids.task).toBeTruthy();

  // Paid while a draft, as older versions allowed: the money is booked, the invoice is not.
  ids.paid = await invoice(300);
  expect((await owner.post(`/invoices/${ids.paid}/payments`, { amount: 300, currency: 'USD', date: '2026-10-09' })).status).toBe(201);
  await db.execute(sql`delete from ledger_transactions where source_type = 'invoice' and source_id = ${ids.paid}`);
  await db.update(schema.invoices).set({ sentAt: null }).where(eq(schema.invoices.id, ids.paid));

  // A credit note that never reached the ledger.
  ids.credited = await invoice(200);
  await owner.post(`/invoices/${ids.credited}/credit-notes`, { amount: 50, reason: 'Goodwill', date: '2026-10-08' });
  await db.execute(sql`delete from ledger_transactions where source_type = 'credit_note'`);

  // Deleted without taking it out of the ledger.
  ids.deleted = await invoice(1000);
  await db.update(schema.invoices).set({ deletedAt: new Date() }).where(eq(schema.invoices.id, ids.deleted));

  // Not for the repair to settle: deleted with its payment, and paid in another currency at face value.
  ids.deletedPaid = await invoice(70);
  await owner.post(`/invoices/${ids.deletedPaid}/payments`, { amount: 70, currency: 'USD', date: '2026-10-09' });
  await db.update(schema.invoices).set({ deletedAt: new Date() }).where(eq(schema.invoices.id, ids.deletedPaid));
  ids.foreign = await invoice(40);
  await owner.post(`/invoices/${ids.foreign}/payments`, { amount: 40, currency: 'USD', date: '2026-10-09' });
  await db.update(schema.payments).set({ currency: 'EUR' }).where(eq(schema.payments.invoiceId, ids.foreign));

  // Fine as they are: canceled and deleted, booked by migration 0004 with the reversal beside it,
  // and a draft that kept "paid" after its only payment was deleted.
  ids.settled = await invoice(500);
  await owner.post(`/invoices/${ids.settled}/cancel`);
  await db.execute(sql`update ledger_transactions set status = 'posted' where source_id = ${ids.settled}`);
  await db.update(schema.invoices).set({ deletedAt: new Date() }).where(eq(schema.invoices.id, ids.settled));
  ids.emptied = await invoice(900, false);
  await db.update(schema.invoices).set({ status: 'paid' }).where(eq(schema.invoices.id, ids.emptied));

  // Hours on the line of a canceled invoice, and hours whose line is gone.
  ids.canceled = await invoice(100, false);
  await db.update(schema.invoices).set({ status: 'canceled' }).where(eq(schema.invoices.id, ids.canceled));
  const [line] = await db.select().from(schema.invoiceItems).where(eq(schema.invoiceItems.invoiceId, ids.canceled));
  await entry('hours-canceled', line!.id);
  ids.edited = await invoice(100, false);
  await db.update(schema.invoices).set({ source: 'time' }).where(eq(schema.invoices.id, ids.edited));
  await entry('hours-gone', 'line-gone');
});

const lines = async () => Object.fromEntries((await getDb().db.select({ id: schema.timeEntries.id, line: schema.timeEntries.invoiceItemId }).from(schema.timeEntries)).map((r) => [r.id, r.line]));

describe('finance repair', () => {
  it('reports what is wrong and changes nothing', async () => {
    const before = [await balance('1100'), await balance('4000')];
    const r = await repairFinance({ apply: false });
    expect(r.issueEntries).toMatchObject([{ id: ids.paid, amount: 300, currency: 'USD' }]);
    expect(r.paymentEntries).toEqual([]);
    expect(r.creditNoteEntries).toMatchObject([{ amount: 50 }]);
    expect(r.deletedInvoices).toMatchObject([{ id: ids.deleted, amount: 1000 }]);
    expect(r.released).toMatchObject([{ project: 'SITE', hours: 2, amount: 100, currency: 'USD' }]);
    expect(r.hoursToCheck).toMatchObject([{ project: 'SITE', invoice: (await json(owner.get(`/invoices/${ids.edited}`))).number, hours: 2, amount: 100, currency: 'USD' }]);
    expect(r.deletedPaid).toMatchObject([{ id: ids.deletedPaid }]);
    expect(r.otherCurrencyPayments).toMatchObject([{ amount: 40, currency: 'EUR', invoiceCurrency: 'USD' }]);
    expect([await balance('1100'), await balance('4000')]).toEqual(before);
    expect(Object.values(await lines()).every(Boolean)).toBe(true);
  });

  it('applied, the ledger shows what is owed and earned, and only hours of the canceled invoice are free', async () => {
    const [owed, earned] = [await balance('1100'), await balance('4000')];
    await repairFinance({ apply: true });
    // The paid invoice is earned and settled, 50 is credited, the deleted 1000 is gone; what is only reported stays.
    expect(await balance('1100') - owed).toBe(300 - 50 - 1000);
    expect(await balance('4000') - earned).toBe(-(300 - 50 - 1000));
    expect(await lines()).toEqual({ 'hours-canceled': null, 'hours-gone': 'line-gone' });
    const [issue] = await getDb().db.select().from(schema.ledgerTransactions).where(eq(schema.ledgerTransactions.sourceId, ids.paid!));
    expect(issue!.date).toBe('2026-10-05');
  });

  it('a second run finds nothing, and hours a person has checked go back when their group is named', async () => {
    const owed = await balance('1100');
    const again = await repairFinance({ apply: true });
    expect([again.issueEntries, again.paymentEntries, again.creditNoteEntries, again.deletedInvoices, again.released]).toEqual([[], [], [], [], []]);
    expect(await balance('1100')).toBe(owed);
    const [group] = again.hoursToCheck;
    expect((await repairFinance({ apply: true, releaseHours: ['SITE:none'] })).released).toEqual([]);
    expect((await repairFinance({ apply: true, releaseHours: [group!.group.toLowerCase()] })).released).toHaveLength(1);
    expect((await lines())['hours-gone']).toBeNull();
  });
});
