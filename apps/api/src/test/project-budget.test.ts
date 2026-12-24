/**
 * A budget that warns (plan 2026-12-24-005, U2, R8-R14, AE2, AE3): what is
 * used and what is only named, who learns of the money, setting it without
 * losing what one cannot see, the suggestion, and the same over MCP. Today is
 * Thursday 24 December 2026, noon in Kyiv.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildServer } from '@ordi/mcp/server';
import { OrdiApiError, OrdiClient } from '@ordi/mcp/client';
import { and, eq, schema } from '@ordi/db';
import type { ProjectBudgetView, SuggestionView } from '@ordi/shared';
import { ulid } from 'ulid';
import { loadBudgets } from '../domains/projects/budget';
import { editSuggestion, markSeen, snoozeSuggestion } from '../domains/suggestions/service';
import { budgetRunningOut } from '../domains/suggestions/checks/budget-running-out';
import { SCORE } from '../domains/suggestions/scores';
import { app, json, reqAs, userWith } from './helpers';
import { THU, accept, actorOf, cardOf, daysAgo, db, dismiss, found, idOf, inDays, listOf, listening, pass, project as bare, speak, start, users, type Role } from './suggestions-helpers';

const server = listening();
beforeAll(async () => { vi.useFakeTimers({ toFake: ['Date'], now: THU }); await server.start(); });
afterAll(async () => { vi.useRealTimers(); await server.stop(); });
beforeEach(async () => { vi.setSystemTime(THU); await start(budgetRunningOut); });

const as = (role: string) => reqAs(users[role]!.cookie);

/* ─────────────────────────── The world ─────────────────────────── */

interface Work { id: string; task: string; doing: string; done: string }
async function project(over: Partial<typeof schema.projects.$inferInsert> = {}, members: Partial<Record<Role, 'admin' | 'member' | 'viewer'>> = {}): Promise<Work> {
  const id = await bare({ leadId: idOf('manager'), ...over }, members);
  const [doing, done] = [ulid(), ulid()];
  await db().insert(schema.taskStatuses).values([
    { id: doing, projectId: id, name: 'Doing', category: 'in_progress', isDefault: true }, { id: done, projectId: id, name: 'Done', category: 'done' },
  ]);
  const p = { id, doing, done, task: '' };
  p.task = await task(p, { title: 'Work done', statusId: done });
  return p;
}
async function task(p: Pick<Work, 'id' | 'doing'>, over: Partial<typeof schema.tasks.$inferInsert> = {}): Promise<string> {
  const id = ulid();
  await db().insert(schema.tasks).values({ id, projectId: p.id, number: 0, title: 'Task', statusId: p.doing, createdBy: idOf('owner'), ...over });
  return id;
}
const log = (p: Pick<Work, 'id' | 'task'>, hours: number, over: Partial<typeof schema.timeEntries.$inferInsert> = {}) => db().insert(schema.timeEntries).values({
  id: ulid(), taskId: p.task, projectId: p.id, userId: idOf('member'), startedAt: daysAgo(40), durationSeconds: Math.round(hours * 3600), hourlyRate: '80', rateCurrency: 'USD', ...over,
});
const expense = (p: Pick<Work, 'id'>, amount: number, currency: string, date = '2026-11-10') =>
  db().insert(schema.expenses).values({ id: ulid(), projectId: p.id, amount: String(amount), currency, date });
const budget = (p: Pick<Work, 'id'>, over: Partial<typeof schema.projectBudgets.$inferInsert>) => db().insert(schema.projectBudgets).values({ projectId: p.id, ...over });
const stored = async (p: Pick<Work, 'id'>) => (await db().select().from(schema.projectBudgets).where(eq(schema.projectBudgets.projectId, p.id)))[0];

const ok = async (res: Response | Promise<Response>): Promise<any> => {
  const r = await res;
  const body = await json(r);
  expect(r.status, JSON.stringify(body)).toBeLessThan(300);
  return body;
};
const read = (role: string, p: Pick<Work, 'id'>): Promise<ProjectBudgetView> => ok(as(role).get(`/projects/${p.id}/budget`));
const put = (role: string, p: Pick<Work, 'id'>, body: unknown) => as(role).put(`/projects/${p.id}/budget`, body);

/** AE2: 76 of 100 hours, 40 estimated hours left, and 8 000 USD beside them. */
async function ae2(over: Partial<typeof schema.projects.$inferInsert> = {}, members: Parameters<typeof project>[1] = {}): Promise<Work> {
  const p = await project(over, members);
  await log(p, 70);
  await log(p, 6, { startedAt: daysAgo(2) });
  await task(p, { estimate: '30' });
  await task(p, { estimate: '10' });
  await budget(p, { amount: '8000', currency: 'USD', hours: '100' });
  return p;
}

/* ─────────────────────────── What is used ─────────────────────────── */

describe('the numbers', () => {
  it('AE2: 76% used, about 116 of 100 hours', async () => {
    const view = await read('manager', await ae2());
    expect(view.hours).toMatchObject({ budget: 100, used: 76, share: 0.76, forecast: 116, basis: 'estimates', hoursAhead: 40, state: 'forecast_over', notBillable: 0 });
    expect(view.money).toMatchObject({ budget: 8000, currency: 'USD', used: 6080, share: 0.76, forecast: 9280, ratePerHour: 80, state: 'forecast_over' });
    expect(view.outlook).toEqual({ openTasks: 2, estimatedTasks: 2, hoursLeft: 40, hoursPerWeek: null });
  });

  it('AE3: what the budget does not count is named, by currency, and in no total', async () => {
    const p = await project();
    await log(p, 10);
    await log(p, 5, { hourlyRate: '100' });
    await log(p, 4, { hourlyRate: '50', rateCurrency: 'EUR' });
    await log(p, 3, { hourlyRate: '0', rateCurrency: null });
    await log(p, 2, { hourlyRate: '0', rateCurrency: 'USD' });
    await log(p, 7, { billable: false });
    await expense(p, 200, 'EUR');
    await expense(p, 120.5, 'USD');
    await budget(p, { amount: '5000', currency: 'USD' });
    const { money, hours } = await read('owner', p);
    expect(money).toMatchObject({
      used: 1420.5, work: 1300, expenses: 120.5, unratedHours: 3, otherCurrencies: [{ currency: 'EUR', amount: 400 }],
      rates: [{ rate: 80, hours: 10, amount: 800 }, { rate: 100, hours: 5, amount: 500 }, { rate: 0, hours: 2, amount: 0 }],
    });
    expect(hours).toMatchObject({ budget: null, used: 24, notBillable: 7, share: null });
  });

  it('a deleted expense and other projects count nowhere', async () => {
    const [p, other] = [await project(), await project()];
    await log(other, 9);
    await expense(other, 50, 'USD');
    await expense(p, 50, 'USD');
    await db().update(schema.expenses).set({ deletedAt: new Date() }).where(eq(schema.expenses.projectId, p.id));
    await budget(p, { amount: '100', currency: 'USD' });
    expect((await read('owner', p)).money).toMatchObject({ used: 0, forecast: 0, state: 'ok' });
  });

  it('a monthly budget counts the days an invoice would, and goes by pace to its end', async () => {
    const p = await project();
    await task(p, { estimate: '500' });
    await log(p, 5, { startedAt: new Date('2026-11-30T22:30:00Z') });
    await log(p, 6, { startedAt: new Date('2026-12-01T00:00:00Z') });
    await log(p, 65, { startedAt: new Date('2026-12-10T10:00:00Z') });
    await expense(p, 300, 'USD', '2026-12-02');
    await expense(p, 900, 'USD', '2026-11-28');
    await budget(p, { amount: '6500', currency: 'USD', hours: '90', period: 'month' });
    const { hours, money } = await read('owner', p);
    // 76 hours in the 17 working days from 30 November (the first) to 23 December; 6 more until the 31st.
    expect(hours).toMatchObject({ month: '2026-12', used: 71, basis: 'pace', hoursAhead: 25.33, forecast: 96.33, state: 'forecast_over' });
    expect(money).toMatchObject({ used: 5980, expenses: 300, forecast: 8006.67 });
  });

  it('a day is the same day in any time zone, and hours dated ahead are not this month\'s yet', async () => {
    const p = await project();
    // Typed for 1 December: its midnight in UTC, when it is still November in New York.
    await log(p, 6, { startedAt: new Date('2026-12-01T00:00:00Z') });
    await log(p, 40, { startedAt: new Date('2026-12-10T00:00:00Z') });
    await budget(p, { hours: '100', amount: '9000', currency: 'USD', period: 'month' });
    const before = await read('owner', p);
    expect(before.hours).toMatchObject({ used: 46, basis: 'pace' });
    await log(p, 50, { startedAt: new Date('2026-12-28T00:00:00Z') });
    await log(p, 50, { startedAt: new Date('2027-01-04T00:00:00Z') });
    expect(await read('owner', p)).toEqual(before);

    const inZone = async (timezone: string, now: string) => {
      await db().update(schema.workspaceSettings).set({ timezone });
      vi.setSystemTime(new Date(now));
      const [b] = await loadBudgets(db() as any, new Date(), [p.id]);
      return [b!.hours.month, b!.hours.used];
    };
    expect(await inZone('America/New_York', '2026-12-24T10:00:00Z')).toEqual(['2026-12', 46]);
    // Friday morning in Auckland, Thursday evening in UTC: what is typed for Friday counts.
    await log(p, 3, { startedAt: new Date('2026-12-25T00:00:00Z') });
    expect(await inZone('Pacific/Auckland', '2026-12-24T20:00:00Z')).toEqual(['2026-12', 49]);
    // The last evening of the year in New York: a timer started now is on January's invoice.
    await log(p, 2, { startedAt: new Date('2027-01-01T01:00:00Z') });
    expect(await inZone('America/New_York', '2027-01-01T02:00:00Z')).toEqual(['2027-01', 2]);
  });

  it('a deleted subtask leaves its hours on the parent\'s estimate', async () => {
    const p = await project();
    const parent = await task(p, { estimate: '20' });
    const sub = await task(p, { parentId: parent, estimate: '15' });
    await log({ ...p, task: sub }, 8);
    await budget(p, { hours: '100' });
    expect((await read('owner', p)).outlook).toMatchObject({ openTasks: 1, hoursLeft: 12 });
    await db().update(schema.tasks).set({ deletedAt: new Date() }).where(eq(schema.tasks.id, sub));
    const view = await read('owner', p);
    expect(view.outlook).toMatchObject({ openTasks: 1, estimatedTasks: 1, hoursLeft: 12 });
    expect(view.hours).toMatchObject({ used: 8, forecast: 20 });
    // Nothing is ahead on a deleted one itself.
    await db().update(schema.tasks).set({ statusId: p.done }).where(eq(schema.tasks.id, parent));
    expect((await read('owner', p)).outlook).toMatchObject({ openTasks: 0, hoursLeft: 0 });
  });

  it('money for a month names what is beside it in that month', async () => {
    const [p, none] = [await project(), await project()];
    for (const q of [p, none]) {
      for (const [hours, startedAt] of [[7, daysAgo(40)], [2, daysAgo(3)]] as const) {
        await log(q, hours, { startedAt, billable: false });
        await log(q, hours + 1, { startedAt, hourlyRate: '0', rateCurrency: null });
      }
    }
    await budget(p, { amount: '3000', currency: 'USD', period: 'month' });
    expect((await read('owner', p)).money).toMatchObject({ notBillable: 2, unratedHours: 3 });
    // Who may not see money reads the hours of a project with no budget: a month's would tell.
    expect({ ...await read('member', p), projectId: '' }).toEqual({ ...await read('member', none), projectId: '' });
  });

  it('hours billed in another currency so far do not make the next ones free, hours agreed at 0 are', async () => {
    const p = await project();
    await task(p, { estimate: '10' });
    await log(p, 20, { hourlyRate: '50', rateCurrency: 'EUR' });
    await budget(p, { amount: '1000', currency: 'USD' });
    expect((await read('owner', p)).money).toMatchObject({ used: 0, forecast: null, missing: ['no_rate'] });
    await db().insert(schema.projectRates).values({ id: ulid(), projectId: p.id, hourlyRate: '60', currency: 'USD' });
    expect((await read('owner', p)).money).toMatchObject({ forecast: 600, ratePerHour: 60 });
    await log(p, 5, { hourlyRate: '0', rateCurrency: 'USD' });
    expect((await read('owner', p)).money).toMatchObject({ forecast: 0, ratePerHour: 0 });
    await log(p, 5);
    expect((await read('owner', p)).money).toMatchObject({ used: 400, forecast: 800, ratePerHour: 40 });
  });

  it('takes the project\'s rate when no work has one yet, and says so when there is none', async () => {
    const p = await project();
    await task(p, { estimate: '10' });
    await budget(p, { amount: '500', currency: 'USD' });
    expect((await read('owner', p)).money).toMatchObject({ forecast: null, missing: ['no_rate'] });
    await db().insert(schema.projectRates).values({ id: ulid(), projectId: p.id, hourlyRate: '60', currency: 'EUR' });
    expect((await read('owner', p)).money).toMatchObject({ missing: ['no_rate'] });
    await db().update(schema.projectRates).set({ currency: 'USD' }).where(eq(schema.projectRates.projectId, p.id));
    expect((await read('owner', p)).money).toMatchObject({ forecast: 600, ratePerHour: 60, state: 'forecast_over' });
  });

  it('points say nothing of hours: it goes by pace, or says what is missing', async () => {
    const p = await project({ settings: { estimateUnit: 'points' }, targetDate: '2027-01-29' });
    await task(p, { estimate: '13' });
    await budget(p, { hours: '100' });
    const { hours, outlook } = await read('owner', p);
    expect(hours).toMatchObject({ forecast: null, missing: ['too_little_work'] });
    expect(outlook).toMatchObject({ openTasks: 1, estimatedTasks: 0, hoursLeft: 0 });
    await log(p, 40, { startedAt: daysAgo(20) });
    expect((await read('owner', p)).hours.basis).toBe('pace');
  });

  it('costs and margin are for finance.read_costs, and a margin needs one currency', async () => {
    const p = await project();
    await log(p, 10, { costRate: '30', costCurrency: 'USD' });
    await budget(p, { amount: '1000', currency: 'USD' });
    expect(await read('owner', p)).toMatchObject({ costs: [{ currency: 'USD', amount: 300 }], margin: { amount: 500, percent: 62.5, currency: 'USD' } });
    const manager = JSON.stringify(await read('manager', p));
    expect(manager).toContain('"money"');
    expect(manager).not.toMatch(/cost|margin|300|500/i);
    await log(p, 1, { costRate: '900', costCurrency: 'UAH' });
    expect(await read('owner', p)).toMatchObject({ costs: [{ currency: 'UAH', amount: 900 }, { currency: 'USD', amount: 300 }], margin: null });
  });
});

/* ─────────────────────────── Who learns of the money ─────────────────────────── */

/** Anything that would tell of money. */
/** All it says, without the ids: a random one may hold any of the figures. */
const wordsOf = (value: unknown): string => JSON.stringify(value).replace(/\b[0-9A-HJKMNP-TV-Z]{26}\b/g, '');
const MONEY = /money|amount|currenc|USD|EUR|8000|8 000|9280|rate|cost|margin/i;

describe('without finance.read (R13)', () => {
  it('AE2: the hours, and no sign of the money', async () => {
    const p = await ae2();
    const view = await read('member', p);
    expect(view.hours).toMatchObject({ budget: 100, used: 76, forecast: 116 });
    expect(wordsOf(view)).not.toMatch(MONEY);
  });

  it('a budget in money only reads exactly as no budget at all', async () => {
    const [none, moneyOnly, monthly] = [await project(), await project(), await project()];
    for (const p of [none, moneyOnly, monthly]) await log(p, 76);
    await budget(moneyOnly, { amount: '100', currency: 'USD' });
    await budget(monthly, { amount: '100', currency: 'USD', period: 'month' });
    const [a, b, c] = [await read('member', none), await read('member', moneyOnly), await read('member', monthly)];
    expect(a).toMatchObject({ rev: null, hours: { budget: null, used: 76, state: 'ok', missing: [] } });
    expect({ ...b, projectId: '' }).toEqual({ ...a, projectId: '' });
    expect({ ...c, projectId: '' }).toEqual({ ...a, projectId: '' });
  });

  it('a private project is not found; a viewer reads and does not set', async () => {
    const p = await ae2({ visibility: 'private' }, { member: 'member' });
    expect((await as('sales').get(`/projects/${p.id}/budget`)).status).toBe(404);
    expect((await put('sales', p, { hours: 1 })).status).toBe(404);
    expect((await as('sales').del(`/projects/${p.id}/budget`)).status).toBe(404);
    expect((await read('member', p)).hours.used).toBe(76);
    expect((await put('member', p, { hours: 1 })).status).toBe(403);
    expect((await as('member').del(`/projects/${p.id}/budget`)).status).toBe(403);
    expect((await as('owner').get('/projects/nope/budget')).status).toBe(404);
  });

  // A guest used to read the hours. The guest is often the client, and how much of the budget is used is the agency's own
  // business: no part of it is theirs, whatever their role in the project. The estimates stay, they work by them.
  it('a guest gets no budget at all, and still the estimates of the tasks', async () => {
    for (const role of ['viewer', 'admin'] as const) {
      const p = await ae2({}, { guest: role });
      const answers = [await as('guest').get(`/projects/${p.id}/budget`), await put('guest', p, { hours: 1 }), await as('guest').del(`/projects/${p.id}/budget`)];
      for (const r of answers) expect([r.status, (await json(r)).error.message]).toEqual([404, 'Not found']);
      expect(await stored(p)).toMatchObject({ hours: '100.00' });
      expect(JSON.stringify(await ok(as('guest').get(`/projects/${p.id}`)))).not.toMatch(/budget/i);
      const tasks = (await ok(as('guest').get(`/tasks?projectId=${p.id}`))).data;
      expect(tasks.map((x: any) => Number(x.estimate)).sort()).toEqual([0, 10, 30]);
    }
  });

  it('a guest whose role lets them see money reads no history of it either', async () => {
    const p = await ae2({}, { guest: 'viewer' });
    await ok(put('owner', p, { amount: 7000, currency: 'EUR' }));
    const [guest] = await db().select({ roleId: schema.users.roleId }).from(schema.users).where(eq(schema.users.id, idOf('guest')));
    await db().insert(schema.rolePermissions).values({ roleId: guest!.roleId!, permission: 'finance.read' });
    expect(await (await as('guest').get(`/audit/entity/project_budget/${p.id}`)).text()).not.toContain('7000');
    expect(await (await as('owner').get(`/audit/entity/project_budget/${p.id}`)).text()).toContain('7000');
  });

  it('who set the hours and is a guest by now does not read them in their own activity', async () => {
    const p = await project({}, { member: 'admin' });
    await ok(put('member', p, { hours: 100 }));
    const feed = async () => JSON.stringify((await ok(as('member').get('/dashboard'))).recentActivity);
    expect(await feed()).toContain('budgetHours');
    const [guest] = await db().select({ roleId: schema.users.roleId }).from(schema.users).where(eq(schema.users.id, idOf('guest')));
    await db().update(schema.users).set({ roleId: guest!.roleId }).where(eq(schema.users.id, idOf('member')));
    expect(await feed()).not.toMatch(/budget/i);
  });
});

describe('a project admin without finance.read', () => {
  let p: Work;
  /** Runs the project, sees no money. */
  const lead = 'member';
  beforeEach(async () => { p = await project({ visibility: 'private' }, { member: 'admin', manager: 'admin', owner: 'admin' }); });

  it('sets the hours beside money that is there, and neither drops it nor hears of it', async () => {
    await ok(put('owner', p, { amount: 8000, currency: 'USD', period: 'month' }));
    const answer = await ok(put(lead, p, { hours: 100, period: 'total', rev: null }));
    expect(answer.hours).toMatchObject({ budget: 100, period: 'total' });
    expect(wordsOf(answer)).not.toMatch(MONEY);
    // Each part keeps its own period: a change of the hours' never turns 8 000 a month into 8 000 in all.
    expect(await read('owner', p)).toMatchObject({ hours: { budget: 100, period: 'total' }, money: { budget: 8000, period: 'month' } });

    const again = await ok(put(lead, p, { period: 'month', rev: answer.rev }));
    expect(again.hours).toMatchObject({ budget: 100, period: 'month' });
    expect(await stored(p)).toMatchObject({ amount: '8000.00', period: 'month', hours: '100.00', hoursPeriod: null });

    // Money that changed meanwhile is no conflict to them: a conflict would say that something did.
    await ok(put('owner', p, { amount: 9000 }));
    await ok(put(lead, p, { hours: 120, rev: again.rev }));
    await ok(as(lead).del(`/projects/${p.id}/budget`));
    expect(await read('owner', p)).toMatchObject({ hours: { budget: null }, money: { budget: 9000, currency: 'USD', period: 'month' } });
    expect((await read(lead, p)).rev).toBeNull();
  });

  it('is refused any word on money, there or not, in the same way', async () => {
    const refusal = async (body: unknown) => { const r = await put(lead, p, body); return [r.status, (await json(r)).error.message]; };
    const before = [await refusal({ amount: null }), await refusal({ amount: 5, currency: 'USD' })];
    await ok(put('owner', p, { amount: 8000, currency: 'USD' }));
    expect([await refusal({ amount: null }), await refusal({ amount: 5, currency: 'USD' })]).toEqual(before);
    expect(before[0]).toEqual([403, 'Missing permission finance.read']);
    expect(Number((await stored(p))!.amount)).toBe(8000);
  });

  it('nothing of it is in the activity they can read, a project page\'s or their own feed', async () => {
    await ok(put('owner', p, { amount: 8000, currency: 'USD', hours: 100 }));
    await ok(put('owner', p, { amount: 9500 }));
    await ok(put('owner', p, { amount: null }));
    const entries = async (who: ReturnType<typeof reqAs>): Promise<any[]> => (await ok(who.get(`/audit/entity/project/${p.id}`))).data;
    const lines = await entries(as(lead));
    expect(lines.map((e) => [e.action, e.diff])).toEqual([['budget_set', { budgetHours: { from: null, to: { hours: 100, period: 'total' } } }]]);
    expect(JSON.stringify(await ok(as(lead).get('/dashboard')))).not.toMatch(/project_budget|budgetMoney|9500/);
    expect((await as(lead).get(`/audit/entity/project_budget/${p.id}`)).status).toBe(403);

    const full = await entries(as('owner'));
    expect(full.map((e) => e.action).sort()).toEqual(['budget_removed', 'budget_set', 'budget_set', 'budget_set']);
    expect(JSON.stringify(full)).toContain('9500');
    // Whoever audits everything and may not see money does not see this either.
    const auditor = await userWith(['audit.read', 'projects.read']);
    for (const path of ['/audit', `/audit/entity/project/${p.id}`, `/audit/entity/project_budget/${p.id}`]) {
      expect(JSON.stringify(await ok(auditor.get(path))), path).not.toMatch(/project_budget|budgetMoney|9500/);
    }
  });
});

/* ─────────────────────────── Setting it ─────────────────────────── */

describe('setting it', () => {
  it('leaves what is not named, and null removes a part; the last part takes the budget with it', async () => {
    const p = await project();
    await ok(put('manager', p, { amount: 5000, currency: 'EUR', hours: 40, period: 'month' }));
    expect(await ok(put('manager', p, { hours: 50 }))).toMatchObject({ hours: { budget: 50, period: 'month' }, money: { budget: 5000, currency: 'EUR', period: 'month' } });
    // The period of the hours alone.
    expect(await ok(put('manager', p, { hours: 50, period: 'total' }))).toMatchObject({ hours: { period: 'total' }, money: { period: 'month' } });
    expect(await ok(put('manager', p, { period: 'total' }))).toMatchObject({ hours: { period: 'total' }, money: { period: 'total' } });
    expect(await ok(put('manager', p, { amount: null }))).toMatchObject({ hours: { budget: 50 }, money: null });
    expect(await ok(put('manager', p, { hours: null }))).toMatchObject({ rev: null, hours: { budget: null }, money: null });
    expect(await stored(p)).toBeUndefined();
    expect(await ok(as('manager').del(`/projects/${p.id}/budget`))).toEqual({ ok: true });
  });

  it('is not written over somebody else\'s change', async () => {
    const p = await project();
    const { rev } = await ok(put('manager', p, { hours: 40, rev: null }));
    expect((await put('owner', p, { hours: 60, rev: null })).status).toBe(409);
    await ok(put('owner', p, { hours: 60, rev }));
    const late = await put('manager', p, { hours: 45, rev });
    expect(late.status).toBe(409);
    expect((await as('manager').del(`/projects/${p.id}/budget?rev=${rev}`)).status).toBe(409);
    // Two first budgets at once: one of them is told.
    const q = await project();
    const both = await Promise.all([put('manager', q, { hours: 1, rev: null }), put('owner', q, { hours: 2, rev: null })]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
  });

  it('refuses half an amount and nonsense', async () => {
    const p = await project();
    for (const body of [{}, { amount: 5 }, { currency: 'USD' }, { hours: 0 }, { hours: -4 }, { amount: 5, currency: 'usd' }, { hours: 5, period: 'week' }]) {
      expect((await put('manager', p, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(await stored(p)).toBeUndefined();
  });

  it('saving the same again leaves no trace', async () => {
    const p = await project();
    await ok(put('manager', p, { hours: 40 }));
    await ok(put('manager', p, { hours: 40 }));
    expect(await db().select().from(schema.activityLog).where(and(eq(schema.activityLog.entityId, p.id), eq(schema.activityLog.action, 'budget_set')))).toHaveLength(1);
  });
});

/* ─────────────────────────── The suggestion ─────────────────────────── */

/** Ukrainian groups digits with a space that does not break. */
const said = (s: SuggestionView) => [s.title, ...s.reasons.map((r) => r.text)].map((x) => x.replace(/\s/g, ' '));

describe('budget_running_out', () => {
  it('AE2: the lead reads both parts and what the forecast rests on, and raises it', async () => {
    const p = await ae2();
    const card = await cardOf('manager');
    expect(said(card)).toEqual([
      'The budget will not be enough: Acme website',
      '6,080 of 8,000 USD used, about 9,280 USD at the end',
      '76 of 100 h used, about 116 h at the end',
      'By the estimates: 40 h left on 2 open tasks',
    ]);
    expect(card.actions.map((a) => [a.id, a.href])).toEqual([['open_budget', `/projects/${p.id}?budget=details`], ['raise', null]]);
    expect(card.actions[1]).toMatchObject({ tool: 'set_project_budget', editFirst: true, needsApproval: false, fields: [{ key: 'amount', value: '9300' }, { key: 'hours', value: '120' }] });
    await speak('manager', 'uk');
    expect(said((await listOf('manager'))[0]!)).toEqual([
      'Бюджету не вистачить: Acme website',
      'Використано 6 080 з 8 000 USD, наприкінці буде близько 9 280 USD',
      'Використано 76 з 100 год, наприкінці буде близько 116 год',
      'За оцінками: лишилося 40 год у 2 відкритих задачах',
    ]);
    await speak('manager', 'en');

    const done = await accept('manager', (await listOf('manager'))[0]!, { action: 'raise', edits: { amount: '10 000', hours: '125,5' } });
    expect(done).toMatchObject({ status: 'accepted', outcome: { state: 'done', text: 'The budget is now 10,000 USD, 125.5 h.', href: `/projects/${p.id}?budget=details` } });
    expect(await stored(p)).toMatchObject({ amount: '10000.00', currency: 'USD', hours: '125.50' });
    await pass(inDays(1));
    expect(await listOf('manager', inDays(1))).toEqual([]);
  });

  it('raised by change orders, it takes the whole new budget and keeps what they add beside what was set', async () => {
    const p = await ae2();
    const companyId = ulid();
    await db().insert(schema.companies).values({ id: companyId, name: 'Client' });
    await db().update(schema.projects).set({ companyId }).where(eq(schema.projects.id, p.id));
    await db().insert(schema.quotes).values({
      id: ulid(), kind: 'change_order', companyId, projectId: p.id, number: `CO-${p.id}`, status: 'accepted', currency: 'USD', total: '600', hours: '10', issueDate: '2026-12-01', acceptedAt: daysAgo(2), publicToken: ulid(),
    });
    const card = await cardOf('manager');
    expect(said(card)).toContain('6,080 of 8,600 USD used, about 9,280 USD at the end');
    const done = await accept('manager', card, { action: 'raise', edits: { amount: '10000', hours: '125' } });
    expect(done.outcome).toMatchObject({ text: 'The budget is now 10,000 USD, 125 h.' });
    expect(await stored(p)).toMatchObject({ amount: '9400.00', hours: '115.00' });
  });

  it('a number nobody can read changes nothing', async () => {
    const p = await ae2();
    const before = await stored(p);
    const card = await cardOf('manager');
    await expect(accept('manager', card, { action: 'raise', edits: { amount: '9000', hours: '' } })).rejects.toThrow();
    await accept('manager', card, { action: 'raise', edits: { amount: 'ten', hours: '125' } });
    expect(await stored(p)).toMatchObject({ amount: before!.amount, hours: before!.hours, version: before!.version });
  });

  it('a card read before somebody changed the budget does not write over it', async () => {
    const p = await ae2();
    const card = await cardOf('manager');
    // Still not enough, and raising it comes to the same 9 300 and 120.
    await ok(put('owner', p, { amount: 9100 }));
    await expect(accept('manager', card, { action: 'raise' })).rejects.toThrow('has changed since you read it');
    expect(await stored(p)).toMatchObject({ amount: '9100.00', hours: '100.00' });
    // A budget set between the read and the save is told by its rev.
    expect(budgetRunningOut.describe((await found(budgetRunningOut))[0]!.facts, { locale: 'en', timezone: 'UTC', today: '2026-12-24' }).actions
      .flatMap((a) => ('args' in a ? [a.args({ amount: '9300', hours: '120' })] : []))).toEqual([
      { project: p.id, amount: 9300, currency: 'USD', hours: 120, rev: (await read('manager', p)).rev },
    ]);
  });

  it('what grew comes back to who has seen, put off or half filled in the card before', async () => {
    const p = await project();
    await budget(p, { hours: '100' });
    await log(p, 80, { startedAt: daysAgo(3) });
    const manager = await actorOf('manager');
    const high = await cardOf('manager');
    await markSeen(manager, [high.id], THU);
    await snoozeSuggestion(manager, high.id, 'next_week', THU);

    const open = await task(p, { estimate: '30' });
    const over = await cardOf('manager');
    expect(over).toMatchObject({ title: 'The budget will not be enough: Acme website', status: 'open' });
    expect(over.id).not.toBe(high.id);
    await editSuggestion(manager, over.id, { action: 'raise', edits: { hours: '111' } }, THU);

    await log({ ...p, task: open }, 25, { startedAt: daysAgo(1) });
    const gone = await cardOf('manager');
    expect(gone).toMatchObject({ title: 'Budget used up: Acme website', status: 'open' });
    expect(gone.actions[1]!.fields[0]!.value).not.toBe('111');
    expect((await db().select().from(schema.suggestions)).map((s) => s.status).sort()).toEqual(['open', 'resolved', 'resolved']);
  });

  it('a new month is new to who put the last one off', async () => {
    const p = await project();
    await budget(p, { hours: '20', period: 'month' });
    await log(p, 25, { startedAt: daysAgo(3) });
    const december = await cardOf('manager');
    await snoozeSuggestion(await actorOf('manager'), december.id, 'next_week', THU);
    await log(p, 21, { startedAt: new Date('2027-01-12T00:00:00Z') });
    const later = new Date('2027-01-13T10:00:00Z');
    const january = await cardOf('manager', later);
    expect(january).toMatchObject({ status: 'open' });
    expect(january.id).not.toBe(december.id);
  });

  it('a lead who may not see money gets the hours and no sign of it', async () => {
    await ae2({ leadId: idOf('member') });
    const card = await cardOf('member');
    expect(said(card)).toEqual(['The budget will not be enough: Acme website', '76 of 100 h used, about 116 h at the end', 'By the estimates: 40 h left on 2 open tasks']);
    expect(wordsOf(card)).not.toMatch(MONEY);
    // The facts that stand behind it are as silent as the words.
    const [match, ...more] = await found(budgetRunningOut);
    expect(more).toEqual([]);
    expect(match).toMatchObject({ people: [idOf('member')], permissions: [] });
    expect(wordsOf([match!.facts, match!.fingerprint])).not.toMatch(/USD|8000|9280|6080/);
  });

  it('when it is the money that is worse, somebody who may see it hears as well', async () => {
    const company = ulid();
    await db().insert(schema.companies).values({ id: company, name: 'Acme', ownerId: idOf('finance' as Role), portalToken: ulid() } as any);
    const p = await project({ leadId: idOf('member'), companyId: company });
    await log(p, 40, { startedAt: daysAgo(3) });
    await budget(p, { amount: '3000', currency: 'USD', hours: '50' });
    await pass();
    expect(said((await listOf('member'))[0]!)[0]).toBe('80% of the budget used: Acme website');
    expect(said((await listOf('finance' as Role))[0]!).slice(0, 2)).toEqual(['Budget used up: Acme website', '3,200 of 3,000 USD used']);
    // Money only: the lead hears nothing at all.
    await db().update(schema.projectBudgets).set({ hours: null }).where(eq(schema.projectBudgets.projectId, p.id));
    expect((await found(budgetRunningOut)).map((m) => m.people)).toEqual([[idOf('finance' as Role)]]);
    await pass();
    expect(await listOf('member')).toEqual([]);
  });

  it('says each level once, only the highest, and starts over when the budget is raised', async () => {
    const p = await project();
    await log(p, 74, { startedAt: daysAgo(3) });
    await budget(p, { hours: '100' });
    const titles = async (now = THU) => { await pass(now); return (await listOf('manager', now)).map((s) => s.title); };
    expect(await titles()).toEqual([]);
    await log(p, 2, { startedAt: daysAgo(1) });
    expect(await titles()).toEqual(['76% of the budget used: Acme website']);
    expect((await listOf('manager'))[0]!.actions.map((a) => a.id)).toEqual(['open_budget']);
    await dismiss('manager', (await listOf('manager'))[0]!.id);
    await log(p, 4, { startedAt: daysAgo(1) });
    expect(await titles()).toEqual([]);

    const open = await task(p, { estimate: '30' });
    expect(await titles()).toEqual(['The budget will not be enough: Acme website']);
    await dismiss('manager', (await listOf('manager'))[0]!.id);
    await log({ ...p, task: open }, 25, { startedAt: daysAgo(1) });
    expect(await titles()).toEqual(['Budget used up: Acme website']);
    await dismiss('manager', (await listOf('manager'))[0]!.id);
    await log(p, 10, { startedAt: daysAgo(1) });
    expect(await titles()).toEqual([]);

    await ok(put('manager', p, { hours: 150 }));
    expect(await titles()).toEqual(['77% of the budget used: Acme website']);
  });

  it('a monthly budget is new each month', async () => {
    const p = await project();
    await budget(p, { hours: '20', period: 'month' });
    await log(p, 25, { startedAt: daysAgo(3) });
    const card = await cardOf('manager');
    expect(said(card).slice(0, 2)).toEqual(['Budget used up: Acme website', '25 of 20 h used in December']);
    await dismiss('manager', card.id);
    await log(p, 21, { startedAt: new Date('2027-01-12T10:00:00Z') });
    const later = new Date('2027-01-13T10:00:00Z');
    await pass(later);
    expect((await listOf('manager', later)).map((s) => s.reasons[0]!.text)).toEqual(['21 of 20 h used in January']);
  });

  it('says the day it runs out, and names hours without a rate with the way to the rates', async () => {
    const p = await project({ targetDate: '2027-02-26' });
    await task(p);
    await log(p, 76, { startedAt: daysAgo(20) });
    await log(p, 4, { startedAt: daysAgo(20), hourlyRate: '0', rateCurrency: null });
    await budget(p, { amount: '8000', currency: 'USD' });
    const card = await cardOf('manager');
    // 80 hours in the 14 working days since the first: 24 hours of money are left, a little over four days of it.
    expect(card.reasons.map((r) => r.text)).toEqual([
      expect.stringMatching(/^6,080 of 8,000 USD used, about [\d,.]+ USD at the end\. Runs out about 30 December, 8 weeks before the end$/),
      'At the pace of the last four weeks: 29 h a week, until 26 February',
      'Not counted: 4 h without a rate',
    ]);
    expect(card.reasons[2]!.href).toBe(`/projects/${p.id}?section=settings`);
  });

  it('is silent for projects that are not running and for work long over', async () => {
    const paused = await project({ status: 'paused' });
    const old = await project();
    const asleep = ulid();
    await db().insert(schema.companies).values({ id: asleep, name: 'Asleep', status: 'paused', portalToken: ulid() } as any);
    const theirs = await project({ companyId: asleep });
    for (const p of [paused, theirs]) await log(p, 30, { startedAt: daysAgo(3) });
    await log(old, 30, { startedAt: daysAgo(30) });
    for (const p of [paused, old, theirs]) await budget(p, { hours: '20' });
    expect(await found(budgetRunningOut)).toEqual([]);
    // An expense of last week is work under way.
    await expense(old, 10, 'USD', '2026-12-17');
    expect((await found(budgetRunningOut)).map((m) => m.subjectId)).toEqual([old.id]);
  });

  it('goes to nobody who cannot open the project, and offers raising only to its admin', async () => {
    const p = await ae2({ visibility: 'private', leadId: idOf('sales') }, { finance: 'viewer' } as any);
    const [m] = await found(budgetRunningOut);
    expect(m).toMatchObject({ people: [idOf('finance' as Role)], projectId: p.id, facts: { canRaise: false } });
    await pass();
    expect((await listOf('finance' as Role))[0]!.actions.map((a) => a.id)).toEqual(['open_budget']);
  });

  it('is not a guest\'s, even one who leads the project: the next person gets it', async () => {
    await ae2({ leadId: idOf('guest') }, { guest: 'admin' });
    const [m, ...more] = await found(budgetRunningOut);
    expect(more).toEqual([]);
    expect(m!.people).toHaveLength(1);
    expect(m!.people).not.toContain(idOf('guest'));
    await pass();
    expect(await listOf('guest')).toEqual([]);
  });

  it('stands in the scale: gone above a waiting client, going below one, three quarters far below', () => {
    expect([1, 1.25, 2].map(SCORE.budgetUsedUp)).toEqual([90, 95, 100]);
    expect([1.01, 1.16, 1.49].map(SCORE.budgetForecastOver)).toEqual([70, 73, 79]);
    expect(SCORE.budgetForecastOver(1.6)).toBeGreaterThan(SCORE.unanswered('deal', 2));
    expect(SCORE.budgetForecastOver(1.4)).toBeLessThan(SCORE.dealWonNoProject);
    expect(SCORE.budgetHigh(false)).toBeLessThan(SCORE.contentDraft);
    expect(SCORE.budgetHigh(true)).toBeLessThan(SCORE.leadStalled(0));
  });
});

/* ─────────────────────────── MCP ─────────────────────────── */

async function mcpAs(role: string) {
  const api = new OrdiClient({ baseUrl: 'http://test', token: 't' });
  const call = (method: 'get' | 'put' | 'del') => async (path: string, body?: unknown): Promise<any> => {
    const r = await (as(role) as any)[method](path, body);
    const data = await json(r);
    if (r.status >= 400) throw new OrdiApiError(r.status, data.error.code, data.error.message, data.error.details);
    return data;
  };
  api.get = call('get'); api.put = call('put'); api.del = call('del');
  const client = new Client({ name: 'test', version: '0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await buildServer(api).connect(b);
  await client.connect(a);
  return async (name: string, args: Record<string, unknown>) => {
    const text = ((await client.callTool({ name, arguments: args })).content as any)[0].text as string;
    try { return JSON.parse(text); } catch { return text; }
  };
}

describe('over MCP (R14)', () => {
  it('sets, reads and removes with the permissions of the person', async () => {
    const p = await ae2({ key: 'WEB' });
    const [manager, member] = [await mcpAs('manager'), await mcpAs('sales')];
    expect(await manager('set_project_budget', { project: 'WEB', amount: 9500 })).toMatchObject({ url: `/projects/${p.id}?budget=details`, money: { budget: 9500, currency: 'USD' }, hours: { budget: 100 } });
    const { rev } = await manager('get_project_budget', { project: p.id });
    expect(await manager('set_project_budget', { project: 'WEB', hours: 1, rev: 'old' })).toContain('changed by someone else');
    expect(await member('set_project_budget', { project: 'WEB', hours: 5 })).toContain('admin rights');
    expect(await manager('remove_project_budget', { project: 'WEB', rev })).toEqual({ ok: true });
    expect(await stored(p)).toBeUndefined();
  });

  it('does not take the whole budget away by setting it to nothing', async () => {
    const p = await ae2({ key: 'WEB' }, { member: 'admin' });
    const [manager, member] = [await mcpAs('manager'), await mcpAs('member')];
    expect(await manager('set_project_budget', { project: 'WEB', amount: null, hours: null })).toContain('remove_project_budget');
    // Hours are all that somebody without finance.read sees of it: the same words whether there is money or not.
    expect(await member('set_project_budget', { project: 'WEB', hours: null })).toContain('remove_project_budget');
    expect(await stored(p)).toMatchObject({ amount: '8000.00', hours: '100.00' });
    // One of two parts, or one for the other, is a change like any.
    expect(await manager('set_project_budget', { project: 'WEB', amount: null })).toMatchObject({ money: null, hours: { budget: 100 } });
    expect(await manager('set_project_budget', { project: 'WEB', hours: null })).toContain('remove_project_budget');
    expect(await manager('set_project_budget', { project: 'WEB', hours: null, amount: 500, currency: 'USD' })).toMatchObject({ money: { budget: 500 }, hours: { budget: null } });
    expect(await manager('remove_project_budget', { project: 'WEB' })).toEqual({ ok: true });
  });

  it('without finance.read the answer has no money in it', async () => {
    await ae2({ key: 'WEB' });
    const view = await (await mcpAs('member'))('get_project_budget', { project: 'WEB' });
    expect(view.hours.budget).toBe(100);
    expect(wordsOf(view)).not.toMatch(MONEY);
  });

  it('a guest is told there is none, to read, set or remove', async () => {
    const p = await ae2({ key: 'WEB' }, { guest: 'admin' });
    const guest = await mcpAs('guest');
    for (const [tool, args] of [['get_project_budget', {}], ['set_project_budget', { hours: 5 }], ['set_project_budget', { hours: null }], ['remove_project_budget', {}]] as const) {
      const said = await guest(tool, { project: 'WEB', ...args });
      expect(said, tool).toContain('Not found');
    }
    expect(await stored(p)).toMatchObject({ hours: '100.00' });
  });
});

describe('the API document', () => {
  it('lists it', async () => {
    const doc = await json(app.request('/api/docs/openapi.json'));
    expect(Object.keys(doc.paths['/projects/{id}/budget'] ?? doc.paths['/api/v1/projects/{id}/budget'])).toEqual(expect.arrayContaining(['get', 'put', 'delete']));
  });
});
