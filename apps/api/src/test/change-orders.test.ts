/**
 * Change orders (plan 2026-12-24-005, U4, AE6): from a client's request to an
 * accepted price, that accepting reaches the project once whoever records it,
 * what the budget and the unbilled hours make of it, and that neither the
 * client nor anybody without finance.read learns what is not theirs.
 */
import PDFDocument from 'pdfkit';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, getDb, schema, sql } from '@ordi/db';
import { ulid } from 'ulid';
import { anon, json, reqAs, resetDb, seedRolesAndUsers, setTestSmtp, userWith } from './helpers';
import { addProjectMember, drainOutbox } from './agents-helpers';
import { sweepChangeOrders } from '../domains/finance/change-orders';
import { fileIntakeItem } from '../domains/scope/requests';
import { runQuoteExpiry } from '../workers/scheduled';

interface Mail { to: string; subject: string; text: string; html: string }
const sendMail = vi.fn(async (_msg: Mail): Promise<unknown> => ({ messageId: '<fake@ordi.test>' }));
vi.mock('nodemailer', () => ({ default: { createTransport: () => ({ sendMail, verify: async () => true }) } }));

let users: Awaited<ReturnType<typeof seedRolesAndUsers>>;
let clientType: string;
let company: string;
/** A fresh project per test, 100 hours and 8 000 EUR, billed at 80 EUR an hour, due 15 January. */
let project: string;
/** Next year, so the project never ends before the test runs: an end already past is not shown. */
const YEAR = new Date().getFullYear() + 1;
let n = 0;
let keys = 0;
const freshKey = () => `C${(1000 + ++keys).toString().replace(/\d/g, (d) => 'ABCDEFGHIJ'[Number(d)]!)}`;

const as = (key: string) => reqAs(users[key]!.cookie);
const db = () => getDb().db;
const ok = async (res: Response | Promise<Response>): Promise<any> => {
  const r = await res;
  const body = await json(r);
  expect(r.status, JSON.stringify(body)).toBeLessThan(300);
  return body;
};
const refused = async (res: Response | Promise<Response>, status: number): Promise<any> => {
  const r = await res;
  expect(r.status).toBe(status);
  return (await json(r)).error;
};

beforeAll(async () => {
  await resetDb();
  users = await seedRolesAndUsers();
  clientType = (await ok(as('owner').get('/project-types'))).data.find((t: any) => t.requiresClient).id;
});
afterAll(() => setTestSmtp(false));
beforeEach(async () => {
  sendMail.mockClear();
  await setTestSmtp(false);
  await db().delete(schema.decisionCodes);
  company = (await ok(as('owner').post('/companies', { name: `Smile ${++n}`, status: 'active', billingEmail: `olena.${n}@smile.test`, defaultCurrency: 'EUR' }))).id;
  project = await newProject();
});

async function newProject(over: Record<string, unknown> = {}): Promise<string> {
  const { id } = await ok(as('owner').post('/projects', { name: 'Clinic site', key: freshKey(), projectTypeId: clientType, companyId: company, leadId: users.manager!.userId }));
  await addProjectMember(users, id, users.manager!.userId, 'admin');
  await addProjectMember(users, id, users.member!.userId, 'member');
  await addProjectMember(users, id, users.guest!.userId, 'viewer');
  await db().update(schema.projects).set({ targetDate: `${YEAR}-01-15`, ...over }).where(eq(schema.projects.id, id));
  await db().insert(schema.projectRates).values({ id: ulid(), projectId: id, hourlyRate: '80', currency: 'EUR' });
  await db().insert(schema.projectBudgets).values({ projectId: id, amount: '8000', currency: 'EUR', hours: '100' });
  return id;
}

const ASKED = { title: 'Sixth page', text: 'Please add a page about our prices' };
const ask = async (over: Record<string, unknown> = {}) => ok(as('manager').post(`/projects/${project}/client-requests`, { ...ASKED, requester: 'Olena', ...over }));
const body = (over: Record<string, unknown> = {}) => ({
  kind: 'change_order', projectId: project, companyId: company, issueDate: '2026-12-24', currency: 'EUR', language: 'en',
  items: [{ description: 'Price page\nOne page with your prices.', quantity: 1, unitPrice: 960 }], hours: 12, deadlineDays: 5, tasks: [{ title: 'Price page', hours: 12 }], ...over,
});
const create = async (over: Record<string, unknown> = {}): Promise<string> => (await ok(as('owner').post('/quotes', body(over)))).id;
const read = (id: string) => ok(as('owner').get(`/quotes/${id}`));
const sent = async (over: Record<string, unknown> = {}): Promise<any> => {
  const id = await create(over);
  return ok(as('owner').post(`/quotes/${id}/mark-sent`));
};
const accept = (id: string) => as('owner').post(`/quotes/${id}/mark-accepted`, {});
const open = (q: any) => ok(anon().get(`/q/${q.publicToken}`));
const decide = async (q: any, decision: 'accept' | 'decline', over: Record<string, unknown> = {}) =>
  anon().post(`/q/${q.publicToken}/decision`, { decision, version: (await open(q)).quote.version, ...over });
const request = (id: string) => ok(as('manager').get(`/client-requests/${id}`));
const changes = (role = 'owner') => ok(as(role).get(`/projects/${project}/change-orders`));
const tasksOf = (id = project) => db().select().from(schema.tasks).where(and(eq(schema.tasks.projectId, id), sql`deleted_at is null`)).orderBy(schema.tasks.number);
const targetDate = async () => (await db().select({ d: schema.projects.targetDate }).from(schema.projects).where(eq(schema.projects.id, project)))[0]!.d;
const budget = (role = 'owner') => ok(as(role).get(`/projects/${project}/budget`));
const log = (taskId: string, hours: number) => db().insert(schema.timeEntries).values({
  id: ulid(), taskId, projectId: project, userId: users.member!.userId, startedAt: new Date('2026-11-10T10:00:00Z'), durationSeconds: hours * 3600, hourlyRate: '80', rateCurrency: 'EUR',
});

/* ─────────────────────────── Preparing ─────────────────────────── */

describe('preparing one', () => {
  it('is a quote of its own kind and number, tied to its project and its request, and in no list of quotes', async () => {
    const r = await ask();
    const id = await create({ requestId: r.id });
    const q = await read(id);
    expect(q).toMatchObject({
      kind: 'change_order', number: expect.stringMatching(/^CO-\d{4}-\d{4}$/), status: 'draft', total: '960.00', projectId: project, deadlineDays: 5, showHours: false, appliedAt: null, notApplied: null,
      change: { project: 'Clinic site', hours: null, days: 5, endDate: `${YEAR}-01-20` }, request: { id: r.id },
    });
    expect(await request(r.id)).toMatchObject({ status: 'change_order', verdict: 'outside', verdictBy: 'person', changeOrder: { id, number: q.number, status: 'draft', title: 'Price page' } });
    // One request has one at a time.
    expect((await refused(as('owner').post('/quotes', body({ requestId: r.id })), 422)).details.code).toBe('in_change_order');

    const quote = (await ok(as('owner').post('/quotes', { companyId: company, issueDate: '2026-12-24', currency: 'EUR', items: [{ description: 'Site', quantity: 1, unitPrice: 5000 }] }))).id;
    const listed = async (kind = '') => (await ok(as('owner').get(`/quotes?companyId=${company}${kind}`))).data.map((x: any) => x.id).sort();
    expect(await listed()).toEqual([quote]);
    expect(await listed('&kind=change_order')).toEqual([id]);
    expect(await listed('&kind=all')).toEqual([id, quote].sort());
    expect(await read(quote)).toMatchObject({ kind: 'quote', number: expect.stringMatching(/^QUO-/), change: null });
  });

  it('refuses one with no project, another client\'s project, a request of another project, and a change order\'s fields on a quote', async () => {
    const other = (await ok(as('owner').post('/companies', { name: 'Other', status: 'active' }))).id;
    const mine = await ask();
    const elsewhere = await newProject();
    await refused(as('owner').post('/quotes', body({ projectId: null })), 400);
    await refused(as('owner').post('/quotes', body({ companyId: other })), 422);
    await refused(as('owner').post('/quotes', body({ projectId: elsewhere, requestId: mine.id })), 400);
    await refused(as('owner').post('/quotes', body({ kind: 'quote' })), 400);
    await refused(as('owner').post('/quotes', body({ scope: { lines: [{ kind: 'included', text: 'x' }], revisions: null } })), 400);
    await refused(as('member').post('/quotes', body()), 403);
    expect((await request(mine.id)).status).toBe('open');
  });

  it('starts from the request, the project\'s rate, and the currency, tax and language of its quote', async () => {
    const [rate] = await db().insert(schema.taxRates).values({ id: ulid(), name: 'VAT', ratePercent: '20' } as any).returning();
    const quote = (await ok(as('owner').post('/quotes', { companyId: company, projectId: project, issueDate: '2026-12-01', currency: 'EUR', language: 'uk', items: [{ description: 'Site', quantity: 1, unitPrice: 5000, taxRateId: rate!.id }] }))).id;
    await ok(as('owner').post(`/quotes/${quote}/mark-sent`));
    await ok(accept(quote));
    const r = await ask();
    const draft = await ok(as('owner').get(`/quotes/change-draft?projectId=${project}&requestId=${r.id}`));
    expect(draft).toMatchObject({
      project: { name: 'Clinic site', targetDate: `${YEAR}-01-15` }, company: { id: company }, description: 'Sixth page',
      tasks: [{ title: 'Sixth page', hours: null }], currency: 'EUR', rate: 80, otherRate: null, taxRateId: rate!.id, language: 'uk',
    });
    await db().update(schema.projectBudgets).set({ currency: 'USD' }).where(eq(schema.projectBudgets.projectId, project));
    expect(await ok(as('owner').get(`/quotes/change-draft?projectId=${project}`))).toMatchObject({ currency: 'USD', rate: null, otherRate: { rate: 80, currency: 'EUR' }, tasks: [], description: '' });
    await refused(as('member').get(`/quotes/change-draft?projectId=${project}`), 403);
    await refused(as('guest').get(`/quotes/change-draft?projectId=${project}`), 403);
  });

  it('a change order before it does not stand in for the quote: tax, currency and language are the quote\'s', async () => {
    const [vat, reduced] = await db().insert(schema.taxRates).values([{ id: ulid(), name: 'VAT', ratePercent: '20' }, { id: ulid(), name: 'Reduced', ratePercent: '7' }] as any).returning();
    await db().delete(schema.projectBudgets).where(eq(schema.projectBudgets.projectId, project));
    const quote = (await ok(as('owner').post('/quotes', { companyId: company, projectId: project, issueDate: '2026-12-01', currency: 'EUR', language: 'uk', items: [{ description: 'Site', quantity: 1, unitPrice: 5000, taxRateId: vat!.id }] }))).id;
    await ok(as('owner').post(`/quotes/${quote}/mark-sent`));
    await ok(accept(quote));
    await ok(accept((await sent({ currency: 'USD', language: 'en', items: [{ description: 'Ads', quantity: 1, unitPrice: 300, taxRateId: reduced!.id }] })).id));
    expect(await ok(as('owner').get(`/quotes/change-draft?projectId=${project}`))).toMatchObject({ currency: 'EUR', language: 'uk', taxRateId: vat!.id });
  });

  it('does not write over what a colleague decided about the request meanwhile, and says what that was', async () => {
    const r = await ask();
    const draft = await ok(as('owner').get(`/quotes/change-draft?projectId=${project}&requestId=${r.id}`));
    const answer = async (input: Record<string, unknown>) => ok(as('manager').patch(`/client-requests/${r.id}`, { ...input, version: (await request(r.id)).version }));
    const make = (requestVersion: number) => as('owner').post('/quotes', body({ requestId: r.id, requestVersion }));
    let seen = draft.request.version;
    for (const [input, status, words] of [
      [{ status: 'declined' }, 'declined', /^The client's request was declined since you read it$/],
      [{ answer: 'inside' }, 'accepted', /somebody decided to do it without a change order$/],
      [{ answer: 'outside' }, 'open', /was changed since you read it$/],
    ] as const) {
      await answer(input);
      const no = await refused(make(seen), 409);
      expect(no.message).toMatch(words);
      expect(no.details).toEqual({ version: (await request(r.id)).version, status });
      expect((await request(r.id)).status).toBe(status);
      seen = no.details.version;
    }
    expect((await ok(as('owner').get('/quotes?kind=change_order&projectId=' + project))).data).toEqual([]);
    // Having read it, they may go on.
    await ok(make(seen));
    expect(await request(r.id)).toMatchObject({ status: 'change_order', verdict: 'outside', isRevision: false });
  });

  it('changes freely as a draft and is fixed once it is out', async () => {
    const id = await create();
    const edited = await ok(as('owner').patch(`/quotes/${id}`, { hours: 14, deadlineDays: 7, showHours: true, tasks: [{ title: 'Two', hours: 14 }] }));
    expect(edited).toMatchObject({ hours: '14.00', change: { hours: 14, days: 7, endDate: `${YEAR}-01-22` }, tasks: [{ title: 'Two', hours: 14 }] });
    await refused(as('owner').patch(`/quotes/${id}`, { projectId: await newProject() }), 422);
    await ok(as('owner').post(`/quotes/${id}/mark-sent`));
    // The form sends everything back; only a real difference is refused.
    await ok(as('owner').patch(`/quotes/${id}`, { hours: 14, deadlineDays: 7, showHours: true, tasks: [{ title: 'Two', hours: 14 }], notes: 'Thanks' }));
    for (const change of [{ hours: 15 }, { deadlineDays: null }, { showHours: false }, { tasks: [] }]) await refused(as('owner').patch(`/quotes/${id}`, change), 422);
  });
});

/* ─────────────────────────── Accepting ─────────────────────────── */

describe('accepting it', () => {
  it('AE6: the client accepts, and the tasks, the new end and the budget are in the project, once', async () => {
    const r = await ask();
    const q = await sent({ requestId: r.id, tasks: [{ title: 'Price page', hours: 10 }, { title: 'Put it live', hours: 2 }] });
    expect(await tasksOf()).toHaveLength(0);
    expect((await budget()).hours.budget).toBe(100);
    await ok(decide(q, 'accept'));

    const made = await tasksOf();
    expect(made.map((t) => [t.title, t.estimate])).toEqual([['Price page', '10'], ['Put it live', '2']]);
    expect(made.map((t) => t.reporterId)).toEqual([users.owner!.userId, users.owner!.userId]);
    expect(await targetDate()).toBe(`${YEAR}-01-20`);
    const after = await read(q.id);
    expect(after).toMatchObject({ status: 'accepted', movedEnd: { from: `${YEAR}-01-15`, to: `${YEAR}-01-20` }, notApplied: null });
    expect(after.appliedAt).toBeTruthy();
    expect(after.changeTasks.map((t: any) => t.id)).toEqual(made.map((t) => t.id));
    expect((await budget()).hours).toMatchObject({ set: 100, budget: 112, changes: [{ quoteId: q.id, title: 'Price page', value: 12 }] });
    expect(await request(r.id)).toMatchObject({ status: 'change_order', changeOrder: { status: 'accepted' } });

    await sweepChangeOrders();
    await refused(accept(q.id), 422);
    expect(await tasksOf()).toHaveLength(2);
    expect(await targetDate()).toBe(`${YEAR}-01-20`);
  });

  it('takes over the task the request already has instead of making another', async () => {
    const task = await ok(as('member').post('/tasks', { projectId: project, title: 'Sixth page?', clientRequest: true }));
    const [r] = (await ok(as('manager').get(`/projects/${project}/client-requests`))).data;
    expect((await ok(as('owner').get(`/quotes/change-draft?projectId=${project}&requestId=${r.id}`))).request.task).toMatchObject({ id: task.id });
    const q = await sent({ requestId: r.id });
    await ok(accept(q.id));
    expect((await tasksOf()).map((t) => [t.id, t.title, t.estimate])).toEqual([[task.id, 'Price page', '12']]);
    expect((await changes()).data[0].tasks).toEqual([{ id: task.id, ref: task.ref, title: 'Price page' }]);
  });

  it('turns an intake request still in the queue into its task', async () => {
    await ok(as('manager').patch(`/projects/${project}/scope`, { lines: [{ kind: 'included', text: 'Five pages' }] }));
    const item = ulid();
    await fileIntakeItem({ id: item, projectId: project, source: 'form', title: 'Prices', description: 'A page about prices' } as any);
    const [r] = (await ok(as('manager').get(`/projects/${project}/client-requests`))).data;
    await ok(accept((await sent({ requestId: r.id })).id));
    const [task, ...more] = await tasksOf();
    expect(more).toEqual([]);
    expect(JSON.stringify(task!.description)).toContain('A page about prices');
    expect((await db().select().from(schema.intakeItems).where(eq(schema.intakeItems.id, item)))[0]).toMatchObject({ status: 'accepted', createdTaskId: task!.id });
    expect((await request(r.id)).task.id).toBe(task!.id);
  });

  it('with every task taken out, an intake request still becomes one, named after the change', async () => {
    await ok(as('manager').patch(`/projects/${project}/scope`, { lines: [{ kind: 'included', text: 'Five pages' }] }));
    const item = ulid();
    await fileIntakeItem({ id: item, projectId: project, source: 'form', title: 'Prices', description: 'A page about prices' } as any);
    const [r] = (await ok(as('manager').get(`/projects/${project}/client-requests`))).data;
    const q = await sent({ requestId: r.id, tasks: [] });
    await ok(accept(q.id));
    const made = await tasksOf();
    expect(made.map((t) => [t.title, t.estimate])).toEqual([['Price page', '12']]);
    expect((await db().select().from(schema.intakeItems).where(eq(schema.intakeItems.id, item)))[0]).toMatchObject({ status: 'accepted', createdTaskId: made[0]!.id });
    expect((await read(q.id)).changeTasks).toHaveLength(1);
    // With no item waiting, no task is made up.
    await ok(accept((await sent({ tasks: [] })).id));
    expect(await tasksOf()).toHaveLength(1);
  });

  it('adds what was agreed to the scope, once, in the document\'s language and without the price', async () => {
    const scope = async (role = 'manager') => (await ok(as(role).get(`/projects/${project}/scope`))).scope;
    await ok(accept((await sent()).id));
    expect(await scope()).toBeNull();

    await ok(as('manager').patch(`/projects/${project}/scope`, { lines: [{ kind: 'included', text: 'Five pages' }, { kind: 'excluded', text: 'A price page' }], revisions: 2 }));
    const before = await scope();
    const q = await sent();
    expect((await scope()).lines).toHaveLength(2);
    await Promise.all([decide(q, 'accept'), accept(q.id), decide(q, 'accept')]);
    await sweepChangeOrders();
    const after = await scope();
    expect(after.lines.map((l: any) => [l.kind, l.text])).toEqual([
      ['included', 'Five pages'], ['excluded', 'A price page'], ['included', `Agreed later (${q.number}): Price page. One page with your prices.`],
    ]);
    expect(after.revisions).toBe(2);
    // Whoever has the scope open is told that it changed.
    expect(after.version).toBeGreaterThan(before.version);
    await refused(as('manager').patch(`/projects/${project}/scope`, { lines: before.lines, version: before.version }), 409);

    const uk = await sent({ language: 'uk', items: [{ description: `Блог\n${'слово '.repeat(200)}`, quantity: 1, unitPrice: 777 }] });
    await ok(accept(uk.id));
    const line = (await scope()).lines.at(-1).text;
    expect(line.startsWith(`Погоджено пізніше (${uk.number}): Блог. слово`)).toBe(true);
    expect(line.length).toBeLessThanOrEqual(500);
    expect(JSON.stringify(await scope('guest'))).not.toMatch(/960|777|EUR/);
    // What is there can be saved again as it is.
    await ok(as('manager').patch(`/projects/${project}/scope`, { lines: (await scope()).lines }));
  });

  it('is applied once however many accept at the same moment', async () => {
    for (let i = 0; i < 3; i++) {
      const before = (await tasksOf()).length;
      const q = await sent();
      const statuses = (await Promise.all([decide(q, 'accept'), accept(q.id), decide(q, 'accept'), accept(q.id)])).map((r) => r.status);
      expect(statuses.filter((s) => s === 200)).toHaveLength(1);
      expect((await tasksOf()).length - before).toBe(1);
    }
    expect(await targetDate()).toBe(`${YEAR}-01-30`);
    expect((await budget()).hours.budget).toBe(136);
  });

  it('is applied once when the client confirms with a code while a teammate converts it', async () => {
    await setTestSmtp(true);
    for (let i = 0; i < 3; i++) {
      const before = (await tasksOf()).length;
      const q = await sent();
      const page = await open(q);
      await ok(anon().post(`/q/${q.publicToken}/code`, { address: page.acceptance.addresses[0].id, version: page.quote.version }));
      const code = /^\d{6}/.exec(sendMail.mock.calls.at(-1)![0].subject)![0];
      const [answer, converted] = await Promise.all([decide(q, 'accept', { code }), as('owner').post(`/quotes/${q.id}/convert`)]);
      // Converting an accepted one is fine, answering one just converted is not.
      expect(converted.status).toBe(201);
      expect([200, 422]).toContain(answer.status);
      expect((await tasksOf()).length - before).toBe(1);
      const invoices = await db().select().from(schema.invoices).where(eq(schema.invoices.quoteId, q.id));
      expect(invoices.map((x) => [x.status, x.projectId, x.total])).toEqual([['draft', project, '960.00']]);
    }
    expect(await targetDate()).toBe(`${YEAR}-01-30`);
  });

  it('leaves the end alone when there is none, and estimates alone where the project counts points', async () => {
    await db().update(schema.projects).set({ targetDate: null, settings: { estimateUnit: 'points' } }).where(eq(schema.projects.id, project));
    const q = await sent();
    expect(q.change).toMatchObject({ days: 5, endDate: null });
    await ok(accept(q.id));
    expect(await targetDate()).toBeNull();
    expect((await tasksOf())[0]!.estimate).toBeNull();
    expect(await read(q.id)).toMatchObject({ movedEnd: null, notApplied: null });
  });

  it('a project closed or deleted since: the answer counts, the team reads why, and it is applied once the project is back', async () => {
    for (const [close, reopen, why] of [
      [{ status: 'completed' }, { status: 'active' }, 'project_closed'],
      [{ deletedAt: new Date() }, { deletedAt: null }, 'project_deleted'],
    ] as const) {
      const before = (await tasksOf()).length;
      const q = await sent({ deadlineDays: null });
      await db().update(schema.projects).set(close).where(eq(schema.projects.id, project));
      await ok(decide(q, 'accept'));
      expect(await read(q.id)).toMatchObject({ status: 'accepted', appliedAt: null, notApplied: why });
      await sweepChangeOrders();
      expect((await tasksOf()).length).toBe(before);
      await db().update(schema.projects).set(reopen).where(eq(schema.projects.id, project));
      await sweepChangeOrders();
      await sweepChangeOrders();
      expect((await tasksOf()).length).toBe(before + 1);
      expect(await read(q.id)).toMatchObject({ notApplied: null });
    }
  });

  it('the project went to another client: nobody reads its name in the old one\'s document, and accepting leaves it alone', async () => {
    await setTestSmtp(true);
    await ok(as('manager').patch(`/projects/${project}/scope`, { lines: [{ kind: 'included', text: 'Five pages' }] }));
    const applied = await sent();
    await ok(accept(applied.id));
    expect((await budget()).money.budget).toBe(8960);
    const q = await sent();
    const other = (await ok(as('owner').post('/companies', { name: 'Newcomer', status: 'active' }))).id;
    await db().update(schema.projects).set({ companyId: other, name: 'SECRETPROJECT', targetDate: `${YEAR + 1}-08-08` }).where(eq(schema.projects.id, project));

    const text = vi.spyOn(PDFDocument.prototype, 'text');
    const page = await open(q);
    expect(page.change).toEqual({ project: null, hours: null, days: 5, endDate: null });
    // What was applied while the project was theirs stays as it was.
    expect((await open(await read(applied.id))).change).toEqual({ project: null, hours: null, days: 5, endDate: `${YEAR}-01-20` });
    expect((await anon().get(`/q/${q.publicToken}/pdf`)).status).toBe(200);
    await ok(anon().post(`/q/${q.publicToken}/code`, { address: page.acceptance.addresses[0].id, version: page.quote.version }));
    const code = sendMail.mock.calls.at(-1)![0];
    expect(code.text).toContain(`accept the change to the project (${q.number}) for`);
    await ok(as('owner').post(`/quotes/${q.id}/send`, {}));
    expect(sendMail.mock.calls.at(-1)![0].subject).toBe(`${q.number}: change to the project`);
    const pdf = text.mock.calls.map((c) => String(c[0])).join('\n');
    text.mockRestore();
    expect(pdf).toMatch(/^Change to the project$/m);
    for (const secret of ['SECRETPROJECT', `${YEAR + 1}`]) expect([JSON.stringify(page), pdf, ...sendMail.mock.calls.flatMap(([m]) => [m.subject, m.text, m.html])].join('\n')).not.toContain(secret);

    const before = (await tasksOf()).length;
    await ok(accept(q.id));
    await sweepChangeOrders();
    expect(await read(q.id)).toMatchObject({ status: 'accepted', appliedAt: null, notApplied: 'project_moved' });
    expect((await changes()).data[0]).toMatchObject({ id: q.id, notApplied: 'project_moved' });
    expect((await tasksOf()).length).toBe(before);
    expect(await targetDate()).toBe(`${YEAR + 1}-08-08`);
    expect(await budget()).toMatchObject({ money: { budget: 8000, changes: [] }, hours: { budget: 100, changes: [] } });
    expect((await ok(as('manager').get(`/projects/${project}/scope`))).scope.lines).toHaveLength(2);

    // Given back, it comes about.
    await db().update(schema.projects).set({ companyId: company }).where(eq(schema.projects.id, project));
    await sweepChangeOrders();
    expect((await tasksOf()).length).toBe(before + 1);
    expect((await budget()).hours.budget).toBe(124);
  });

  it('a failure while applying keeps the client\'s answer, leaves nothing half done, and is tried again', async () => {
    const q = await sent();
    await db().execute(sql.raw(`create function test_no_change() returns trigger language plpgsql as $$ begin raise exception 'no'; end $$`));
    await db().execute(sql.raw(`create trigger test_no_change before insert on change_order_tasks for each row execute function test_no_change()`));
    try {
      await ok(decide(q, 'accept'));
      expect(await read(q.id)).toMatchObject({ status: 'accepted', appliedAt: null, notApplied: 'failed', changeTasks: [] });
      expect((await changes()).data[0].notApplied).toBe('failed');
      expect(await tasksOf()).toEqual([]);
      expect(await targetDate()).toBe(`${YEAR}-01-15`);
    } finally {
      await db().execute(sql.raw('drop trigger test_no_change on change_order_tasks'));
      await db().execute(sql.raw('drop function test_no_change()'));
    }
    await sweepChangeOrders();
    expect(await tasksOf()).toHaveLength(1);
    expect(await targetDate()).toBe(`${YEAR}-01-20`);
  });
});

/* ─────────────────────────── Declining ─────────────────────────── */

describe('no from the client', () => {
  it('declined, expired or deleted, the request says so and can be answered another way', async () => {
    const r = await ask();
    const declined = await sent({ requestId: r.id });
    await ok(decide(declined, 'decline', { comment: 'Too much' }));
    expect(await request(r.id)).toMatchObject({ status: 'open', verdict: 'outside', changeOrder: { id: declined.id, status: 'declined' } });
    expect(await tasksOf()).toEqual([]);

    const late = await sent({ requestId: r.id, validUntil: '2026-01-01' });
    expect(await request(r.id)).toMatchObject({ status: 'change_order', changeOrder: { id: late.id } });
    await runQuoteExpiry();
    expect(await request(r.id)).toMatchObject({ status: 'open', changeOrder: { status: 'expired' } });

    const dropped = await create({ requestId: r.id });
    await ok(as('owner').del(`/quotes/${dropped}`));
    const back = await request(r.id);
    expect(back).toMatchObject({ status: 'open', changeOrder: { id: late.id } });
    await ok(as('manager').patch(`/client-requests/${r.id}`, { basis: 'person', answer: 'inside', version: back.version }));
    expect(await request(r.id)).toMatchObject({ status: 'accepted', verdict: 'inside' });
  });
});

/* ─────────────────────────── Who learns what ─────────────────────────── */

describe('what others read', () => {
  it('the client reads the change and nothing of what stands behind it: page, PDF, emails', async () => {
    await setTestSmtp(true);
    const secrets = ['SECRETREQUEST', 'SECRETREASON', 'SECRETTASK', 'SECRETLINE', 'SECRETASKER'];
    const r = await ask({ title: 'SECRETREQUEST', text: 'SECRETREQUEST body', requester: 'SECRETASKER' });
    await db().update(schema.clientRequests).set({ verdict: 'outside', verdictBy: 'ai', reason: 'SECRETREASON', lineText: 'SECRETLINE', lineKind: 'excluded' }).where(eq(schema.clientRequests.id, r.id));
    const id = await create({ requestId: r.id, hours: 37, tasks: [{ title: 'SECRETTASK', hours: 37 }] });
    const text = vi.spyOn(PDFDocument.prototype, 'text');
    await ok(as('owner').post(`/quotes/${id}/send`, {}));
    const q = await read(id);
    const mail = sendMail.mock.calls.at(-1)![0];
    expect(mail.subject).toBe(`${q.number}: change to the project “Clinic site”`);
    expect(mail.text).toContain(`Here is a change to the project “Clinic site”: Price page. Price: €960.00. The project would end 5 days later, on 20 January ${YEAR}.`);

    const page = await open(q);
    expect(page.change).toEqual({ project: 'Clinic site', hours: null, days: 5, endDate: `${YEAR}-01-20` });
    expect(Object.keys(page.quote).sort()).toEqual(['acceptedAt', 'currency', 'discountType', 'discountValue', 'issueDate', 'language', 'notes', 'number', 'scope', 'status', 'subtotal', 'taxRateLabel', 'taxTotal', 'terms', 'total', 'validUntil', 'version']);
    expect((await anon().get(`/q/${q.publicToken}/pdf`)).status).toBe(200);
    await ok(anon().post(`/q/${q.publicToken}/code`, { address: page.acceptance.addresses[0].id, version: page.quote.version }));
    const pdf = text.mock.calls.map((c) => String(c[0])).join('\n');
    text.mockRestore();
    expect(pdf).toContain('Change to the project “Clinic site”');
    expect(pdf).toContain(`End of the project: 5 days later, on 20 January ${YEAR}`);
    const seen = [JSON.stringify(page), pdf, ...sendMail.mock.calls.flatMap(([m]) => [m.subject, m.text, m.html])].join('\n');
    for (const secret of [...secrets, r.id, 'outside']) expect(seen).not.toContain(secret);
    expect(seen).not.toMatch(/\b37\b/);
    expect(sendMail.mock.calls.at(-1)![0].subject).toMatch(/^\d{6} is your code to accept change CO-/);
  });

  it('the hours only when the person leaves them in', async () => {
    const q = await sent({ showHours: true, language: 'uk' });
    expect((await open(q)).change).toEqual({ project: 'Clinic site', hours: 12, days: 5, endDate: `${YEAR}-01-20` });
  });

  it('two accepted at the same moment: the one that comes second is asked to read the later end first', async () => {
    const [a, b] = [await sent(), await sent({ deadlineDays: 3 })];
    const answers = await Promise.all([decide(a, 'accept', { endDate: `${YEAR}-01-20` }), decide(b, 'accept', { endDate: `${YEAR}-01-18` })]);
    expect(answers.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await targetDate()).toBe(answers[0]!.status === 200 ? `${YEAR}-01-20` : `${YEAR}-01-18`);
  });

  it('two wait: once the first is accepted, the second shows the end it will really give, and gives it', async () => {
    await setTestSmtp(true);
    const first = await sent();
    const id = await create({ deadlineDays: 3 });
    await ok(as('owner').post(`/quotes/${id}/send`, {}));
    expect(sendMail.mock.calls.at(-1)![0].text).toContain(`on 18 January ${YEAR}`);
    const second = await read(id);
    const stale = await open(second);
    expect(stale.change.endDate).toBe(`${YEAR}-01-18`);
    await ok(accept(first.id));
    expect(await targetDate()).toBe(`${YEAR}-01-20`);

    const text = vi.spyOn(PDFDocument.prototype, 'text');
    await anon().get(`/q/${second.publicToken}/pdf`);
    const pdf = text.mock.calls.map((c) => String(c[0])).join('\n');
    text.mockRestore();
    expect(pdf).toContain(`on 23 January ${YEAR}`);
    const page = await open(second);
    expect(page.change).toMatchObject({ days: 3, endDate: `${YEAR}-01-23` });
    expect((await read(id)).change.endDate).toBe(`${YEAR}-01-23`);
    expect((await ok(as('owner').get(`/quotes/${id}/send-preview`))).body).toContain(`on 23 January ${YEAR}`);

    // A page opened before that named another day: they read it again before they agree, and the code is not used up.
    await ok(anon().post(`/q/${second.publicToken}/code`, { address: page.acceptance.addresses[0].id, version: page.quote.version }));
    const code = /^\d{6}/.exec(sendMail.mock.calls.at(-1)![0].subject)![0];
    expect((await refused(decide(second, 'accept', { code, endDate: stale.change.endDate }), 409)).details.code).toBe('quote_changed');
    await ok(decide(second, 'accept', { code, endDate: page.change.endDate }));
    expect(await targetDate()).toBe(`${YEAR}-01-23`);

    // Frozen from then on, whatever happens to the project.
    await db().update(schema.projects).set({ targetDate: `${YEAR}-06-01` }).where(eq(schema.projects.id, project));
    expect((await open(second)).change.endDate).toBe(`${YEAR}-01-23`);
    expect((await open(first)).change.endDate).toBe(`${YEAR}-01-20`);
  });

  it('the project\'s history says that the client accepted it, not that somebody updated the project', async () => {
    await ok(as('manager').patch(`/projects/${project}/scope`, { lines: [{ kind: 'included', text: 'Five pages' }] }));
    const history = async () => (await ok(as('member').get(`/audit/entity/project/${project}`))).data;
    const before = (await history()).length;
    const [byClient, recorded] = [await sent(), await sent({ deadlineDays: null })];
    await ok(decide(byClient, 'accept'));
    await ok(accept(recorded.id));
    const fresh = (await history()).slice(0, -before);
    expect(fresh.map((e: any) => [e.action, e.actorId, e.diff])).toEqual([
      ['change_order_accepted', users.owner!.userId, { changeOrder: { from: null, to: recorded.number }, fields: { from: null, to: ['scope'] } }],
      ['change_order_accepted', null, { changeOrder: { from: null, to: byClient.number }, targetDate: { from: `${YEAR}-01-15`, to: `${YEAR}-01-20` }, fields: { from: null, to: ['scope'] } }],
    ]);
  });

  it('somebody without finance.read sees what it is, how it stands and its hours, and no money', async () => {
    const q = await sent();
    await ok(accept(q.id));
    await sent({ items: [{ description: 'Second', quantity: 1, unitPrice: 500 }], hours: null });
    const seen = await changes('member');
    expect(seen.data).toHaveLength(2);
    expect(seen.data[1]).toMatchObject({ title: 'Price page', status: 'accepted', hours: 12, invoiced: false });
    expect(JSON.stringify(seen)).not.toMatch(/960|EUR|money|sums|"500/);
    const theirs = await budget('member');
    expect(theirs.hours).toMatchObject({ set: 100, budget: 112, changes: [{ value: 12 }] });
    expect(JSON.stringify(theirs)).not.toMatch(/960|8960|EUR|money/);
    await refused(as('member').get(`/quotes/${q.id}`), 403);
    expect((await changes()).sums).toEqual([{ currency: 'EUR', waiting: 500, accepted: 960, invoiced: 0 }]);
  });

  it('the books without the project: the document and its answer, never what it brings, and no new work in there', async () => {
    const r = await ask();
    await db().update(schema.projects).set({ visibility: 'private' }).where(eq(schema.projects.id, project));
    const inside = await sent({ requestId: r.id });
    const books = await userWith(['projects.read', 'finance.read', 'finance.write', 'finance.send']);
    for (const seen of [await ok(books.get(`/quotes/${inside.id}`)), await ok(books.get('/quotes?kind=all')), await ok(books.patch(`/quotes/${inside.id}`, { notes: 'Thanks' }))]) {
      for (const inner of [r.id, '"tasks":[{', '"project":{']) expect(JSON.stringify(seen)).not.toContain(inner);
    }
    await refused(books.post('/quotes', body()), 400);
    await refused(books.get(`/quotes/change-draft?projectId=${project}`), 404);
    const draft = await create();
    await refused(books.patch(`/quotes/${draft}`, { tasks: [{ title: 'Mine', hours: 1 }] }), 404);
    await refused(books.patch(`/quotes/${draft}`, { deadlineDays: 90 }), 404);
    // Its words become a line of the scope and the name of a task; the price is theirs to correct.
    const [item] = (await ok(as('owner').get(`/quotes/${draft}`))).items;
    await refused(books.patch(`/quotes/${draft}`, { items: [{ description: 'Mine', quantity: 1, unitPrice: 960 }] }), 404);
    expect((await ok(books.patch(`/quotes/${draft}`, { items: [{ description: item.description, quantity: 1, unitPrice: 900 }] }))).total).toBe('900.00');
    // The client's answer is theirs to record, and what was written inside the project comes about.
    await ok(books.post(`/quotes/${inside.id}/mark-accepted`, {}));
    expect((await tasksOf()).map((x) => x.title)).toEqual(['Price page']);
  });

  it('the activity of a quote and an invoice names what was changed, and never what a change order brings to a project', async () => {
    const r = await ask();
    const id = await create({ requestId: r.id, tasks: [{ title: 'SECRETTASK', hours: 1 }] });
    await ok(as('owner').patch(`/quotes/${id}`, { notes: 'Thanks', deadlineDays: 9 }));
    await ok(as('owner').patch(`/quotes/${id}`, { tasks: [{ title: 'SECRETTWO', hours: 2 }] }));
    await db().update(schema.projects).set({ visibility: 'private' }).where(eq(schema.projects.id, project));
    const books = await userWith(['projects.read', 'finance.read']);
    const updates = async (type: string, entity: string) => (await ok(books.get(`/audit/entity/${type}/${entity}`))).data.filter((x: any) => x.action === 'updated').map((x: any) => x.diff);
    const seen = await updates('quote', id);
    expect(seen).toHaveLength(2);
    expect(seen).toEqual(expect.arrayContaining([
      { notes: { from: '', to: 'Thanks' }, deadlineDays: { from: 5, to: 9 } },
      { fields: { from: null, to: ['tasks'] } },
    ]));
    expect(JSON.stringify(seen)).not.toMatch(/SECRET|requestId/);

    await ok(as('owner').post(`/quotes/${id}/mark-sent`));
    const invoice = (await ok(as('owner').post(`/quotes/${id}/convert`))).id;
    await ok(as('owner').patch(`/invoices/${invoice}`, { notes: 'By Friday' }));
    const [change] = await updates('invoice', invoice);
    expect(change).toEqual({ notes: { from: 'Thanks', to: 'By Friday' } });
  });

  it('a guest learns nothing of change orders', async () => {
    const q = await sent();
    await ok(accept(q.id));
    await refused(as('guest').get(`/projects/${project}/change-orders`), 404);
    await refused(as('guest').get(`/projects/${project}/budget`), 404);
    const task = (await tasksOf())[0]!;
    const seen = JSON.stringify([
      await ok(as('guest').get(`/tasks/${task.id}`)), await ok(as('guest').get(`/tasks?projectId=${project}`)), await ok(as('guest').get(`/projects/${project}`)),
    ]);
    for (const word of [q.id, q.number, 'change_order', '960']) expect(seen).not.toContain(word);
  });
});

/* ─────────────────────────── The money ─────────────────────────── */

describe('the budget', () => {
  it('counts what was accepted before tax, names another currency apart, and keeps what a person set', async () => {
    const [rate] = await db().insert(schema.taxRates).values({ id: ulid(), name: 'VAT', ratePercent: '20' } as any).returning();
    const rev = (await budget()).rev;
    const taxed = await sent({ items: [{ description: 'Price page', quantity: 1, unitPrice: 960, taxRateId: rate!.id }] });
    const dollars = await sent({ currency: 'USD', hours: null, items: [{ description: 'Ads', quantity: 1, unitPrice: 300 }] });
    await sent({ hours: 50 });
    await ok(accept(taxed.id));
    await ok(accept(dollars.id));
    const now = await budget();
    expect(now).toMatchObject({
      rev, hours: { set: 100, budget: 112 },
      money: { set: 8000, budget: 8960, currency: 'EUR', changes: [{ quoteId: taxed.id, value: 960 }], otherChanges: [{ quoteId: dollars.id, value: 300, currency: 'USD' }] },
    });
    await ok(as('owner').del(`/quotes/${taxed.id}`));
    expect((await budget()).money.budget).toBe(8000);
  });

  it('a monthly one counts it in the month it was accepted; with none set nothing is invented', async () => {
    await db().update(schema.projectBudgets).set({ period: 'month' }).where(eq(schema.projectBudgets.projectId, project));
    const q = await sent();
    await ok(accept(q.id));
    expect((await budget()).money.budget).toBe(8960);
    await db().update(schema.quotes).set({ acceptedAt: new Date(Date.now() - 40 * 86_400_000) }).where(eq(schema.quotes.id, q.id));
    expect(await budget()).toMatchObject({ money: { budget: 8000, changes: [] }, hours: { budget: 100, changes: [] } });
    await db().delete(schema.projectBudgets).where(eq(schema.projectBudgets.projectId, project));
    expect(await budget()).toMatchObject({ money: null, hours: { set: null, budget: null, changes: [] } });
  });
});

describe('hours it pays for', () => {
  const unbilled = async () => {
    const preview = await ok(as('owner').get(`/invoices/from-time/preview?companyId=${company}&from=2026-11-01&to=2026-11-30&grouping=task`));
    return preview.projects.reduce((sum: number, p: any) => sum + p.hours, 0);
  };
  it('are not billed again, their subtasks\' neither, while the project\'s other hours are', async () => {
    const other = await ok(as('owner').post('/tasks', { projectId: project, title: 'Hourly work' }));
    await ok(accept((await sent()).id));
    const mine = (await tasksOf()).find((t) => t.title === 'Price page')!;
    const sub = await ok(as('owner').post('/tasks', { projectId: project, title: 'Sub', parentId: mine.id }));
    await log(other.id, 5);
    await log(mine.id, 3);
    await log(sub.id, 2);
    expect(await unbilled()).toBe(5);
    // Moved to another project of the client, they are still paid for.
    const elsewhere = await newProject();
    await ok(as('owner').post(`/tasks/${mine.id}/move`, { targetProjectId: elsewhere }));
    expect(await unbilled()).toBe(5);
  });
  it('stay paid for once it is deleted, for as long as the invoice made from it stands', async () => {
    const q = await sent();
    await ok(accept(q.id));
    await log((await tasksOf())[0]!.id, 3);
    const invoice = (await ok(as('owner').post(`/quotes/${q.id}/convert`))).id;
    await ok(as('owner').del(`/quotes/${q.id}`));
    expect(await unbilled()).toBe(0);
    await ok(as('owner').post(`/invoices/${invoice}/cancel`));
    expect(await unbilled()).toBe(3);
  });
  it('are billed once it is deleted with no invoice made', async () => {
    const q = await sent();
    await ok(accept(q.id));
    await log((await tasksOf())[0]!.id, 3);
    expect(await unbilled()).toBe(0);
    await ok(as('owner').del(`/quotes/${q.id}`));
    expect(await unbilled()).toBe(3);
  });
  it('a canceled invoice is no invoice: the list says so, and another can be made', async () => {
    const q = await sent();
    await ok(accept(q.id));
    const first = (await ok(as('owner').post(`/quotes/${q.id}/convert`))).id;
    expect((await changes()).data[0]).toMatchObject({ invoiced: true, money: { invoice: { id: first } } });
    await refused(as('owner').post(`/quotes/${q.id}/convert`), 422);
    await ok(as('owner').post(`/invoices/${first}/cancel`));
    expect(await changes()).toMatchObject({ data: [{ invoiced: false, money: { invoice: null } }], sums: [{ accepted: 960, invoiced: 0 }] });
    expect((await read(q.id)).invoice).toBeNull();
    const [a, b] = await Promise.all([as('owner').post(`/quotes/${q.id}/convert`), as('owner').post(`/quotes/${q.id}/convert`)]);
    expect([a.status, b.status].sort()).toEqual([201, 422]);
    expect((await changes()).sums).toMatchObject([{ accepted: 960, invoiced: 960 }]);
  });
  it('at a price of 0 are billed like any other', async () => {
    await ok(accept((await sent({ items: [{ description: 'By the hour', quantity: 1, unitPrice: 0 }] })).id));
    await log((await tasksOf())[0]!.id, 3);
    expect(await unbilled()).toBe(3);
  });
});

it('tells the people of a change order, not of a quote', async () => {
  await setTestSmtp(true);
  const q = await sent();
  await ok(accept(q.id));
  await ok(as('owner').post('/companies', { name: 'x', status: 'active' }));
  await drainOutbox();
  const rows = await db().select().from(schema.notifications).where(eq(schema.notifications.type, 'quote.accepted'));
  // Whoever did it is not told about their own click.
  expect(rows.filter((r) => r.entityRef === q.number)).toEqual([]);
  const answered = await sent();
  await setTestSmtp(false);
  await ok(decide(answered, 'accept'));
  await drainOutbox();
  const [row] = (await db().select().from(schema.notifications).where(eq(schema.notifications.type, 'quote.accepted'))).filter((r) => r.entityRef === answered.number);
  expect(row!.payload).toMatchObject({ kind: 'change_order', quoteId: answered.id });
  const [mail] = await db().select().from(schema.emailDeliveries).where(eq(schema.emailDeliveries.subject, `Change order ${answered.number} accepted`));
  expect(mail).toBeTruthy();
});
