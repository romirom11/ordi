/**
 * Hours on their way to an invoice: each is billed once, in the currency its
 * rate was agreed in, and comes back to unbilled when the invoice lets it go.
 */
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { getDb, schema, eq, isNull } from '@ordi/db';
import { resetDb, seedRolesAndUsers, reqAs, json } from './helpers';

let owner: ReturnType<typeof reqAs>;
let companyId: string;
let projectId: string;
let taskId: string;
let otherTaskId: string;
let n = 0;

beforeAll(async () => {
  await resetDb();
  const users = await seedRolesAndUsers();
  owner = reqAs(users.owner!.cookie);
});

/** A fresh client billed in USD, with a project and two tasks. */
beforeEach(async () => {
  n += 1;
  companyId = (await json(owner.post('/companies', { name: `Client ${n}`, status: 'active', defaultCurrency: 'USD' }))).id;
  projectId = await project();
  taskId = (await json(owner.post('/tasks', { projectId, title: 'Design' }))).id;
  otherTaskId = (await json(owner.post('/tasks', { projectId, title: 'Build' }))).id;
});

let keys = 0;
/** Project keys are 2-5 letters: TAA, TAB, … */
const nextKey = () => { const k = keys++; return `T${String.fromCharCode(65 + Math.floor(k / 26))}${String.fromCharCode(65 + (k % 26))}`; };
async function project(): Promise<string> {
  const types = (await json(owner.get('/project-types'))).data as any[];
  const type = types.find((x) => x.revenueSource === 'client_billing');
  const res = await json(owner.post('/projects', { name: `Work ${n}-${keys}`, key: nextKey(), projectTypeId: type.id, companyId }));
  expect(res.id).toBeTruthy();
  return res.id;
}
const rate = (hourlyRate: number, currency?: string, project = projectId) => owner.post('/time/rates', { projectId: project, hourlyRate, currency });
async function log(task: string, hours = 1): Promise<string> {
  const res = await owner.post('/time/entries', { taskId: task, durationSeconds: hours * 3600, startedAt: '2026-10-05T10:00:00Z', billable: true });
  expect(res.status).toBe(201);
  return (await json(res)).id;
}
const bill = (extra: Record<string, unknown> = {}) =>
  owner.post('/invoices/from-time', { companyId, projectIds: [projectId], from: '2026-10-01', to: '2026-10-31', ...extra });
async function billed(extra: Record<string, unknown> = {}): Promise<any> {
  const res = await bill(extra);
  expect(res.status).toBe(201);
  return json(owner.get(`/invoices/${(await json(res)).id}`));
}
const unbilled = async () => (await json(owner.get(`/time/unbilled?companyId=${companyId}`))).data as any[];

describe('the currency of a rate', () => {
  it('an hour at 2000 UAH for a USD client is billed as 2000 UAH', async () => {
    await rate(2000, 'UAH');
    await log(taskId);
    expect((await unbilled())[0]).toMatchObject({ amount: 2000, currency: 'UAH', companyId, unratedHours: 0 });
    const inv = await billed();
    expect(inv.currency).toBe('UAH');
    expect(Number(inv.total)).toBe(2000);
  });

  it('a rate set without a currency takes the client’s, and keeps its own when only the amount changes', async () => {
    const { db } = getDb();
    await db.update(schema.companies).set({ defaultCurrency: 'EUR' }).where(eq(schema.companies.id, companyId));
    await rate(50);
    expect((await json(owner.get(`/time/rates?projectId=${projectId}`))).data[0].currency).toBe('EUR');
    await rate(60, 'UAH');
    await rate(70);
    expect((await json(owner.get(`/time/rates?projectId=${projectId}`))).data[0]).toMatchObject({ currency: 'UAH' });
  });

  it('hours in two currencies need a choice, and make an invoice each', async () => {
    await rate(100, 'USD');
    await log(taskId);
    await rate(2000, 'UAH');
    await log(otherTaskId, 2);
    const res = await bill();
    expect(res.status).toBe(422);
    expect((await json(res)).error.details).toMatchObject({ code: 'several_currencies', amounts: { UAH: 4000, USD: 100 } });
    const usd = await billed({ currency: 'USD' });
    expect([usd.currency, Number(usd.total)]).toEqual(['USD', 100]);
    const uah = await billed();
    expect([uah.currency, Number(uah.total)]).toEqual(['UAH', 4000]);
    expect((await bill()).status).toBe(422);
  });

  it('the amounts offered for a choice are the totals the invoices then have', async () => {
    await rate(120, 'USD');
    await log(taskId, 1 / 6);
    await rate(2000, 'UAH');
    await log(otherTaskId);
    const { amounts } = (await json(bill())).error.details;
    expect(amounts).toEqual({ UAH: 2000, USD: 20.4 });
    expect(Number((await billed({ currency: 'USD' })).total)).toBe(amounts.USD);
  });

  it('the report shows both amounts and never their sum', async () => {
    await rate(100, 'USD');
    await log(taskId);
    await rate(2000, 'UAH');
    await log(taskId);
    for (const groupBy of ['project', 'company', 'task', 'user']) {
      const { data } = await json(owner.get(`/time/reports?groupBy=${groupBy}&companyId=${companyId}`));
      expect(data).toHaveLength(1);
      expect(data[0], groupBy).toMatchObject({
        hours: 2, amount: null, currency: null,
        amounts: [{ currency: 'UAH', amount: 2000, billableAmount: 2000 }, { currency: 'USD', amount: 100, billableAmount: 100 }],
      });
    }
  });

  it('hours logged with no rate are named as such, and billed at 0 only when asked to', async () => {
    await log(taskId, 3);
    expect((await unbilled())[0]).toMatchObject({ hours: 3, unratedHours: 3, amount: 0, currency: 'USD' });
    const res = await bill();
    expect(res.status).toBe(422);
    expect((await json(res)).error.details).toMatchObject({ code: 'no_rate', hours: 3 });
    const inv = await billed({ includeUnrated: true });
    expect([inv.currency, Number(inv.total), Number(inv.items[0].quantity)]).toEqual(['USD', 0, 3]);
  });
});

describe('each hour is billed once', () => {
  it('two requests at once make one invoice', async () => {
    await rate(100, 'USD');
    await log(taskId);
    const codes = (await Promise.all([bill(), bill()])).map((r) => r.status).sort();
    expect(codes).toEqual([201, 422]);
    expect((await json(owner.get(`/invoices?companyId=${companyId}`))).data).toHaveLength(1);
  });
});

describe('hours an invoice lets go of', () => {
  async function twoLines() {
    await rate(100, 'USD');
    await log(taskId);
    await log(otherTaskId, 2);
    return billed();
  }
  const edit = (inv: any, items: unknown[]) => owner.patch(`/invoices/${inv.id}`, { version: inv.version, items });

  it('an edited line keeps its hours, so canceling the invoice frees them', async () => {
    const inv = await twoLines();
    const items = inv.items.map((it: any) => ({ id: it.id, description: `${it.description} (October)`, quantity: Number(it.quantity), unitPrice: 90 }));
    const res = await edit(inv, items);
    expect(res.status).toBe(200);
    const after = await json(res);
    expect(Number(after.total)).toBe(270);
    expect(after.items.map((it: any) => [it.id, it.source])).toEqual(inv.items.map((it: any) => [it.id, 'time']));
    expect(await unbilled()).toEqual([]);
    expect((await owner.post(`/invoices/${inv.id}/cancel`)).status).toBe(200);
    expect((await unbilled()).reduce((s, r) => s + r.hours, 0)).toBe(3);
  });

  it('a line taken off the draft returns only its hours', async () => {
    const inv = await twoLines();
    const build = inv.items.find((it: any) => it.description === 'Build');
    expect((await edit(inv, [{ id: build.id, description: 'Build', quantity: 2, unitPrice: 100 }, { description: 'Hosting', quantity: 1, unitPrice: 10 }])).status).toBe(200);
    expect(await unbilled()).toMatchObject([{ taskTitle: 'Design', hours: 1 }]);
    const { db } = getDb();
    const loose = await db.select({ id: schema.timeEntries.id }).from(schema.timeEntries).where(isNull(schema.timeEntries.invoiceItemId));
    expect(loose.length).toBeGreaterThan(0);
  });

  it('a client that sends no line ids keeps the hours of lines it left as they were', async () => {
    const inv = await twoLines();
    expect((await edit(inv, [{ description: 'Design', quantity: 1, unitPrice: 120 }])).status).toBe(200);
    expect(await unbilled()).toMatchObject([{ taskTitle: 'Build', hours: 2 }]);
  });

  it('lines named by id and lines named by text can be mixed', async () => {
    const inv = await twoLines();
    const design = inv.items.find((it: any) => it.description === 'Design');
    expect((await edit(inv, [{ id: design.id, description: 'Design work', quantity: 1, unitPrice: 100 }, { description: 'Build', quantity: 2, unitPrice: 100 }])).status).toBe(200);
    expect(await unbilled()).toEqual([]);
  });

  it('of two lines with one text, the one kept as it was keeps its hours; a guess is refused', async () => {
    await rate(100, 'USD');
    await log(taskId);
    await rate(150, 'USD');
    await log(taskId, 2);
    const inv = await billed();
    expect(inv.items).toHaveLength(2);
    const guess = await edit(inv, [{ description: 'Design', quantity: 2, unitPrice: 140 }]);
    expect(guess.status).toBe(400);
    expect((await json(guess)).error.details.code).toBe('ambiguous_line');
    expect((await edit(inv, [{ description: 'Design', quantity: 2, unitPrice: 150 }])).status).toBe(200);
    expect(await unbilled()).toMatchObject([{ hours: 1, amount: 100 }]);
  });

  it('lines keep the order their positions give, from zero', async () => {
    const res = await owner.post('/invoices', { companyId, issueDate: '2026-10-31', currency: 'USD', items: ['a', 'b', 'c'].map((description, position) => ({ description, quantity: 1, unitPrice: 1, position })) });
    const inv = await json(owner.get(`/invoices/${(await json(res)).id}`));
    expect(inv.items.map((it: any) => it.description)).toEqual(['a', 'b', 'c']);
  });

  it('another invoice’s line id is not taken over', async () => {
    const inv = await twoLines();
    await log(taskId);
    const second = await billed();
    expect((await edit(second, [{ id: inv.items[0].id, description: 'Mine', quantity: 1, unitPrice: 1 }])).status).toBe(200);
    expect((await json(owner.get(`/invoices/${inv.id}`))).items).toHaveLength(2);
  });
});

describe('what counts as unbilled', () => {
  it('hours on a project with no client are nobody’s to bill', async () => {
    const { db } = getDb();
    await log(taskId);
    expect(await unbilled()).toHaveLength(1);
    await db.update(schema.projects).set({ companyId: null }).where(eq(schema.projects.id, projectId));
    expect(((await json(owner.get('/time/unbilled'))).data as any[]).filter((r) => r.projectId === projectId)).toEqual([]);
  });

  it('the client page and the dashboard count the same hours as the list', async () => {
    const total = async () => (await json(owner.get('/finance/dashboard'))).unbilledBillableHours as number;
    const before = await total();
    await log(taskId, 2);
    expect((await json(owner.get(`/companies/${companyId}/overview`))).unbilledHours).toBe(2);
    expect(await total()).toBe(before + 2);
    const { db } = getDb();
    await db.update(schema.projects).set({ companyId: null }).where(eq(schema.projects.id, projectId));
    expect(await total()).toBe(before);
  });
});
