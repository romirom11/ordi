/**
 * Expenses: a change ends with a ledger entry that says the same, once, also
 * when two people change it at once; the list names what each one is for and
 * keeps the name of a private project from those it is closed to.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { getDb, schema, eq, and, inArray } from '@ordi/db';
import { resetDb, seedRolesAndUsers, reqAs, json, userWith } from './helpers';
import { seedChartOfAccounts } from '../seed-baseline';
import { runRecurringPayments } from '../workers/scheduled';
import { buildOpenApiDoc } from '../domains/core/openapi';

let owner: ReturnType<typeof reqAs>;
let companyId: string;
let projectId: string;
let privateId: string;
let hosting: string;
let travel: string;

beforeAll(async () => {
  await resetDb();
  await seedChartOfAccounts(getDb().db);
  owner = reqAs((await seedRolesAndUsers()).owner!.cookie);
  const type = (await json(owner.get('/project-types'))).data.find((t: any) => t.revenueSource === 'client_billing').id;
  companyId = (await json(owner.post('/companies', { name: 'Acme', status: 'active' }))).id;
  projectId = (await json(owner.post('/projects', { name: 'Website', key: 'WEB', projectTypeId: type, companyId }))).id;
  privateId = (await json(owner.post('/projects', { name: 'Secret merger', key: 'SEC', projectTypeId: type, companyId, visibility: 'private' }))).id;
  const cloud = await json(owner.post('/ledger/accounts', { name: 'Cloud', type: 'expense', code: '5150' }));
  hosting = (await json(owner.post('/expense-categories', { name: 'Hosting', accountId: cloud.id }))).id;
  travel = (await json(owner.post('/expense-categories', { name: 'Travel' }))).id;
});

async function expense(over: Record<string, unknown> = {}): Promise<string> {
  const res = await owner.post('/expenses', { amount: 100, currency: 'USD', date: '2026-03-10', description: 'Servers', ...over });
  expect(res.status).toBe(201);
  return (await json(res)).id;
}

/** Every ledger entry an expense led to: its own, and the reversals of those. */
async function entries(expenseId: string) {
  const { db } = getDb();
  const own = await db.select().from(schema.ledgerTransactions)
    .where(and(eq(schema.ledgerTransactions.sourceType, 'expense'), eq(schema.ledgerTransactions.sourceId, expenseId)));
  const reversals = own.length ? await db.select().from(schema.ledgerTransactions)
    .where(and(eq(schema.ledgerTransactions.sourceType, 'reversal'), inArray(schema.ledgerTransactions.sourceId, own.map((t) => t.id)))) : [];
  return { own, reversals, posted: own.filter((t) => t.status === 'posted') };
}

/** What the ledger holds for an expense, net, per expense account, currency and day. */
async function booked(expenseId: string): Promise<string[]> {
  const { own, reversals } = await entries(expenseId);
  const all = [...own, ...reversals];
  if (!all.length) return [];
  const rows = await getDb().db.select({ tx: schema.ledgerPostings.transactionId, account: schema.accounts.name, direction: schema.ledgerPostings.direction, amount: schema.ledgerPostings.amount, currency: schema.ledgerPostings.currency })
    .from(schema.ledgerPostings).innerJoin(schema.accounts, eq(schema.accounts.id, schema.ledgerPostings.accountId))
    .where(and(inArray(schema.ledgerPostings.transactionId, all.map((t) => t.id)), eq(schema.accounts.type, 'expense')));
  const net = new Map<string, number>();
  for (const r of rows) {
    const key = `${all.find((t) => t.id === r.tx)!.date} ${r.account} ${r.currency}`;
    net.set(key, (net.get(key) ?? 0) + (r.direction === 'debit' ? 1 : -1) * Number(r.amount));
  }
  return [...net].filter(([, amount]) => amount !== 0).map(([key, amount]) => `${key} ${amount}`);
}

describe('the ledger follows an expense', () => {
  it('each change that money depends on moves the entry, and the old one is reversed', async () => {
    const id = await expense();
    expect(await booked(id)).toEqual(['2026-03-10 Other expenses USD 100']);
    for (const [patch, now] of [
      [{ date: '2026-02-01' }, '2026-02-01 Other expenses USD 100'],
      [{ amount: 80.5 }, '2026-02-01 Other expenses USD 80.5'],
      [{ currency: 'EUR' }, '2026-02-01 Other expenses EUR 80.5'],
      [{ categoryId: hosting }, '2026-02-01 Cloud EUR 80.5'],
    ] as const) {
      expect((await owner.patch(`/expenses/${id}`, patch)).status).toBe(200);
      expect(await booked(id), JSON.stringify(patch)).toEqual([now]);
    }
    await owner.patch(`/expenses/${id}`, { projectId, companyId });
    const { posted, own, reversals } = await entries(id);
    expect(posted).toMatchObject([{ projectId, companyId, date: '2026-02-01' }]);
    expect([own.length, reversals.length]).toEqual([6, 5]);
  });

  it('saving the same values posts nothing, and a new wording only renames the entry', async () => {
    const id = await expense({ projectId });
    await owner.patch(`/expenses/${id}`, { amount: 100, currency: 'USD', date: '2026-03-10', projectId, description: 'Servers, March' });
    const { own, reversals } = await entries(id);
    expect(own).toMatchObject([{ description: 'Servers, March', status: 'posted' }]);
    expect(reversals).toEqual([]);
  });

  it('the activity log shows what changed and nothing else', async () => {
    const id = await expense({ projectId, categoryId: travel });
    await owner.patch(`/expenses/${id}`, { amount: 120, currency: 'USD', categoryId: hosting });
    const [row] = await getDb().db.select({ diff: schema.activityLog.diff }).from(schema.activityLog)
      .where(and(eq(schema.activityLog.entityId, id), eq(schema.activityLog.action, 'updated')));
    expect(row!.diff).toEqual({ amount: { action: 'changed' }, categoryId: { from: travel, to: hosting } });
  });

  it('the API document asks a change for no field', () => {
    const doc = buildOpenApiDoc() as any;
    const name = doc.paths['/expenses/{id}'].patch.requestBody.content['application/json'].schema.$ref.split('/').at(-1);
    expect(doc.components.schemas[name].required ?? []).toEqual([]);
    expect(doc.components.schemas.ExpenseInput.required).toEqual(expect.arrayContaining(['amount', 'date']));
  });

  it('two changes at once leave one posted entry that says what the expense says', async () => {
    const id = await expense();
    const results = await Promise.all([10, 20, 30, 40].map((amount) => owner.patch(`/expenses/${id}`, { amount })));
    expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    const [row] = await getDb().db.select().from(schema.expenses).where(eq(schema.expenses.id, id));
    expect((await entries(id)).posted).toHaveLength(1);
    expect(await booked(id)).toEqual([`2026-03-10 Other expenses USD ${Number(row!.amount)}`]);
  });

  it('a delete reverses the entry once, also next to an edit or another delete', async () => {
    const id = await expense();
    const statuses = (await Promise.all([owner.del(`/expenses/${id}`), owner.del(`/expenses/${id}`)])).map((r) => r.status).sort();
    expect(statuses).toEqual([200, 404]);
    expect(await booked(id)).toEqual([]);
    expect((await entries(id)).reversals).toHaveLength(1);
    expect((await owner.patch(`/expenses/${id}`, { amount: 5 })).status).toBe(404);

    const raced = await expense();
    await Promise.all([owner.patch(`/expenses/${raced}`, { amount: 7 }), owner.del(`/expenses/${raced}`)]);
    expect(await booked(raced)).toEqual([]);
    expect((await entries(raced)).posted).toEqual([]);
  });

  it('refuses what does not exist, and then neither the row nor the entry changes', async () => {
    const id = await expense();
    const nowhere = '01JNOWHERE0000000000000000';
    for (const patch of [{ categoryId: nowhere }, { projectId: nowhere }, { companyId: nowhere }]) {
      expect((await owner.patch(`/expenses/${id}`, { amount: 1, ...patch })).status, JSON.stringify(patch)).toBe(404);
      expect((await owner.post('/expenses', { amount: 1, date: '2026-03-10', ...patch })).status).toBe(404);
    }
    for (const date of ['', '2026-02-30', 'yesterday']) {
      expect((await owner.patch(`/expenses/${id}`, { date })).status, date).toBe(400);
      expect((await owner.post('/expenses', { amount: 1, date })).status, date).toBe(400);
    }
    expect(await booked(id)).toEqual(['2026-03-10 Other expenses USD 100']);
  });
});

describe('GET /expenses', () => {
  it('names the category, project and client, and narrows by period, category and project', async () => {
    const a = await expense({ date: '2025-01-01', categoryId: hosting, projectId, companyId });
    const b = await expense({ date: '2025-01-31', categoryId: travel });
    const c = await expense({ date: '2025-02-01' });
    const ids = async (q: string) => (await json(owner.get(`/expenses?${q}`))).data.map((e: any) => e.id);
    const january = (await json(owner.get('/expenses?from=2025-01-01&to=2025-01-31'))).data;
    expect(january).toMatchObject([
      { id: b, categoryName: 'Travel', projectName: null, companyName: null },
      { id: a, categoryName: 'Hosting', projectName: 'Website', companyName: 'Acme' },
    ]);
    expect(await ids(`from=2025-01-01&to=2025-02-28&categoryId=${travel}`)).toEqual([b]);
    expect(await ids('from=2025-01-01&to=2025-02-28&categoryId=none')).toEqual([c]);
    expect(await ids(`from=2025-01-01&to=2025-02-28&projectId=${projectId}`)).toEqual([a]);
  });

  it('keeps the name of a private project from someone it is closed to, who can still correct the expense', async () => {
    const id = await expense({ date: '2024-05-05', projectId: privateId });
    const accountant = await userWith(['finance.read', 'finance.write', 'projects.read']);
    const listed = await accountant.get('/expenses?from=2024-05-05&to=2024-05-05');
    const body = await listed.text();
    expect(body).not.toContain('Secret merger');
    expect(JSON.parse(body).data).toMatchObject([{ id, projectId: privateId, projectName: null }]);
    expect((await json(owner.get('/expenses?from=2024-05-05&to=2024-05-05'))).data[0].projectName).toBe('Secret merger');
    expect(await (await accountant.patch(`/expenses/${id}`, { amount: 12 })).json()).toMatchObject({ amount: '12.00', projectId: privateId });
    // A new expense, or another one, cannot be put on it.
    const other = await expense({ date: '2024-05-06' });
    expect((await accountant.patch(`/expenses/${other}`, { projectId: privateId })).status).toBe(404);
    expect((await accountant.post('/expenses', { amount: 1, currency: 'USD', date: '2024-05-06', description: 'x', projectId: privateId })).status).toBe(404);
  });

  it('needs finance.read to see and finance.write to change', async () => {
    const id = await expense();
    const reader = await userWith(['finance.read']);
    expect((await reader.get('/expenses')).status).toBe(200);
    expect((await reader.patch(`/expenses/${id}`, { amount: 1 })).status).toBe(403);
    expect((await reader.del(`/expenses/${id}`)).status).toBe(403);
    expect((await (await userWith(['projects.read'])).get('/expenses')).status).toBe(403);
  });
});

describe('expense categories', () => {
  it('one name once, and a category with expenses stays', async () => {
    expect((await owner.post('/expense-categories', { name: ' hosting ' })).status).toBe(422);
    const id = (await json(owner.post('/expense-categories', { name: 'Fonts' }))).id;
    const inIt = await expense({ categoryId: id });
    expect((await owner.del(`/expense-categories/${id}`)).status).toBe(422);
    await owner.del(`/expenses/${inIt}`);
    expect((await owner.del(`/expense-categories/${id}`)).status).toBe(200);
  });

  it('a subscription’s expense takes the category of the same name, and none when there is none', async () => {
    const today = new Date().toISOString().slice(0, 10);
    for (const [name, category] of [['Vercel', ' HOSTING'], ['Rent', 'Office']]) {
      expect((await owner.post('/recurring-payments', { name, category, amount: 9, currency: 'USD', interval: 'monthly', nextDate: today, autoCreateExpense: true })).status).toBe(201);
    }
    await runRecurringPayments();
    const made = (await json(owner.get(`/expenses?from=${today}&to=${today}`))).data;
    expect(made.find((e: any) => e.description === 'Vercel')).toMatchObject({ categoryId: hosting, categoryName: 'Hosting' });
    expect(await booked(made.find((e: any) => e.description === 'Vercel').id)).toEqual([`${today} Cloud USD 9`]);
    expect(made.find((e: any) => e.description === 'Rent')).toMatchObject({ categoryId: null, categoryName: null });
  });
});
