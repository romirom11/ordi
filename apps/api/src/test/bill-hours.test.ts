/**
 * Billing hours with a preview (PRD §10.3), and pricing the ones logged before
 * a rate was set (§10.2): the preview is what the invoice then is, and neither
 * reaches a project the person cannot open.
 */
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { getDb, schema, eq } from '@ordi/db';
import { resetDb, seedRolesAndUsers, reqAs, json, userWith } from './helpers';

type Api = ReturnType<typeof reqAs>;
let users: Awaited<ReturnType<typeof seedRolesAndUsers>>;
let owner: Api;
let member: Api;
let finance: Api;
let typeId: string;
let companyId: string;
let projectId: string;
let taskId: string;
let n = 0;
let keys = 0;

beforeAll(async () => {
  await resetDb();
  users = await seedRolesAndUsers();
  [owner, member, finance] = [reqAs(users.owner!.cookie), reqAs(users.member!.cookie), reqAs(users.finance!.cookie)];
  typeId = (await json(owner.get('/project-types'))).data.find((x: any) => x.revenueSource === 'client_billing').id;
});

beforeEach(async () => {
  n += 1;
  companyId = (await json(owner.post('/companies', { name: `Client ${n}`, status: 'active', defaultCurrency: 'USD' }))).id;
  projectId = await project();
  taskId = await task('Design');
});

/** Project keys are 2-5 letters: BAA, BAB, … */
async function project(extra: Record<string, unknown> = {}): Promise<string> {
  const k = keys++;
  const res = await json(owner.post('/projects', { name: `Work ${k}`, key: `B${String.fromCharCode(65 + Math.floor(k / 26), 65 + (k % 26))}`, projectTypeId: typeId, companyId, ...extra }));
  expect(res.id).toBeTruthy();
  return res.id;
}
const task = async (title: string, project = projectId): Promise<string> => (await json(owner.post('/tasks', { projectId: project, title }))).id;
const rate = (hourlyRate: number, extra: Record<string, unknown> = {}) => owner.post('/time/rates', { projectId, hourlyRate, ...extra });
async function log(on = taskId, hours = 1, who = owner, startedAt = '2026-10-05T10:00:00Z'): Promise<string> {
  const res = await who.post('/time/entries', { taskId: on, durationSeconds: Math.round(hours * 3600), startedAt, billable: true });
  expect(res.status).toBe(201);
  return (await json(res)).id;
}
const OCTOBER = { from: '2026-10-01', to: '2026-10-31' };
const preview = async (query: Record<string, string> = {}, who = owner) => {
  const res = await who.get(`/invoices/from-time/preview?${new URLSearchParams({ companyId, ...OCTOBER, ...query })}`);
  expect(res.status).toBe(200);
  return json(res);
};
const bill = (body: Record<string, unknown> = {}, who = owner) => who.post('/invoices/from-time', { companyId, projectIds: [projectId], ...OCTOBER, ...body });
const entry = async (id: string) => (await getDb().db.select().from(schema.timeEntries).where(eq(schema.timeEntries.id, id)))[0]!;

describe('the preview of an invoice from time', () => {
  it('is line for line the invoice that is then made, in every grouping', async () => {
    const build = await task('Build');
    await rate(120);
    await rate(90, { userId: users.member!.userId });
    for (const grouping of ['task', 'user', 'single']) {
      await log(taskId, 1 / 6);
      await log(build, 2);
      await log(taskId, 1.5, member);
      const { invoices: [seen] } = await preview({ grouping, projectIds: projectId });
      const res = await bill({ grouping, expectedTotal: seen.total });
      expect(res.status, grouping).toBe(201);
      const made = await json(owner.get(`/invoices/${(await json(res)).id}`));
      expect(made.items.map((i: any) => [i.description, Number(i.quantity), Number(i.unitPrice), Number(i.amount)]), grouping)
        .toEqual(seen.lines.map((l: any) => [l.description, l.quantity, l.unitPrice, l.amount]));
      expect([made.currency, Number(made.subtotal), Number(made.total)]).toEqual([seen.currency, seen.subtotal, seen.total]);
      expect(seen.lines).toHaveLength(grouping === 'task' ? 3 : 2);
    }
  });

  it('writes nothing: the hours stay unbilled', async () => {
    await rate(100);
    const id = await log();
    await preview();
    expect((await entry(id)).invoiceItemId).toBeNull();
    expect((await json(owner.get(`/invoices?companyId=${companyId}`))).data).toEqual([]);
  });

  it('lists the client’s projects with hours, whichever are picked, and bills only the picked ones', async () => {
    const other = await project();
    await owner.post('/time/rates', { projectId: other, hourlyRate: 50 });
    await rate(100);
    await log(taskId, 2);
    await log(await task('Audit', other), 3);
    await project();
    const p = await preview({ projectIds: other });
    expect(p.projects.map((x: any) => [x.projectId, x.hours, x.amounts])).toEqual([
      [projectId, 2, [{ currency: 'USD', amount: 200 }]], [other, 3, [{ currency: 'USD', amount: 150 }]],
    ]);
    expect(p.invoices).toMatchObject([{ currency: 'USD', hours: 3, total: 150 }]);
    expect((await preview()).invoices[0].total).toBe(350);
  });

  it('hours in two currencies are two invoices, never one sum', async () => {
    await rate(100, { currency: 'USD' });
    await log();
    await rate(2000, { currency: 'UAH' });
    await log(taskId, 2);
    const p = await preview();
    expect(p.invoices.map((i: any) => [i.currency, i.hours, i.total])).toEqual([['UAH', 2, 4000], ['USD', 1, 100]]);
    expect(p.projects[0].amounts).toEqual([{ currency: 'UAH', amount: 4000 }, { currency: 'USD', amount: 100 }]);
    expect((await preview({ currency: 'USD' })).invoices.map((i: any) => i.currency)).toEqual(['USD']);
  });

  it('hours with no rate are counted, left unbilled, and put on at 0 only when asked', async () => {
    const free = await log(taskId, 3);
    await rate(100);
    await log(taskId, 1);
    const p = await preview();
    expect(p.unrated).toEqual({ hours: 3, entries: 1, included: false });
    expect(p.invoices[0]).toMatchObject({ hours: 1, total: 100 });
    expect((await preview({ includeUnrated: 'true' })).invoices[0]).toMatchObject({ hours: 4, total: 100 });
    const res = await bill();
    expect(res.status).toBe(201);
    expect(await json(res)).toMatchObject({ unratedHoursLeftOut: 3 });
    expect((await entry(free)).invoiceItemId).toBeNull();
  });

  it('refuses to bill what changed since the preview', async () => {
    await rate(100);
    await log();
    const { invoices: [seen] } = await preview();
    await log(taskId, 2);
    const res = await bill({ expectedTotal: seen.total });
    expect(res.status).toBe(422);
    expect((await json(res)).error.details.code).toBe('preview_changed');
    expect((await json(owner.get(`/invoices?companyId=${companyId}`))).data).toEqual([]);
  });

  it('refuses hours added since the preview even when they cost nothing', async () => {
    await rate(100);
    await log();
    await getDb().db.delete(schema.projectRates).where(eq(schema.projectRates.projectId, projectId));
    const { invoices: [seen] } = await preview({ includeUnrated: 'true' });
    await log(taskId, 2);
    const send = (hours: number) => bill({ includeUnrated: true, expectedTotal: seen.total, expectedHours: hours });
    const res = await send(seen.hours);
    expect(res.status).toBe(422);
    expect((await json(res)).error.details).toMatchObject({ code: 'preview_changed', total: 100, hours: 3 });
    expect((await send(3)).status).toBe(201);
  });

  it('hours at a rate of 0 someone set are free on purpose, not without a rate', async () => {
    await rate(0);
    const free = await log(taskId, 2);
    await rate(100);
    await log();
    const p = await preview();
    expect(p.unrated).toMatchObject({ hours: 0, entries: 0 });
    expect(p.projects[0]).toMatchObject({ hours: 3, unratedHours: 0 });
    expect(p.invoices[0]).toMatchObject({ currency: 'USD', hours: 3, total: 100 });
    expect((await json(owner.get(`/time/unbilled?companyId=${companyId}`))).data[0]).toMatchObject({ hours: 3, unratedHours: 0 });
    expect((await json(owner.get(`/time/rates?projectId=${projectId}`))).unrated.hours).toBe(0);
    expect(await json(owner.post('/time/rates/apply', { projectId }))).toEqual({ entries: 0, hours: 0, hoursStillWithoutRate: 0 });
    expect(Number((await entry(free)).hourlyRate)).toBe(0);
    await getDb().db.delete(schema.projectRates).where(eq(schema.projectRates.projectId, projectId));
    expect((await json(owner.get('/time/rates/missing'))).data.find((r: any) => r.projectId === projectId)).toMatchObject({ unratedHours: 0 });
    expect(await json(await bill())).toMatchObject({ unratedHoursLeftOut: 0 });
    expect((await entry(free)).invoiceItemId).not.toBeNull();
  });

  it('an open period is written on the single line as the days there is time on', async () => {
    await rate(100);
    await log(taskId, 1, owner, '2026-03-02T10:00:00Z');
    await log(taskId, 1, owner, '2026-10-05T10:00:00Z');
    const res = await json(owner.get(`/invoices/from-time/preview?companyId=${companyId}&grouping=single`));
    expect(res.invoices[0].lines.map((l: any) => l.description)).toEqual(['Billable time 2026-03-02 – 2026-10-05']);
    expect((await owner.get(`/invoices/from-time/preview?companyId=${companyId}&from=yesterday`)).status).toBe(400);
  });
});

describe('a project the person cannot open', () => {
  let secret: string;
  beforeEach(async () => {
    secret = await project({ name: 'Hush', visibility: 'private' });
    await owner.post('/time/rates', { projectId: secret, hourlyRate: 100 });
    await log(await task('Quiet', secret), 5);
    await rate(100);
    await log();
  });

  it('is not in the preview by name, only as hours', async () => {
    const p = await preview({}, finance);
    expect(p.projects.map((x: any) => x.projectId)).toEqual([projectId]);
    expect(p.hiddenHours).toBe(5);
    expect(p.invoices).toMatchObject([{ total: 100 }]);
    expect(JSON.stringify(p)).not.toMatch(/Hush|Quiet/);
    expect((await preview()).hiddenHours).toBe(0);
  });

  it('cannot be previewed or billed by its id, and answers like one that does not exist', async () => {
    const unknown = await bill({ projectIds: ['01JNOSUCHPRJCT000000000000'] }, finance);
    const res = await bill({ projectIds: [projectId, secret] }, finance);
    expect([res.status, await json(res)]).toEqual([404, await json(unknown)]);
    expect((await finance.get(`/invoices/from-time/preview?companyId=${companyId}&projectIds=${secret}`)).status).toBe(404);
  });

  it('is not named by the unbilled list to someone who only reads invoices', async () => {
    const reader = await userWith(['finance.read', 'projects.read']);
    const { data } = await json(reader.get(`/time/unbilled?companyId=${companyId}`));
    expect(data.map((r: any) => r.projectId)).toEqual([projectId]);
  });
});

describe('who may preview and bill', () => {
  it('previewing takes finance.read, people’s hours by name more, and billing finance.write', async () => {
    await rate(100);
    await log();
    const reader = await userWith(['finance.read', 'projects.read']);
    expect((await member.get(`/invoices/from-time/preview?companyId=${companyId}`)).status).toBe(403);
    expect((await reader.get(`/invoices/from-time/preview?companyId=${companyId}`)).status).toBe(200);
    expect((await reader.get(`/invoices/from-time/preview?companyId=${companyId}&grouping=user`)).status).toBe(403);
    expect((await bill({}, reader)).status).toBe(403);
  });

  it('says who can set a rate: a project admin with the permission', async () => {
    await log();
    expect((await preview()).projects[0]).toMatchObject({ canSetRate: true, unratedHours: 1 });
    expect((await preview({}, finance)).projects[0].canSetRate).toBe(false);
  });
});

describe('applying a rate to hours logged without one', () => {
  const apply = (who = owner) => who.post('/time/rates/apply', { projectId });
  const unrated = async () => (await json(owner.get(`/time/rates?projectId=${projectId}`))).unrated;

  it('happens only when asked, by the person’s own rate first', async () => {
    const mine = await log(taskId, 2);
    const theirs = await log(taskId, 1, member);
    expect(await unrated()).toEqual({ hours: 3, pricedHours: 0, rates: [] });
    await rate(150, { userId: users.member!.userId, currency: 'EUR' });
    expect(await unrated()).toEqual({ hours: 3, pricedHours: 1, rates: [{ hourlyRate: 150, currency: 'EUR' }] });
    await rate(100);
    expect(Number((await entry(mine)).hourlyRate)).toBe(0);
    const res = await apply();
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ entries: 2, hours: 3, hoursStillWithoutRate: 0 });
    expect(await entry(mine)).toMatchObject({ hourlyRate: '100.00', rateCurrency: 'USD' });
    expect(await entry(theirs)).toMatchObject({ hourlyRate: '150.00', rateCurrency: 'EUR' });
    expect(await json(apply())).toMatchObject({ entries: 0 });
  });

  it('a rate of 0 is a rate: applied, the hours are free on purpose', async () => {
    const id = await log();
    await rate(0);
    expect(await unrated()).toEqual({ hours: 1, pricedHours: 1, rates: [{ hourlyRate: 0, currency: 'USD' }] });
    expect(await json(apply())).toEqual({ entries: 1, hours: 1, hoursStillWithoutRate: 0 });
    expect(await entry(id)).toMatchObject({ hourlyRate: '0.00', rateCurrency: 'USD' });
  });

  it('leaves hours nobody has a rate for, and counts them', async () => {
    await log(taskId, 2);
    await log(taskId, 1, member);
    await rate(150, { userId: users.member!.userId });
    expect(await json(apply())).toEqual({ entries: 1, hours: 1, hoursStillWithoutRate: 2 });
  });

  it('never touches hours that are billed, not billable, or have a rate', async () => {
    const billed = await log();
    await bill({ includeUnrated: true });
    const own = await (async () => { await rate(80); return log(); })();
    const { id: internal } = await json(owner.post('/time/entries', { taskId, durationSeconds: 3600, startedAt: '2026-10-05T10:00:00Z', billable: false }));
    await getDb().db.update(schema.timeEntries).set({ hourlyRate: '0', rateCurrency: null }).where(eq(schema.timeEntries.id, internal));
    await rate(100);
    expect(await json(apply())).toMatchObject({ entries: 0 });
    expect([await entry(billed), await entry(own), await entry(internal)].map((e) => Number(e.hourlyRate))).toEqual([0, 80, 0]);
  });

  it('takes a project admin with the permission, as setting the rate does', async () => {
    await log();
    await rate(100);
    expect((await apply(finance)).status).toBe(403);
    expect((await apply(member)).status).toBe(403);
    expect(await unrated()).toMatchObject({ hours: 1 });
  });
});

describe('rates of a project', () => {
  it('a person’s rate is listed by name, and is refused for someone who does not exist', async () => {
    await rate(90, { userId: users.member!.userId });
    const { data } = await json(owner.get(`/time/rates?projectId=${projectId}`));
    expect(data).toMatchObject([{ userId: users.member!.userId, userName: 'Member', hourlyRate: '90.00', currency: 'USD' }]);
    expect((await rate(90, { userId: 'nobody' })).status).toBe(400);
  });

  it('client projects with no rate are named to those who can open them, hours first', async () => {
    const quiet = await project();
    const hush = await project({ visibility: 'private' });
    const done = await project();
    await owner.patch(`/projects/${done}`, { status: 'completed' });
    await log(taskId, 2);
    const mine = async (who = owner) => ((await json(who.get('/time/rates/missing'))).data as any[]).filter((r) => r.companyId === companyId);
    expect((await mine()).map((r) => [r.projectId, r.unratedHours])).toEqual([[projectId, 2], [quiet, 0], [hush, 0]]);
    expect((await mine(finance)).map((r) => r.projectId)).toEqual([projectId, quiet]);
    await rate(90, { userId: users.member!.userId });
    expect((await mine()).map((r) => r.projectId)).toEqual([quiet, hush]);
    expect((await member.get('/time/rates/missing')).status).toBe(403);
  });
});
