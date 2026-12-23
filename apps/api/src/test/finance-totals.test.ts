/**
 * The totals finance shows: money counts once it is invoiced or paid, on the
 * day it was, and amounts in two currencies are never one number.
 */
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { getDb, schema, eq } from '@ordi/db';
import { ulid } from 'ulid';
import { generateToken } from '../lib/crypto';
import { resetDb, seedRolesAndUsers, reqAs, json } from './helpers';

let owner: ReturnType<typeof reqAs>;
let member: ReturnType<typeof reqAs>;
let ownerId: string;
let memberId: string;
let types: any[];
let companyId: string;
let n = 0;

beforeAll(async () => {
  await resetDb();
  const users = await seedRolesAndUsers();
  owner = reqAs(users.owner!.cookie);
  member = reqAs(users.member!.cookie);
  ownerId = users.owner!.userId;
  memberId = users.member!.userId;
  types = (await json(owner.get('/project-types'))).data;
});

beforeEach(async () => {
  n += 1;
  companyId = (await json(owner.post('/companies', { name: `Client ${n}`, status: 'active', defaultCurrency: 'USD' }))).id;
});

/** Someone with exactly these permissions. */
async function userWith(permissions: string[]) {
  const { db } = getDb();
  const [roleId, userId, token] = [ulid(), ulid(), generateToken()];
  await db.insert(schema.roles).values({ id: roleId, key: roleId, name: 'Custom', isSystem: false });
  await db.insert(schema.rolePermissions).values(permissions.map((permission) => ({ roleId, permission })) as any);
  await db.insert(schema.users).values({ id: userId, email: `${userId}@test.local`, name: 'Custom', passwordHash: 'x', roleId });
  await db.insert(schema.sessions).values({ id: ulid(), userId, token, expiresAt: new Date(Date.now() + 3600_000) });
  return reqAs(`ordi_session=${token}`);
}

let keys = 0;
async function project(revenueSource = 'client_billing', client: string | null = companyId): Promise<string> {
  const key = `F${String.fromCharCode(65 + Math.floor(keys / 26))}${String.fromCharCode(65 + (keys++ % 26))}`;
  const res = await json(owner.post('/projects', { name: `Work ${key}`, key, projectTypeId: types.find((x) => x.revenueSource === revenueSource).id, companyId: client }));
  expect(res.id).toBeTruthy();
  return res.id;
}
/** An invoice of one line; issued unless told otherwise. */
async function invoice(total: number, opts: { currency?: string; issueDate?: string; projectId?: string; draft?: boolean } = {}): Promise<string> {
  const res = await owner.post('/invoices', {
    companyId, projectId: opts.projectId ?? null, issueDate: opts.issueDate ?? '2026-05-10', currency: opts.currency ?? 'USD',
    items: [{ description: 'Work', quantity: 1, unitPrice: total }],
  });
  expect(res.status).toBe(201);
  const { id } = await json(res);
  if (!opts.draft) expect((await owner.post(`/invoices/${id}/mark-sent`, {})).status).toBe(200);
  return id;
}
const pay = async (id: string, amount: number, currency: string, date: string) =>
  expect((await owner.post(`/invoices/${id}/payments`, { amount, currency, date, method: 'bank' })).status).toBe(201);
const credit = async (id: string, amount: number, date: string) =>
  expect((await owner.post(`/invoices/${id}/credit-notes`, { amount, reason: 'Discount', date })).status).toBe(201);
/** The dashboard's money for a period no other test uses. */
const money = async (from: string, to: string) => (await json(owner.get(`/finance/dashboard?from=${from}&to=${to}`))).invoicedPaid;
const profit = async (query: string) => (await json(owner.get(`/finance/profitability?${query}`))).rows as any[];
async function log(taskProject: string, startedAt: string, hours = 1) {
  const task = (await json(owner.post('/tasks', { projectId: taskProject, title: 'Design' }))).id;
  const res = await owner.post('/time/entries', { taskId: task, durationSeconds: hours * 3600, startedAt, billable: true });
  expect(res.status).toBe(201);
  return (await json(res)).id as string;
}

describe('the dashboard for a period', () => {
  it('leaves drafts out, takes credit notes off and keeps currencies apart', async () => {
    await invoice(1000, { issueDate: '2024-02-05', draft: true });
    const usd = await invoice(300, { issueDate: '2024-02-06' });
    await invoice(5000, { issueDate: '2024-02-07', currency: 'UAH' });
    await credit(usd, 50, '2024-02-20');
    expect(await money('2024-02-01', '2024-02-29')).toEqual([
      { currency: 'UAH', invoiced: 5000, credited: 0, paid: 0 },
      { currency: 'USD', invoiced: 250, credited: 50, paid: 0 },
    ]);
  });

  it('counts a payment on the day it came, not when the invoice was issued', async () => {
    const id = await invoice(400, { issueDate: '2023-01-15' });
    await pay(id, 150, 'USD', '2023-01-20');
    await pay(id, 250, 'USD', '2023-03-02');
    expect(await money('2023-01-01', '2023-01-31')).toEqual([{ currency: 'USD', invoiced: 400, credited: 0, paid: 150 }]);
    expect(await money('2023-03-01', '2023-03-31')).toEqual([{ currency: 'USD', invoiced: 0, credited: 0, paid: 250 }]);
  });
});

describe('the dashboard and a payment in another currency', () => {
  it('shows what came in, in the currency that came', async () => {
    const res = await owner.post('/invoices', {
      companyId, issueDate: '2022-01-10', currency: 'USD', paymentCurrency: 'UAH', exchangeRate: 40,
      items: [{ description: 'Work', quantity: 1, unitPrice: 100 }],
    });
    const { id } = await json(res);
    await owner.post(`/invoices/${id}/mark-sent`, {});
    await pay(id, 4000, 'UAH', '2022-02-03');
    expect(await money('2022-01-01', '2022-01-31')).toEqual([{ currency: 'USD', invoiced: 100, credited: 0, paid: 0 }]);
    expect(await money('2022-02-01', '2022-02-28')).toEqual([{ currency: 'UAH', invoiced: 0, credited: 0, paid: 4000 }]);
  });
});

describe('a dashboard widget', () => {
  it('sums issued invoices per currency, less credit notes', async () => {
    const { db } = getDb();
    await db.delete(schema.invoices);
    await invoice(900, { draft: true });
    const usd = await invoice(500);
    await credit(usd, 100, '2026-05-12');
    await invoice(4000, { currency: 'UAH' });
    const dash = (await json(owner.post('/dashboards', { name: 'Money', visibility: 'private' }))).id;
    const widget = (await json(owner.post(`/dashboards/${dash}/widgets`, { widgetType: 'number', source: 'invoices', config: { filters: {}, groupBy: 'status', metric: 'sum_amount' }, layout: { x: 0, y: 0, w: 4, h: 3 } }))).id;
    const { data } = await json(owner.get(`/dashboards/${dash}/widgets/${widget}/data`));
    const byCurrency = Object.fromEntries((data as any[]).map((p) => [p.currency, Number(p.value)]));
    expect(byCurrency).toEqual({ USD: 400, UAH: 4000 });
  });
});

describe('the client page', () => {
  it('invoiced and receivables leave out drafts, canceled invoices and credited money', async () => {
    await invoice(1000, { draft: true });
    const canceled = await invoice(700);
    await owner.post(`/invoices/${canceled}/cancel`, {});
    const id = await invoice(500);
    await credit(id, 100, '2026-05-12');
    await pay(id, 150, 'USD', '2026-05-13');
    const { billing } = await json(owner.get(`/companies/${companyId}/overview`));
    expect(billing.map((b: any) => ({ ...b, invoiced: Number(b.invoiced), paid: Number(b.paid), receivables: Number(b.receivables) })))
      .toEqual([{ currency: 'USD', invoiced: 400, paid: 150, receivables: 250 }]);
  });
});

describe('profitability', () => {
  /** A salary and overhead for the owner, each in its own currency. */
  async function salary(currency: string, overhead?: { monthlyBase: string; currency: string }) {
    const { db } = getDb();
    await db.delete(schema.overheadSettings);
    await db.delete(schema.employees);
    const id = `emp${n}`;
    await db.insert(schema.employees).values({ id, userId: ownerId, firstName: 'Owner' });
    await db.insert(schema.compensation).values({ id: `comp${n}`, employeeId: id, compType: 'hourly', amount: '400', currency, effectiveFrom: '2020-01-01' });
    if (overhead) await db.insert(schema.overheadSettings).values({ id: `oh${n}`, ...overhead, workingHoursPerWeek: '40', effectiveFrom: '2020-01-01' });
  }

  it('a USD project worked on for a UAH salary has an amount in each, never a sum', async () => {
    await salary('UAH', { monthlyBase: '1733.33', currency: 'USD' });
    const projectId = await project();
    await invoice(1000, { projectId });
    await log(projectId, '2026-05-10T10:00:00Z', 2);
    const [row] = await profit(`scope=project&projectId=${projectId}`);
    expect(row).toMatchObject({ currency: null, revenue: null, margin: null });
    expect(row.amounts).toMatchObject([
      { currency: 'USD', revenue: 1000, laborCost: 20, cost: 20, margin: 980 },
      { currency: 'UAH', revenue: 0, laborCost: 800, cost: 800, margin: -800 },
    ]);
    const [person] = await profit('scope=labor&from=2026-05-10&to=2026-05-10');
    expect(person).toMatchObject({ totalHours: 2, laborCost: null });
    expect(person.amounts).toMatchObject([{ currency: 'UAH', laborCost: 800, billableCost: 800 }, { currency: 'USD', laborCost: 20 }]);
  });

  it('salary and overhead in one currency are one cost, and the plain fields hold it', async () => {
    await salary('USD', { monthlyBase: '1733.33', currency: 'USD' });
    const projectId = await project();
    await invoice(1000, { projectId });
    await log(projectId, '2026-05-11T10:00:00Z');
    const [row] = await profit(`scope=project&projectId=${projectId}`);
    expect(row).toMatchObject({ currency: 'USD', revenue: 1000, laborCost: 410, margin: 590, marginPercent: 59 });
  });

  it('a draft is not revenue, and a credit note takes revenue back', async () => {
    const projectId = await project();
    await invoice(1000, { projectId, draft: true });
    expect((await profit(`scope=project&projectId=${projectId}`))[0].revenue).toBe(0);
    const id = await invoice(600, { projectId });
    await credit(id, 200, '2026-05-20');
    expect((await profit(`scope=project&projectId=${projectId}`))[0].revenue).toBe(400);
  });

  it('a client is its projects plus what names only the client', async () => {
    const projectId = await project();
    await invoice(300, { projectId });
    await invoice(200);
    await owner.post('/expenses', { companyId, amount: 40, currency: 'USD', date: '2026-05-10', description: 'Fonts' });
    const [row] = await profit(`scope=client&companyId=${companyId}`);
    expect(row).toMatchObject({ companyId, revenue: 500, expenseCost: 40, margin: 460 });
  });

  it('one project’s invoice does not hide another’s unbilled work, and an invoice across projects covers both', async () => {
    const [a, b, c] = [await project(), await project(), await project()];
    await invoice(500, { projectId: a });
    for (const [p, hourlyRate] of [[b, 300], [c, 70]] as const) expect((await owner.post('/time/rates', { projectId: p, hourlyRate, currency: 'USD' })).status).toBe(201);
    await log(b, '2026-05-14T10:00:00Z');
    await log(c, '2026-05-14T10:00:00Z');
    const revenue = async () => (await profit(`scope=client&companyId=${companyId}`))[0].revenue;
    expect(await revenue()).toBe(870);
    const across = await owner.post('/invoices/from-time', { companyId, projectIds: [b, c], from: '2026-05-01', to: '2026-05-31' });
    expect(across.status).toBe(201);
    expect((await owner.post(`/invoices/${(await json(across)).id}/mark-sent`, {})).status).toBe(200);
    expect(await revenue()).toBe(870);
  });

  it('an invoice stays with the client it was made out to when its project moves', async () => {
    const projectId = await project();
    await invoice(1000, { projectId });
    const other = (await json(owner.post('/companies', { name: `Other ${n}`, status: 'active' }))).id;
    await getDb().db.update(schema.projects).set({ companyId: other }).where(eq(schema.projects.id, projectId));
    expect((await profit(`scope=client&companyId=${companyId}`))[0].revenue).toBe(1000);
    expect((await profit(`scope=client&companyId=${other}`))[0].revenue).toBe(0);
  });

  it('direct revenue keeps the currency it came in', async () => {
    const projectId = await project('direct', null);
    for (const [amount, currency] of [[500, 'USD'], [9000, 'UAH']] as const) {
      expect((await owner.post('/income', { date: '2026-03-01', amount, currency, projectId, description: 'Subscriptions' })).status).toBe(201);
    }
    const [row] = await profit(`scope=project&projectId=${projectId}`);
    expect(row.amounts).toMatchObject([{ currency: 'USD', revenue: 500 }, { currency: 'UAH', revenue: 9000 }]);
  });

  it('what an hour costs is shown to those who may see costs, in every field that tells it', async () => {
    await salary('UAH', { monthlyBase: '1733.33', currency: 'USD' });
    const id = await log(await project(), '2026-05-12T10:00:00Z');
    expect(await json(owner.get(`/time/entries/${id}`))).toMatchObject({ costRate: '400.00', costCurrency: 'UAH', overheadRate: '10.00', overheadCurrency: 'USD' });
    const { db } = getDb();
    await db.update(schema.timeEntries).set({ userId: memberId }).where(eq(schema.timeEntries.id, id));
    const own = await json(member.get('/time/entries?from=2026-05-12&to=2026-05-12'));
    expect(own.data).toHaveLength(1);
    for (const field of ['costRate', 'costCurrency', 'overheadRate', 'overheadCurrency']) expect(own.data[0]).not.toHaveProperty(field);
  });

  it('the activity trail never tells what an hour costs, not even in an older record', async () => {
    await salary('UAH');
    const id = await log(await project(), '2026-05-13T10:00:00Z');
    const { version } = await json(owner.get(`/time/entries/${id}`));
    expect((await owner.patch(`/time/entries/${id}`, { version, note: 'Longer' })).status).toBe(200);
    expect((await owner.del(`/time/entries/${id}`)).status).toBe(200);
    const { db } = getDb();
    const trail = await db.select().from(schema.activityLog).where(eq(schema.activityLog.entityId, id));
    expect(trail.map((r) => r.action).sort()).toEqual(['created', 'deleted', 'updated']);
    expect(Object.keys(trail.find((r) => r.action === 'updated')!.diff as object)).toEqual(['note']);
    expect(JSON.stringify(trail)).not.toMatch(/cost|overhead/i);

    // A record from before: every feed that serves it keeps the cost to those who may see costs.
    const oldId = `old${n}`;
    await db.insert(schema.activityLog).values({ id: oldId, entityType: 'time_entry', entityId: id, actorId: ownerId, action: 'updated', diff: { note: { from: 'a', to: null }, costRate: { from: '400', to: null } } });
    const auditor = await userWith(['audit.read', 'time.read_all']);
    for (const path of ['/audit?entityType=time_entry', `/audit/entity/time_entry/${id}`]) {
      const diffOf = async (who: typeof owner) => ((await json(who.get(path))).data as any[]).find((r) => r.id === oldId)?.diff;
      expect(await diffOf(auditor), path).toEqual({ note: { from: 'a', to: null } });
      expect(await diffOf(owner), path).toHaveProperty('costRate');
    }
  });
});

describe('invoice and quote lists', () => {
  it('hand out every document page by page, none twice', async () => {
    const company = (await json(owner.post('/companies', { name: 'Paged', status: 'active' }))).id;
    for (const kind of ['invoices', 'quotes']) {
      const made: string[] = [];
      for (let n = 0; n < 5; n++) made.push((await json(owner.post(`/${kind}`, { companyId: company, issueDate: '2026-12-01', items: [{ description: 'Work', quantity: 1, unitPrice: 10 }] }))).id);
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const res: any = await json(owner.get(`/${kind}?companyId=${company}&limit=2${cursor ? `&cursor=${cursor}` : ''}`));
        seen.push(...res.data.map((r: any) => r.id));
        cursor = res.nextCursor;
      } while (cursor);
      expect(seen, kind).toEqual(made.reverse());
    }
  });
});
