/**
 * hours_not_invoiced (plan 2026-12-24-003, U3): which hours it speaks of, to
 * whom, and that the draft is exactly what the card showed. The clock stands
 * still on Wednesday 23 December 2026: November is the last finished month.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import { serve, type ServerType } from '@hono/node-server';
import { getDb, schema, eq, sql } from '@ordi/db';
import type { SuggestionView } from '@ordi/shared';
import { ulid } from 'ulid';
import { env } from '../env';
import { CHECKS } from '../domains/suggestions/checks';
import { commonPeriod, hoursNotInvoiced } from '../domains/suggestions/checks/hours-not-invoiced';
import { runSuggestions } from '../domains/suggestions/engine';
import type { UnbilledRow } from '../domains/finance/time-invoice';
import { app, json, reqAs, resetDb, seedRolesAndUsers } from './helpers';

const REAL = [...CHECKS];
const savedPort = env.port;
const db = () => getDb().db;

let users: Awaited<ReturnType<typeof seedRolesAndUsers>>;
let http: ServerType;
let typeId: string;
let client: string;
let keys = 0;

const as = (role: string) => reqAs(users[role]!.cookie);
const idOf = (role: string) => users[role]!.userId;

/** The day it is, 10:00 UTC. */
const today = (day: string) => vi.setSystemTime(new Date(`${day}T10:00:00Z`));

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-23T10:00:00Z') });
  http = serve({ fetch: app.fetch, port: 0 });
  await new Promise<void>((resolve) => (http.listening ? resolve() : http.once('listening', () => resolve())));
  env.port = (http.address() as AddressInfo).port;
  CHECKS.splice(0, CHECKS.length, hoursNotInvoiced);
});

afterAll(async () => {
  vi.useRealTimers();
  env.port = savedPort;
  CHECKS.splice(0, CHECKS.length, ...REAL);
  await new Promise<void>((resolve) => http.close(() => resolve()));
});

beforeEach(async () => {
  today('2026-12-23');
  await resetDb();
  users = await seedRolesAndUsers();
  // The tests move on by weeks: nobody is signed out on the way.
  await db().update(schema.sessions).set({ expiresAt: new Date('2027-06-01') });
  await db().execute(sql`insert into workspace_settings (id) values ('workspace') on conflict do nothing`);
  await db().update(schema.workspaceSettings).set({ suggestionSettings: {}, workingDays: [1, 2, 3, 4, 5] }).where(eq(schema.workspaceSettings.id, 'workspace'));
  typeId = (await json(as('owner').get('/project-types'))).data.find((x: any) => x.revenueSource === 'client_billing').id;
  client = await company('Lumen Studio');
});

/* ─────────────────────────── The world ─────────────────────────── */

const ok = async (res: Response | Promise<Response>): Promise<any> => {
  const r = await res;
  const body = await json(r);
  expect(r.status, JSON.stringify(body)).toBeLessThan(300);
  return body;
};
const company = async (name: string, extra: Record<string, unknown> = {}): Promise<string> =>
  (await ok(as('owner').post('/companies', { name, status: 'active', defaultCurrency: 'USD', ownerId: idOf('finance'), ...extra }))).id;

/** A client project, with a rate in USD unless told otherwise (null: none). */
async function project(name: string, rate: number | null = 50, extra: Record<string, unknown> = {}, currency = 'USD'): Promise<{ id: string; task: string }> {
  const k = keys++;
  const { id } = await ok(as('owner').post('/projects', {
    name, key: `B${String.fromCharCode(65 + (Math.floor(k / 26) % 26), 65 + (k % 26))}`, projectTypeId: typeId, companyId: client, ...extra,
  }));
  if (rate !== null) await ok(as('owner').post('/time/rates', { projectId: id, hourlyRate: rate, currency }));
  return { id, task: (await ok(as('owner').post('/tasks', { projectId: id, title: `${name}: work` }))).id };
}
const log = async (on: { task: string }, hours: number, day = '2026-11-10'): Promise<string> =>
  (await ok(as('owner').post('/time/entries', { taskId: on.task, durationSeconds: Math.round(hours * 3600), startedAt: `${day}T10:00:00Z`, billable: true }))).id;

/** An invoice row as if made that day, whatever screen made it. */
async function invoice(day: string, over: Record<string, unknown> = {}): Promise<string> {
  const id = ulid();
  await db().insert(schema.invoices).values({
    id, companyId: client, number: `INV-${id.slice(-6)}`, status: 'sent', issueDate: day, total: '100', publicToken: ulid(), source: 'manual', createdAt: new Date(`${day}T12:00:00Z`), ...over,
  } as any);
  return id;
}
/** Bills the project's hours of a period the way Bill hours does, then dates the invoice. */
async function billed(p: { id: string }, from: string, to: string, issued: string): Promise<string> {
  const { id } = await ok(as('owner').post('/invoices/from-time', { companyId: client, projectIds: [p.id], from, to }));
  await db().update(schema.invoices).set({ issueDate: issued, createdAt: new Date(`${issued}T12:00:00Z`) }).where(eq(schema.invoices.id, id));
  return id;
}
async function retainer(over: Record<string, unknown> = {}, from = '2026-08-01'): Promise<string> {
  const id = ulid();
  await db().insert(schema.recurringInvoices).values({
    id, companyId: client, frequency: 'monthly', nextIssueDate: '2027-01-01', itemsTemplate: [{ description: 'Support', quantity: 1, unitPrice: 900 }], createdAt: new Date(`${from}T09:00:00Z`), ...over,
  } as any);
  return id;
}

const cards = async (role = 'finance'): Promise<SuggestionView[]> => {
  const { today: t, more } = await ok(as(role).get('/suggestions'));
  return [...t, ...more];
};
const look = async (role = 'finance') => { await runSuggestions(new Date()); return cards(role); };
const titles = async (role = 'finance') => (await look(role)).map((s) => s.title).sort();
/** What an accept has to say, where what it would do does not matter. */
const ANY = { action: 'create_draft', rev: 'unread' };
const accept = (s: SuggestionView, role = 'finance') => as(role).post(`/suggestions/${s.id}/accept`, { action: s.actions[0]!.id, rev: s.actions[0]!.rev });

/* ─────────────────────────── The card and its draft ─────────────────────────── */

describe('the draft is what the card showed', () => {
  it('names the hours, the period, the projects and the total, and makes exactly those lines', async () => {
    const [site, appProject] = [await project('Website', 50), await project('Mobile app', 60)];
    await log(site, 10.25);
    await log(site, 1 / 6, '2026-11-12');
    await log(appProject, 7.5, '2026-11-13');
    const [s] = await look();
    expect(s).toMatchObject({ title: '17.92 hours not invoiced: Lumen Studio', href: `/companies/${client}` });
    expect(s!.reasons.map((r) => r.text)).toEqual(['November · Website, Mobile app · 971 USD']);
    const [create, edit] = s!.actions;
    expect(create!.preview).toEqual({
      kind: 'lines',
      lines: [
        { label: 'Website: work', detail: '10.42h × 50 USD', value: '521 USD' },
        { label: 'Mobile app: work', detail: '7.5h × 60 USD', value: '450 USD' },
      ],
      total: { label: 'Total · 17.92h', value: '971 USD' },
    });
    expect(new URLSearchParams(edit!.href!.split('?')[1]).get('billHours')).toBe(client);

    const done = await ok(accept(s!));
    expect(done).toMatchObject({ status: 'accepted', outcome: { state: 'done', text: 'Draft for 971 USD created.' } });
    const [made] = await db().select().from(schema.invoices);
    expect(done.outcome.href).toBe(`/finance/invoices/${made!.id}`);
    expect(made).toMatchObject({ status: 'draft', currency: 'USD', createdBy: idOf('finance'), sentAt: null });
    expect(Number(made!.total)).toBe(971);
    const items = await db().select().from(schema.invoiceItems).orderBy(schema.invoiceItems.position);
    expect(items.map((i) => [i.description, Number(i.quantity), Number(i.unitPrice), Number(i.amount)])).toEqual([
      ['Website: work', 10.42, 50, 521], ['Mobile app: work', 7.5, 60, 450],
    ]);
    expect(await look()).toEqual([]);
  });

  it('a long draft shows its first lines, how many more there are, and the whole total', async () => {
    const p = await project('Website', 10);
    for (let i = 0; i < 9; i++) {
      const task = (await ok(as('owner').post('/tasks', { projectId: p.id, title: `Task ${i}` }))).id;
      await log({ task }, 1, `2026-11-${10 + i}`);
    }
    for (let i = 0; i < 5; i++) await log(await project(`Extra ${i}`, 10), 1);
    const [s] = await look();
    const preview = s!.actions[0]!.preview as any;
    expect(preview.lines).toHaveLength(4);
    expect(preview.lines[3]).toEqual({ label: 'and 11 more lines' });
    expect(preview.total.value).toBe('140 USD');
    expect(s!.reasons[0]!.text).toMatch(/^November · Website, Extra \d, Extra \d and 3 more · 140 USD$/);
  });

  it('hours that changed in between are refused, not billed unseen', async () => {
    const p = await project('Website');
    await log(p, 5);
    const [s] = await look();
    await log(p, 2);
    const res = await accept(s!);
    expect(res.status).toBe(409);
    expect((await json(res)).error.details.title).toBe('7 hours not invoiced: Lumen Studio');
    expect(await db().select().from(schema.invoices)).toHaveLength(0);

    // Past the card's own check, the invoice refuses them too.
    const { args } = { args: hoursNotInvoiced.describe((await hoursNotInvoiced.find({ db: db(), now: new Date() }))[0]!.facts, { locale: 'en', timezone: 'UTC', today: '2026-12-23' }).actions[0] as any };
    await log(p, 1);
    expect((await as('finance').post('/invoices/from-time', args.args({}))).status).toBe(422);
  });

  it('hours moved to another task at the same rate are another draft, on the card and at the invoice', async () => {
    const p = await project('Website');
    const other = (await ok(as('owner').post('/tasks', { projectId: p.id, title: 'Newsletter' }))).id;
    await log(p, 5);
    const entry = await log(p, 2, '2026-11-12');
    const [s] = await look();
    const facts = (await hoursNotInvoiced.find({ db: db(), now: new Date() }))[0]!.facts;
    const args = (hoursNotInvoiced.describe(facts, { locale: 'en', timezone: 'UTC', today: '2026-12-23' }).actions[0] as any).args({});
    await db().update(schema.timeEntries).set({ taskId: other }).where(eq(schema.timeEntries.id, entry));
    const refused = await accept(s!);
    expect(refused.status).toBe(409);
    const now = (await json(refused)).error.details as SuggestionView;
    expect([now.title, (now.actions[0]!.preview as any).total.value]).toEqual([s!.title, (s!.actions[0]!.preview as any).total.value]);
    const direct = await as('finance').post('/invoices/from-time', args);
    expect(direct.status).toBe(422);
    expect((await json(direct)).error.details.code).toBe('preview_changed');
    expect(await db().select().from(schema.invoices)).toHaveLength(0);
    await ok(accept(now));
    expect((await db().select().from(schema.invoiceItems)).map((i) => [i.description, Number(i.quantity)]).sort()).toEqual([['Newsletter', 2], ['Website: work', 5]]);
  });

  it('AE6: two currencies are two suggestions, each with its own draft', async () => {
    await log(await project('Website', 50), 18);
    await log(await project('Brand', 40, {}, 'EUR'), 6);
    const both = await look();
    expect(both.map((s) => (s.actions[0]!.preview as any).total.value).sort()).toEqual(['240 EUR', '900 USD']);
    await ok(accept(both.find((s) => s.title.startsWith('6'))!));
    const made = await db().select().from(schema.invoices);
    expect(made.map((i) => [i.currency, Number(i.total)])).toEqual([['EUR', 240]]);
    expect((await look()).map((s) => s.title)).toEqual(['18 hours not invoiced: Lumen Studio']);
  });

  it('closes at the next look once somebody bills them', async () => {
    const p = await project('Website');
    await log(p, 5);
    expect(await look()).toHaveLength(1);
    await billed(p, '2026-11-01', '2026-11-30', '2026-12-23');
    expect(await cards()).toEqual([]);
  });

  it('speaks Ukrainian with the right endings', async () => {
    await db().update(schema.users).set({ locale: 'uk' }).where(eq(schema.users.id, idOf('finance')));
    const p = await project('Сайт');
    await log(p, 17.5);
    await log(await project('Застосунок', null), 2);
    const [s] = await look();
    expect(s!.title).toBe('17,5 години не виставлено: Lumen Studio');
    expect(s!.reasons.map((r) => r.text)).toEqual(['Листопад · Сайт · 875 USD', 'Не враховано без ставки: 2 години. Вкажіть її в проєкті Застосунок.']);
    expect(s!.actions.map((a) => a.label)).toEqual(['Створити чернетку', 'Спершу змінити']);
    await log(p, 3.5);
    expect((await cards())[0]!.title).toBe('21 годину не виставлено: Lumen Studio');
  });
});

/* ─────────────────────────── When ─────────────────────────── */

describe('when it speaks', () => {
  it('waits for the month to end, and leaves out the one still running', async () => {
    const p = await project('Website');
    await log(p, 5, '2026-11-30');
    await log(p, 8, '2026-12-01');
    today('2026-11-30');
    expect(await look()).toEqual([]);
    today('2026-12-01');
    expect(await titles()).toEqual(['5 hours not invoiced: Lumen Studio']);
  });

  it('says nothing of a leftover under an hour, of free hours, or of what was left for over half a year', async () => {
    const p = await project('Website');
    await log(p, 0.9);
    await log(await project('Favour', 0), 10);
    await log(p, 40, '2026-05-31');
    expect(await look()).toEqual([]);
    await log(p, 0.1);
    // The free ones are on the draft at 0, so they are in its hours.
    expect(await titles()).toEqual(['11 hours not invoiced: Lumen Studio']);
  });

  it('a client billed during the month: two weeks after the oldest hour, through the last full week', async () => {
    const p = await project('Website');
    await log(p, 4, '2026-11-09');
    await billed(p, '2026-11-01', '2026-11-30', '2026-11-16');
    await log(p, 5, '2026-12-10');
    await log(p, 3, '2026-12-22');
    expect(await look()).toEqual([]);
    today('2026-12-24');
    const [s] = await look();
    expect(s).toMatchObject({ title: '5 hours not invoiced: Lumen Studio' });
    expect(s!.reasons[0]!.text).toBe('1–20 December · Website · 250 USD');
    // Once billed, the next two weeks are news again within the same month.
    await ok(accept(s!));
    await db().update(schema.invoices).set({ issueDate: '2026-12-15' });
    today('2027-01-04');
    expect(await titles()).toEqual(['3 hours not invoiced: Lumen Studio']);
  });

  it('dismissed, it is silent until the next month closes, whatever is logged meanwhile', async () => {
    const p = await project('Website');
    await log(p, 5);
    const [s] = await look();
    await ok(as('finance').post(`/suggestions/${s!.id}/dismiss`));
    await log(p, 6);
    expect(await look()).toEqual([]);
    today('2027-01-04');
    expect(await titles()).toEqual(['11 hours not invoiced: Lumen Studio']);
  });

  it('a client billed during the month: an invoice in one currency does not bring back what was dismissed in another', async () => {
    const [usd, eur] = [await project('Website'), await project('Brand', 40, {}, 'EUR')];
    for (const p of [usd, eur]) await log(p, 4, '2026-11-09');
    await billed(usd, '2026-11-01', '2026-11-30', '2026-11-16');
    await billed(eur, '2026-11-01', '2026-11-30', '2026-11-16');
    await log(usd, 5, '2026-12-07');
    await log(eur, 6, '2026-12-07');
    const both = await look();
    expect(both).toHaveLength(2);
    await ok(as('finance').post(`/suggestions/${both.find((s) => s.title.startsWith('6'))!.id}/dismiss`));
    await ok(accept(both.find((s) => s.title.startsWith('5'))!));
    expect(await look()).toEqual([]);
  });

  it('the bigger one comes first', async () => {
    await log(await project('Small'), 2);
    client = await company('Big Client');
    await log(await project('Large'), 60);
    expect((await look()).map((s) => s.title)).toEqual(['60 hours not invoiced: Big Client', '2 hours not invoiced: Lumen Studio']);
    const scores = (await db().select().from(schema.suggestions)).map((s) => s.score).sort((a, b) => a - b);
    // A large amount stands above a client who is waiting (80 to 89), a small one below.
    expect(scores[0]).toBeLessThan(80);
    expect(scores[1]).toBeGreaterThanOrEqual(90);
  });
});

/* ─────────────────────────── How the client is billed ─────────────────────────── */

describe('work that is paid for another way', () => {
  it('projects that bill nobody, and hours that are not billable', async () => {
    const internal = (await json(as('owner').get('/project-types'))).data.find((x: any) => x.revenueSource === 'none')?.id
      ?? (await ok(as('owner').post('/project-types', { name: 'Internal', revenueSource: 'none' }))).id;
    await log(await project('Own tools', 50, { projectTypeId: internal }), 10);
    await db().update(schema.timeEntries).set({ billable: false }).where(eq(schema.timeEntries.id, await log(await project('Website'), 10)));
    expect(await look()).toEqual([]);
  });

  it('a fixed price: quoted for the project, or invoiced by hand with no rate agreed', async () => {
    const quoted = await project('Quoted');
    await db().insert(schema.quotes).values({ id: ulid(), companyId: client, projectId: quoted.id, number: 'Q-1', status: 'accepted', issueDate: '2026-10-01', acceptedAt: new Date('2026-10-02'), publicToken: ulid() } as any);
    await log(quoted, 30);
    const milestones = await project('Milestones', null);
    await log(milestones, 30);
    await invoice('2026-10-15', { projectId: milestones.id });
    expect(await look()).toEqual([]);
  });

  it('a change order is no fixed price: the project\'s own hours are still owed, those it pays for are not', async () => {
    const site = await project('Website');
    const extra = (await ok(as('owner').post('/tasks', { projectId: site.id, title: 'Extra page' }))).id;
    const [quoteId, invoiceId] = [ulid(), ulid()];
    await db().insert(schema.quotes).values({ id: quoteId, kind: 'change_order', companyId: client, projectId: site.id, number: `CO-${quoteId}`, status: 'accepted', total: '600', issueDate: '2026-10-01', acceptedAt: new Date('2026-10-02'), publicToken: ulid() });
    await db().insert(schema.changeOrderTasks).values({ taskId: extra, quoteId });
    await log(site, 30);
    await log({ task: extra }, 12);
    expect(await titles()).toEqual(['30 hours not invoiced: Lumen Studio']);
    // Nor does its invoice say the project is billed that way.
    await db().insert(schema.invoices).values({ id: invoiceId, companyId: client, projectId: site.id, quoteId, number: `I-${invoiceId}`, status: 'sent', source: 'quote', issueDate: '2026-11-20', publicToken: ulid() } as any);
    expect(await titles()).toEqual(['30 hours not invoiced: Lumen Studio']);
  });

  it('a fixed price invoiced from the Finance screen, which names no project', async () => {
    await log(await project('Milestones', null), 30);
    expect(await titles()).toEqual(['30 hours without a rate: Lumen Studio']);
    await invoice('2026-10-15');
    expect(await cards()).toEqual([]);
  });

  it('a retainer: for the project, or for the client as a whole', async () => {
    const [support, site] = [await project('Support'), await project('Website')];
    await log(support, 20);
    await log(site, 5);
    const rule = await retainer({ projectId: support.id });
    expect(await titles()).toEqual(['5 hours not invoiced: Lumen Studio']);
    await db().update(schema.recurringInvoices).set({ projectId: null });
    expect(await cards()).toEqual([]);
    // Ended or deleted, what it paid for stays paid.
    await db().update(schema.recurringInvoices).set({ status: 'ended', updatedAt: new Date('2026-12-05') });
    expect(await look()).toEqual([]);
    await db().delete(schema.recurringInvoices).where(eq(schema.recurringInvoices.id, rule));
    await invoice('2026-12-01', { source: 'recurring' });
    expect(await look()).toEqual([]);
  });

  it('a retainer that replaced hourly billing leaves the hours from before it', async () => {
    const p = await project('Website');
    await log(p, 4, '2026-08-10');
    await billed(p, '2026-08-01', '2026-08-31', '2026-09-01');
    await log(p, 6, '2026-10-20');
    await log(p, 9, '2026-11-20');
    await retainer({}, '2026-11-02');
    const [s] = await look();
    expect(s!.title).toBe('6 hours not invoiced: Lumen Studio');
    const { id } = (await ok(accept(s!)).then(() => db().select().from(schema.invoices).where(eq(schema.invoices.status, 'draft')))).at(-1)!;
    expect((await ok(as('finance').get(`/invoices/${id}`))).items.map((i: any) => Number(i.quantity))).toEqual([6]);
  });

  it('the switch to a retainer goes by the days worked, whatever invoices were made in its first days', async () => {
    const [p, other] = [await project('Website'), await project('Audit')];
    await log(p, 4, '2026-10-10');
    await log(p, 2, '2026-11-03');
    const last = await billed(p, '2026-10-01', '2026-11-30', '2026-11-04');
    // Logged late, from before the switch: in a project billed before, and in one that never was.
    await log(p, 6, '2026-10-20');
    await log(other, 1, '2026-10-21');
    // The retainer's own.
    await log(p, 9, '2026-11-20');
    await log(other, 3, '2026-11-21');
    const rule = await retainer({}, '2026-11-02');
    const first = await invoice('2026-11-02', { source: 'recurring' });
    expect(await titles()).toEqual(['7 hours not invoiced: Lumen Studio']);
    expect((await cards())[0]!.reasons[0]!.text).toContain('October');
    // Without the generated invoice, and with the rule deleted and only its invoices left, it reads the same.
    await db().update(schema.invoices).set({ status: 'canceled' }).where(eq(schema.invoices.id, first));
    expect(await titles()).toEqual(['7 hours not invoiced: Lumen Studio']);
    await db().update(schema.invoices).set({ status: 'sent' }).where(eq(schema.invoices.id, first));
    await db().delete(schema.recurringInvoices).where(eq(schema.recurringInvoices.id, rule));
    expect(await titles()).toEqual(['7 hours not invoiced: Lumen Studio']);
    // Hourly work after the switch was settled is billed next to the retainer, so all of that project is owed.
    await db().update(schema.timeEntries).set({ startedAt: new Date('2026-11-12T10:00:00Z') }).where(sql`invoice_item_id in (select id from invoice_items where invoice_id = ${last}) and duration_seconds = 7200`);
    expect(await titles()).toEqual(['15 hours not invoiced: Lumen Studio']);
    expect((await cards())[0]!.reasons[1]!.text).toMatch(/^Audit, 1 hour: needs an invoice of its own/);
  });

  it('hours billed next to a retainer before are still billed next to it', async () => {
    const p = await project('Website');
    await retainer();
    await log(p, 4, '2026-10-10');
    await billed(p, '2026-10-01', '2026-10-31', '2026-11-02');
    await log(p, 7);
    expect(await titles()).toEqual(['7 hours not invoiced: Lumen Studio']);
  });

  it('an invoice by hand takes the project’s hours up to its day; one that names no project is pointed at', async () => {
    const p = await project('Website');
    await log(p, 4, '2026-11-05');
    await log(p, 6, '2026-11-25');
    await invoice('2026-11-15', { projectId: p.id });
    const [s] = await look();
    expect(s!.title).toBe('6 hours not invoiced: Lumen Studio');
    expect(s!.reasons[0]!.text).toBe('25–30 November · Website · 300 USD');
    const loose = await invoice('2026-12-02', { number: 'INV-77', status: 'draft' });
    expect((await cards())[0]!.reasons[1]).toEqual({ text: 'Invoice INV-77 of 2 December names no project. Check that these hours are not on it.', href: `/finance/invoices/${loose}` });
  });

  it('an invoice by hand after hourly billing takes the hours done since, or is pointed at when it names no project', async () => {
    const p = await project('Website');
    await log(p, 4, '2026-09-10');
    await log(p, 1, '2026-09-28');
    await billed(p, '2026-09-01', '2026-09-30', '2026-10-01');
    // Logged late, from before that invoice: the later one by hand is not about it.
    await log(p, 2, '2026-09-15');
    await log(p, 6, '2026-11-10');
    const byHand = await invoice('2026-11-30', { projectId: p.id, number: 'INV-88' });
    expect(await titles()).toEqual(['2 hours not invoiced: Lumen Studio']);
    expect((await cards())[0]!.reasons).toHaveLength(1);
    await db().update(schema.invoices).set({ projectId: null }).where(eq(schema.invoices.id, byHand));
    const [s] = await look();
    expect(s!.title).toBe('8 hours not invoiced: Lumen Studio');
    expect(s!.reasons[1]!.text).toBe('Invoice INV-88 of 30 November names no project. Check that these hours are not on it.');
    // One from before the hours is not about them.
    await db().update(schema.invoices).set({ issueDate: '2026-09-05' }).where(eq(schema.invoices.id, byHand));
    expect((await look())[0]!.reasons).toHaveLength(1);
  });

  it('a draft that already has the hours, until it is canceled', async () => {
    const p = await project('Website');
    await log(p, 5);
    const id = await billed(p, '2026-11-01', '2026-11-30', '2026-12-01');
    expect(await look()).toEqual([]);
    await ok(as('owner').post(`/invoices/${id}/cancel`));
    expect(await titles()).toEqual(['5 hours not invoiced: Lumen Studio']);
  });

  it('projects owed for different dates do not share a period', () => {
    const row = (project_id: string, day: string, hours: number, owed: boolean) =>
      ({ project_id, project_name: project_id, day, duration_seconds: hours * 3600, owed }) as unknown as UnbilledRow;
    const owed = (r: UnbilledRow) => (r as unknown as { owed: boolean }).owed;
    const rows = [row('A', '2026-10-05', 9, true), row('A', '2026-11-05', 9, true), row('B', '2026-10-05', 9, false), row('B', '2026-11-05', 2, true)];
    expect(commonPeriod(rows, owed, '2026-11-30')).toEqual({ from: '2026-10-01', to: '2026-11-30', projectIds: ['A'], apart: [{ id: 'B', name: 'B', hours: 2 }] });
    expect(commonPeriod(rows.slice(1), owed, '2026-11-30')).toEqual({ from: '2026-11-01', to: '2026-11-30', projectIds: ['A', 'B'], apart: [] });
  });
});

/* ─────────────────────────── Hours without a rate ─────────────────────────── */

describe('hours without a rate', () => {
  it('are counted next to the draft, and are the subject when there is nothing else', async () => {
    const bare = await project('Audit', null);
    await log(bare, 6);
    const [only] = await look('finance');
    expect(only).toMatchObject({ title: '6 hours without a rate: Lumen Studio' });
    expect(only!.actions.map((a) => a.href)).toEqual([expect.stringContaining(`/projects/${bare.id}`)]);
    expect(only!.actions[0]!.tool).toBeNull();

    await log(await project('Website'), 3);
    const [s] = await look();
    expect(s!.title).toBe('3 hours not invoiced: Lumen Studio');
    expect(s!.reasons[1]).toEqual({ text: 'Left out, with no rate: 6 hours. Set the rate in Audit.', href: `/projects/${bare.id}?section=settings` });
    expect(await cards()).toHaveLength(1);
  });

  it('open the rates for who may set them, and become billable once the rate is applied', async () => {
    await db().update(schema.companies).set({ ownerId: idOf('owner') });
    const bare = await project('Audit', null);
    await log(bare, 6);
    const [s] = await look('owner');
    expect(s!.actions).toMatchObject([{ label: 'Set the rate', href: `/projects/${bare.id}?section=settings` }]);
    await ok(as('owner').post('/time/rates', { projectId: bare.id, hourlyRate: 30, currency: 'EUR' }));
    await ok(as('owner').post('/time/rates/apply', { projectId: bare.id }));
    expect((await look('owner')).map((x) => x.title)).toEqual(['6 hours not invoiced: Lumen Studio']);
  });
});

/* ─────────────────────────── Who ─────────────────────────── */

describe('who gets it', () => {
  it('the client’s owner first, then the project’s, then whoever invoices the longest', async () => {
    const p = await project('Website', 50, { leadId: idOf('admin') });
    await log(p, 5);
    await look();
    expect([(await cards('finance')).length, (await cards('admin')).length, (await cards('owner')).length]).toEqual([1, 0, 0]);
    await db().update(schema.companies).set({ ownerId: idOf('member') });
    await look();
    expect([(await cards('finance')).length, (await cards('admin')).length]).toEqual([0, 1]);
    await db().update(schema.projects).set({ leadId: null });
    await db().update(schema.users).set({ createdAt: new Date('2020-01-01') }).where(eq(schema.users.id, idOf('finance')));
    await look();
    expect((await cards('finance')).length).toBe(1);
  });

  it('AE5: someone without finance access learns nothing, in a list, a count, a kind or an error', async () => {
    const p = await project('Website', 50, { leadId: idOf('member') });
    await log(p, 5);
    const [s] = await look();
    const mayInvoice = new Set((await db().select({ id: schema.users.id }).from(schema.users)
      .innerJoin(schema.rolePermissions, eq(schema.rolePermissions.roleId, schema.users.roleId)).where(eq(schema.rolePermissions.permission, 'finance.write'))).map((u) => u.id));
    const withoutFinance = Object.keys(users).filter((role) => !mayInvoice.has(idOf(role)));
    expect(withoutFinance).toContain('member');
    for (const role of withoutFinance) {
      const who = as(role);
      const list = await ok(who.get('/suggestions'));
      expect(list, role).toMatchObject({ today: [], more: [], moreTotal: 0, unseen: 0 });
      expect((await ok(who.get('/suggestions/kinds'))).data, role).toEqual([]);
      const refused = await who.post(`/suggestions/${s!.id}/accept`, ANY);
      expect(refused.status, role).toBe(404);
      expect(JSON.stringify(await json(refused)), role).not.toContain('Lumen');
    }
  });

  it('losing finance access hides it at once and hands it on', async () => {
    await log(await project('Website'), 5);
    const [s] = await look();
    await db().delete(schema.rolePermissions).where(sql`permission = 'finance.write' and role_id = (select role_id from users where id = ${idOf('finance')})`);
    expect(await cards('finance')).toEqual([]);
    expect((await as('finance').get(`/suggestions/${s!.id}`)).status).toBe(404);
    expect((await as('finance').post(`/suggestions/${s!.id}/accept`, ANY)).status).toBe(404);
    await runSuggestions(new Date());
    const others = [...await cards('owner'), ...await cards('admin')];
    expect(others).toHaveLength(1);
    expect(await db().select().from(schema.invoices)).toHaveLength(0);
  });

  it('goes to the first who may both read and write finance, not to a writer who cannot read it', async () => {
    await log(await project('Website'), 5);
    await db().delete(schema.rolePermissions).where(sql`permission = 'finance.read' and role_id = (select role_id from users where id = ${idOf('finance')})`);
    await runSuggestions(new Date());
    expect([...await cards('owner'), ...await cards('admin')].map((s) => s.title)).toEqual(['5 hours not invoiced: Lumen Studio']);
    expect(await cards('finance')).toEqual([]);
  });

  it('shows and bills only the projects its person can open, and counts the rest', async () => {
    await log(await project('Website'), 5);
    const secret = await project('Merger', 50, { visibility: 'private' });
    await log(secret, 7);
    const [s] = await look();
    expect(JSON.stringify(s)).not.toContain('Merger');
    expect(s!.title).toBe('5 hours not invoiced: Lumen Studio');
    expect(s!.reasons.at(-1)!.text).toBe('7 hours more in projects you cannot open.');
    await ok(accept(s!));
    expect((await db().select().from(schema.invoices)).map((i) => Number(i.total))).toEqual([250]);
    // The rest is news for somebody who can open it: another person, another card.
    expect(await titles('owner')).toEqual(['7 hours not invoiced: Lumen Studio']);
    expect(await cards('finance')).toEqual([]);
  });

  it('a card with a private project is not read by the next person who comes to own the client', async () => {
    const secret = await project('Merger', 50, { visibility: 'private' });
    await db().insert(schema.projectMembers).values({ projectId: secret.id, userId: idOf('finance'), role: 'viewer' });
    await log(secret, 7);
    await log(await project('Website'), 5);
    expect((await look())[0]!.title).toBe('12 hours not invoiced: Lumen Studio');
    // The owner of the client changes, or the membership ends: the same row never shows the other person's projects.
    await db().delete(schema.projectMembers).where(eq(schema.projectMembers.userId, idOf('finance')));
    const [now] = await cards();
    expect(now!.title).toBe('5 hours not invoiced: Lumen Studio');
    expect(JSON.stringify(now)).not.toContain('Merger');
    await db().update(schema.companies).set({ ownerId: idOf('owner') });
    expect(await cards()).toEqual([]);
  });

  it('a card already dismissed is not read either once one of its projects closes to its person', async () => {
    const secret = await project('Merger', null, { visibility: 'private' });
    await db().insert(schema.projectMembers).values({ projectId: secret.id, userId: idOf('finance'), role: 'viewer' });
    await log(secret, 7);
    await log(await project('Website'), 5);
    const [s] = await look();
    // Named only for its hours without a rate.
    expect(s!.reasons[1]!.text).toContain('Merger');
    await ok(as('finance').post(`/suggestions/${s!.id}/dismiss`));
    expect((await as('finance').get(`/suggestions/${s!.id}`)).status).toBe(200);
    await db().delete(schema.projectMembers).where(eq(schema.projectMembers.userId, idOf('finance')));
    expect((await as('finance').get(`/suggestions/${s!.id}`)).status).toBe(404);
    expect((await as('finance').post(`/suggestions/${s!.id}/reopen`)).status).toBe(404);
  });

  it('a token sees it only with the scopes it needs, and a read-only one cannot accept', async () => {
    await log(await project('Website'), 5);
    const [s] = await look();
    const token = async (scopes: string[], readOnly = false) => (await ok(as('finance').post('/auth/tokens', { name: 't', scopes, readOnly }))).token as string;
    const call = (t: string, path: string, body?: unknown) => app.request(`/api/v1${path}`, {
      method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${t}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const full = ['finance.read', 'finance.write', 'projects.read'];
    for (const missing of full) {
      const list = await ok(call(await token(full.filter((p) => p !== missing)), '/suggestions'));
      expect([...list.today, ...list.more], missing).toEqual([]);
    }
    expect((await call(await token(full, true), `/suggestions/${s!.id}/accept`, ANY)).status).toBe(403);
    expect((await ok(call(await token(full), `/suggestions/${s!.id}/accept`, { action: 'create_draft', rev: s!.actions[0]!.rev }))).outcome.state).toBe('done');
  });
});

/* ─────────────────────────── Size ─────────────────────────── */

it('a pass over 50 000 entries, 10 000 of them one client’s, stays quick', async () => {
  const fill = async (n: number, companies: number) => {
    const tasks: string[] = [];
    for (let i = 0; i < companies; i++) { client = await company(`Client ${companies} ${i}`); tasks.push((await project(`P ${companies} ${i}`)).task); }
    await db().execute(sql`
      insert into time_entries (id, task_id, project_id, user_id, started_at, duration_seconds, billable, hourly_rate, rate_currency)
      select ${`L${companies}`} || g, t.id, t.project_id, ${idOf('owner')}, '2026-10-01T08:00:00Z'::timestamptz + (g % 60) * interval '1 day', 3600, true, 50, 'USD'
      from generate_series(1, ${n}) g join tasks t on t.id = (${sql.param(tasks)}::text[])[1 + g % ${companies}]`);
  };
  await fill(10_000, 1);
  await fill(40_000, 40);
  await db().execute(sql`analyze time_entries`);
  const input = { db: db(), now: new Date() };
  await hoursNotInvoiced.find({ ...input, subjectIds: [client] });
  const times: number[] = [];
  let found = 0;
  for (let i = 0; i < 5; i++) {
    const at = performance.now();
    found = (await hoursNotInvoiced.find(input)).length;
    times.push(performance.now() - at);
  }
  expect(found).toBe(41);
  const best = Math.min(...times);
  console.log(`hours_not_invoiced over 50 000 entries: ${times.map((t) => Math.round(t)).join(', ')} ms`);
  // About 300 ms alone; the bound leaves room for a busy machine and catches anything quadratic.
  expect(best).toBeLessThan(2_000);
}, 60_000);
