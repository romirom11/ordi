/**
 * Money by month: what came in, what went out and what clients owed when each
 * month ended. Past months stay right after an invoice is paid, and the
 * figures are the dashboard's own, cut by month.
 */
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { getDb, schema, eq } from '@ordi/db';
import { addMonthsIso } from '@ordi/shared';
import { ulid } from 'ulid';
import { generateToken } from '../lib/crypto';
import { seedChartOfAccounts } from '../seed-baseline';
import { resetDb, seedRolesAndUsers, reqAs, json } from './helpers';

let owner: ReturnType<typeof reqAs>;
let companyId: string;
let accounts: Record<string, string>;

beforeAll(async () => {
  await resetDb();
  await seedChartOfAccounts(getDb().db);
  owner = reqAs((await seedRolesAndUsers()).owner!.cookie);
  companyId = (await json(owner.post('/companies', { name: 'Client', status: 'active', defaultCurrency: 'USD' }))).id;
  accounts = Object.fromEntries((await json(owner.get('/ledger/accounts'))).data.map((a: any) => [a.code, a.id]));
});

// Every test has the books to itself.
beforeEach(async () => {
  const { db } = getDb();
  await db.delete(schema.invoices);
  await db.delete(schema.expenses);
  await db.delete(schema.ledgerTransactions);
});

async function userWith(permissions: string[]) {
  const { db } = getDb();
  const [roleId, userId, token] = [ulid(), ulid(), generateToken()];
  await db.insert(schema.roles).values({ id: roleId, key: roleId, name: 'Custom', isSystem: false });
  if (permissions.length) await db.insert(schema.rolePermissions).values(permissions.map((permission) => ({ roleId, permission })) as any);
  await db.insert(schema.users).values({ id: userId, email: `${userId}@test.local`, name: 'Custom', passwordHash: 'x', roleId });
  await db.insert(schema.sessions).values({ id: ulid(), userId, token, expiresAt: new Date(Date.now() + 3600_000) });
  return reqAs(`ordi_session=${token}`);
}

async function ok(res: Response | Promise<Response>): Promise<any> {
  const r = await res;
  expect(r.status, await r.clone().text()).toBeLessThan(300);
  return r.json();
}
async function invoice(total: number, issueDate: string, opts: { currency?: string; draft?: boolean; payIn?: { currency: string; rate: number } } = {}): Promise<string> {
  const { id } = await ok(owner.post('/invoices', {
    companyId, issueDate, currency: opts.currency ?? 'USD', paymentCurrency: opts.payIn?.currency, exchangeRate: opts.payIn?.rate,
    items: [{ description: 'Work', quantity: 1, unitPrice: total }],
  }));
  if (!opts.draft) await ok(owner.post(`/invoices/${id}/mark-sent`, {}));
  return id;
}
const pay = async (id: string, amount: number, date: string, currency = 'USD') =>
  (await ok(owner.post(`/invoices/${id}/payments`, { amount, currency, date, method: 'bank' }))).id as string;
const credit = (id: string, amount: number, date: string) => ok(owner.post(`/invoices/${id}/credit-notes`, { amount, reason: 'Discount', date }));
const expense = async (amount: number, date: string, more: object = {}) => (await ok(owner.post('/expenses', { amount, date, currency: 'USD', description: 'Cost', ...more }))).id as string;
const income = async (amount: number, date: string) => (await ok(owner.post('/income', { amount, date, currency: 'USD', description: 'Sale' }))).id as string;
const manual = async (date: string, amount: number, debit: string, credit: string) => (await ok(owner.post('/ledger/transactions', {
  date, postings: [{ accountId: accounts[debit], direction: 'debit', amount, currency: 'USD' }, { accountId: accounts[credit], direction: 'credit', amount, currency: 'USD' }],
}))).id as string;

const read = (from: string, to: string, who = owner) => ok(who.get(`/finance/months?from=${from}&to=${to}`));
/** [month, in, out, owed] of one currency. */
const rows = async (from: string, to: string, currency = 'USD') =>
  (await read(from, to)).months.filter((m: any) => m.currency === currency).map((m: any) => [m.month, m.moneyIn, m.moneyOut, m.owed]);

describe('what was owed at the end of a month', () => {
  it('goes down in the month each payment came', async () => {
    const id = await invoice(1000, '2024-01-20');
    await pay(id, 400, '2024-02-29');
    await pay(id, 600, '2024-04-01');
    expect(await rows('2024-01-01', '2024-04-30')).toEqual([
      ['2024-01', 0, 0, 1000], ['2024-02', 400, 0, 600], ['2024-03', 0, 0, 600], ['2024-04', 600, 0, 0],
    ]);
    // A period that starts later still knows what was owed before it.
    expect(await rows('2024-03-01', '2024-03-31')).toEqual([['2024-03', 0, 0, 600]]);
    // One that ends inside a month says what was owed on its last day.
    expect(await rows('2024-02-01', '2024-02-28')).toEqual([['2024-02', 0, 0, 1000]]);
  });

  it('takes a credit note off on its own date, which brings no money', async () => {
    const id = await invoice(500, '2024-01-10');
    await credit(id, 200, '2024-02-10');
    expect(await rows('2024-01-01', '2024-02-29')).toEqual([['2024-01', 0, 0, 500], ['2024-02', 0, 0, 300]]);
  });

  it('counts no draft, no canceled and no deleted invoice, in past months either', async () => {
    await invoice(100, '2024-01-05');
    await invoice(9000, '2024-01-05', { draft: true });
    const canceled = await invoice(700, '2024-01-05');
    await pay(canceled, 50, '2024-01-15');
    await ok(owner.post(`/invoices/${canceled}/cancel`, {}));
    await ok(owner.del(`/invoices/${await invoice(800, '2024-01-05')}`));
    // The canceled invoice's payment did arrive.
    expect(await rows('2024-01-01', '2024-02-29')).toEqual([['2024-01', 50, 0, 100], ['2024-02', 0, 0, 100]]);
  });

  it('goes back up when a payment is deleted', async () => {
    const id = await invoice(300, '2024-01-10');
    const payment = await pay(id, 300, '2024-02-10');
    expect(await rows('2024-01-01', '2024-02-29')).toEqual([['2024-01', 0, 0, 300], ['2024-02', 300, 0, 0]]);
    await ok(owner.del(`/payments/${payment}`));
    expect(await rows('2024-01-01', '2024-02-29')).toEqual([['2024-01', 0, 0, 300], ['2024-02', 0, 0, 300]]);
  });

  it('is never below zero: paid ahead of the issue date, or past the total by an older version', async () => {
    const early = await invoice(300, '2024-03-01');
    await pay(early, 100, '2024-02-20');
    await getDb().db.insert(schema.payments).values({ id: ulid(), invoiceId: early, amount: '900', currency: 'USD', date: '2024-04-02' });
    await invoice(40, '2024-03-01');
    expect(await rows('2024-02-01', '2024-04-30')).toEqual([['2024-02', 100, 0, 0], ['2024-03', 0, 0, 240], ['2024-04', 900, 0, 40]]);
  });
});

describe('money in and money out', () => {
  it('a payment in another currency comes in as what arrived and settles the invoice in its own', async () => {
    const id = await invoice(100, '2024-01-10', { payIn: { currency: 'UAH', rate: 40 } });
    await pay(id, 4000, '2024-02-03', 'UAH');
    expect(await rows('2024-01-01', '2024-02-29', 'USD')).toEqual([['2024-01', 0, 0, 100], ['2024-02', 0, 0, 0]]);
    expect(await rows('2024-01-01', '2024-02-29', 'UAH')).toEqual([['2024-01', 0, 0, 0], ['2024-02', 4000, 0, 0]]);
  });

  it('has expenses and income added by hand, without deleted and voided ones', async () => {
    await expense(120.1, '2024-01-31');
    await expense(0.2, '2024-01-31');
    await ok(owner.del(`/expenses/${await expense(999, '2024-01-20')}`));
    const moved = await expense(30, '2024-01-20');
    await ok(owner.patch(`/expenses/${moved}`, { date: '2024-02-01', amount: 35 }));
    await income(200, '2024-02-10');
    await ok(owner.post(`/ledger/transactions/${await income(5000, '2024-02-11')}/void`, {}));
    await manual('2024-02-12', 10, '5900', '1000');
    // Owed, not paid: no money has moved.
    await manual('2024-02-13', 77, '1100', '4900');
    expect(await rows('2024-01-01', '2024-02-29')).toEqual([['2024-01', 0, 120.3, 0], ['2024-02', 200, 45, 0]]);
    expect((await read('2024-02-01', '2024-02-29')).months[0]).toEqual({
      month: '2024-02', currency: 'USD', moneyIn: 200, payments: 0, otherIncome: 200, moneyOut: 45, difference: 155, owed: 0,
    });
  });

  it('shows payroll only to those who may see costs or pay, and says when it is left out', async () => {
    const team = (await ok(owner.post('/ledger/accounts', { name: 'Designers', type: 'expense', parentId: accounts['5000'] }))).id;
    const { id: categoryId } = await ok(owner.post('/expense-categories', { name: 'Salaries', accountId: team }));
    await expense(3000, '2024-01-25', { categoryId });
    await manual('2024-01-26', 500, '5000', '1000');
    await expense(20, '2024-01-26');
    const out = async (permissions: string[]) => {
      const res = await read('2024-01-01', '2024-01-31', await userWith(permissions));
      return [res.months[0].moneyOut, res.payrollHidden];
    };
    expect(await out(['finance.read'])).toEqual([20, true]);
    expect(await out(['finance.read', 'finance.read_costs'])).toEqual([3520, false]);
    expect(await out(['finance.read', 'people.read_compensation'])).toEqual([3520, false]);
  });
});

describe('the table', () => {
  it('adds up to what the dashboard shows', async () => {
    const { db } = getDb();
    const today = new Date().toISOString().slice(0, 10);
    const a = await invoice(1000, '2024-01-20');
    await pay(a, 250.55, '2024-02-29');
    await credit(a, 100, '2024-03-01');
    const b = await invoice(100, '2024-02-10', { payIn: { currency: 'UAH', rate: 41.37 } });
    await pay(b, 2000, '2024-05-03', 'UAH');
    await invoice(7000, today, { currency: 'UAH' });
    await invoice(5, '2024-02-01', { draft: true });
    // Money on a draft, as older versions let in: it came, and nobody owes the rest.
    const odd = await invoice(60, '2024-02-02', { draft: true });
    await db.insert(schema.payments).values({ id: ulid(), invoiceId: odd, amount: '10', currency: 'USD', date: '2024-02-03' });

    const dash = await ok(owner.get(`/finance/dashboard?from=1970-01-01&to=9999-12-31`));
    const { months } = await read('1970-01-01', '9999-12-31');
    for (const currency of ['USD', 'UAH']) {
      const own = months.filter((m: any) => m.currency === currency);
      expect(own.reduce((sum: number, m: any) => sum + m.payments, 0)).toBeCloseTo(dash.invoicedPaid.find((r: any) => r.currency === currency).paid, 2);
      expect(own.at(-1).owed).toBe(dash.receivables.total[currency]);
      expect(own.at(-1).month).toBe(today.slice(0, 7));
    }
    expect(months[0].month).toBe('2024-01');
  });

  it('is the last 12 months unless told otherwise, and lists the busiest currency first', async () => {
    const now = new Date().toISOString().slice(0, 10);
    await invoice(10, now, { currency: 'EUR' });
    await expense(1, now);
    await expense(2, now);
    const res = await ok(owner.get('/finance/months'));
    expect(res.currencies).toEqual([{ currency: 'USD', documents: 2 }, { currency: 'EUR', documents: 1 }]);
    const usd = res.months.filter((m: any) => m.currency === 'USD');
    expect(usd).toHaveLength(12);
    expect(usd.at(-1)).toMatchObject({ month: now.slice(0, 7), moneyOut: 3 });
    expect(res.period.from).toBe(`${usd[0].month}-01`);
  });

  it('keeps every month of a chosen period, and starts "All time" at the first record', async () => {
    const now = new Date().toISOString().slice(0, 7);
    const back = (n: number) => addMonthsIso(`${now}-01`, -n);
    await invoice(400, back(30));
    // Two years with no record in them: the debt from before is owed in each month.
    const chosen = await rows(back(23), `${now}-28`);
    expect(chosen).toHaveLength(24);
    expect(chosen.every((r: any) => r[3] === 400)).toBe(true);
    expect(chosen[0][0]).toBe(back(23).slice(0, 7));

    const all = await rows('1970-01-01', '9999-12-31');
    expect(all).toHaveLength(31);
    expect(all[0]).toEqual([back(30).slice(0, 7), 0, 0, 400]);
  });

  it('shows a year for "All time" and for the default when the first record is recent', async () => {
    await expense(5, new Date().toISOString().slice(0, 10));
    expect(await rows('1970-01-01', '9999-12-31')).toHaveLength(12);
    expect((await ok(owner.get('/finance/months'))).months).toHaveLength(12);
  });

  it('stops at this month, or at the last record dated ahead', async () => {
    const year = new Date().getUTCFullYear();
    const last = async () => (await read(`${year}-01-01`, `${year + 1}-12-31`)).months.at(-1).month;
    await expense(1, `${year}-01-05`);
    expect(await last()).toBe(new Date().toISOString().slice(0, 7));
    await expense(1, `${year + 1}-01-05`);
    expect(await last()).toBe(`${year + 1}-01`);
  });

  it('is empty when nothing was recorded, and needs finance.read and real dates', async () => {
    const paid = await invoice(10, '2020-01-01');
    await pay(paid, 10, '2020-01-02');
    expect(await read('2024-01-01', '2024-02-29')).toMatchObject({ currencies: [], months: [], payrollHidden: false });
    expect((await (await userWith([])).get('/finance/months')).status).toBe(403);
    expect((await owner.get('/finance/months?from=2024-03-01&to=2024-01-01')).status).toBe(400);
    expect((await owner.get('/finance/months?from=2024-02-31')).status).toBe(400);
  });
});
